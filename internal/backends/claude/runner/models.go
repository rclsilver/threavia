package runner

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os/exec"
	"slices"
	"strings"
	"time"
	"unicode"

	backendv1 "github.com/rclsilver/threavia/gen/threavia/backend/v1"
)

// Models advertises what the installed CLI offers this account: its models,
// their efforts, and the model and effort a session gets when it names none.
// A CLI too old to say so falls back to the stable aliases, with effort
// offered only when the flag exists.
func (c *Claude) Models(ctx context.Context) (*backendv1.ModelCatalog, error) {
	if catalog, err := c.providerModels(ctx); err == nil {
		return catalog, nil
	} else if ctx.Err() == nil {
		c.logger.Info("the CLI did not list its models, using the stable aliases", slog.String("error", err.Error()))
	}
	help, err := exec.CommandContext(ctx, c.binary, "--help").Output()
	if err != nil {
		return nil, err
	}
	return claudeModelCatalog(string(help)), nil
}

// claudeModel is one entry of the CLI's initialize response.
type claudeModel struct {
	Value          string   `json:"value"`
	ResolvedModel  string   `json:"resolvedModel"`
	DisplayName    string   `json:"displayName"`
	Description    string   `json:"description"`
	SupportsEffort bool     `json:"supportsEffort"`
	EffortLevels   []string `json:"supportedEffortLevels"`
}

// providerModels asks the CLI through its control protocol, without a model
// turn and without this machine's settings files, as a Job runs: initialize
// lists the models, and get_settings after set_model says which effort each
// one applies by default.
func (c *Claude) providerModels(ctx context.Context) (*backendv1.ModelCatalog, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	control, err := startControl(ctx, c.binary)
	if err != nil {
		return nil, err
	}
	defer control.close()

	var initialized struct {
		Models []claudeModel `json:"models"`
	}
	if err := control.request("models-init", map[string]any{"subtype": "initialize", "skip_behaviors": true}, &initialized); err != nil {
		return nil, err
	}
	type applied struct {
		Applied struct {
			Model  string  `json:"model"`
			Effort *string `json:"effort"`
		} `json:"applied"`
	}
	var defaults applied
	if err := control.request("models-default", map[string]any{"subtype": "get_settings"}, &defaults); err != nil {
		return nil, err
	}
	catalog := claudeProviderCatalog(initialized.Models, defaults.Applied.Model)
	if catalog == nil {
		return nil, errors.New("the CLI listed no models")
	}
	if defaults.Applied.Effort != nil {
		catalog.DefaultEffort = *defaults.Applied.Effort
	}
	for i, option := range catalog.Models {
		if len(option.Efforts) == 0 {
			continue
		}
		if err := control.request(fmt.Sprintf("models-set-%d", i), map[string]any{"subtype": "set_model", "model": option.Id}, nil); err != nil {
			// The account may list a model it cannot switch to without
			// credits; its effort default stays unknown, the rest still count.
			if errors.Is(err, errRefused) {
				continue
			}
			return nil, err
		}
		var settings applied
		if err := control.request(fmt.Sprintf("models-effort-%d", i), map[string]any{"subtype": "get_settings"}, &settings); err != nil {
			return nil, err
		}
		if settings.Applied.Effort != nil && slices.Contains(option.Efforts, *settings.Applied.Effort) {
			option.DefaultEffort = *settings.Applied.Effort
		}
	}
	return catalog, nil
}

// claudeProviderCatalog turns the CLI's list into a catalog. Its "default"
// entry is not a model of its own but a pointer: the default is the listed
// model it resolves to, so a session following it and one choosing it show
// the same name.
func claudeProviderCatalog(models []claudeModel, appliedModel string) *backendv1.ModelCatalog {
	catalog := &backendv1.ModelCatalog{}
	resolved := appliedModel
	var pointer *claudeModel
	for i, model := range models {
		if model.Value == "default" {
			pointer = &models[i]
			if model.ResolvedModel != "" {
				resolved = model.ResolvedModel
			}
			continue
		}
		if model.Value == "" || slices.ContainsFunc(catalog.Models, func(o *backendv1.ModelOption) bool { return o.Id == model.Value }) {
			continue
		}
		option := &backendv1.ModelOption{Id: model.Value, Name: model.DisplayName}
		if option.Name == "" {
			option.Name = model.Value
		}
		if model.SupportsEffort {
			option.Efforts = model.EffortLevels
		}
		catalog.Models = append(catalog.Models, option)
		if catalog.DefaultModel == "" && resolved != "" && (model.ResolvedModel == resolved || model.Value == resolved) {
			catalog.DefaultModel = model.Value
		}
	}
	if catalog.DefaultModel == "" && resolved != "" {
		// A default the list does not otherwise name is still a model.
		option := &backendv1.ModelOption{Id: resolved, Name: resolved}
		if pointer != nil {
			if name, _, _ := strings.Cut(pointer.Description, " · "); name != "" {
				option.Name = name
			}
			if pointer.SupportsEffort {
				option.Efforts = pointer.EffortLevels
			}
		}
		catalog.Models = append([]*backendv1.ModelOption{option}, catalog.Models...)
		catalog.DefaultModel = resolved
	}
	if len(catalog.Models) == 0 {
		return nil
	}
	return catalog
}

// errRefused is a control request the CLI answered with an error.
var errRefused = errors.New("refused")

// control is a CLI process driven only through control requests: it never
// receives a user message, so no model turn starts.
type control struct {
	cmd     *exec.Cmd
	input   io.WriteCloser
	scanner *bufio.Scanner
}

func startControl(ctx context.Context, binary string) (*control, error) {
	cmd := exec.CommandContext(ctx, binary, "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
		"--no-session-persistence", "--strict-mcp-config", "--mcp-config", `{"mcpServers":{}}`, "--setting-sources", "")
	cmd.Stderr = io.Discard
	cmd.WaitDelay = time.Second
	input, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		_ = input.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = input.Close()
		return nil, err
	}
	scanner := bufio.NewScanner(output)
	scanner.Buffer(make([]byte, 64<<10), maxLine)
	return &control{cmd: cmd, input: input, scanner: scanner}, nil
}

func (c *control) close() {
	_ = c.input.Close()
	_ = c.cmd.Process.Kill()
	_ = c.cmd.Wait()
}

// request sends one control request and waits for its answer, decoded into
// out when out is not nil.
func (c *control) request(id string, request map[string]any, out any) error {
	if err := json.NewEncoder(c.input).Encode(map[string]any{"type": "control_request", "request_id": id, "request": request}); err != nil {
		return err
	}
	for c.scanner.Scan() {
		var line struct {
			Type     string `json:"type"`
			Response struct {
				Subtype   string          `json:"subtype"`
				RequestID string          `json:"request_id"`
				Error     string          `json:"error"`
				Response  json.RawMessage `json:"response"`
			} `json:"response"`
		}
		if json.Unmarshal(c.scanner.Bytes(), &line) != nil || line.Type != "control_response" || line.Response.RequestID != id {
			continue
		}
		if line.Response.Subtype != "success" {
			return fmt.Errorf("%s: %w: %s", request["subtype"], errRefused, line.Response.Error)
		}
		if out == nil || len(line.Response.Response) == 0 {
			return nil
		}
		return json.Unmarshal(line.Response.Response, out)
	}
	if err := c.scanner.Err(); err != nil {
		return err
	}
	return fmt.Errorf("%s: the CLI stopped without answering", request["subtype"])
}

func claudeModelCatalog(help string) *backendv1.ModelCatalog {
	catalog := &backendv1.ModelCatalog{Models: []*backendv1.ModelOption{
		{Id: "sonnet", Name: "Sonnet"}, {Id: "opus", Name: "Opus"}, {Id: "haiku", Name: "Haiku"},
	}}
	var effortHelp strings.Builder
	readingEffort := false
	for _, line := range strings.Split(help, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "--effort ") {
			readingEffort = true
		} else if readingEffort && strings.HasPrefix(line, "-") {
			break
		}
		if readingEffort {
			effortHelp.WriteString(line + " ")
		}
	}
	if readingEffort {
		catalog.Models[0].Efforts = []string{"low", "medium", "high"}
		catalog.Models[1].Efforts = []string{"low", "medium", "high"}
		values := strings.FieldsFunc(effortHelp.String(), func(r rune) bool { return !unicode.IsLetter(r) })
		for _, effort := range []string{"xhigh", "max"} {
			if slices.Contains(values, effort) {
				catalog.Models[1].Efforts = append(catalog.Models[1].Efforts, effort)
			}
		}
	}
	// No asserted default: these aliases say nothing about the account.
	return catalog
}

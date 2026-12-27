package runner_test

import (
	"context"
	"strings"
	"testing"
	"time"
)

// A fake CLI that lists Opus as the account's default and applies high to
// Fable, medium to everything else, and nothing to a model without effort.
const listingClaude = `
answer() { echo "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"$1\",\"response\":$2}}"; }
id() { printf '%s' "$1" | sed 's/.*"request_id":"\([^"]*\)".*/\1/'; }
case "$first" in *'"initialize"'*) ;; *) exit 9 ;; esac
answer "$(id "$first")" '{"models":[{"value":"default","resolvedModel":"claude-opus-5-5","displayName":"Default (recommended)","description":"Opus 5.5 · Best","supportsEffort":true,"supportedEffortLevels":["low","medium","high"]},{"value":"opus","resolvedModel":"claude-opus-5-5","displayName":"Opus 5.5","supportsEffort":true,"supportedEffortLevels":["low","medium","high"]},{"value":"fable","resolvedModel":"claude-fable-5-1","displayName":"Fable 5.1","supportsEffort":true,"supportedEffortLevels":["low","medium","high","max"]},{"value":"claude-haiku-4-5","resolvedModel":"claude-haiku-4-5","displayName":"Haiku 4.5"}]}'
model=claude-opus-5-5
while IFS= read -r line; do
  case "$line" in
    *'"user"'*) exit 9 ;;
    *'"set_model"'*) model=$(printf '%s' "$line" | sed 's/.*"model":"\([^"]*\)".*/\1/'); answer "$(id "$line")" '{}' ;;
    *'"get_settings"'*)
      effort='"medium"'; [ "$model" = fable ] && effort='"high"'
      answer "$(id "$line")" "{\"applied\":{\"model\":\"$model\",\"effort\":$effort}}" ;;
  esac
done
`

func TestClaudeCatalogNamesTheAccountsDefaults(t *testing.T) {
	binary, args := fakeClaude(t, listingClaude)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	catalog, err := newRunner(t, binary).Models(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if catalog.DefaultModel != "opus" || catalog.DefaultEffort != "medium" {
		t.Fatalf("defaults = %q/%q, want opus/medium", catalog.DefaultModel, catalog.DefaultEffort)
	}
	var got []string
	for _, option := range catalog.Models {
		got = append(got, option.Id+"="+option.Name+"/"+strings.Join(option.Efforts, ",")+"/"+option.DefaultEffort)
	}
	want := "opus=Opus 5.5/low,medium,high/medium fable=Fable 5.1/low,medium,high,max/high claude-haiku-4-5=Haiku 4.5//"
	if strings.Join(got, " ") != want {
		t.Fatalf("models = %v\nwant %v", strings.Join(got, " "), want)
	}
	flags := strings.Join(readArgs(t, args), " ")
	for _, flag := range []string{"--no-session-persistence", "--strict-mcp-config", "--setting-sources"} {
		if !strings.Contains(flags, flag) {
			t.Fatalf("model reader runs without %s: %s", flag, flags)
		}
	}
}

func TestClaudeCatalogFallsBackToAliasesOnAnOlderCLI(t *testing.T) {
	// An older CLI refuses the control request and only prints its help.
	binary, _ := fakeClaude(t, `
case "$first" in *'"initialize"'*) echo '{"type":"control_response","response":{"subtype":"error","request_id":"models-init","error":"unknown"}}'; exit 0 ;; esac
`)
	// --help never reads stdin, so the script above sees an empty first line.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	catalog, err := newRunner(t, binary).Models(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if catalog.DefaultModel != "" || len(catalog.Models) != 3 || catalog.Models[1].Id != "opus" {
		t.Fatalf("fallback catalog = %+v", catalog)
	}
}

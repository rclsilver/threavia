package externalmcp

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"sync"

	"github.com/rclsilver/threavia/pkg/mcpconfig"
)

// Only private backend credential files contain this type. Never put it in a
// portable declaration, Job snapshot, event, diagnostic or agent configuration.
type clientCredential struct {
	Generation    string `json:"generation"`
	Resource      string `json:"resource"`
	ClientID      string `json:"clientId"`
	Issuer        string `json:"issuer"`
	TokenEndpoint string `json:"tokenEndpoint"`
	Method        string `json:"method"`
	Secret        string `json:"secret"`
}

func (c *clientCredential) matches(v mcpconfig.Server) bool {
	return v.OAuth && v.Transport == "http" && c.Resource == v.URL && c.ClientID == v.OAuthClientID
}

func readGrant(root, id string) (grant, error) {
	var g grant
	if root == "" {
		return g, nil
	}
	raw, err := os.ReadFile(tokenPath(root, id))
	if os.IsNotExist(err) {
		return g, nil
	}
	if err != nil || json.Unmarshal(raw, &g) != nil {
		return grant{}, fmt.Errorf("cannot read private MCP credentials")
	}
	return g, nil
}

func supportsClientMethod(methods []string, method string) bool {
	// RFC 8414: omission means client_secret_basic, not automatic probing.
	return slices.Contains(methods, method) || methods == nil && method == "client_secret_basic"
}

// OAuthClient inspects discovery without credentials; replacement requires the
// exact issuer and endpoint the person reviewed. The secret never leaves this
// function except in a private file and token requests to that pinned endpoint.
func OAuthClient(ctx context.Context, root string, v mcpconfig.Server, action, secret, issuer, endpoint string) (map[string]any, error) {
	if action != "inspect" && action != "replace" && action != "remove" {
		return nil, fmt.Errorf("invalid OAuth client action")
	}
	if action == "replace" && (secret == "" || len(secret) > 8192 || v.OAuthClientID == "") {
		return nil, fmt.Errorf("a registered client ID and a nonempty client secret are required")
	}
	if action != "replace" && secret != "" {
		return nil, fmt.Errorf("client secret is only accepted for replacement")
	}
	lock, _ := refreshLocks.LoadOrStore(tokenPath(root, v.ID), &sync.Mutex{})
	lock.(*sync.Mutex).Lock()
	defer lock.(*sync.Mutex).Unlock()
	g, err := readGrant(root, v.ID)
	if err != nil {
		return nil, err
	}
	if action == "remove" {
		if err := writeGrant(root, v, grant{Generation: random()}); err != nil {
			return nil, fmt.Errorf("cannot remove private MCP client credentials")
		}
		return map[string]any{"configured": false}, nil
	}
	a, _, err := discoverOAuth(ctx, v)
	if err != nil {
		return nil, err
	}
	method := ""
	for _, candidate := range []string{"client_secret_post", "client_secret_basic"} {
		if supportsClientMethod(a.Methods, candidate) {
			method = candidate
			break
		}
	}
	if action == "replace" {
		if issuer != a.Issuer || endpoint != a.Token || method == "" {
			return nil, fmt.Errorf("OAuth discovery changed or no supported client authentication method; inspect the provider again")
		}
		c := &clientCredential{Generation: random(), Resource: v.URL, ClientID: v.OAuthClientID, Issuer: a.Issuer, TokenEndpoint: a.Token, Method: method, Secret: secret}
		if err := writeGrant(root, v, grant{Client: c, Generation: random()}); err != nil {
			return nil, fmt.Errorf("cannot save private MCP client credentials")
		}
		g.Client = c
	}
	return map[string]any{"configured": g.Client != nil, "matches": g.Client == nil || g.Client.matches(v) && g.Client.Issuer == a.Issuer && g.Client.TokenEndpoint == a.Token && supportsClientMethod(a.Methods, g.Client.Method), "issuer": a.Issuer, "tokenEndpoint": a.Token, "authenticationMethod": method}, nil
}

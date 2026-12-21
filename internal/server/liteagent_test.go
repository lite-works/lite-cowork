package server

import (
	"encoding/json"
	"lile/internal/provider"
	"os"
	"testing"
)

func TestLiveCellarDispatch(t *testing.T) {
	if os.Getenv("LITE_REPORTS_LIVE") != "1" {
		t.Skip("opt in to real OpenRouter test")
	}
	a, _, _ := testApp(t)
	key := os.Getenv("OPENROUTER_API_KEY")
	if key == "" || a.provider.Save(provider.Config{Provider: provider.ProviderOpenRouter, Key: key}) != nil {
		t.Fatal("missing live provider")
	}
	answer, err := a.miniappGenerate(t.Context(), `Use a tool to perform the user's request. Only read-only operations are available. {"user":"Could you narrow the product list to just the items blocked by data issues?","tools":[{"name":"filter","usage":"{filter:'all'|'buy'|'transfer'|'wait'|'no-action'|'blocked'} Filter the product list","writes":false},{"name":"summary","usage":"{} Show summary","writes":false}],"observations":[],"writes":0}`, "ai.agent")
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		Type, Name string
		Args       map[string]string
		MaxWrites  int
	}
	if json.Unmarshal([]byte(answer), &result) != nil || result.Type != "tool" || result.Name != "filter" || result.Args["filter"] != "blocked" || result.MaxWrites != 0 {
		t.Fatal("expected a read-only blocked filter dispatch")
	}
	t.Log("dispatch filter blocked, zero writes")
}
func TestPlainDispatchValidation(t *testing.T) {
	for _, bad := range []string{`{}`, `{"type":"reply","message":"  "}`, `{"type":"tool","name":"filter","args":{},"maxWrites":13}`, `{"type":"tool","name":"filter","args":null,"maxWrites":0}`, `{"type":"tool","name":"filter","args":{}}`, `{"type":"tool","name":"filter","args":{},"maxWrites":0,"message":"done"}`, `{"type":"reply","message":"ok"}{}`} {
		if _, err := validatePlainDispatch(bad, "ai.agent"); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
	if _, err := validatePlainDispatch(`{"type":"tool","name":"filter","args":{},"maxWrites":0}`, "ai.reply"); err == nil {
		t.Fatal("reply dispatched tool")
	}
	if _, err := validatePlainDispatch(`{"type":"reply","message":"No blocked rows."}`, "ai.reply"); err != nil {
		t.Fatal(err)
	}
}

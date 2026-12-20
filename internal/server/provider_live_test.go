package server

import (
	"encoding/json"
	"lile/internal/provider"
	"os"
	"strings"
	"testing"
)

func TestReportsLiveProvider(t *testing.T) {
	if os.Getenv("LITE_REPORTS_LIVE") != "1" {
		t.Skip("opt in to the live OpenRouter test")
	}
	key := os.Getenv("OPENROUTER_API_KEY")
	if key == "" {
		t.Fatal("missing live credential")
	}
	a, _, h := testApp(t)
	if err := a.provider.Save(provider.Config{Provider: provider.ProviderOpenRouter, Key: key, Model: provider.DefaultOpenRouterModel}); err != nil {
		t.Fatal("cannot configure provider")
	}
	for _, path := range []string{"/api/check?mode=key", "/api/check"} {
		w := request(t, h, "POST", path, object{})
		t.Log(path, w.Code)
		if w.Code != 200 {
			t.Fatal("provider verification failed")
		}
	}
	w := request(t, h, "POST", "/api/reports/ask", object{"prompt": "What is the total count? Answer with the number only.", "context": "Example.csv\nitem,count\napple,15\npear,27"})
	t.Log("/api/reports/ask", w.Code)
	var response struct{ Answer string }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &response) != nil || strings.TrimSpace(response.Answer) != "42" {
		t.Fatal("live synthetic sum failed")
	}
	verifyPlainConversation(t, a, h)
}

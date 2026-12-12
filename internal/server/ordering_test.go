package server

import (
	"lile/internal/workspace"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestApplyModesAndDowngrade(t *testing.T) {
	add := []workspace.Change{{Path: "summary.md", Kind: "added"}}
	del := []workspace.Change{{Path: "old.md", Kind: "deleted"}}
	for _, tc := range []struct {
		start, current string
		changes        []workspace.Change
		want           bool
	}{
		{"ask", "ask", add, false}, {"auto", "auto", add, true}, {"auto", "auto", del, false}, {"full", "full", del, true},
		{"full", "ask", add, false}, {"ask", "full", add, false}, {"full", "full", nil, false}, {"garbage", "garbage", add, false},
	} {
		if got := autoApply(tc.start, tc.current, tc.changes); got != tc.want {
			t.Errorf("%v = %v", tc, got)
		}
	}
}
func TestOrderingGatewayRefusesBrowserAndMissingCapability(t *testing.T) {
	h := orderingGateway(t.TempDir(), "private-fixture")
	for _, tc := range []struct {
		key, origin string
		want        int
	}{
		{"", "", 403}, {"wrong", "", 403}, {"private-fixture", "https://example.org", 403}, {"private-fixture", "", 401},
	} {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/verify", nil)
		req.Header.Set("Origin", tc.origin)
		req.Header.Set("Authorization", "Bearer "+tc.key)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Errorf("got %d expected %d", w.Code, tc.want)
		}
	}
}

package server

import (
	"encoding/json"
	"fmt"
	"sync"
	"testing"
)

func TestNewsDraftConcurrentIndex(t *testing.T) {
	a, _, _ := testApp(t)
	s := hostStorage{a.db}
	const base = "newsroom:v2"
	const index = base + ":draft-index"
	if err := s.Set("news", index, json.RawMessage(`["manual"]`)); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if i%2 == 0 {
				if err := s.Set("news", index, json.RawMessage(`["manual"]`)); err != nil {
					t.Error(err)
				}
			} else {
				ok, err := s.CreateDraft("news", base, fmt.Sprint(i), json.RawMessage(`{"approval":true}`))
				if err != nil || !ok {
					t.Errorf("create %d: %v", i, err)
				}
			}
		}(i)
	}
	wg.Wait()
	if created, err := s.CreateDraft("news", base, "1", json.RawMessage(`{"approval":null}`)); err != nil || created {
		t.Fatal(created, err)
	}
	raw, _, err := s.Get("news", base+":draft:1")
	if err != nil || string(raw) != `{"approval":true}` {
		t.Fatal(string(raw), err)
	}
	raw, _, err = s.Get("news", index)
	var ids []string
	if err != nil || json.Unmarshal(raw, &ids) != nil || len(ids) != 7 {
		t.Fatal(string(raw), err)
	}
	if _, err = a.db.Exec("UPDATE miniapp_storage SET value='invalid' WHERE key=?", index); err != nil {
		t.Fatal(err)
	}
	if _, err = s.CreateDraft("news", base, "orphan", json.RawMessage("{}")); err == nil {
		t.Fatal("invalid index accepted")
	}
	if _, found, err := s.Get("news", base+":draft:orphan"); err != nil || found {
		t.Fatal("orphan draft", err)
	}
}

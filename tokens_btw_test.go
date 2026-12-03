package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestTokensSkipForkCopies: a btw thread's transcript opens with copies of its parent's entries; only what the
// thread itself spent (entries from its start on) counts, and the parent's own file still counts in full.
func TestTokensSkipForkCopies(t *testing.T) {
	dir := t.TempDir()
	proj := filepath.Join(dir, "projects", "-proj")
	os.MkdirAll(proj, 0o755)
	now := time.Date(2026, 10, 7, 20, 30, 0, 0, time.UTC)
	created := now.Add(-time.Hour)
	parent, fork := "aaaaaaaa-0000-4000-8000-00000000000a", "bbbbbbbb-0000-4000-8000-00000000000b"
	copied := usageLine(now.Add(-2*time.Hour), "msg_p", 100, 10, 0, 1000)
	os.WriteFile(filepath.Join(proj, parent+".jsonl"), []byte(copied), 0o600)
	os.WriteFile(filepath.Join(proj, fork+".jsonl"), []byte(copied+usageLine(created.Add(time.Minute), "msg_t", 7, 3, 0, 500)), 0o600)

	tk := newTokScan(filepath.Join(dir, "projects"), filepath.Join(dir, "tokens.json"))
	tk.forkStart = func(sid string) int64 {
		if sid == fork {
			return created.UnixMilli()
		}
		return 0
	}
	tk.scan(now)
	total := int64(0)
	for _, h := range tk.view(now, nil).Hours {
		total += h[1] + h[2] + h[3] + h[4]
	}
	if want := int64(100 + 10 + 1000 + 7 + 3 + 500); total != want {
		t.Fatalf("%d tokens, want %d: the parent's message once, the thread's own once", total, want)
	}
}

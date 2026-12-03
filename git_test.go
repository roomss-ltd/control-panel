package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestGitInfo(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "app")
	os.MkdirAll(filepath.Join(repo, ".git", "worktrees", "feat-x"), 0o755)
	os.WriteFile(filepath.Join(repo, ".git", "HEAD"), []byte("ref: refs/heads/main\n"), 0o644)
	wt := filepath.Join(repo, ".worktrees", "feat-x")
	os.MkdirAll(filepath.Join(wt, "sub"), 0o755)
	os.WriteFile(filepath.Join(wt, ".git"), []byte("gitdir: "+filepath.Join(repo, ".git", "worktrees", "feat-x")+"\n"), 0o644)
	os.WriteFile(filepath.Join(repo, ".git", "worktrees", "feat-x", "HEAD"), []byte("ref: refs/heads/feat/x\n"), 0o644)

	if g := gitInfo(filepath.Join(wt, "sub")); g != (GitInfo{Branch: "feat/x", Root: wt, Repo: "app", Worktree: true}) {
		t.Fatalf("worktree = %+v", g)
	}
	if g := gitInfo(repo); g != (GitInfo{Branch: "main", Root: repo, Repo: "app"}) {
		t.Fatalf("main checkout = %+v", g)
	}
	os.WriteFile(filepath.Join(repo, ".git", "HEAD"), []byte("0123456789abcdef0123456789abcdef01234567\n"), 0o644)
	if g := gitInfo(repo); g.Branch != "0123456" || !g.Detached {
		t.Fatalf("detached = %+v", g)
	}
	if g := gitInfo(root); g != (GitInfo{}) {
		t.Fatalf("no repo = %+v", g)
	}
}

func TestGitInfoPlantedFIFONeverHangs(t *testing.T) {
	shared := t.TempDir() // a folder another user can write, above the pane's cwd
	if err := syscall.Mkfifo(filepath.Join(shared, ".git"), 0o600); err != nil {
		t.Skip("no mkfifo:", err)
	}
	sub := filepath.Join(shared, "x")
	os.Mkdir(sub, 0o755)
	done := make(chan GitInfo, 1)
	go func() { done <- gitInfo(sub) }()
	select {
	case g := <-done:
		if g != (GitInfo{}) {
			t.Errorf("fifo .git = %+v", g)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("gitInfo hung on a fifo .git")
	}
}

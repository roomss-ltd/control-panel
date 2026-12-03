package main

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// This file answers "which repository and branch is this directory in?" by reading .git directly, which is
// cheap enough to do for every pane on every sampler tick.

// GitInfo is the checkout a directory belongs to, read straight from .git (no git process).
type GitInfo struct {
	Branch   string `json:"branch,omitempty"`
	Root     string `json:"root,omitempty"` // the checkout's top directory (the worktree itself for worktrees)
	Repo     string `json:"repo,omitempty"` // the main repository's directory name
	Worktree bool   `json:"worktree,omitempty"`
	Detached bool   `json:"detached,omitempty"`
}

// gitInfo walks up from dir to the nearest .git: a directory for a normal checkout, or a
// "gitdir: <repo>/.git/worktrees/<name>" file for a worktree. HEAD names the branch.
func gitInfo(dir string) GitInfo {
	for d, i := filepath.Clean(dir), 0; d != "" && i < 40; d, i = filepath.Dir(d), i+1 {
		dot := filepath.Join(d, ".git")
		fi, err := os.Stat(dot)
		if err == nil {
			g := GitInfo{Root: d, Repo: filepath.Base(d)}
			gitdir := dot
			if !fi.IsDir() {
				b, _ := readSmall(dot)
				p, ok := strings.CutPrefix(strings.TrimSpace(string(b)), "gitdir: ")
				if !ok {
					return GitInfo{}
				}
				if !filepath.IsAbs(p) {
					p = filepath.Join(d, p)
				}
				gitdir, g.Worktree = p, true
				if main := filepath.Dir(filepath.Dir(p)); filepath.Base(main) == ".git" { // <repo>/.git/worktrees/<name>
					g.Repo = filepath.Base(filepath.Dir(main))
				}
			}
			head, _ := readSmall(filepath.Join(gitdir, "HEAD"))
			h := strings.TrimSpace(string(head))
			if ref, ok := strings.CutPrefix(h, "ref: refs/heads/"); ok {
				g.Branch = trunc(ref, 120)
			} else if len(h) >= 7 {
				g.Branch, g.Detached = h[:7], true
			}
			return g
		}
		if d == "/" {
			break
		}
	}
	return GitInfo{}
}

// readSmall reads up to 64 KiB of a small regular file in a folder another local user may write (a pane's cwd or
// any folder above it, such as /tmp): the open never blocks and anything but a regular file is refused, so a planted
// FIFO cannot hang the caller and /dev/zero or a huge sparse file cannot exhaust memory.
func readSmall(p string) ([]byte, error) {
	f, err := os.OpenFile(p, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() {
		return nil, errors.New("not a file")
	}
	return io.ReadAll(io.LimitReader(f, 64<<10))
}

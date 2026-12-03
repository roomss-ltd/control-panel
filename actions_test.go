package main

import (
	"os"
	"os/exec"
	"reflect"
	"testing"
	"time"
)

func TestKillGuard(t *testing.T) {
	me := os.Getuid()
	cases := []struct {
		name    string
		pid     int
		comm    string
		uid     int
		cmdline string
		ok      bool
	}{
		{"ordinary process", 5000, "python", me, "python x.py", true},
		{"init", 1, "init", me, "/sbin/init", false},
		{"foreign user", 5000, "sshd", 0, "sshd", false},
		{"panel itself", os.Getpid(), "control-panel", me, "control-panel", false},
		{"tunnel", 5000, "cloudflared", me, "cloudflared tunnel run", false},
		{"zellij", 5000, "zellij", me, "zellij --server x", false},
		{"cube daemon", 5000, "node", me, "/usr/local/bin/node /workspace/.cube/cubed/0123456789ab/index.js", false},
	}
	for _, c := range cases {
		err := killGuard(c.pid, procStat{PID: c.pid, Comm: c.comm}, c.uid, c.cmdline)
		if (err == nil) != c.ok {
			t.Errorf("%s: err=%v, want ok=%v", c.name, err, c.ok)
		}
	}
}

func startReaped(t *testing.T, name string, args ...string) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(name, args...)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go cmd.Wait() // reap so the pid doesn't linger as a zombie
	t.Cleanup(func() { cmd.Process.Kill() })
	return cmd
}

// procAlive reports whether pid is a live process (not a zombie or already dead).
func procAlive(pid int) bool {
	st, ok := procStartOf(pid)
	return ok && st.State != "Z" && st.State != "X"
}

func waitGone(t *testing.T, pid int) {
	t.Helper()
	for i := 0; i < 40; i++ {
		if !procAlive(pid) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("pid %d still alive", pid)
}

func TestKillTerminatesProcess(t *testing.T) {
	cmd := startReaped(t, "sleep", "300")
	a := &actor{}
	if err := a.kill(cmd.Process.Pid); err != nil {
		t.Fatal(err)
	}
	waitGone(t, cmd.Process.Pid)
	if err := a.kill(cmd.Process.Pid); err == nil {
		t.Fatal("killing a gone pid should error")
	}
	if err := a.kill(os.Getpid()); err == nil {
		t.Fatal("panel killed itself")
	}
}

func TestCleanEnvStripsAgentAndZellijVars(t *testing.T) {
	got := cleanEnv([]string{"HOME=/h", "ZELLIJ=0", "ZELLIJ_SESSION_NAME=box", "CLAUDECODE=1", "CLAUDE_CODE_SESSION_ID=x", "AI_AGENT=1", "PATH=/bin", "TERM=xterm"})
	if want := []string{"HOME=/h", "PATH=/bin", "TERM=xterm"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("cleanEnv = %v", got)
	}
}

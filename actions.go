package main

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// actor performs the allowlisted actions. Nothing here takes a free-form command:
// every argument is validated and passed as argv, never through a shell.
type actor struct{}

// itoa formats n in decimal.
func itoa(n int) string { return strconv.Itoa(n) }

// procAlive reports whether pid is a live process (not a zombie or already dead).
func procAlive(pid int) bool {
	st, ok := procStartOf(pid)
	return ok && st.State != "Z" && st.State != "X"
}

// tgid returns the thread-group id (the process id) that pid belongs to, or -1 if it can't be read.
func tgid(pid int) int {
	b, _ := os.ReadFile("/proc/" + itoa(pid) + "/status")
	for _, line := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(line, "Tgid:"); ok {
			n, _ := strconv.Atoi(strings.TrimSpace(v))
			return n
		}
	}
	return -1
}

// procUID returns the owning user id of pid, or -1 if it doesn't exist.
func procUID(pid int) int {
	fi, err := os.Stat("/proc/" + itoa(pid))
	if err != nil {
		return -1
	}
	return int(fi.Sys().(*syscall.Stat_t).Uid)
}

// procCmdline returns pid's command line with the NUL separators turned into spaces.
func procCmdline(pid int) string {
	b, _ := os.ReadFile("/proc/" + itoa(pid) + "/cmdline")
	return strings.TrimSpace(strings.ReplaceAll(string(b), "\x00", " "))
}

// killGuard refuses processes the panel must never kill.
func killGuard(pid int, st procStat, uid int, cmdline string) error {
	switch {
	case pid <= 1:
		return errors.New("refusing to kill PID 1")
	case uid != os.Getuid():
		return errors.New("process belongs to another user")
	case pid == os.Getpid():
		return errors.New("that's the control panel itself")
	case st.Comm == "cloudflared":
		return errors.New("that's the Cloudflare tunnel — the panel would go offline")
	case st.Comm == "zellij":
		return errors.New("that's zellij — kill the agent inside the pane instead")
	case strings.Contains(cmdline, "/workspace/.cube/") || strings.Contains(cmdline, "/opt/cube/"):
		return errors.New("that's part of Cube (your terminal/daemon)")
	}
	return nil
}

// kill sends SIGTERM, then SIGKILL after 5 s if the same process (same start time) is still there.
func (a *actor) kill(pid int) error {
	st, ok := procStartOf(pid)
	if !ok || st.State == "Z" {
		return fmt.Errorf("no process %d", pid)
	}
	// /proc/<tid> resolves for threads too, and kill(2) on a TID signals the whole process
	if tgid(pid) != pid {
		return fmt.Errorf("%d is a thread, not a process", pid)
	}
	if err := killGuard(pid, st, procUID(pid), procCmdline(pid)); err != nil {
		return err
	}
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil {
		return err
	}
	go func() {
		time.Sleep(5 * time.Second)
		if now, ok := procStartOf(pid); ok && now.Start == st.Start && now.State != "Z" {
			syscall.Kill(pid, syscall.SIGKILL)
		}
	}()
	return nil
}

// cleanEnv drops zellij and Claude session variables. The panel may have been started from inside an
// agent's pane; a zellij server, runner or `claude` it spawns must not think it's nested in that one.
func cleanEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		k, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(k, "ZELLIJ") || strings.HasPrefix(k, "CLAUDE") || k == "AI_AGENT" {
			continue
		}
		out = append(out, kv)
	}
	return out
}

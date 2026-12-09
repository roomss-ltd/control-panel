// Tests for headlessCmd: telling a one-shot agent run (claude -p, codex exec, omp -p) or an omp helper process from an
// interactive agent.

package main

import (
	"strings"
	"testing"
)

func TestHeadlessAgent(t *testing.T) {
	for cmd, want := range map[string]bool{
		"claude":                           false,
		"claude --resume abc":              false,
		"claude -p --model haiku --tools ": true,
		"/usr/bin/codex exec do the thing": true,
		"codex":                            false,
		"omp":                              false,
		"omp -p --model haiku hello":       true,
		"/home/x/.local/bin/omp __omp_worker_js_eval_process": true, // omp's own helper: same name, newer, no conversation
		"/home/x/.local/bin/omp __omp_worker_daemon":          true,
		"node /usr/lib/claude --print hello":                  true,
		"/home/x/.local/bin/claude --dangerously-skip-permissions --append-system-prompt " + strings.Repeat("You are running inside Cube. ", 40) + "-p --model haiku": true,
	} {
		if got := headlessCmd(cmd); got != want {
			t.Errorf("headlessAgent(%q) = %v, want %v", cmd, got, want)
		}
	}
}

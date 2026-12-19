package main

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func usageLine(ts time.Time, id string, in, out, cw, cr int) string {
	return fmt.Sprintf(`{"type":"assistant","timestamp":%q,"message":{"id":%q,"content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":%d,"output_tokens":%d,"cache_creation_input_tokens":%d,"cache_read_input_tokens":%d}}}`+"\n",
		ts.UTC().Format(time.RFC3339Nano), id, in, out, cw, cr)
}

func TestTokensCountEachMessageOnceAndPickUpWhereTheyLeftOff(t *testing.T) {
	dir := t.TempDir()
	proj := filepath.Join(dir, "projects", homeSlug+"-repos-example-repo")
	os.MkdirAll(filepath.Join(proj, "sid-a", "subagents"), 0o755)
	now := time.Date(2026, 10, 7, 20, 30, 0, 0, time.UTC)
	main := filepath.Join(proj, "sid-a.jsonl")
	os.WriteFile(main, []byte(
		`{"type":"user","message":{"content":"go"}}`+"\n"+
			usageLine(now.Add(-2*time.Hour), "msg_1", 10, 5, 100, 1000)+ // one message, written as two entries:
			usageLine(now.Add(-2*time.Hour), "msg_1", 10, 7, 100, 1000)+ // the last usage stands
			usageLine(now.Add(-30*time.Hour), "msg_0", 1, 1, 0, 0)+ // older than a day: in the graph, not "by agent"
			usageLine(now, "msg_2", 2, 2, 0, 0)[:40], // still being written
	), 0o600)
	os.WriteFile(filepath.Join(proj, "sid-a", "subagents", "agent-x.jsonl"), []byte(usageLine(now.Add(-time.Hour), "msg_s", 3, 3, 0, 0)), 0o600)

	state := filepath.Join(dir, "tokens.json")
	tk := newTokScan(filepath.Join(dir, "projects"), state)
	tk.scan(now)
	v := tk.view(now, func(proj, sid string) string { return proj + "/" + sid })
	sum := tokUse{}
	for _, h := range v.Hours {
		sum = sum.add(tokUse{In: h[1], Out: h[2], CW: h[3], CR: h[4]}, 1)
	}
	if want := (tokUse{In: 14, Out: 11, CW: 100, CR: 1000}); sum != want {
		t.Fatalf("hours add up to %+v, want %+v (msg_1 once, with its last usage; the half line not yet)", sum, want)
	}
	if len(v.Agents) != 1 || v.Agents[0].Label != "example-repo/sid-a" || v.Agents[0].Tokens != 10+7+100+1000+3+3 {
		t.Fatalf("agents = %+v (the subagent counts for its session; the 30 h old message doesn't)", v.Agents)
	}

	// the line finishes and another message comes; a restart reads on from where the scan stopped
	f, _ := os.OpenFile(main, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(usageLine(now, "msg_2", 2, 2, 0, 0)[40:] + usageLine(now, "msg_3", 1, 0, 0, 0))
	f.Close()
	tk2 := newTokScan(filepath.Join(dir, "projects"), state)
	tk2.scan(now.Add(time.Minute))
	total := int64(0)
	for _, h := range tk2.view(now.Add(time.Minute), nil).Hours {
		total += h[1] + h[2] + h[3] + h[4]
	}
	if want := int64(14 + 11 + 100 + 1000 + 4 + 1); total != want {
		t.Fatalf("after a restart: %d tokens, want %d (nothing counted twice)", total, want)
	}
}

// The counter takes every harness's tokens from its own record: Claude's transcripts, Codex's rollouts (a count it
// repeats counted once), agy's step logs, omp's session files (a subagent's for its session) and Devin's database (a
// reply it saved twice counted once). A restart counts nothing again.
func TestTokensCountEveryHarness(t *testing.T) {
	home := t.TempDir()
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	at := func(d time.Duration) string { return now.Add(-d).Format(time.RFC3339Nano) }
	write := func(rel, body string) {
		p := filepath.Join(home, rel)
		os.MkdirAll(filepath.Dir(p), 0o700)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(".claude/projects/"+homeSlug+"-repos-app/sid-c.jsonl", usageLine(now.Add(-time.Hour), "msg_1", 1, 2, 3, 4))
	cx := "0199c0de-0000-7000-8000-00000000000c"
	count := func(d time.Duration, total, in, cached, out int) string {
		return fmt.Sprintf(`{"timestamp":%q,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":%d},"last_token_usage":{"input_tokens":%d,"cached_input_tokens":%d,"output_tokens":%d}}}}`+"\n", at(d), total, in, cached, out)
	}
	write(".codex/sessions/2026/12/12/rollout-2026-12-12T10-00-00-"+cx+".jsonl",
		`{"timestamp":"`+at(2*time.Hour)+`","type":"session_meta","payload":{"id":"`+cx+`"}}`+"\n"+
			count(2*time.Hour, 1100, 1000, 900, 100)+count(2*time.Hour, 1100, 1000, 900, 100)+ // the same count, repeated
			count(time.Hour, 2300, 1150, 1000, 50))
	agy := "0199c0de-0000-7000-8000-00000000000a"
	write(".gemini/antigravity-cli/brain/"+agy+"/.system_generated/logs/transcript_full.jsonl",
		`{"step_index":0,"type":"USER_INPUT","created_at":"`+at(time.Hour)+`","content":"go"}`+"\n"+
			`{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"`+at(time.Hour)+`","model":"gemini-4-neon","input_tokens":20,"cache_read_tokens":200,"output_tokens":5}`+"\n")
	omp := "0199c0de-0000-7000-8000-00000000000f"
	reply := func(in, out, cr, cw int) string {
		return fmt.Sprintf(`{"type":"message","timestamp":%q,"message":{"role":"assistant","usage":{"input":%d,"output":%d,"cacheRead":%d,"cacheWrite":%d}}}`+"\n", at(time.Hour), in, out, cr, cw)
	}
	write(".omp/agent/sessions/-repos-app/2026-12-12T10-00-00-000Z_"+omp+".jsonl", reply(4, 15, 25, 12))
	write(".omp/agent/sessions/-repos-app/2026-12-12T10-00-00-000Z_"+omp+"/Helper.jsonl", reply(1, 1, 0, 0))
	for _, f := range []string{"sessions.db", "sessions.db-wal"} {
		b, _ := os.ReadFile(filepath.Join("testdata", "devin", f))
		write(".local/share/devin/cli/"+f, string(b))
	}

	state := filepath.Join(home, "tokens.json")
	tk := newTokScan(filepath.Join(home, ".claude/projects"), state)
	tk.scan(now)
	v := tk.view(now, func(proj, sid string) string { return proj + "/" + sid })
	got := map[string]int64{}
	for _, a := range v.Agents {
		got[a.Label] = a.Tokens
	}
	want := map[string]int64{"app/sid-c": 10, "Codex/" + cx: 2300, "agy/" + agy: 225, "omp/" + omp: 58,
		"Devin/brisk-otter": 100 + 20 + 11900 + 50 + 5 + 14950}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("by agent:\n got %v\nwant %v", got, want)
	}
	sum := func(v TokView) (n int64) {
		for _, h := range v.Hours {
			n += h[1] + h[2] + h[3] + h[4]
		}
		return n
	}
	all := int64(10 + 2300 + 225 + 58 + 27025)
	if n := sum(v); n != all {
		t.Fatalf("the hours add up to %d, want %d", n, all)
	}
	tk2 := newTokScan(filepath.Join(home, ".claude/projects"), state)
	tk2.scan(now.Add(time.Minute))
	if n := sum(tk2.view(now.Add(time.Minute), nil)); n != all {
		t.Fatalf("after a restart: %d, want %d (nothing counted twice)", n, all)
	}
}

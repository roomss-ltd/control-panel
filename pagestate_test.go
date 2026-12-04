package main

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// What the owner set on a page is kept beside it, written in one step, and comes back at the start of the page beside
// a chat, after its doctype and before its own scripts, as JSON a value cannot break out of.
func TestPageStateIsKeptBesideThePageAndSeedsItAtItsStart(t *testing.T) {
	f := newFsEnv(t)
	page := filepath.Join(f.home, "out", "gaps.html")
	writeFile(t, page, "<!DOCTYPE html>\n<html><head><script>window.first = 1</script></head><body><select id=w><option>Done</select></body></html>")
	put := func(body string) (int, map[string]any) {
		var v map[string]any
		return f.call(t, "PUT", "/api/fs/pagestate?path="+q(page), body, &v), v
	}
	if c, v := put(`{"form":{"#w":"Done","#c":true},"local":{"gaps":"{\"g3\":\"In progress\"}","x":"</script><script>alert(1)</script>"}}`); c != 200 || v["entries"].(float64) != 4 {
		t.Fatalf("save: %d %v", c, v)
	}
	b, err := os.ReadFile(page + ".state.json")
	var kept struct {
		Page string
		pageState
	}
	if err != nil || json.Unmarshal(b, &kept) != nil || kept.Page != page || string(kept.Form["#w"]) != `"Done"` || len(kept.Local) != 2 {
		t.Fatalf("kept %s (%v)", b, err)
	}
	if ents, _ := os.ReadDir(filepath.Dir(page)); len(ents) != 2 {
		t.Fatalf("beside the page: %v (a temp file left?)", ents)
	}
	r := f.do(t, "GET", "/api/fs/raw?review=1&path="+q(page), "", f.authed(f.tok))
	got, _ := io.ReadAll(r.Body)
	head, rest, ok := strings.Cut(string(got), "</script><script>")
	if !ok || !strings.HasPrefix(head, "<!DOCTYPE html><script type=\"application/json\">{") || !strings.Contains(rest, "<script>window.first = 1</script>") {
		t.Fatalf("served:\n%.400s", got)
	}
	if strings.Index(rest, "window.__cpState") > strings.Index(rest, "window.first") {
		t.Fatal("the shim must run before the page's own scripts")
	}
	if strings.Contains(head, "</script><script>alert") || !strings.Contains(head, `\u003c/script\u003e`) {
		t.Fatalf("a value broke out of the seed: %s", head)
	}
	var seed pageState
	if json.Unmarshal([]byte(strings.TrimPrefix(head, `<!DOCTYPE html><script type="application/json">`)), &seed) != nil || len(seed.Form) != 2 {
		t.Fatalf("seed %s", head)
	}
	// Reset page state: an empty state removes the file, and the page starts from nothing again
	if c, _ := put(`{}`); c != 200 {
		t.Fatalf("reset: %d", c)
	}
	if _, err := os.Stat(page + ".state.json"); !os.IsNotExist(err) {
		t.Fatalf("reset left the file: %v", err)
	}
	if c, _ := put(`{}`); c != 200 {
		t.Fatalf("a reset with nothing kept: %d", c)
	}
	r = f.do(t, "GET", "/api/fs/raw?review=1&path="+q(page), "", f.authed(f.tok))
	if got, _ = io.ReadAll(r.Body); !strings.HasPrefix(string(got), `<!DOCTYPE html><script type="application/json">{}</script>`) {
		t.Fatalf("after reset:\n%.200s", got)
	}
	// a page without a doctype: at its very start; a broken state file seeds nothing
	writeFile(t, filepath.Join(f.home, "bare.html"), "<p>hi</p>")
	writeFile(t, filepath.Join(f.home, "bare.html.state.json"), `{"form":`)
	r = f.do(t, "GET", "/api/fs/raw?review=1&path="+q(filepath.Join(f.home, "bare.html")), "", f.authed(f.tok))
	if got, _ = io.ReadAll(r.Body); !strings.HasPrefix(string(got), `<script type="application/json">{}</script><script>`) {
		t.Fatalf("bare page:\n%.200s", got)
	}
}

func TestPageStateCaps(t *testing.T) {
	f := newFsEnv(t)
	page := filepath.Join(f.home, "p.html")
	writeFile(t, page, "<p>")
	many := map[string]string{}
	for i := range pageStateKeys + 1 {
		many[strings.Repeat("k", 3)+string(rune('a'+i%26))+strings.Repeat("x", i/26)] = "v"
	}
	tooMany, _ := json.Marshal(map[string]any{"local": many})
	for name, c := range map[string]struct {
		body string
		code int
	}{
		"501 entries":         {string(tooMany), 400},
		"a 301-character key": {`{"form":{"` + strings.Repeat("k", 301) + `":"v"}}`, 400},
		"a 300-character key": {`{"form":{"` + strings.Repeat("é", 300) + `":"v"}}`, 200},
		"a value over 20 KB":  {`{"form":{"#t":"` + strings.Repeat("v", 20<<10) + `"}}`, 400},
		"a storage number":    {`{"local":{"n":1}}`, 400},
		"a form flag":         {`{"form":{"#c":false,"#m":["a","b"]}}`, 200},
		"over 512 KB in all":  {`{"local":{` + strings.Repeat(`"a":"`+strings.Repeat("v", 19<<10)+`",`, 28) + `"z":""}}`, 413},
		"not a state":         {`[1]`, 400},
	} {
		if got := f.call(t, "PUT", "/api/fs/pagestate?path="+q(page), c.body, nil); got != c.code {
			t.Errorf("%s: %d, want %d", name, got, c.code)
		}
	}
}

// The state goes beside an HTML page inside the Files roots, under the page's name: never elsewhere, never through a
// link planted at that name.
func TestPageStateStaysBesideAPageInsideTheRoots(t *testing.T) {
	f := newFsEnv(t)
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "p.html"), "<p>")
	writeFile(t, filepath.Join(f.home, "notes.txt"), "x")
	writeFile(t, filepath.Join(f.home, "p.html"), "<p>")
	os.Mkdir(filepath.Join(f.home, "d.html"), 0o755)
	body := `{"form":{"#a":"x"}}`
	for page, code := range map[string]int{
		filepath.Join(outside, "p.html"):                       403,
		f.home + "/../" + filepath.Base(f.home) + "/../x.html": 403,
		filepath.Join(f.home, "missing.html"):                  404,
		filepath.Join(f.home, "notes.txt"):                     400,
		filepath.Join(f.home, "d.html"):                        400,
	} {
		if got := f.call(t, "PUT", "/api/fs/pagestate?path="+q(page), body, nil); got != code {
			t.Errorf("%s: %d, want %d", page, got, code)
		}
	}
	if _, err := os.Stat(filepath.Join(outside, "p.html.state.json")); err == nil {
		t.Fatal("wrote outside the roots")
	}
	victim := filepath.Join(f.home, "victim")
	writeFile(t, victim, "keep")
	os.Symlink(victim, filepath.Join(f.home, "p.html.state.json"))
	if got := f.call(t, "PUT", "/api/fs/pagestate?path="+q(filepath.Join(f.home, "p.html")), body, nil); got != 200 {
		t.Fatalf("save: %d", got)
	}
	if b, _ := os.ReadFile(victim); string(b) != "keep" {
		t.Fatalf("wrote through a link: %q", b)
	}
	if fi, _ := os.Lstat(filepath.Join(f.home, "p.html.state.json")); fi == nil || !fi.Mode().IsRegular() {
		t.Fatal("the link was not replaced by the state")
	}
}

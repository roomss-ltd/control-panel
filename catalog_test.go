package main

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// cpcUseTestdata points the catalog at testdata/cpc (made-up specs, two of them malformed) for one test.
func cpcUseTestdata(t *testing.T) {
	t.Helper()
	fsys, dir := cpcFS, cpcDir
	cpcFS, cpcDir = os.DirFS("testdata/cpc"), "."
	t.Cleanup(func() { cpcFS, cpcDir = fsys, dir })
}

func TestCpcSpecsJS(t *testing.T) {
	cpcUseTestdata(t)
	e := newTestServer(t)
	r := e.do(t, "GET", "/cpc-specs.js", "", map[string]string{"Cf-Access-Jwt-Assertion": e.jwt}) // no session
	body, _ := io.ReadAll(r.Body)
	if r.StatusCode != 200 || !strings.HasPrefix(r.Header.Get("Content-Type"), "text/javascript") || r.Header.Get("Cache-Control") != "no-cache" {
		t.Fatalf("status %d, headers %v", r.StatusCode, r.Header)
	}
	js := string(body)
	if !strings.HasPrefix(js, "window.CPC_SPECS = [") || !strings.HasSuffix(js, "];\n") {
		t.Fatalf("not the specs script: %.120q", js)
	}
	var specs []struct {
		Name    string   `json:"name"`
		Aliases []string `json:"aliases"`
		Wide    bool     `json:"wide"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSuffix(strings.TrimPrefix(js, "window.CPC_SPECS = "), ";\n")), &specs); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, s := range specs {
		names = append(names, s.Name)
	}
	if strings.Join(names, ",") != "demo,jarvisonly,note,pick" { // sorted; broken.json (bad JSON) and misnamed.json skipped
		t.Fatalf("names = %v", names)
	}
	if !specs[2].Wide || len(specs[3].Aliases) != 1 {
		t.Fatalf("fields the page needs went missing: %+v", specs)
	}
	etag := r.Header.Get("ETag")
	if etag == "" {
		t.Fatal("no ETag")
	}
	if r := e.do(t, "GET", "/cpc-specs.js", "", map[string]string{"Cf-Access-Jwt-Assertion": e.jwt, "If-None-Match": etag}); r.StatusCode != 304 {
		t.Fatalf("revalidation = %d, want 304", r.StatusCode)
	}
	if r := e.do(t, "GET", "/cpc-specs.js", "", nil); r.StatusCode == 200 { // still behind the Access check
		t.Fatal("served without Access")
	}
	// the real tree: the embedded web/components, whatever is in it, serves as valid JSON
	cpcFS, cpcDir = webFS, "web/components"
	if js := string(cpcSpecsJS(cpcLoad(cpcFS, cpcDir))); !json.Valid([]byte(strings.TrimSuffix(strings.TrimPrefix(js, "window.CPC_SPECS = "), ";\n"))) {
		t.Fatalf("embedded specs: %.200q", js)
	}
}

func TestCpcSkill(t *testing.T) {
	skill := cpcRenderSkill(cpcLoad(os.DirFS("testdata/cpc"), "."))
	if !strings.HasPrefix(skill, "---\nname: cp-components\ndescription: The owner reads this chat in the control panel") || !strings.Contains(skill, "\n---\n# Components in the control panel chat\n") {
		t.Fatalf("frontmatter: %.200q", skill)
	}
	// the description is all a session sees until the skill loads: pointing at code must be its first trigger, charts stay
	// off an MCP chart tool the panel can't show, and it must stay one plain YAML line (no ": " or " #") within the
	// 1,024 characters a skill description may have
	desc := strings.SplitN(strings.SplitN(skill, "\ndescription: ", 2)[1], "\n", 2)[0]
	if !strings.Contains(desc, "where something is in the repository's code") || !strings.Contains(desc, "cp:code") ||
		strings.Index(desc, "cp:code") > strings.Index(desc, "charts") || !strings.Contains(desc, "never an MCP chart tool") ||
		strings.Contains(desc, ": ") || strings.Contains(desc, " #") || len(desc) > 1024 {
		t.Fatalf("description: %q", desc)
	}
	if strings.Contains(skill, "ˋ") || !strings.Contains(skill, "Open with ```cp:<name> at the start of a line") {
		t.Fatal("the preamble's backticks were not put back")
	}
	for _, want := range []string{
		"\n### Demo: cp:demo\nA made-up list of named values, for the registry's own tests.\n",
		"\nUse when:\n- testing the registry\n- trying the protocol\n",
		"\nAvoid:\n- anything real\n",
		// Fields: top level in the spec's order, one level into an array of objects ($ref) and an object; the limits
		"\nFields:\n- title (string, required, up to 80 characters) — shown above the list\n- items (array of objects, required, 1-20 items)\n  - items[].label (string, required, up to 40 characters) — what the row is called\n  - items[].value (number or string)\n  - items[].state (one of ok, warn, bad)\n- options (object)\n  - options.compact (boolean)\n",
		"\nExample:\n```cp:demo\n{\n  \"title\": \"Queue\",\n",
		// a oneOf names each form by its const
		"\nWhen kind is \"a\":\n- kind (\"a\", required)\n- props (object, required)\n  - props.title (string, required)\n",
		"\nWhen kind is \"b\":\n",
		"  - props.rows (array of numbers, required, at least 1 item)\n",
		// an html body: its attributes, and an example whose body holds ``` (even indented) gets a longer fence
		"\n### Note: cp:note\n",
		"- the body is raw HTML\n- attributes on the opening line:\n  - title (string, up to 120 characters)\n  - height (integer) — fixed height in px\n",
		"\n````cp:note title=\"Hello world\" height=300\n<h1>Hello</h1>\n  ```\nnot a fence end\n````\n",
	} {
		if !strings.Contains(skill, want) {
			t.Errorf("skill lacks %q", want)
		}
	}
	if strings.Contains(skill, "cp:jarvisonly") || strings.Contains(skill, "cp:broken") || strings.Contains(skill, "cp:other") {
		t.Error("a spec not offered to the Claude chat, or a malformed one, got a section")
	}
	if t.Failed() {
		t.Log(skill)
	}
}

func TestCpcSkillInstall(t *testing.T) {
	root := t.TempDir()
	state, home := filepath.Join(root, "state"), filepath.Join(root, "home")
	ours := filepath.Join(state, "skills", "cp-components")
	skillFile := filepath.Join(ours, "SKILL.md")
	link := filepath.Join(home, ".claude", "skills", "cp-components")
	shared := filepath.Join(home, ".agents", "skills", "cp-components") // where omp reads user skills
	install := func(skill string, insecure bool) (string, error) {
		t.Helper()
		return cpcInstall(state, home, skill, insecure)
	}
	read := func() string { t.Helper(); b, _ := os.ReadFile(skillFile); return string(b) }
	points := func() string { t.Helper(); to, _ := os.Readlink(link); return to }

	// a test panel writes the file in its own state folder and never touches ~/.claude
	if l, err := install("one", true); err != nil || l != "" || read() != "one" {
		t.Fatalf("insecure: %q %v %q", l, err, read())
	}
	for _, d := range []string{".claude", ".agents"} {
		if _, err := os.Lstat(filepath.Join(home, d)); !os.IsNotExist(err) {
			t.Fatalf("insecure made %s: %v", filepath.Join(home, d), err)
		}
	}
	// a real one links it
	if l, err := install("one", false); err != nil || l == "" || points() != ours {
		t.Fatalf("create: %q %v -> %q", l, err, points())
	}
	if to, _ := os.Readlink(shared); to != ours {
		t.Fatalf("not linked for omp: %s -> %q", shared, to)
	}
	// idempotent: the same text is not rewritten and a correct link stays
	old := time.Now().Add(-time.Hour)
	os.Chtimes(skillFile, old, old)
	if l, err := install("one", false); err != nil || l != "" {
		t.Fatalf("again: %q %v", l, err)
	}
	if fi, _ := os.Stat(skillFile); !fi.ModTime().Equal(old) {
		t.Fatal("SKILL.md rewritten with nothing changed")
	}
	// a change is written, the link kept
	if l, err := install("two", false); err != nil || l != "" || read() != "two" || points() != ours {
		t.Fatalf("update: %q %v %q -> %q", l, err, read(), points())
	}
	// a dangling link is replaced
	os.Remove(link)
	os.Symlink(filepath.Join(root, "gone", "skills", "cp-components"), link)
	if l, err := install("two", false); err != nil || l == "" || points() != ours {
		t.Fatalf("dangling: %q %v -> %q", l, err, points())
	}
	// a link to another panel's cp-components folder is replaced
	other := filepath.Join(root, "other-panel", "skills", "cp-components")
	os.MkdirAll(other, 0o755)
	os.Remove(link)
	os.Symlink(other, link)
	if l, err := install("two", false); err != nil || l == "" || points() != ours {
		t.Fatalf("foreign cp-components: %q %v -> %q", l, err, points())
	}
	// a link to something else, a real folder or a real file is the owner's: left, with an error to log
	elsewhere := filepath.Join(root, "mine")
	os.MkdirAll(elsewhere, 0o755)
	os.Remove(link)
	os.Symlink(elsewhere, link)
	if l, err := install("two", false); err == nil || l != "" || points() != elsewhere {
		t.Fatalf("someone else's link: %q %v -> %q", l, err, points())
	}
	os.Remove(link)
	os.MkdirAll(filepath.Join(link, "keep"), 0o755)
	if l, err := install("three", false); err == nil || l != "" || read() != "three" {
		t.Fatalf("real folder: %q %v", l, err)
	}
	if fi, err := os.Lstat(link); err != nil || !fi.IsDir() {
		t.Fatalf("real folder replaced: %v %v", fi, err)
	}
	os.RemoveAll(link)
	os.WriteFile(link, []byte("mine"), 0o644)
	if l, err := install("three", false); err == nil || l != "" {
		t.Fatalf("real file: %q %v", l, err)
	}
	if b, _ := os.ReadFile(link); string(b) != "mine" {
		t.Fatal("real file replaced")
	}
}

// The note every prompt carries names every component of the skill's "Which one" table, each with its use.
func TestCpcHookNoteCoversEveryComponent(t *testing.T) {
	for _, want := range []string{"cp:chart to show numbers", "cp:table", "cp:mermaid", "cp:snap to show a quick visual",
		"cp:artifact to hand over a page", "cp:file", "cp:code to point at code", "cp:buttons", "cp:pipeline to follow a deploy live",
		"cp:replay", "cp:card", "cp:params"} {
		if !strings.Contains(cpcHookNote, want) {
			t.Errorf("the hook note misses %q:\n%s", want, cpcHookNote)
		}
	}
	if n := len(cpcHookNote); n > 1600 {
		t.Errorf("the hook note is %d bytes: every prompt carries it, keep it short", n)
	}
}

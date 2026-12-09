// catalog.go is the component catalog (docs/registry.md): the specs in web/components/*.json, served to the page
// as /cpc-specs.js, and the Claude Code skill cp-components written from them at start-up, so every Claude session
// on the box knows which components the panel's chat draws and how to fill them.
package main

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
)

// cpcFS and cpcDir are where the specs are read from: the embedded web/components (tests point them at testdata).
var (
	cpcFS  fs.FS = webFS
	cpcDir       = "web/components"
)

var cpcNameRe = regexp.MustCompile(`^[a-z][a-z0-9-]{0,30}$`)

// cpcSpec is one component spec, as far as the panel checks it and the skill is written from it. raw is the
// file's JSON, compacted: that is what the page gets, every field included.
type cpcSpec struct {
	Name     string            `json:"name"`
	Title    string            `json:"title"`
	Body     string            `json:"body"`
	Attrs    *cpcSchema        `json:"attrs"`
	Schema   *cpcSchema        `json:"schema"`
	Summary  string            `json:"summary"`
	When     []string          `json:"when"`
	Avoid    []string          `json:"avoid"`
	Chats    []string          `json:"chats"`
	Live     bool              `json:"live"`
	Examples []json.RawMessage `json:"examples"`
	raw      []byte
}

// cpcSchema is the part of a spec's JSON Schema the skill's Fields list reads. Const stays raw, so a missing const
// and a null one differ.
type cpcSchema struct {
	Type        any                   `json:"type"`
	Enum        []any                 `json:"enum"`
	Const       json.RawMessage       `json:"const"`
	Required    []string              `json:"required"`
	Properties  cpcProps              `json:"properties"`
	Items       *cpcSchema            `json:"items"`
	AnyOf       []*cpcSchema          `json:"anyOf"`
	OneOf       []*cpcSchema          `json:"oneOf"`
	Ref         string                `json:"$ref"`
	Defs        map[string]*cpcSchema `json:"$defs"`
	Description string                `json:"description"`
	MinItems    int                   `json:"minItems"`
	MaxItems    int                   `json:"maxItems"`
	MaxLength   int                   `json:"maxLength"`
}

// cpcProps are a schema's properties in the order the spec wrote them (a map would sort them).
type cpcProps []cpcProp

type cpcProp struct {
	name string
	s    *cpcSchema
}

// UnmarshalJSON reads a properties object key by key, keeping the order.
func (p *cpcProps) UnmarshalJSON(b []byte) error {
	d := json.NewDecoder(bytes.NewReader(b))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return errors.New("properties must be an object")
	}
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return err
		}
		var s cpcSchema
		if err := d.Decode(&s); err != nil {
			return err
		}
		*p = append(*p, cpcProp{t.(string), &s})
	}
	return nil
}

// cpcLoad reads every spec under dir, sorted by name. A malformed one is logged and skipped: one bad file must not
// take the others (or the panel) down.
func cpcLoad(fsys fs.FS, dir string) []cpcSpec {
	files, _ := fs.Glob(fsys, path.Join(dir, "*.json"))
	var specs []cpcSpec
	for _, f := range files {
		b, err := fs.ReadFile(fsys, f)
		var s cpcSpec
		if err == nil {
			s, err = cpcParse(b, strings.TrimSuffix(path.Base(f), ".json"))
		}
		if err != nil {
			log.Printf("component spec %s skipped: %v", f, err)
			continue
		}
		specs = append(specs, s)
	}
	sort.Slice(specs, func(i, j int) bool { return specs[i].Name < specs[j].Name })
	return specs
}

// cpcParse checks a spec's shape: valid JSON, name equal to the file name, a known body kind, a schema for a json
// body, at least one example.
func cpcParse(b []byte, file string) (cpcSpec, error) {
	var s cpcSpec
	if err := json.Unmarshal(b, &s); err != nil {
		return s, err
	}
	switch {
	case s.Name != file || !cpcNameRe.MatchString(s.Name):
		return s, fmt.Errorf("name %q must be the file name, in [a-z][a-z0-9-]", s.Name)
	case s.Body != "json" && s.Body != "html" && s.Body != "text":
		return s, fmt.Errorf("body %q must be json, html or text", s.Body)
	case s.Body == "json" && s.Schema == nil:
		return s, errors.New("a json body needs a schema")
	case len(s.Examples) == 0:
		return s, errors.New("no example")
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, b); err != nil {
		return s, err
	}
	s.raw = buf.Bytes()
	return s, nil
}

// cpcSpecsJS is /cpc-specs.js: every spec, for components.js, which loads right after it.
func cpcSpecsJS(specs []cpcSpec) []byte {
	var b bytes.Buffer
	b.WriteString("window.CPC_SPECS = [")
	for i, s := range specs {
		if i > 0 {
			b.WriteString(",\n")
		}
		b.Write(s.raw)
	}
	b.WriteString("];\n")
	return b.Bytes()
}

// cpcTextCap is how much of a Claude text item the chat keeps (transcript.go): a reply that carries a fenced
// block (a component's JSON or HTML) whole up to 256 KB, so it isn't cut mid-way; any other text 16,000 characters.
func cpcTextCap(s string) int {
	if strings.Contains(s, "```") {
		return 256 << 10
	}
	return 16000
}

func init() { routeHooks = append(routeHooks, (*server).registerCpc) }

// registerCpc serves /cpc-specs.js and installs the skill. The specs are the open-source repo's own data, so the
// script needs no session: the page loads it before app.js, synchronously, with no catalog to wait for.
func (s *server) registerCpc(mux *http.ServeMux) {
	specs := cpcLoad(cpcFS, cpcDir)
	js := cpcSpecsJS(specs)
	sum := sha256.Sum256(js)
	etag := `"` + hex.EncodeToString(sum[:8]) + `"`
	mux.HandleFunc("GET /cpc-specs.js", func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Type", "text/javascript; charset=utf-8")
		h.Set("Cache-Control", "no-cache")
		h.Set("ETag", etag)
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(js)) // a matching If-None-Match gets a 304
	})
	linked, err := cpcInstall(filepath.Dir(s.cfg.auditFile), s.cfg.home, cpcRenderSkill(specs), s.cfg.insecure)
	if err != nil {
		log.Printf("cp-components skill: %v", err)
	}
	if linked != "" {
		s.audit.add("cpc-skill-link", linked, "")
	}
}

// cpcSkillDirs are the user skill folders the cp-components skill is linked into: Claude Code's, and the shared
// ~/.agents/skills that omp (and Codex) read.
var cpcSkillDirs = []string{".claude/skills", ".agents/skills"}

// cpcInstall writes <stateDir>/skills/cp-components/SKILL.md when its text changed and, on a real panel, makes
// cp-components in each of cpcSkillDirs under home a symlink to that folder. A test panel (insecure:
// -insecure-no-access) stops after the file: it never touches the home folder. A link is created when missing, and
// replaced when it dangles or points at another panel's .../skills/cp-components; anything else there (a real folder
// or file, a link to something else) is the owner's and stays, with an error to log. linked names the links (re)made.
func cpcInstall(stateDir, home, skill string, insecure bool) (linked string, err error) {
	dir, err := filepath.Abs(filepath.Join(stateDir, "skills", "cp-components"))
	if err != nil {
		return "", err
	}
	file := filepath.Join(dir, "SKILL.md")
	if old, err := os.ReadFile(file); err != nil || string(old) != skill {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return "", err
		}
		if err := writeFileAtomic(file, []byte(skill), 0o644); err != nil {
			return "", err
		}
	}
	if insecure || home == "" {
		return "", nil
	}
	var made []string
	var errs []error
	for _, d := range cpcSkillDirs {
		l, err := cpcLink(dir, filepath.Join(home, d, "cp-components"))
		if l != "" {
			made = append(made, l)
		}
		errs = append(errs, err)
	}
	return strings.Join(made, "; "), errors.Join(errs...)
}

// cpcLink makes link a symlink to dir, as cpcInstall says. linked names it when it was (re)made.
func cpcLink(dir, link string) (linked string, err error) {
	fi, err := os.Lstat(link)
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return "", err
	case fi.Mode()&fs.ModeSymlink == 0:
		return "", fmt.Errorf("%s is not a link: left as it is", link)
	default:
		to, _ := os.Readlink(link)
		if !filepath.IsAbs(to) {
			to = filepath.Join(filepath.Dir(link), to)
		}
		cur, err := os.Stat(link)
		if err == nil {
			if ours, err := os.Stat(dir); err == nil && os.SameFile(cur, ours) {
				return "", nil
			}
			if !strings.HasSuffix(filepath.Clean(to), string(filepath.Separator)+filepath.Join("skills", "cp-components")) {
				return "", fmt.Errorf("%s points at %s: left as it is", link, to)
			}
		}
	}
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		return "", err
	}
	tmp := link + ".cp-new" // a new link renamed over the old one: never a moment without one
	os.Remove(tmp)
	if err := os.Symlink(dir, tmp); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, link); err != nil {
		os.Remove(tmp)
		return "", err
	}
	return link + " -> " + dir, nil
}

// cpcPreamble opens SKILL.md. Go raw strings can't hold a backtick, so it is written with ˋ (U+02CB) in place of
// each one and swapped back once.
var cpcPreamble = strings.ReplaceAll(`---
name: cp-components
description: The owner reads this chat in the control panel, which shows every Claude session on this machine and draws rich components inline. Load this skill before answering where something is in the repository's code (where X is computed) or naming the lines you changed - show each place as a cp:code block, not a plain code fence or a bare path. To SHOW anything visual ("show me what X could look like", "preview X", "N variants of X", a mock-up or design) reply with a cp:snap block, the HTML inline here; a page for review is a cp:artifact block - never claude.ai or any outside page unless asked for a link. Load it too before any reply with numbers, rows, a flow or a process - charts, tables, diagrams, never ASCII - "as a chart", "graph", "plot", "table", "compare", "how did the deploy go", "stage by stage", "like a pipeline" - and to hand over a file, ship a branch through stage to main, or run a rewind or replay. A chart is a cp:chart block, never an MCP chart tool like easel's, which the panel cannot show.
---
# Components in the control panel chat

The owner reads this session in the control panel. Besides markdown, a reply can carry components: a fenced
block whose info string is ˋcp:<name>ˋ and whose body is the component's data. The panel draws it.

Show visual work here, in this chat: a quick look as a snap, a page to review as an artifact. Do not publish it to
claude.ai or any other outside page unless the owner asks for a link: they read this chat, not a link.

## How to write one
- Open with ˋˋˋcp:<name> at the start of a line and close with ˋˋˋ alone on a line (four backticks if the body
  contains a line of three). Always use the cp: prefix.
- JSON bodies are strict JSON: double quotes, no comments, no trailing commas. Fill every required field; leave
  out what you do not know instead of inventing it.
- HTML and text bodies take optional attributes on the opening line: ˋˋˋcp:snap title="Pricing"
- Leave a snap's height out: the frame fits its content. Set it only for content that must scroll or animate in
  a fixed box.
- One component per fence, as many as help. Put a sentence before it: what it shows and what you need.
- Paths may be absolute, ~/..., or relative to the repository you are working in.
- artifact, file, code and replay read a file from disk when the block arrives (a pipeline too, through its
  src): write the file first, then send the block. The examples below are made up: never send their paths or
  numbers as if they were real.
- Stay under each component's size cap; put big data in a file and point at it.
- A bare ˋˋˋjson, ˋˋˋmermaid or ˋˋˋhtml block stays code: only ˋcp:ˋ blocks draw.
- Draw charts and diagrams here, never with an MCP chart or diagram tool (easel's chart, for one): the panel
  shows only what is in the reply, so the owner would read "I charted it" next to no chart.
- If the owner sends you a "didn't draw" error, send the block again, corrected.

## Live components
pipeline and replay keep updating after you send them: write the JSON file, send the block once with "src"
pointing at it, then keep rewriting the file (write a temp file and rename it). Never send the block again
to update it.

## Which one
| You want to | Use |
|---|---|
| show numbers over time or between groups | chart |
| show rows the owner will scan or sort | table |
| draw a flow, sequence or structure | mermaid |
| show a quick visual or design in HTML | snap |
| hand over a page for review and comments | artifact |
| hand over files (PDF, Word, Excel, audio, images...) | file |
| point at code: where something is computed or defined, which function does it, lines you changed | code |
| ask the owner to choose | buttons |
| follow a deploy live while you ship a branch through stage to main, or show how a past ship went | pipeline |
| follow a rewind case or benchmark live while you run it, or show a past run's card | replay |
| show a headline number with its trend, a short status or task list | card |
| show one thing's status sheet: gauges and label/value rows | params |
`, "ˋ", "`")

// cpcHookNote is what btw-hook adds to every prompt of a Claude session in a zellij pane (a chat the panel shows).
// The skill is only listed in the session, and a session that does not think of loading it answers "show me where X
// is" with a plain code fence, "as a chart" with an ASCII chart, "what could it look like" with a link. So every
// prompt carries the skill's "Which one" table, one line: every component and when it is the answer.
var cpcHookNote = cpcHookNoteFrom(cpcPreamble)

func cpcHookNoteFrom(preamble string) string {
	var uses []string
	_, table, _ := strings.Cut(preamble, "## Which one\n")
	for _, line := range strings.Split(table, "\n") {
		cells := strings.Split(strings.Trim(line, "| "), " | ")
		if len(cells) != 2 || cells[1] == "Use" || strings.HasPrefix(cells[0], "---") || !cpcNameRe.MatchString(cells[1]) {
			continue
		}
		uses = append(uses, "cp:"+cells[1]+" to "+cells[0])
	}
	return "The owner reads your replies in the control panel, which draws ```cp:<name> blocks inline. Whenever one fits, " +
		"answer with it: " + strings.Join(uses, "; ") + ". Load the cp-components skill for a component's fields before you " +
		"write one. Never an ASCII chart, never a plain code fence or bare path for where code is, never an outside page or " +
		"an MCP chart tool: the panel shows only what is in the reply."
}

// cpcRenderSkill writes SKILL.md: the preamble, then one section per spec offered to the Claude chat: what it is,
// when to use it and not, its fields, and its first example as the block to send.
func cpcRenderSkill(specs []cpcSpec) string {
	var b strings.Builder
	b.WriteString(cpcPreamble)
	b.WriteString("\n## The components\n")
	for _, s := range specs {
		if len(s.Chats) > 0 && !slices.Contains(s.Chats, "claude") {
			continue
		}
		fmt.Fprintf(&b, "\n### %s: cp:%s\n%s\n", cmp.Or(s.Title, s.Name), s.Name, s.Summary)
		if s.Live {
			b.WriteString("It is live: send it once and keep its src file up to date.\n")
		}
		cpcList(&b, "Use when", s.When)
		cpcList(&b, "Avoid", s.Avoid)
		b.WriteString("\nFields:\n")
		if s.Body == "json" {
			cpcFields(&b, s.Schema, s.Schema)
		} else {
			fmt.Fprintf(&b, "- the body is raw %s\n", map[string]string{"html": "HTML", "text": "text"}[s.Body])
			if s.Attrs != nil {
				b.WriteString("- attributes on the opening line:\n")
				cpcProperties(&b, s.Attrs, s.Attrs, "", "  ", false)
			}
		}
		b.WriteString("\nExample:\n" + cpcExample(s))
	}
	return b.String()
}

func cpcList(b *strings.Builder, title string, items []string) {
	if len(items) == 0 {
		return
	}
	fmt.Fprintf(b, "\n%s:\n", title)
	for _, it := range items {
		b.WriteString("- " + it + "\n")
	}
}

// cpcFields lists a schema's fields: its top-level properties and one level into an object or an array of objects,
// an array body's item fields, each form of a oneOf/anyOf, and which fields a required-only anyOf asks for.
func cpcFields(b *strings.Builder, s0, root *cpcSchema) {
	s := cpcDeref(s0, root)
	if s == nil {
		return
	}
	if len(s.Properties) > 0 {
		cpcProperties(b, s, root, "", "", true)
	} else if it := cpcDeref(s.Items, root); it != nil {
		fmt.Fprintf(b, "- the body is an array of %s", cpcPlural(cpcType(it, root)))
		if l := cpcLimits(s); l != "" {
			fmt.Fprintf(b, " (%s)", l)
		}
		b.WriteString("\n")
		if obj := cpcObject(it, root); obj != nil {
			cpcProperties(b, obj, root, "[].", "  ", false)
		}
	}
	for _, alt := range []struct {
		word     string
		branches []*cpcSchema
	}{{"exactly one", s.OneOf}, {"at least one", s.AnyOf}} {
		var needs []string
		for i, br0 := range alt.branches {
			br := cpcDeref(br0, root)
			if br == nil {
				continue
			}
			if len(br.Properties) == 0 && br.Items == nil {
				needs = append(needs, br.Required...)
				continue
			}
			fmt.Fprintf(b, "\n%s:\n", cpcForm(br, root, i))
			cpcFields(b, br, root)
		}
		if len(needs) > 0 {
			fmt.Fprintf(b, "- give %s of: %s\n", alt.word, strings.Join(needs, ", "))
		}
	}
}

// cpcProperties writes one line per property, "name (type, required) — description"; nest goes one level into an
// object or an array of objects.
func cpcProperties(b *strings.Builder, s, root *cpcSchema, prefix, indent string, nest bool) {
	for _, p := range s.Properties {
		ps := cpcDeref(p.s, root)
		if ps == nil {
			continue
		}
		t := cpcType(ps, root)
		if slices.Contains(s.Required, p.name) {
			t += ", required"
		}
		if l := cpcLimits(ps); l != "" {
			t += ", " + l
		}
		fmt.Fprintf(b, "%s- %s%s (%s)", indent, prefix, p.name, t)
		if d := cmp.Or(p.s.Description, ps.Description); d != "" {
			b.WriteString(" — " + d)
		}
		b.WriteString("\n")
		if !nest {
			continue
		}
		if obj := cpcObject(ps, root); obj != nil {
			cpcProperties(b, obj, root, prefix+p.name+".", indent+"  ", false)
		} else if it := cpcDeref(ps.Items, root); it != nil {
			if obj := cpcObject(it, root); obj != nil {
				cpcProperties(b, obj, root, prefix+p.name+"[].", indent+"  ", false)
			}
		}
	}
}

// cpcLimits says how many items or characters a value may hold ("2-3 items", "at most 4 items", "up to 160
// characters"), so the model meets the cap in the skill rather than in an error card. minLength is left out: the
// specs only use it to refuse an empty string.
func cpcLimits(s *cpcSchema) string {
	items := func(n int) string {
		if n == 1 {
			return "1 item"
		}
		return fmt.Sprintf("%d items", n)
	}
	switch {
	case s.MinItems > 0 && s.MinItems == s.MaxItems:
		return "exactly " + items(s.MaxItems)
	case s.MinItems > 0 && s.MaxItems > 0:
		return fmt.Sprintf("%d-%d items", s.MinItems, s.MaxItems)
	case s.MaxItems > 0:
		return "at most " + items(s.MaxItems)
	case s.MinItems > 0:
		return "at least " + items(s.MinItems)
	case s.MaxLength > 0:
		return fmt.Sprintf("up to %d characters", s.MaxLength)
	}
	return ""
}

// cpcForm names one form of a oneOf/anyOf: by the field whose const picks it (`When card is "metric-card"`), else
// by its type.
func cpcForm(s, root *cpcSchema, i int) string {
	for _, p := range s.Properties {
		if ps := cpcDeref(p.s, root); ps != nil && ps.Const != nil {
			return fmt.Sprintf("When %s is %s", p.name, ps.Const)
		}
	}
	return fmt.Sprintf("Form %d: %s", i+1, cpcType(s, root))
}

// cpcDeref follows local $refs (#/$defs/<name>).
func cpcDeref(s, root *cpcSchema) *cpcSchema {
	for n := 0; s != nil && s.Ref != "" && n < 20; n++ {
		s = root.Defs[strings.TrimPrefix(s.Ref, "#/$defs/")]
	}
	return s
}

// cpcObject is the schema with properties a value of s is: s itself, or the first such form of its anyOf/oneOf
// (a table column is a string or an object).
func cpcObject(s0, root *cpcSchema) *cpcSchema {
	s := cpcDeref(s0, root)
	if s == nil {
		return nil
	}
	if len(s.Properties) > 0 {
		return s
	}
	for _, br := range append(slices.Clone(s.AnyOf), s.OneOf...) {
		if br = cpcDeref(br, root); br != nil && len(br.Properties) > 0 {
			return br
		}
	}
	return nil
}

// cpcType describes a field's type for a reader: "string", "number or string", "one of line, bar", "array of
// objects", `"metric-card"`.
func cpcType(s0, root *cpcSchema) string {
	s := cpcDeref(s0, root)
	if s == nil {
		return "any"
	}
	if s.Const != nil {
		return string(s.Const)
	}
	if len(s.Enum) > 0 {
		var vs []string
		for _, v := range s.Enum {
			if str, ok := v.(string); ok {
				vs = append(vs, str)
			} else {
				j, _ := json.Marshal(v)
				vs = append(vs, string(j))
			}
		}
		return "one of " + strings.Join(vs, ", ")
	}
	var ts []string
	switch t := s.Type.(type) {
	case string:
		ts = []string{t}
	case []any:
		for _, x := range t {
			if str, ok := x.(string); ok {
				ts = append(ts, str)
			}
		}
	}
	if len(ts) == 0 {
		switch {
		case len(s.Properties) > 0:
			ts = []string{"object"}
		case s.Items != nil:
			ts = []string{"array"}
		default:
			for _, br := range append(slices.Clone(s.AnyOf), s.OneOf...) {
				if t := cpcType(br, root); t != "any" && !slices.Contains(ts, t) {
					ts = append(ts, t)
				}
			}
		}
	}
	if len(ts) == 1 && ts[0] == "array" && s.Items != nil {
		if it := cpcType(s.Items, root); it != "any" {
			return "array of " + cpcPlural(it)
		}
	}
	if len(ts) == 0 {
		return "any"
	}
	return strings.Join(ts, " or ")
}

// cpcPlural makes "string or object" read "strings or objects" after "array of".
func cpcPlural(t string) string {
	parts := strings.Split(t, " or ")
	for i, p := range parts {
		if slices.Contains([]string{"string", "number", "integer", "object", "array", "boolean"}, p) {
			parts[i] = p + "s"
		}
	}
	return strings.Join(parts, " or ")
}

// cpcExample is a spec's first example as the block to send: indented JSON, or the html/text body with its
// attributes on the opening line. The fence is longer than any backtick run at the start of a body line.
func cpcExample(s cpcSpec) string {
	var body, head string
	if s.Body == "json" {
		var c, ind bytes.Buffer
		json.Compact(&c, s.Examples[0])
		json.Indent(&ind, c.Bytes(), "", "  ")
		body = ind.String()
	} else {
		var ex struct {
			Body  string          `json:"body"`
			Attrs json.RawMessage `json:"attrs"`
		}
		json.Unmarshal(s.Examples[0], &ex)
		body = ex.Body
		if len(ex.Attrs) > 0 {
			d := json.NewDecoder(bytes.NewReader(ex.Attrs))
			if t, err := d.Token(); err == nil && t == json.Delim('{') {
				for d.More() {
					k, _ := d.Token()
					var v any
					if d.Decode(&v) != nil {
						break
					}
					if str, ok := v.(string); ok {
						head += fmt.Sprintf(" %s=%q", k, str)
					} else {
						j, _ := json.Marshal(v)
						head += fmt.Sprintf(" %s=%s", k, j)
					}
				}
			}
		}
	}
	tick := 3
	for _, l := range strings.Split(body, "\n") {
		// the panel closes a fence on a backtick run after up to 3 spaces: such a line needs a longer fence
		t := strings.TrimLeft(l, " ")
		if len(l)-len(t) > 3 {
			continue
		}
		if n := len(t) - len(strings.TrimLeft(t, "`")); n >= tick {
			tick = n + 1
		}
	}
	fence := strings.Repeat("`", tick)
	return fence + "cp:" + s.Name + head + "\n" + body + "\n" + fence + "\n"
}

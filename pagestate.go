package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// Page state: what the owner set on an artefact page shown beside a chat (the values of its form controls, and what
// its scripts keep in localStorage and sessionStorage, which its sandbox has none of), kept beside the page as
// "<page>.state.json", as its comments are. web/review.js records the controls, web/pagestate.js stands in for the
// storage and both post to the panel (artside.js), which saves what the page's own frame posted here, to the path of
// the page it shows: never one the page names. fsRaw hands the saved state back at the start of the page.

const (
	pageStateKeys  = 500       // entries, the three maps together
	pageStateKey   = 300       // characters in a key
	pageStateValue = 20 << 10  // bytes in one value, as JSON
	pageStateTotal = 512 << 10 // bytes in the whole state, as JSON
)

var errPageStateNotPage = errors.New("page state is kept for an HTML page only")

// pageState: form, the controls' values by their locator (review.js); local and session, the page's storage (strings).
type pageState struct {
	Form    map[string]json.RawMessage `json:"form,omitempty"`
	Local   map[string]json.RawMessage `json:"local,omitempty"`
	Session map[string]json.RawMessage `json:"session,omitempty"`
}

func (st pageState) entries() int { return len(st.Form) + len(st.Local) + len(st.Session) }

// check holds st to the caps; the storage maps hold strings only, as a Storage does.
func (st pageState) check() error {
	if n := st.entries(); n > pageStateKeys {
		return fmt.Errorf("%d entries: up to %d", n, pageStateKeys)
	}
	for i, m := range []map[string]json.RawMessage{st.Form, st.Local, st.Session} {
		for k, v := range m {
			switch {
			case utf8.RuneCountInString(k) > pageStateKey:
				return fmt.Errorf("a key over %d characters", pageStateKey)
			case len(v) > pageStateValue:
				return fmt.Errorf("a value over %d KB", pageStateValue>>10)
			case i > 0 && (len(v) == 0 || v[0] != '"'):
				return errors.New("storage values are strings")
			}
		}
	}
	return nil
}

// pageStatePath is where page's state is kept: beside it, under the same name with ".state.json" after it. page must
// be an HTML file inside the Files roots; a link at the state's own name is replaced, never written through.
func (s *server) pageStatePath(page string) (string, error) {
	if ext := strings.ToLower(filepath.Ext(page)); ext != ".html" && ext != ".htm" {
		return "", errPageStateNotPage
	}
	p, err := s.fsPath(page, true)
	if err == nil {
		var fi os.FileInfo
		if fi, err = os.Stat(p); err == nil && !fi.Mode().IsRegular() {
			err = errPageStateNotPage
		}
	}
	if err != nil {
		return "", err
	}
	return s.fsPath(page+".state.json", false)
}

// fsPageState serves PUT /api/fs/pagestate?path=<page>: the page's whole state, replacing what was kept. An empty one
// (Reset page state) removes the file.
func (s *server) fsPageState(w http.ResponseWriter, r *http.Request) {
	p, err := s.pageStatePath(r.URL.Query().Get("path"))
	if err != nil {
		fsFail(w, err)
		return
	}
	var st pageState
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, pageStateTotal)).Decode(&st); err != nil {
		if _, big := err.(*http.MaxBytesError); big {
			writeJSON(w, 413, map[string]any{"error": fmt.Sprintf("page state up to %d KB", pageStateTotal>>10)})
		} else {
			writeJSON(w, 400, map[string]any{"error": "bad page state"})
		}
		return
	}
	if err := st.check(); err != nil {
		writeJSON(w, 400, map[string]any{"error": err.Error()})
		return
	}
	n := st.entries()
	if n == 0 {
		err = os.Remove(p)
		if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
	} else {
		b, _ := json.MarshalIndent(struct {
			Page    string `json:"page"`
			SavedAt string `json:"saved_at"`
			pageState
		}{r.URL.Query().Get("path"), time.Now().UTC().Format(time.RFC3339), st}, "", "  ")
		err = writeAtomic(p, b)
	}
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": err.Error()})
		return
	}
	s.audit.add("page-state", fmt.Sprintf("%s (%d entries)", trunc(tilde(p), 300), n), clientIP(r))
	writeJSON(w, 200, map[string]any{"entries": n})
}

// writeAtomic puts b at p in one step (a temp file beside it, synced, renamed over it), mode 0644.
func writeAtomic(p string, b []byte) error {
	f, err := os.CreateTemp(filepath.Dir(p), "."+filepath.Base(p)+".*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name()) // a no-op once renamed
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err == nil {
		err = os.Chmod(f.Name(), 0o644)
	}
	if err == nil {
		err = os.Rename(f.Name(), p)
	}
	return err
}

// pageStateSeed is page's kept state as compact JSON safe inside a script element (json escapes < > &), "{}" when
// there is none or it breaks the caps.
func (s *server) pageStateSeed(page string) []byte {
	p, err := s.pageStatePath(page)
	var b []byte
	if fi, e := os.Stat(p); err == nil && e == nil && fi.Mode().IsRegular() && fi.Size() <= 2*pageStateTotal {
		b, _ = os.ReadFile(p)
	}
	var st pageState
	if json.Unmarshal(b, &st) != nil || st.check() != nil {
		return []byte("{}")
	}
	out, _ := json.Marshal(st)
	return out
}

// fsDoctype finds a page's doctype, which must stay first: a script before it would put the page in quirks mode.
var fsDoctype = regexp.MustCompile(`(?i)<!doctype[^>]*>`)

// fsAtStart puts ins at the start of page b: after its doctype (looked for in its first KB), else at the very start.
func fsAtStart(b, ins []byte) []byte {
	at := 0
	if loc := fsDoctype.FindIndex(b[:min(len(b), 1024)]); loc != nil {
		at = loc[1]
	}
	return slices.Concat(b[:at], ins, b[at:])
}

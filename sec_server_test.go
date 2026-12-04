// Security checks across the routes feature files add through routeHooks (hooks.go): each sits behind the Access
// check and the owner's session, state-changing ones refuse a cross-site request, and the pipeline's spec reader
// never hangs on a path that is not a regular file.

package main

import (
	"net/http"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestHookRoutesNeedAccessSessionAndSameOrigin(t *testing.T) {
	e := newTestServer(t)
	tok := e.login(t)
	routes := []struct{ method, path, body string }{
		{"GET", "/api/pipeline?path=~/p.json", ""},
		{"POST", "/api/pipeline", `{"stages":[{"label":"x"}]}`},
		{"GET", "/api/pane/docker?session=dev-1&pane=0", ""},
		{"GET", "/api/docker/logs?id=0123456789ab", ""},
		{"POST", "/api/btw", `{"session":"dev-1","pane":0,"anchor":{"path":"x","kind":"quote"},"text":"hi"}`},
		{"POST", "/api/btw/reply", `{"id":"x","text":"hi"}`},
		{"POST", "/api/btw/resolve", `{"id":"x"}`},
		{"POST", "/api/btw/delete", `{"id":"x"}`},
		{"GET", "/api/btw?id=x", ""},
		{"GET", "/api/btw/list?path=x", ""},
		{"GET", "/api/term/todos", ""},
		{"PUT", "/api/fs/file?path=~/saved.txt&mtime=0", "code"},             // the code editor's save
		{"PUT", "/api/fs/pagestate?path=~/page.html", `{"form":{"#a":"x"}}`}, // an artefact page's state
	}
	jwt := map[string]string{"Cf-Access-Jwt-Assertion": e.jwt}
	for _, rt := range routes {
		if r := e.do(t, rt.method, rt.path, rt.body, nil); r.StatusCode != 403 {
			t.Errorf("%s %s without Access: %d", rt.method, rt.path, r.StatusCode)
		}
		if r := e.do(t, rt.method, rt.path, rt.body, jwt); r.StatusCode != 401 {
			t.Errorf("%s %s without a session: %d", rt.method, rt.path, r.StatusCode)
		}
		if rt.method == "GET" {
			continue
		}
		cross := e.authed(tok)
		cross["Sec-Fetch-Site"] = "cross-site"
		if r := e.do(t, rt.method, rt.path, rt.body, cross); r.StatusCode != 403 {
			t.Errorf("%s %s cross-site with a session: %d", rt.method, rt.path, r.StatusCode)
		}
		delete(cross, "Sec-Fetch-Site")
		cross["Origin"] = "https://evil.example"
		if r := e.do(t, rt.method, rt.path, rt.body, cross); r.StatusCode != 403 {
			t.Errorf("%s %s from another Origin with a session: %d", rt.method, rt.path, r.StatusCode)
		}
	}
	if _, err := os.Stat(filepath.Join(e.s.cfg.home, "saved.txt")); err == nil {
		t.Error("a refused save wrote the file")
	}
	// the catalog script and web/parts are the open-source repo's own files: Access only, like the other assets
	for _, p := range []string{"/cpc-specs.js", "/parts/btw.js"} {
		if r := e.do(t, "GET", p, "", nil); r.StatusCode != 403 {
			t.Errorf("GET %s without Access: %d", p, r.StatusCode)
		}
	}
}

func TestPipelineSpecThatIsNotAFileNeverHangs(t *testing.T) {
	pipelineFake(t)
	f := newFsEnv(t)
	fifo := filepath.Join(f.home, "fifo.json")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Skip("no mkfifo:", err)
	}
	t.Cleanup(func() { // a handler still stuck in open(2) gets a writer, so the test server can close
		if w, err := os.OpenFile(fifo, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			w.Close()
		}
	})
	os.Symlink("/dev/zero", filepath.Join(f.home, "zero.json"))
	os.Mkdir(filepath.Join(f.home, "dir.json"), 0o755)
	client := &http.Client{Timeout: 3 * time.Second}
	for p, want := range map[string]int{"~/fifo.json": 400, "~/zero.json": 403, "~/dir.json": 400, "~/a\x00.json": 400} {
		req, _ := http.NewRequest("GET", f.srv.URL+"/api/pipeline?path="+q(p), nil)
		for k, v := range f.authed(f.tok) {
			req.Header.Set(k, v)
		}
		r, err := client.Do(req)
		if err != nil {
			t.Errorf("%q: %v", p, err)
			continue
		}
		r.Body.Close()
		if r.StatusCode != want {
			t.Errorf("%q: %d, want %d", p, r.StatusCode, want)
		}
	}
}

package main

import (
	"io"
	"strings"
	"testing"
)

// TestPartsTags: every .css and .js directly in web/parts/, sorted, as a stylesheet link or a deferred script;
// nothing deeper, nothing else.
func TestPartsTags(t *testing.T) {
	assets := map[string]*asset{"parts/b.js": {}, "parts/a.css": {}, "parts/a.js": {}, "parts/sub/x.js": {}, "parts/notes.txt": {}, "app.js": {}, "partsy.js": {}}
	want := `<link rel="stylesheet" href="parts/a.css">` + "\n" + `<script src="parts/a.js" defer></script>` + "\n" + `<script src="parts/b.js" defer></script>` + "\n"
	if got := partsTags(assets); got != want {
		t.Fatalf("partsTags =\n%s\nwant\n%s", got, want)
	}
	if got := partsTags(map[string]*asset{"app.js": {}}); got != "" {
		t.Fatalf("no parts: %q", got)
	}
}

// TestPartsRoute: index.html names the parts (versioned like every asset) where the marker was, and
// /parts/{file} serves them like the other assets.
func TestPartsRoute(t *testing.T) {
	e := newTestServer(t)
	jwt := map[string]string{"Cf-Access-Jwt-Assertion": e.jwt}
	idx, _ := io.ReadAll(e.do(t, "GET", "/", "", jwt).Body)
	if strings.Contains(string(idx), "<!-- parts -->") || !strings.Contains(string(idx), `<link rel="stylesheet" href="parts/components.css?v=`) {
		t.Fatalf("index.html parts: %s", idx)
	}
	if i, j := strings.Index(string(idx), `src="components.js?v=`), strings.Index(string(idx), `src="app.js?v=`); i < 0 || j < i || !strings.Contains(string(idx), `<script src="cpc-specs.js" defer></script>`+"\n"+`<script src="components.js?v=`) {
		t.Fatal("cpc-specs.js and components.js must load just before app.js")
	}
	r := e.do(t, "GET", "/parts/components.css", "", jwt)
	if b, _ := io.ReadAll(r.Body); r.StatusCode != 200 || !strings.HasPrefix(r.Header.Get("Content-Type"), "text/css") || !strings.Contains(string(b), ".cpc") {
		t.Fatalf("components.css: %d %q", r.StatusCode, r.Header.Get("Content-Type"))
	}
	e.s.assets["parts/zz-test.js"] = &asset{body: []byte("/* part */"), ctype: "text/javascript", hash: "abcd"}
	r = e.do(t, "GET", "/parts/zz-test.js", "", map[string]string{"Cf-Access-Jwt-Assertion": e.jwt, "Accept-Encoding": "identity"}) // its gz is unset
	if b, _ := io.ReadAll(r.Body); r.StatusCode != 200 || string(b) != "/* part */" {
		t.Fatalf("a part: %d %q", r.StatusCode, b)
	}
	if r := e.do(t, "GET", "/parts/nope.js", "", jwt); r.StatusCode != 404 {
		t.Fatalf("missing part = %d", r.StatusCode)
	}
}

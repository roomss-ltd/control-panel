// hooks.go holds the panel's extension points, so a feature can live in its own files without editing the
// shared ones: a Go file adds its routes from an init() through routeHooks, and a web file placed directly in
// web/parts/ is loaded by every page through the <!-- parts --> marker in index.html.
package main

import (
	"net/http"
	"path"
	"sort"
	"strings"
)

// routeHooks are run by handler() after the built-in routes. A feature file registers its routes with
//
//	func init() { routeHooks = append(routeHooks, (*server).registerFoo) }
//
// and wraps owner routes with s.withSession, like the routes in server.go.
var routeHooks []func(s *server, mux *http.ServeMux)

// init serves the files in web/parts/ like the other embedded assets.
func init() {
	routeHooks = append(routeHooks, func(s *server, mux *http.ServeMux) {
		mux.HandleFunc("GET /parts/{file}", s.serveAsset)
	})
}

// partsTags returns a stylesheet link for every .css file and a deferred script for every .js file directly in
// web/parts/, sorted by name; loadAssets puts them where index.html has <!-- parts -->, after the built-in ones.
func partsTags(assets map[string]*asset) string {
	var names []string
	for name := range assets {
		if rest, ok := strings.CutPrefix(name, "parts/"); ok && !strings.Contains(rest, "/") {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	var b strings.Builder
	for _, name := range names {
		switch path.Ext(name) {
		case ".css":
			b.WriteString(`<link rel="stylesheet" href="` + name + `">` + "\n")
		case ".js":
			b.WriteString(`<script src="` + name + `" defer></script>` + "\n")
		}
	}
	return b.String()
}

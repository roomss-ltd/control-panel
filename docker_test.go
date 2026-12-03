package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// dockerFakeCtr is one container of the fake Docker.
type dockerFakeCtr struct {
	id, name, state string
	labels          map[string]string
	ports           []map[string]any
	tty             bool
	restarts        int
	health          string
	cpu, precpu     [2]uint64 // total_usage, system_cpu_usage
	mem, inactive   uint64
	logs            []byte
}

// dockerFakeEngine records what the panel asked the fake Docker, and fails the test on a method other than GET.
type dockerFakeEngine struct {
	t        *testing.T
	ctrs     []dockerFakeCtr
	delay    time.Duration // per stats call, to see the calls overlap
	mu       sync.Mutex
	calls    []string // method and path?query of every call
	inflight int
	peak     int
}

func (f *dockerFakeEngine) seen() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

// ServeHTTP answers the Engine API paths docker.go uses, unversioned, like Engine 29.
func (f *dockerFakeEngine) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.calls = append(f.calls, r.Method+" "+r.URL.RequestURI())
	f.inflight++
	f.peak = max(f.peak, f.inflight)
	f.mu.Unlock()
	defer func() { f.mu.Lock(); f.inflight--; f.mu.Unlock() }()
	if r.Method != "GET" {
		f.t.Errorf("the panel sent %s %s to Docker", r.Method, r.URL.Path)
		w.WriteHeader(405)
		return
	}
	if r.URL.Path == "/containers/json" {
		var flt map[string][]string
		json.Unmarshal([]byte(r.URL.Query().Get("filters")), &flt)
		out := []map[string]any{}
		for _, c := range f.ctrs {
			k, v, _ := strings.Cut(flt["label"][0], "=")
			if c.labels[k] == v {
				out = append(out, map[string]any{"Id": c.id, "Names": []string{"/" + c.name}, "Image": "img/" + c.name,
					"State": c.state, "Status": "Up", "Labels": c.labels, "Ports": c.ports})
			}
		}
		json.NewEncoder(w).Encode(out)
		return
	}
	rest, ok := strings.CutPrefix(r.URL.Path, "/containers/")
	id, what, _ := strings.Cut(rest, "/")
	var c *dockerFakeCtr
	for i := range f.ctrs {
		if f.ctrs[i].id == id {
			c = &f.ctrs[i]
		}
	}
	if !ok || c == nil {
		w.WriteHeader(404)
		fmt.Fprint(w, `{"message":"No such container"}`)
		return
	}
	switch what {
	case "json":
		st := map[string]any{"StartedAt": "2026-01-01T10:00:00Z"}
		if c.health != "" {
			st["Health"] = map[string]any{"Status": c.health}
		}
		json.NewEncoder(w).Encode(map[string]any{"RestartCount": c.restarts, "State": st, "Config": map[string]any{"Tty": c.tty, "Labels": c.labels}})
	case "stats":
		time.Sleep(f.delay)
		json.NewEncoder(w).Encode(map[string]any{
			"cpu_stats":    map[string]any{"cpu_usage": map[string]any{"total_usage": c.cpu[0]}, "system_cpu_usage": c.cpu[1], "online_cpus": 4},
			"precpu_stats": map[string]any{"cpu_usage": map[string]any{"total_usage": c.precpu[0]}, "system_cpu_usage": c.precpu[1], "online_cpus": 4},
			"memory_stats": map[string]any{"usage": c.mem, "limit": 1 << 30, "stats": map[string]any{"inactive_file": c.inactive}},
		})
	case "logs":
		w.Write(c.logs)
	default:
		w.WriteHeader(404)
	}
}

// dockerFake serves a fake Docker with these containers on a unix socket in a temporary folder, and points
// dockerDial at it until the test ends.
func dockerFake(t *testing.T, ctrs ...dockerFakeCtr) *dockerFakeEngine {
	t.Helper()
	f := &dockerFakeEngine{t: t, ctrs: ctrs}
	sock := filepath.Join(t.TempDir(), "d.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(f)
	srv.Listener.Close()
	srv.Listener = ln
	srv.Start()
	old := dockerDial
	dockerDial = func(ctx context.Context) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", sock)
	}
	t.Cleanup(func() {
		dockerDial = old
		dockerClient.CloseIdleConnections()
		srv.Close()
		dockerCache.Lock()
		clear(dockerCache.m)
		dockerCache.Unlock()
	})
	return f
}

// dockerCompose labels a container as part of compose project proj, run from folder dir.
func dockerCompose(proj, dir, service string) map[string]string {
	return map[string]string{dockerLabelProject: proj, dockerLabelDir: dir, dockerLabelService: service}
}

// dockerEnv is a signed-in test server with one pane, dev-1:3, as the tracker last saw it.
func dockerEnv(t *testing.T, p TPane) (*testEnv, map[string]string) {
	t.Helper()
	e := newTestServer(t)
	p.ID = 3
	e.s.term.last = Terminals{Sessions: []TSession{{Name: "dev-1", Tabs: []TTab{{Panes: []TPane{p}}}}}}
	return e, e.authed(e.login(t))
}

// dockerAsk GETs path from the test server and decodes the JSON answer into v; it returns the status.
func dockerAsk(t *testing.T, e *testEnv, hdr map[string]string, path string, v any) int {
	t.Helper()
	resp := e.do(t, "GET", path, "", hdr)
	if v != nil {
		if err := json.NewDecoder(resp.Body).Decode(v); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
	}
	return resp.StatusCode
}

// dockerFrame is one multiplexed log frame.
func dockerFrame(stream byte, s string) []byte {
	h := make([]byte, 8, 8+len(s))
	h[0] = stream
	binary.BigEndian.PutUint32(h[4:], uint32(len(s)))
	return append(h, s...)
}

func TestDockerListByWorkdir(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	ports := []map[string]any{
		{"IP": "0.0.0.0", "PrivatePort": 80, "PublicPort": 8080, "Type": "tcp"},
		{"IP": "::", "PrivatePort": 80, "PublicPort": 8080, "Type": "tcp"}, // the same port, for IPv6
		{"PrivatePort": 443, "Type": "tcp"},
	}
	f := dockerFake(t,
		dockerFakeCtr{id: "aaaaaaaaaaaa01", name: "proj-web-1", state: "running", labels: dockerCompose("proj", root, "web"),
			ports: ports, restarts: 2, health: "healthy", cpu: [2]uint64{300, 2000}, precpu: [2]uint64{100, 1000}, mem: 100 << 20},
		dockerFakeCtr{id: "aaaaaaaaaaaa02", name: "proj-db-1", state: "exited", labels: dockerCompose("proj", root, "db"), health: "none"},
		dockerFakeCtr{id: "bbbbbbbbbbbb01", name: "else-web-1", state: "running", labels: dockerCompose("else", other, "web")},
	)
	e, hdr := dockerEnv(t, TPane{Git: &GitInfo{Root: root}, cwd: filepath.Join(root, "x")})
	var st dockerStack
	if code := dockerAsk(t, e, hdr, "/api/pane/docker?session=dev-1&pane=3", &st); code != 200 {
		t.Fatalf("status %d", code)
	}
	if !st.Found || st.Root != root || st.Project != "proj" || st.Total != 2 || st.Running != 1 || st.Err != "" {
		t.Fatalf("stack = %+v", st)
	}
	db, web := st.Containers[0], st.Containers[1] // by service name
	if db.Service != "db" || web.Service != "web" || web.Name != "proj-web-1" || web.Image != "img/proj-web-1" {
		t.Fatalf("containers = %+v", st.Containers)
	}
	if web.Health != "healthy" || db.Health != "" || web.Restarts != 2 || web.StartedAt != "2026-01-01T10:00:00Z" {
		t.Fatalf("inspect fields: web %+v db %+v", web, db)
	}
	if len(web.Ports) != 2 || web.Ports[0] != (dockerPort{Private: 80, Public: 8080, IP: "0.0.0.0", Type: "tcp"}) || web.Ports[1].Public != 0 {
		t.Fatalf("ports = %+v", web.Ports)
	}
	if web.CPU != 80 || web.MemUsage != 100<<20 || web.MemLimit != 1<<30 || st.Mem != 100<<20 || st.CPU != 80 {
		t.Fatalf("stats: web %+v, totals cpu %v mem %v", web, st.CPU, st.Mem)
	}
	calls := f.seen()
	if !strings.Contains(calls[0], "all=1") || !strings.Contains(calls[0], "working_dir%3D"+strings.ReplaceAll(root, "/", "%2F")) {
		t.Fatalf("first call = %s", calls[0])
	}
	for _, c := range calls {
		if strings.Contains(c, "aaaaaaaaaaaa02/stats") {
			t.Fatal("asked a stopped container for stats")
		}
		if strings.Contains(c, "/v1.") {
			t.Fatalf("versioned path %s", c)
		}
	}
	dockerAsk(t, e, hdr, "/api/pane/docker?session=dev-1&pane=3", &st) // within 3 s: from the cache
	if n := len(f.seen()); n != len(calls) {
		t.Fatalf("a second read within the cache's 3 s called Docker again (%d calls, then %d)", len(calls), n)
	}
	if code := dockerAsk(t, e, hdr, "/api/pane/docker?session=dev-1&pane=9", nil); code != 404 {
		t.Fatalf("unknown pane: status %d", code)
	}
}

func TestDockerSubfolderPane(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, ".git"), 0o755)
	os.WriteFile(filepath.Join(root, ".git", "HEAD"), []byte("ref: refs/heads/main\n"), 0o644)
	sub := filepath.Join(root, "services", "api")
	os.MkdirAll(sub, 0o755)
	dockerFake(t, dockerFakeCtr{id: "cccccccccccc01", name: "p-api-1", state: "running", labels: dockerCompose("p", root, "api")})
	g := gitInfo(sub) // what the tracker stamps on a pane working in the subfolder
	e, hdr := dockerEnv(t, TPane{Git: &g, cwd: sub})
	var st dockerStack
	dockerAsk(t, e, hdr, "/api/pane/docker?session=dev-1&pane=3", &st)
	if !st.Found || st.Root != root || st.Total != 1 {
		t.Fatalf("a pane in %s should find the stack of %s: %+v", sub, root, st)
	}

	// no checkout at all: the pane's own folder is the root
	plain := t.TempDir()
	e2, hdr2 := dockerEnv(t, TPane{cwd: plain})
	dockerAsk(t, e2, hdr2, "/api/pane/docker?session=dev-1&pane=3", &st)
	if st.Root != plain || st.Found {
		t.Fatalf("no checkout: %+v", st)
	}
}

func TestDockerComposeEnvFallback(t *testing.T) {
	root, elsewhere := t.TempDir(), t.TempDir()
	os.WriteFile(filepath.Join(root, ".env"), []byte("# local stack\nDATABASE_PORT=5532\nexport COMPOSE_PROJECT_NAME=\"app-feat-x\" # the slot's name\n"), 0o600)
	f := dockerFake(t,
		dockerFakeCtr{id: "dddddddddddd01", name: "app-feat-x-db-1", state: "running", labels: dockerCompose("app-feat-x", elsewhere, "db")},
		dockerFakeCtr{id: "dddddddddddd02", name: "app-main-db-1", state: "running", labels: dockerCompose("app-main", elsewhere, "db")},
	)
	e, hdr := dockerEnv(t, TPane{Git: &GitInfo{Root: root}})
	var st dockerStack
	dockerAsk(t, e, hdr, "/api/pane/docker?session=dev-1&pane=3", &st)
	if !st.Found || st.Project != "app-feat-x" || st.Total != 1 || st.Containers[0].Name != "app-feat-x-db-1" {
		t.Fatalf("stack = %+v", st)
	}
	if calls := f.seen(); !strings.Contains(calls[1], "com.docker.compose.project%3Dapp-feat-x") {
		t.Fatalf("second call should filter on the .env project: %v", calls)
	}

	for env, want := range map[string]string{
		"COMPOSE_PROJECT_NAME=plain\n":         "plain",
		"COMPOSE_PROJECT_NAME='quoted'\n":      "quoted",
		"COMPOSE_PROJECT_NAME=Bad Name!\n":     "",
		"OTHER=1\n":                            "",
		"  COMPOSE_PROJECT_NAME = spaced  \n":  "spaced",
		"COMPOSE_PROJECT_NAME=\"a\"\nX=1\n":    "a",
		"COMPOSE_PROJECT_NAME=x;rm -rf /\n":    "",
		"COMPOSE_PROJECT_NAME=with_under-1\n":  "with_under-1",
		"#COMPOSE_PROJECT_NAME=commented\n":    "",
		"COMPOSE_PROJECT_NAMEX=nope\n":         "",
		"COMPOSE_PROJECT_NAME=\n":              "",
		"COMPOSE_PROJECT_NAME=trail # note\n":  "trail",
		"COMPOSE_PROJECT_NAME=UPPER\n":         "",
		"export COMPOSE_PROJECT_NAME=exp\r\n":  "exp",
		"COMPOSE_PROJECT_NAME=-leading-dash\n": "",
	} {
		dir := t.TempDir()
		os.WriteFile(filepath.Join(dir, ".env"), []byte(env), 0o600)
		if got := dockerEnvProject(dir); got != want {
			t.Errorf("%q: project %q, want %q", env, got, want)
		}
	}
	if got := dockerEnvProject(t.TempDir()); got != "" {
		t.Errorf("no .env: %q", got)
	}
}

func TestDockerEnvProjectThatIsNotAFileNeverHangs(t *testing.T) {
	fifo := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(fifo, ".env"), 0o600); err != nil {
		t.Skip("no mkfifo:", err)
	}
	zero := t.TempDir()
	os.Symlink("/dev/zero", filepath.Join(zero, ".env"))
	for _, root := range []string{fifo, zero} {
		done := make(chan string, 1)
		go func() { done <- dockerEnvProject(root) }()
		select {
		case got := <-done:
			if got != "" {
				t.Errorf("%s: project %q", root, got)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s: dockerEnvProject hung", root)
		}
	}
}

func TestDockerStatsCPU(t *testing.T) {
	var s dockerStats
	s.PreCPU.Usage.Total, s.CPU.Usage.Total = 100e6, 300e6 // 0.2 s of CPU
	s.PreCPU.System, s.CPU.System = 10e9, 14e9             // in 4 s of all CPUs' time
	s.CPU.Online = 4
	if got := dockerCPUPercent(s); got != 20 {
		t.Fatalf("cpu %v, want 20", got)
	}
	s.CPU.Online, s.CPU.Usage.PerCPU = 0, []uint64{1, 1} // an old daemon: the CPU count from the per-CPU list
	if got := dockerCPUPercent(s); got != 10 {
		t.Fatalf("cpu from percpu %v, want 10", got)
	}
	s.CPU.System = s.PreCPU.System // a first sample (precpu empty or equal): no figure rather than a wild one
	if got := dockerCPUPercent(s); got != 0 {
		t.Fatalf("cpu without a system delta %v", got)
	}
	s.Memory.Usage, s.Memory.Stats = 100, map[string]uint64{"inactive_file": 30}
	if got := dockerMemUsed(s); got != 70 {
		t.Fatalf("mem v2 %d", got)
	}
	s.Memory.Stats = map[string]uint64{"total_inactive_file": 40, "inactive_file": 1}
	if got := dockerMemUsed(s); got != 60 {
		t.Fatalf("mem v1 %d", got)
	}

	// through the route: a dozen running containers, their stats read in parallel but never more than 8 calls at once
	root := t.TempDir()
	var ctrs []dockerFakeCtr
	for i := range 12 {
		ctrs = append(ctrs, dockerFakeCtr{id: fmt.Sprintf("eeeeeeeeee%04d", i), name: fmt.Sprintf("big-s%02d-1", i), state: "running",
			labels: dockerCompose("big", root, fmt.Sprintf("s%02d", i)), cpu: [2]uint64{150, 2000}, precpu: [2]uint64{100, 1000}, mem: 10, inactive: 2})
	}
	f := dockerFake(t, ctrs...)
	f.delay = 40 * time.Millisecond
	e, hdr := dockerEnv(t, TPane{Git: &GitInfo{Root: root}})
	var st dockerStack
	dockerAsk(t, e, hdr, "/api/pane/docker?session=dev-1&pane=3", &st)
	if st.Total != 12 || st.Running != 12 || st.CPU != 12*20 || st.Mem != 12*8 || st.Containers[0].CPU != 20 {
		t.Fatalf("totals: %d/%d cpu %v mem %v", st.Running, st.Total, st.CPU, st.Mem)
	}
	f.mu.Lock()
	peak := f.peak
	f.mu.Unlock()
	if peak > 8 || peak < 2 {
		t.Fatalf("calls at once: %d, want 2..8", peak)
	}
}

func TestDockerLogsDemux(t *testing.T) {
	logs := append(dockerFrame(1, "2026-01-01T00:00:00.000000001Z listening on :80\n2026-01-01T00:00:00.5Z GET / 200\n"),
		dockerFrame(2, "2026-01-01T00:00:01.5Z \x1b[31merror\x1b[0m: upstream down\n")...)
	f := dockerFake(t, dockerFakeCtr{id: "ffffffffffff01", name: "p-web-1", state: "running", labels: dockerCompose("p", "/x", "web"), logs: logs})
	e, hdr := dockerEnv(t, TPane{})
	var out struct {
		Lines []dockerLogLine `json:"lines"`
		Until string          `json:"until"`
	}
	if code := dockerAsk(t, e, hdr, "/api/docker/logs?id=ffffffffffff01", &out); code != 200 {
		t.Fatalf("status %d", code)
	}
	want := []dockerLogLine{
		{T: "2026-01-01T00:00:00.000000001Z", Stream: "out", Text: "listening on :80"},
		{T: "2026-01-01T00:00:00.5Z", Stream: "out", Text: "GET / 200"},
		{T: "2026-01-01T00:00:01.5Z", Stream: "err", Text: "error: upstream down"},
	}
	if fmt.Sprint(out.Lines) != fmt.Sprint(want) {
		t.Fatalf("lines = %+v", out.Lines)
	}
	if out.Until != "1767225601.500000001" { // just after the last line: the next poll never repeats it
		t.Fatalf("until = %s", out.Until)
	}
	logCall := f.seen()[1]
	for _, p := range []string{"stdout=1", "stderr=1", "timestamps=1", "tail=200"} {
		if !strings.Contains(logCall, p) {
			t.Fatalf("logs call %s lacks %s", logCall, p)
		}
	}
	dockerAsk(t, e, hdr, "/api/docker/logs?id=ffffffffffff01&tail=99999&since=1767225601.500000001", &out)
	if c := f.seen()[3]; !strings.Contains(c, "tail=2000") || !strings.Contains(c, "since=1767225601.500000001") {
		t.Fatalf("follow call = %s", c)
	}
	if code := dockerAsk(t, e, hdr, "/api/docker/logs?id=ffffffffffff01&since=yesterday", nil); code != 400 {
		t.Fatalf("bad since: %d", code)
	}

	// a frame cut short (the 8 MB cap) still yields what arrived
	cut := dockerFrame(1, "2026-01-01T00:00:00Z whole\n")
	cut = append(cut, dockerFrame(2, "2026-01-01T00:00:01Z partial line that goes on\n")[:20]...)
	if got := dockerLogLines(cut, false); len(got) != 2 || got[0].Text != "whole" || got[1].Stream != "err" {
		t.Fatalf("cut frames = %+v", got)
	}
}

func TestDockerLogsTTY(t *testing.T) {
	raw := []byte("2026-01-01T00:00:00Z \x1b[32mready\x1b[0m\r\n2026-01-01T00:00:02Z second\r\n")
	dockerFake(t, dockerFakeCtr{id: "abcabcabcabc01", name: "p-app-1", state: "running", labels: dockerCompose("p", "/x", "app"), tty: true, logs: raw})
	e, hdr := dockerEnv(t, TPane{})
	var out struct {
		Lines []dockerLogLine `json:"lines"`
		Until string          `json:"until"`
	}
	dockerAsk(t, e, hdr, "/api/docker/logs?id=abcabcabcabc01&tail=50", &out)
	if len(out.Lines) != 2 || out.Lines[0] != (dockerLogLine{T: "2026-01-01T00:00:00Z", Stream: "out", Text: "ready"}) ||
		out.Lines[1].Text != "second" || out.Lines[1].Stream != "out" || out.Until != "1767225602.000000001" {
		t.Fatalf("tty lines = %+v until %s", out.Lines, out.Until)
	}
}

func TestDockerLogsRefusesNonCompose(t *testing.T) {
	f := dockerFake(t, dockerFakeCtr{id: "999999999999aa", name: "standalone", state: "running", labels: map[string]string{"x": "y"}, logs: []byte("secret")})
	e, hdr := dockerEnv(t, TPane{})
	var out map[string]any
	if code := dockerAsk(t, e, hdr, "/api/docker/logs?id=999999999999aa", &out); code != 403 {
		t.Fatalf("status %d, %v", code, out)
	}
	for _, c := range f.seen() {
		if strings.Contains(c, "/logs") {
			t.Fatal("read the logs of a container no compose project owns")
		}
	}
	if code := dockerAsk(t, e, hdr, "/api/docker/logs?id=deadbeefdead", nil); code != 404 { // Docker knows no such container
		t.Errorf("unknown container: status %d", code)
	}
	for _, id := range []string{"", "web", "../../info", "ABCDEFABCDEF", "abc"} {
		if code := dockerAsk(t, e, hdr, "/api/docker/logs?id="+id, nil); code != 400 {
			t.Errorf("id %q: status %d", id, code)
		}
	}
}

func TestDockerUnreachable(t *testing.T) {
	old := dockerDial
	dockerDial = func(context.Context) (net.Conn, error) {
		return nil, errors.New("dial unix /var/run/docker.sock: connect: permission denied")
	}
	t.Cleanup(func() { dockerDial = old })
	root := t.TempDir()
	e, hdr := dockerEnv(t, TPane{Git: &GitInfo{Root: root}})
	var st dockerStack
	if code := dockerAsk(t, e, hdr, "/api/pane/docker?session=dev-1&pane=3", &st); code != 200 {
		t.Fatalf("status %d", code)
	}
	if st.Found || !strings.Contains(st.Err, "permission denied") || st.Root != root {
		t.Fatalf("stack = %+v", st)
	}
	if code := dockerAsk(t, e, hdr, "/api/docker/logs?id=abcdefabcdef", nil); code != 502 {
		t.Fatalf("logs: status %d", code)
	}
	dockerCache.Lock()
	clear(dockerCache.m)
	dockerCache.Unlock()
}

func TestDockerOnlyGET(t *testing.T) {
	root := t.TempDir()
	f := dockerFake(t, dockerFakeCtr{id: "121212121212ab", name: "p-web-1", state: "running", labels: dockerCompose("p", root, "web"),
		logs: dockerFrame(1, "2026-01-01T00:00:00Z hi\n")})
	e, hdr := dockerEnv(t, TPane{Git: &GitInfo{Root: root}})
	dockerAsk(t, e, hdr, "/api/pane/docker?session=dev-1&pane=3", nil)
	dockerAsk(t, e, hdr, "/api/docker/logs?id=121212121212ab", nil)
	calls := f.seen()
	if len(calls) < 4 {
		t.Fatalf("calls = %v", calls)
	}
	for _, c := range calls {
		if !strings.HasPrefix(c, "GET ") {
			t.Fatalf("non-GET call to Docker: %s", c)
		}
	}
	for _, p := range []string{"/api/pane/docker?session=dev-1&pane=3", "/api/docker/logs?id=121212121212ab"} {
		for _, m := range []string{"POST", "PUT", "DELETE"} {
			resp := e.do(t, m, p, "{}", hdr)
			io.Copy(io.Discard, resp.Body)
			if resp.StatusCode != 405 {
				t.Errorf("%s %s: status %d", m, p, resp.StatusCode)
			}
		}
		if code := dockerAsk(t, e, map[string]string{"Cf-Access-Jwt-Assertion": e.jwt}, p, nil); code != 401 {
			t.Errorf("%s without a session: status %d", p, code)
		}
	}
	if n := len(f.seen()); n != len(calls) {
		t.Fatalf("refused requests reached Docker: %v", f.seen()[len(calls):])
	}
}

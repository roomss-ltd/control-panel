package main

// docker.go shows the local Docker stack behind a chat's checkout: the compose containers whose project folder is the
// pane's repository, with their state, health, uptime, CPU, memory, ports and logs (the stack chip and sheet in
// web/parts/stack.js). It reads the Docker Engine API over its unix socket and only ever GETs: the docker group is
// root-equivalent, so the panel never starts, stops or execs anything. Paths carry no API version, because Engine 29
// refuses the old ones and an unversioned path gets the daemon's own.

import (
	"cmp"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

func init() { routeHooks = append(routeHooks, (*server).dockerRoutes) }

// dockerRoutes registers the stack sheet's two owner routes.
func (s *server) dockerRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/pane/docker", s.withSession(s.dockerPane))
	mux.HandleFunc("GET /api/docker/logs", s.withSession(s.dockerLogs))
}

// dockerDial connects to the Docker socket: DOCKER_HOST when it names a unix socket, else /var/run/docker.sock.
// Tests replace it with a fake Docker listening on a socket in a temporary folder.
var dockerDial = func(ctx context.Context) (net.Conn, error) {
	sock, ok := strings.CutPrefix(os.Getenv("DOCKER_HOST"), "unix://")
	if !ok {
		sock = "/var/run/docker.sock"
	}
	var d net.Dialer
	return d.DialContext(ctx, "unix", sock)
}

// dockerClient speaks HTTP over dockerDial; the host name in its URLs means nothing.
var dockerClient = &http.Client{Transport: &http.Transport{
	DialContext:         func(ctx context.Context, _, _ string) (net.Conn, error) { return dockerDial(ctx) },
	MaxIdleConnsPerHost: 8,
}}

// dockerSlots caps the Docker calls in flight at 8, whoever makes them: a stats call holds the daemon for a second.
var dockerSlots = make(chan struct{}, 8)

// Timeouts per call: stats with stream=false samples the CPU twice, a second apart.
const (
	dockerCallTimeout  = 2 * time.Second
	dockerStatsTimeout = 5 * time.Second
	dockerCacheFor     = 3 * time.Second
)

// dockerGet GETs an Engine API path and returns its body (at most 8 MB). The timeout starts once a slot is free.
func dockerGet(ctx context.Context, path string, timeout time.Duration) ([]byte, error) {
	select {
	case dockerSlots <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	defer func() { <-dockerSlots }()
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", "http://docker"+path, nil)
	if err != nil {
		return nil, err
	}
	resp, err := dockerClient.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err // the reason (a refused or missing socket) without the request's URL, for the chip's tooltip
		}
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode != 200 {
		var e struct {
			Message string `json:"message"`
		}
		json.Unmarshal(body, &e)
		return nil, dockerAnswerError{resp.StatusCode, cmp.Or(e.Message, http.StatusText(resp.StatusCode))}
	}
	return body, err
}

// dockerAnswerError is Docker answering with an error status, kept apart from not reaching Docker at all so a route
// can pass Docker's 404 (no such container) on as a 404 rather than as a gateway error.
type dockerAnswerError struct {
	code int
	msg  string
}

func (e dockerAnswerError) Error() string { return fmt.Sprintf("docker: %s (%d)", e.msg, e.code) }

// dockerGetJSON GETs an Engine API path and decodes its JSON answer into v.
func dockerGetJSON(ctx context.Context, path string, timeout time.Duration, v any) error {
	body, err := dockerGet(ctx, path, timeout)
	if err != nil {
		return err
	}
	return json.Unmarshal(body, v)
}

// dockerPort is one port of a container: Public is the host port it is published on (0: not published).
type dockerPort struct {
	Private int    `json:"private"`
	Public  int    `json:"public,omitempty"`
	IP      string `json:"ip,omitempty"`
	Type    string `json:"type"`
}

// dockerContainer is one container of a stack, as the stack sheet shows it.
type dockerContainer struct {
	ID        string       `json:"id"`
	Name      string       `json:"name"`
	Service   string       `json:"service"`
	Image     string       `json:"image"`
	State     string       `json:"state"`            // running, exited, restarting, paused, created, dead
	Status    string       `json:"status"`           // Docker's own words, e.g. "Up 5 minutes (healthy)"
	Health    string       `json:"health,omitempty"` // healthy, unhealthy, starting; empty without a healthcheck
	StartedAt string       `json:"startedAt,omitempty"`
	Restarts  int          `json:"restarts"`
	CPU       float64      `json:"cpu"` // percent, 100 = one core (as docker stats counts it)
	MemUsage  uint64       `json:"memUsage"`
	MemLimit  uint64       `json:"memLimit"`
	Ports     []dockerPort `json:"ports"`
}

// dockerStack is GET /api/pane/docker's answer: the stack of the pane's checkout (Found false: there is none), or
// Err when Docker could not be asked (the chip then says "docker off").
type dockerStack struct {
	Root       string            `json:"root"`
	Project    string            `json:"project,omitempty"`
	Found      bool              `json:"found"`
	Running    int               `json:"running"`
	Total      int               `json:"total"`
	CPU        float64           `json:"cpu"`
	Mem        uint64            `json:"mem"`
	Containers []dockerContainer `json:"containers"`
	Err        string            `json:"err,omitempty"`
}

// dockerPane handles GET /api/pane/docker?session&pane: the stack of the folder the pane works in. That is its
// checkout's root (so a pane in a subfolder still finds the stack), else the pane's own folder.
func (s *server) dockerPane(w http.ResponseWriter, r *http.Request) {
	session, pane, err := paneParams(r)
	if err != nil {
		writeJSON(w, 400, map[string]any{"error": err.Error()})
		return
	}
	p, ok := s.term.pane(session, pane)
	if !ok {
		writeJSON(w, 404, map[string]any{"error": "no such pane"})
		return
	}
	root := p.cwd
	if p.Git != nil && p.Git.Root != "" {
		root = p.Git.Root
	}
	if root == "" {
		writeJSON(w, 200, dockerStack{Containers: []dockerContainer{}})
		return
	}
	writeJSON(w, 200, dockerStackOf(r.Context(), filepath.Clean(root)))
}

// dockerCache keeps each root's stack for dockerCacheFor, so an open sheet in two tabs costs one read.
var dockerCache = struct {
	sync.Mutex
	m map[string]dockerCached
}{m: map[string]dockerCached{}}

type dockerCached struct {
	at time.Time
	v  dockerStack
}

// dockerStackOf returns root's stack, from the cache when it is fresh.
func dockerStackOf(ctx context.Context, root string) dockerStack {
	dockerCache.Lock()
	c, ok := dockerCache.m[root]
	dockerCache.Unlock()
	if ok && time.Since(c.at) < dockerCacheFor {
		return c.v
	}
	v := dockerRead(ctx, root)
	if ctx.Err() != nil { // the page went away mid-read: don't keep its half answer
		return v
	}
	dockerCache.Lock()
	defer dockerCache.Unlock()
	for k, e := range dockerCache.m {
		if time.Since(e.at) > time.Minute {
			delete(dockerCache.m, k)
		}
	}
	dockerCache.m[root] = dockerCached{time.Now(), v}
	return v
}

// dockerListed is one entry of GET /containers/json.
type dockerListed struct {
	ID     string            `json:"Id"`
	Names  []string          `json:"Names"`
	Image  string            `json:"Image"`
	State  string            `json:"State"`
	Status string            `json:"Status"`
	Labels map[string]string `json:"Labels"`
	Ports  []struct {
		IP          string `json:"IP"`
		PrivatePort int    `json:"PrivatePort"`
		PublicPort  int    `json:"PublicPort"`
		Type        string `json:"Type"`
	} `json:"Ports"`
}

// dockerInspect is the part of GET /containers/{id}/json the sheet and the logs route use.
type dockerInspect struct {
	RestartCount int `json:"RestartCount"`
	State        struct {
		StartedAt string `json:"StartedAt"`
		Health    *struct {
			Status string `json:"Status"`
		} `json:"Health"`
	} `json:"State"`
	Config struct {
		Tty    bool              `json:"Tty"`
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
}

// dockerCPU is one CPU sample of GET /containers/{id}/stats.
type dockerCPU struct {
	Usage struct {
		Total  uint64   `json:"total_usage"`
		PerCPU []uint64 `json:"percpu_usage"`
	} `json:"cpu_usage"`
	System uint64 `json:"system_cpu_usage"`
	Online int    `json:"online_cpus"`
}

// dockerStats is the part of GET /containers/{id}/stats?stream=false the sheet uses: two CPU samples a second
// apart, and the memory counters.
type dockerStats struct {
	CPU    dockerCPU `json:"cpu_stats"`
	PreCPU dockerCPU `json:"precpu_stats"`
	Memory struct {
		Usage uint64            `json:"usage"`
		Limit uint64            `json:"limit"`
		Stats map[string]uint64 `json:"stats"`
	} `json:"memory_stats"`
}

// The compose labels that tie a container to its project and folder.
const (
	dockerLabelProject = "com.docker.compose.project"
	dockerLabelDir     = "com.docker.compose.project.working_dir"
	dockerLabelService = "com.docker.compose.service"
)

// dockerRead asks Docker for root's stack: the compose containers whose working folder is root, else (a compose
// file elsewhere, or --project-directory) those of the project named by COMPOSE_PROJECT_NAME in root/.env. Each
// container's inspect and stats run in parallel, at most 8 calls at once (dockerSlots).
func dockerRead(ctx context.Context, root string) dockerStack {
	st := dockerStack{Root: root, Containers: []dockerContainer{}}
	list, err := dockerList(ctx, dockerLabelDir+"="+root)
	if err == nil && len(list) == 0 {
		if name := dockerEnvProject(root); name != "" {
			st.Project = name
			list, err = dockerList(ctx, dockerLabelProject+"="+name)
		}
	}
	if err != nil {
		st.Err = err.Error()
		return st
	}
	st.Containers = make([]dockerContainer, len(list))
	var wg sync.WaitGroup
	for i, l := range list {
		c := &st.Containers[i]
		*c = dockerContainer{ID: l.ID, Image: l.Image, State: l.State, Status: l.Status,
			Service: l.Labels[dockerLabelService], Ports: dockerPorts(l), Name: l.ID[:min(12, len(l.ID))]}
		if len(l.Names) > 0 {
			c.Name = strings.TrimPrefix(l.Names[0], "/")
		}
		st.Project = cmp.Or(st.Project, l.Labels[dockerLabelProject])
		wg.Go(func() {
			var in dockerInspect
			if dockerGetJSON(ctx, "/containers/"+l.ID+"/json", dockerCallTimeout, &in) == nil {
				c.Restarts, c.StartedAt = in.RestartCount, in.State.StartedAt
				if in.State.Health != nil && in.State.Health.Status != "none" {
					c.Health = in.State.Health.Status
				}
			}
		})
		if l.State == "running" { // a stopped container has no CPU or memory to show
			wg.Go(func() {
				var sv dockerStats
				if dockerGetJSON(ctx, "/containers/"+l.ID+"/stats?stream=false", dockerStatsTimeout, &sv) == nil {
					c.CPU, c.MemUsage, c.MemLimit = dockerCPUPercent(sv), dockerMemUsed(sv), sv.Memory.Limit
				}
			})
		}
	}
	wg.Wait()
	slices.SortFunc(st.Containers, func(a, b dockerContainer) int {
		return cmp.Or(cmp.Compare(a.Service, b.Service), cmp.Compare(a.Name, b.Name))
	})
	for _, c := range st.Containers {
		st.Total++
		if c.State == "running" {
			st.Running++
		}
		st.CPU += c.CPU
		st.Mem += c.MemUsage
	}
	st.CPU = math.Round(st.CPU*100) / 100
	st.Found = st.Total > 0
	return st
}

// dockerList lists every container (stopped ones too) carrying the label filter "key=value".
func dockerList(ctx context.Context, label string) ([]dockerListed, error) {
	f, _ := json.Marshal(map[string][]string{"label": {label}})
	var list []dockerListed
	err := dockerGetJSON(ctx, "/containers/json?"+url.Values{"all": {"1"}, "filters": {string(f)}}.Encode(), dockerCallTimeout, &list)
	return list, err
}

// dockerProjectRe is what compose accepts as a project name.
var dockerProjectRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)

// dockerEnvProject reads COMPOSE_PROJECT_NAME from root/.env (the name a worktree's stack runs under when its
// compose file is not in root), or "" when there is none. root may be a folder others can write, hence readSmall.
func dockerEnvProject(root string) string {
	b, err := readSmall(filepath.Join(root, ".env"))
	if err != nil {
		return ""
	}
	name := ""
	for line := range strings.Lines(string(b)) {
		k, v, ok := strings.Cut(strings.TrimPrefix(strings.TrimSpace(line), "export "), "=")
		if !ok || strings.TrimSpace(k) != "COMPOSE_PROJECT_NAME" {
			continue
		}
		v, _, _ = strings.Cut(v, " #") // a trailing comment
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		if dockerProjectRe.MatchString(v) {
			name = v // the last one wins, as in compose
		}
	}
	return name
}

// dockerPorts lists a container's ports once each (Docker repeats a published port for IPv4 and IPv6), in order.
func dockerPorts(l dockerListed) []dockerPort {
	out := []dockerPort{}
	for _, p := range l.Ports {
		dp := dockerPort{Private: p.PrivatePort, Public: p.PublicPort, IP: p.IP, Type: p.Type}
		if !slices.ContainsFunc(out, func(o dockerPort) bool {
			return o.Private == dp.Private && o.Public == dp.Public && o.Type == dp.Type
		}) {
			out = append(out, dp)
		}
	}
	slices.SortFunc(out, func(a, b dockerPort) int { return cmp.Or(a.Private-b.Private, a.Public-b.Public) })
	return out
}

// dockerCPUPercent is docker stats' CPU%: the container's share of the host's CPU time between the two samples,
// times the number of CPUs, so one busy core reads 100.
func dockerCPUPercent(s dockerStats) float64 {
	used := float64(s.CPU.Usage.Total) - float64(s.PreCPU.Usage.Total)
	total := float64(s.CPU.System) - float64(s.PreCPU.System)
	if used <= 0 || total <= 0 {
		return 0
	}
	n := float64(cmp.Or(s.CPU.Online, len(s.CPU.Usage.PerCPU), 1))
	return math.Round(used/total*n*100*100) / 100
}

// dockerMemUsed is docker stats' memory figure: usage less the page cache the kernel can drop (inactive_file on
// cgroup v2, total_inactive_file on v1).
func dockerMemUsed(s dockerStats) uint64 {
	m := s.Memory
	if cache := cmp.Or(m.Stats["total_inactive_file"], m.Stats["inactive_file"]); cache < m.Usage {
		return m.Usage - cache
	}
	return m.Usage
}

// dockerLogLine is one line of a container's log.
type dockerLogLine struct {
	T      string `json:"t"`      // Docker's timestamp, RFC 3339 with nanoseconds
	Stream string `json:"stream"` // out or err
	Text   string `json:"text"`
}

var (
	dockerIDRe    = regexp.MustCompile(`^[a-f0-9]{12,64}$`)
	dockerSinceRe = regexp.MustCompile(`^[0-9]{1,12}(\.[0-9]{1,9})?$`)
	dockerANSIRe  = regexp.MustCompile("\x1b\\[[0-9;?]*[ -/]*[@-~]") // colour and cursor codes, unreadable as text
)

// dockerLogs handles GET /api/docker/logs?id&tail=200&since=<unix>: the last tail lines of a compose container's
// log (since: only what came after). until is the since for the next poll: just after the last line returned, so
// following never repeats a line. A container that no compose project owns is refused: the sheet only ever shows
// a stack's own.
func (s *server) dockerLogs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	id, since := q.Get("id"), q.Get("since")
	if !dockerIDRe.MatchString(id) || (since != "" && !dockerSinceRe.MatchString(since)) {
		writeJSON(w, 400, map[string]any{"error": "bad id or since"})
		return
	}
	tail := 200
	if n, err := strconv.Atoi(q.Get("tail")); err == nil && n > 0 {
		tail = min(n, 2000)
	}
	var in dockerInspect
	if err := dockerGetJSON(r.Context(), "/containers/"+id+"/json", dockerCallTimeout, &in); err != nil {
		code := 502
		if ae, ok := errors.AsType[dockerAnswerError](err); ok && ae.code == 404 {
			code = 404 // a container Docker does not know (gone, or a stale id from the page)
		}
		writeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	if in.Config.Labels[dockerLabelProject] == "" {
		writeJSON(w, 403, map[string]any{"error": "not a compose container"})
		return
	}
	v := url.Values{"stdout": {"1"}, "stderr": {"1"}, "timestamps": {"1"}, "tail": {strconv.Itoa(tail)}}
	if since != "" {
		v.Set("since", since)
	}
	raw, err := dockerGet(r.Context(), "/containers/"+id+"/logs?"+v.Encode(), dockerCallTimeout)
	if err != nil {
		writeJSON(w, 502, map[string]any{"error": err.Error()})
		return
	}
	lines := dockerLogLines(raw, in.Config.Tty)
	until := cmp.Or(since, strconv.FormatInt(time.Now().Unix(), 10))
	if len(lines) > 0 {
		if t, err := time.Parse(time.RFC3339Nano, lines[len(lines)-1].T); err == nil {
			t = t.Add(time.Nanosecond) // Docker's since is inclusive
			until = fmt.Sprintf("%d.%09d", t.Unix(), t.Nanosecond())
		}
	}
	writeJSON(w, 200, map[string]any{"lines": lines, "until": until})
}

// dockerLogLines splits a logs answer into lines. Without a TTY Docker multiplexes stdout and stderr into frames,
// each an 8-byte header (the stream: 1 out, 2 err; three zero bytes; the payload's length, big-endian) and then the
// payload. With a TTY the answer is the terminal's raw output, all of it stdout.
func dockerLogLines(raw []byte, tty bool) []dockerLogLine {
	out := []dockerLogLine{}
	add := func(stream string, b []byte) {
		for line := range strings.Lines(string(b)) {
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				continue
			}
			t, text, _ := strings.Cut(line, " ") // timestamps=1: each line starts with its time
			if len(text) > 8000 {
				text = text[:8000] + "…"
			}
			out = append(out, dockerLogLine{T: t, Stream: stream, Text: dockerANSIRe.ReplaceAllString(text, "")})
		}
	}
	if tty {
		add("out", raw)
		return out
	}
	for len(raw) >= 8 {
		n := int(binary.BigEndian.Uint32(raw[4:8]))
		end := min(8+n, len(raw))
		add(cmp.Or(map[byte]string{2: "err"}[raw[0]], "out"), raw[8:end])
		raw = raw[end:]
	}
	return out
}

package main

import (
	"encoding/json"
	"net/http"
	"os"
	"sync"
)

// GET /api/term/todos: for each agent on the Terminals page, the to-do list it is working through (a Claude's
// TodoWrite, a Codex's update_plan, which its mirrored transcript carries as TodoWrite): its own words, read from its
// transcript, not reported by anyone. The page shows what it's on now and what's left.

func init() { routeHooks = append(routeHooks, todoRoutes) }

// todoRoutes adds the to-do route to the owner's mux.
func todoRoutes(s *server, mux *http.ServeMux) {
	mux.HandleFunc("GET /api/term/todos", s.withSession(s.todoServe))
}

// teamTodo is one item of an agent's own to-do list.
type teamTodo struct {
	Content    string `json:"content"`
	Status     string `json:"status"`               // pending, in_progress, completed
	ActiveForm string `json:"activeForm,omitempty"` // the item said as what's under way ("Writing the tests")
}

// todoSet is an agent's newest to-do list and when it was written.
type todoSet struct {
	Todos []teamTodo `json:"todos"`
	T     int64      `json:"t"`
}

// todoCache keeps each transcript's newest to-do list, re-reading a transcript only when the file has grown.
type todoCache struct {
	mu sync.Mutex
	m  map[string]todoSeen
}

// todoSeen is a cached to-do list and the transcript size it was read at.
type todoSeen struct {
	size int64
	set  todoSet
}

// todos is the process-wide to-do list cache.
var todos = &todoCache{m: map[string]todoSeen{}}

// of returns the newest to-do list in the transcript at path.
func (c *todoCache) of(path string) todoSet {
	fi, err := os.Stat(path)
	if err != nil {
		return todoSet{}
	}
	c.mu.Lock()
	seen, ok := c.m[path]
	c.mu.Unlock()
	if ok && seen.size == fi.Size() {
		return seen.set
	}
	ts, t := lastTodos(path)
	set := todoSet{ts, t}
	c.mu.Lock()
	c.m[path] = todoSeen{fi.Size(), set}
	c.mu.Unlock()
	return set
}

// lastTodos returns the newest to-do list in a transcript's tail and when it was written (nil when the agent never
// kept one).
func lastTodos(path string) ([]teamTodo, int64) {
	ls, _, _ := readTail(path, 2<<20)
	items, _ := parseChat(ls)
	for i := len(items) - 1; i >= 0; i-- {
		if items[i].Name != "TodoWrite" || items[i].In == "" {
			continue
		}
		var in struct {
			Todos []teamTodo `json:"todos"`
		}
		if json.Unmarshal([]byte(items[i].In), &in) == nil && len(in.Todos) > 0 {
			return in.Todos, items[i].T
		}
	}
	return nil, 0
}

// todoServe handles GET /api/term/todos: {"sessions": {<session>: {"agents": {<session>:<pane>: todoSet}}}}, every
// session listed, an agent only when it keeps a list.
func (s *server) todoServe(w http.ResponseWriter, r *http.Request) {
	out := map[string]any{}
	for _, se := range s.term.listing().Sessions {
		agents := map[string]todoSet{}
		for _, tb := range se.Tabs {
			for _, p := range tb.Panes {
				full, ok := s.term.pane(se.Name, p.ID)
				if !ok || full.Agent == nil || full.Agent.path == "" {
					continue
				}
				if set := todos.of(full.Agent.path); len(set.Todos) > 0 {
					agents[se.Name+":"+itoa(p.ID)] = set
				}
			}
		}
		out[se.Name] = map[string]any{"agents": agents}
	}
	writeJSON(w, 200, map[string]any{"sessions": out})
}

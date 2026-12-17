"""Makes testdata/devin/sessions.db and sessions.db-wal: a made-up Devin CLI session store (the tables and columns
Devin 3000.17 writes) for sqlite_test.go and devin_test.go. The first part of the conversation is in the database
file, the rest only in its write-ahead log, so a test reads the first part with the log moved away and all of it
with the log back. Small pages, a long message and another session's rows make the reader follow interior pages
and overflow pages. Run: python3 testdata/devin/make.py"""
import json, os, shutil, sqlite3, tempfile

here = os.path.dirname(os.path.abspath(__file__))
tmp = tempfile.mkdtemp()
db = os.path.join(tmp, "sessions.db")
con = sqlite3.connect(db, isolation_level=None)
con.execute("pragma page_size=1024")
con.execute("pragma journal_mode=wal")
con.execute("pragma wal_autocheckpoint=0")
con.executescript("""
CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, backend_type TEXT NOT NULL,
  model TEXT NOT NULL, agent_mode TEXT NOT NULL, created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL,
  title TEXT, main_chain_id INTEGER, shell_last_seen_index INTEGER DEFAULT 0, cogs_json TEXT, workspace_dirs TEXT,
  hidden INTEGER NOT NULL DEFAULT 0, metadata TEXT);
CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id INTEGER NOT NULL,
  parent_node_id INTEGER, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL, metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id), UNIQUE(session_id, node_id));
CREATE INDEX idx_message_nodes_session ON message_nodes(session_id);
""")

T0 = 1797000000
S, CWD = "brisk-otter", "/home/u/repo"


def msg(role, content="", source="", calls=None, call_id=None, user=None, thinking=None, metrics=None, finish=None,
        ok=True, exit_code=None, op="unknown", mid=None):
    m = {"message_id": mid, "role": role, "content": content,
         "metadata": {"is_user_input": user, "finish_reason": finish, "metrics": metrics,
                      "created_at": "", "telemetry": {"source": source or role, "operation": op}}}
    if calls:
        m["tool_calls"] = [{"id": i, "name": n, "arguments": a, "index": k, "kind": "function"}
                           for k, (i, n, a) in enumerate(calls)]
    if call_id:
        m["tool_call_id"] = call_id
        ext = {"chisel/tool_result_meta": {"kind": "execute", "success": ok}}
        if exit_code is not None:
            ext["chisel/terminal_output"] = {"text": content, "exit": {"exit_code": exit_code}}
        m["metadata"]["extensions"] = ext
    if thinking:
        m["thinking"] = {"thinking": thinking, "signature": "", "signature_type": ""}
    if role == "assistant":  # written by swe-2-1-xhigh; the owner has since picked swe-2-high with /model
        m["metadata"]["generation_model"] = "swe-2-1-xhigh"
    return m


def node(n, parent, m, summarized_from=None, other=False):
    m["metadata"]["created_at"] = "2026-12-12T10:%02d:%02dZ" % (n // 60, n % 60)
    m["message_id"] = m["message_id"] or "m%d" % n
    md = json.dumps({"summarized_from": summarized_from}) if summarized_from is not None else None
    con.execute("insert into message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata)"
                " values (?,?,?,?,?,?)", ("quiet-heron" if other else S, n, parent, json.dumps(m), T0 + n, md))


def filler(k):  # another session's rows between ours: the rowids are not the node ids
    for i in range(k):
        node(1000 + filler.n, None, msg("assistant", "x" * 200), other=True)
        filler.n += 1


filler.n = 0

con.execute("begin")
con.execute("insert into sessions (id, working_directory, backend_type, model, agent_mode, created_at, "
            "last_activity_at, title, main_chain_id) values (?,?,?,?,?,?,?,?,?)",
            (S, CWD, "windsurf", "swe-2-high", "bypass", T0, T0, "Fix the login bug", 9))
con.execute("insert into sessions (id, working_directory, backend_type, model, agent_mode, created_at, "
            "last_activity_at, title, main_chain_id) values (?,?,?,?,?,?,?,?,?)",
            ("quiet-heron", "/home/u/other", "windsurf", "swe-2-high", "bypass", T0, T0, "Other", 1000))
filler(120)
node(0, None, msg("system", "You are Devin.", "sysprompt", op="normal"))
node(1, 0, msg("system", "<rules/>", "rules"))
node(2, 1, msg("user", "Fix the login bug", "user", user=True))
ls = [("exec:0#a", "exec", {"command": "ls"})]
metrics4 = {"input_tokens": 100, "output_tokens": 20, "cache_read_tokens": 11900, "context_input_tokens": 12000}
node(3, 2, msg("assistant", "", "assistant", calls=ls, metrics=metrics4, mid="m4"))  # Devin saves each reply twice: this one is off the chain
filler(40)
node(4, 2, msg("assistant", "Looking around.", "assistant", calls=ls, thinking="Where is the login code?",
               metrics=metrics4, mid="m4"))
node(5, 4, msg("tool", "login.go\nmain.go", "tool_result", call_id="exec:0#a", exit_code=0))
long_new = "func login() error {\n" + "\treturn nil // ok\n" * 200 + "}\n"  # spills onto overflow pages
node(6, 5, msg("assistant", "", "assistant", calls=[("read:1#b", "read", {"file_path": CWD + "/login.go"}),
                                                    ("edit:2#c", "edit", {"file_path": CWD + "/login.go",
                                                                          "old_string": "bug", "new_string": long_new})]))
node(7, 6, msg("tool", "<file-view/>", "tool_result", call_id="read:1#b"))
node(8, 7, msg("tool", "The file was edited.", "tool_result", call_id="edit:2#c"))
node(9, 8, msg("assistant", "Fixed it.", "assistant", finish="stop",
               metrics={"input_tokens": 50, "output_tokens": 5, "cache_read_tokens": 14950,
                        "context_input_tokens": 15000}))
node(10, None, msg("system", "You are a subagent of Devin.", "sysprompt", op="subagent_general"))
node(11, 10, msg("user", "Check the tests", "subagent_task", user=True, op="prompt"))
node(12, 11, msg("assistant", "Tests pass.", "assistant", finish="stop"))
filler(120)
con.execute("commit")
con.execute("pragma wal_checkpoint(TRUNCATE)")  # all of the above into the database file

con.execute("begin")
node(13, 9, msg("user", "Now add a test", "user", user=True))
node(14, 13, msg("assistant", "", "assistant", calls=[("exec:3#d", "exec", {"command": "go test ./..."})]))
node(15, 14, msg("tool", "FAIL login_test.go", "tool_result", call_id="exec:3#d", exit_code=1))
node(16, None, msg("system", "You are a Summarizer.", "system"))
node(17, 16, msg("assistant", "<summary>...</summary>", "assistant"), summarized_from=15)
node(18, 1, msg("system", "<available_skills/>", "skills", op="available"))
node(19, 18, msg("system", "You are continuing work from a previous conversation thread.", "compaction",
                 op="summary"), summarized_from=15)
node(20, 19, msg("assistant", "", "assistant", calls=[("todo_write:4#e", "todo_write", {"todos": [
    {"content": "Write the test", "status": "in_progress"}, {"content": "Run it", "status": "pending"}]})]))
node(21, 20, msg("tool", "Todos updated", "tool_result", call_id="todo_write:4#e"))
node(22, 21, msg("assistant", "", "assistant", calls=[("ask_user_question:5#f", "ask_user_question", {"questions": [
    {"question": "Table test or one case?", "header": "Shape",
     "options": [{"label": "Table", "description": "Several cases"}, {"label": "One", "description": "Just one"}]}]})]))
con.execute("update sessions set main_chain_id = 22, title = 'Fix the login bug and add a test', "
            "last_activity_at = ? where id = ?", (T0 + 22, S))
con.execute("commit")

for f in ("sessions.db", "sessions.db-wal"):  # copied while the connection is open: closing would checkpoint
    shutil.copy(os.path.join(tmp, f), os.path.join(here, f))
con.close()
shutil.rmtree(tmp)

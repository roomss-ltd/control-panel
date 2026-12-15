package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// devinStore copies the made-up Devin store (testdata/devin, made by make.py) into a temporary folder: the database
// file, and its write-ahead log if wal is set. It returns the database's path.
func devinStore(t *testing.T, wal bool) string {
	t.Helper()
	dir := t.TempDir()
	files := []string{"sessions.db"}
	if wal {
		files = append(files, "sessions.db-wal")
	}
	for _, f := range files {
		b, err := os.ReadFile(filepath.Join("testdata", "devin", f))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, f), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return filepath.Join(dir, "sessions.db")
}

// nodesOf reads every row of message_nodes after rowid after: its count, the highest rowid, and our session's
// main_chain_id.
func nodesOf(t *testing.T, path string, w *sqliteWAL, after int64) (n int, last int64, head any) {
	t.Helper()
	f, err := sqliteOpen(path, w)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	root, err := f.table("message_nodes")
	if err != nil || root == 0 {
		t.Fatalf("message_nodes: root %d, %v", root, err)
	}
	if err := f.scan(root, after, func(r sqliteRow) bool { n, last = n+1, r.ID; return true }); err != nil {
		t.Fatal(err)
	}
	sroot, _ := f.table("sessions")
	f.scan(sroot, 0, func(r sqliteRow) bool {
		if r.Cols[0] == "brisk-otter" {
			head = r.Cols[8]
		}
		return true
	})
	return n, last, head
}

func TestSQLiteReadsTheDatabaseAndItsLog(t *testing.T) {
	var w sqliteWAL
	if n, last, head := nodesOf(t, devinStore(t, false), &w, 0); n != 293 || last != 293 || head != int64(9) {
		t.Fatalf("database file alone: %d rows, last %d, head %v; want 293, 293, 9", n, last, head)
	}
	w = sqliteWAL{}
	path := devinStore(t, true)
	if n, last, head := nodesOf(t, path, &w, 0); n != 303 || last != 303 || head != int64(22) {
		t.Fatalf("with its log: %d rows, last %d, head %v; want 303, 303, 22 (the log's newer pages)", n, last, head)
	}
	if n, last, _ := nodesOf(t, path, &w, 290); n != 13 || last != 303 {
		t.Fatalf("after rowid 290: %d rows, last %d; want the 13 after it", n, last)
	}
}

func TestSQLiteFollowsOverflowPagesAndFindsARowByID(t *testing.T) {
	var w sqliteWAL
	f, err := sqliteOpen(devinStore(t, true), &w)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	root, _ := f.table("message_nodes")
	r, err := f.get(root, 167) // node 6: a reply with a long edit, longer than a page
	if err != nil || r == nil {
		t.Fatalf("get 167: %v %v", r, err)
	}
	msg, _ := r.Cols[4].(string)
	if r.Cols[1] != "brisk-otter" || r.Cols[2] != int64(6) || len(msg) != 4555 || !strings.HasSuffix(msg, "}") {
		t.Fatalf("row 167: session %v node %v, message %d bytes ending %q", r.Cols[1], r.Cols[2], len(msg), msg[max(0, len(msg)-10):])
	}
	if r, err := f.get(root, 9999); r != nil || err != nil {
		t.Fatalf("a rowid that isn't there: %v %v", r, err)
	}
}

func TestSQLiteIgnoresAFrameThatDoesNotCheckOut(t *testing.T) {
	path := devinStore(t, true)
	var w sqliteWAL
	if n, _, _ := nodesOf(t, path, &w, 0); n != 303 {
		t.Fatalf("%d rows", n)
	}
	// a frame being written: the log's salts, a commit mark, but a checksum that doesn't match its page
	b, _ := os.ReadFile(path + "-wal")
	frame := append([]byte(nil), b[32:32+24+1024]...)
	frame[4], frame[24+100] = 1, frame[24+100]^0xff
	os.WriteFile(path+"-wal", append(b, frame...), 0o600)
	if n, _, head := nodesOf(t, path, &w, 0); n != 303 || head != int64(22) {
		t.Fatalf("with a torn frame: %d rows, head %v", n, head)
	}
	// started over (new salts): read from scratch, not from the last read's place
	b[16]++
	os.WriteFile(path+"-wal", b, 0o600)
	if n, _, head := nodesOf(t, path, &w, 0); n != 293 || head != int64(9) {
		t.Fatalf("a log whose frames no longer match its header: %d rows, head %v; want the database file's", n, head)
	}
}

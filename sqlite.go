package main

import (
	"encoding/binary"
	"errors"
	"io"
	"math"
	"os"
)

// A read-only reader for the few SQLite tables the panel reads (Devin's sessions.db, devin.go), straight from the
// database file and its write-ahead log: the panel has no SQLite library (standard library only). It walks table
// b-trees by rowid and decodes their records, and nothing more: no SQL, no indexes, no writes, no locks. It takes
// no lock, so a page the writer changes while it reads can make a read fail or miss a new row; the caller reads
// again on its next tick. The file format: https://www.sqlite.org/fileformat2.html

// sqliteWAL is what was learned from a database's write-ahead log, kept between reads so each read only checks the
// frames written since: for each page, where its newest committed copy is.
type sqliteWAL struct {
	salt  [2]uint32
	big   bool             // the checksums are of big-endian words
	off   int64            // the end of the last committed frame read
	sum   [2]uint32        // the running checksum at off
	pages map[uint32]int64 // page number → offset of its newest committed copy's data
}

// sqliteFile is one read of a database: its files, open for the read, and its page geometry.
type sqliteFile struct {
	db, wal  *os.File
	w        *sqliteWAL
	pageSize int64
	usable   int64 // a page's size less the bytes reserved at its end
	budget   int   // pages left to read: a b-tree caught mid-change can point in a loop
}

var errSQLite = errors.New("sqlite: not a database this reader can read")

// sqliteOpen opens a database for one read, bringing w (kept by the caller between reads) up to date with its log.
func sqliteOpen(path string, w *sqliteWAL) (*sqliteFile, error) {
	db, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	h := make([]byte, 100)
	if _, err := db.ReadAt(h, 0); err != nil || string(h[:16]) != "SQLite format 3\x00" || binary.BigEndian.Uint32(h[56:]) > 1 {
		db.Close()
		return nil, errSQLite // UTF-8 only (0: an empty database, which says none yet)
	}
	f := &sqliteFile{db: db, w: w, pageSize: int64(binary.BigEndian.Uint16(h[16:])), budget: 1 << 20}
	if f.pageSize == 1 {
		f.pageSize = 65536
	}
	f.usable = f.pageSize - int64(h[20])
	if wal, err := os.Open(path + "-wal"); err == nil {
		f.wal = wal
		f.readWAL()
	} else {
		*w = sqliteWAL{}
	}
	return f, nil
}

// Close closes the read's files.
func (f *sqliteFile) Close() {
	f.db.Close()
	if f.wal != nil {
		f.wal.Close()
	}
}

// readWAL reads the log's frames written since the last read (all of it if the log was started over: new salts)
// and keeps each page's newest copy from a committed transaction. A frame that doesn't check out (a transaction
// still being written, the remains of an older log) ends the reading.
func (f *sqliteFile) readWAL() {
	w := f.w
	h := make([]byte, 32)
	if _, err := f.wal.ReadAt(h, 0); err != nil {
		*w = sqliteWAL{}
		return
	}
	magic := binary.BigEndian.Uint32(h)
	salt := [2]uint32{binary.BigEndian.Uint32(h[16:]), binary.BigEndian.Uint32(h[20:])}
	if magic&^1 != 0x377f0682 || int64(binary.BigEndian.Uint32(h[8:])) != f.pageSize {
		*w = sqliteWAL{}
		return
	}
	if w.pages == nil || w.salt != salt {
		*w = sqliteWAL{salt: salt, big: magic&1 == 1, off: 32, pages: map[uint32]int64{}}
		w.sum = walSum(w.big, [2]uint32{}, h[:24])
		if w.sum != [2]uint32{binary.BigEndian.Uint32(h[24:]), binary.BigEndian.Uint32(h[28:])} {
			*w = sqliteWAL{}
			return
		}
	}
	frame := make([]byte, 24+f.pageSize)
	pending := map[uint32]int64{}
	sum := w.sum
	for off := w.off; ; off += int64(len(frame)) {
		if _, err := f.wal.ReadAt(frame, off); err != nil {
			return
		}
		if binary.BigEndian.Uint32(frame[8:]) != salt[0] || binary.BigEndian.Uint32(frame[12:]) != salt[1] {
			return
		}
		sum = walSum(w.big, walSum(w.big, sum, frame[:8]), frame[24:])
		if sum != [2]uint32{binary.BigEndian.Uint32(frame[16:]), binary.BigEndian.Uint32(frame[20:])} {
			return
		}
		pending[binary.BigEndian.Uint32(frame)] = off + 24
		if binary.BigEndian.Uint32(frame[4:]) != 0 { // a commit: its transaction is whole
			for p, o := range pending {
				w.pages[p] = o
			}
			clear(pending)
			w.off, w.sum = off+int64(len(frame)), sum
		}
	}
}

// walSum continues the log's checksum over b (a multiple of 8 bytes).
func walSum(big bool, s [2]uint32, b []byte) [2]uint32 {
	order := binary.ByteOrder(binary.LittleEndian)
	if big {
		order = binary.BigEndian
	}
	for i := 0; i+8 <= len(b); i += 8 {
		s[0] += order.Uint32(b[i:]) + s[1]
		s[1] += order.Uint32(b[i+4:]) + s[0]
	}
	return s
}

// page reads page n (from 1): its newest committed copy in the log, else the database file's.
func (f *sqliteFile) page(n uint32) ([]byte, error) {
	if f.budget--; f.budget < 0 || n == 0 {
		return nil, errSQLite
	}
	b := make([]byte, f.pageSize)
	var err error
	if o, ok := f.w.pages[n]; ok && f.wal != nil {
		_, err = f.wal.ReadAt(b, o)
	} else {
		_, err = f.db.ReadAt(b, int64(n-1)*f.pageSize)
	}
	if err == io.EOF {
		err = errSQLite
	}
	return b, err
}

// varint reads an SQLite varint at b[i:]: the value and its length (0 if b ends first).
func varint(b []byte, i int) (uint64, int) {
	var v uint64
	for n := 0; n < 9; n++ {
		if i+n >= len(b) {
			return 0, 0
		}
		c := b[i+n]
		if n == 8 {
			return v<<8 | uint64(c), 9
		}
		v = v<<7 | uint64(c&0x7f)
		if c < 0x80 {
			return v, n + 1
		}
	}
	return v, 9
}

// sqliteRow is one row of a table: its rowid and its columns (nil, int64, float64, string or []byte).
type sqliteRow struct {
	ID   int64
	Cols []any
}

// scan calls fn for each row of the table rooted at page root whose rowid is above after, in rowid order, skipping
// whole subtrees at or below it (so a table that only grows is read from where the last read stopped). fn returns
// false to stop.
func (f *sqliteFile) scan(root uint32, after int64, fn func(sqliteRow) bool) error {
	_, err := f.walk(root, after, fn, 0)
	return err
}

// walk is scan below one page; false: stopped by fn.
func (f *sqliteFile) walk(n uint32, after int64, fn func(sqliteRow) bool, depth int) (bool, error) {
	b, err := f.page(n)
	if err != nil || depth > 20 {
		return false, cmpErr(err)
	}
	h := 0
	if n == 1 {
		h = 100 // page 1 starts with the database header
	}
	cells := int(binary.BigEndian.Uint16(b[h+3:]))
	switch b[h] {
	case 0x05: // interior: each cell is a child holding the rowids up to its key; the rest are in the right-most child
		for i := 0; i < cells; i++ {
			c := int(binary.BigEndian.Uint16(b[h+12+2*i:]))
			if c+4 > len(b) {
				return false, errSQLite
			}
			key, _ := varint(b, c+4)
			if int64(key) <= after {
				continue
			}
			if more, err := f.walk(binary.BigEndian.Uint32(b[c:]), after, fn, depth+1); !more || err != nil {
				return more, err
			}
		}
		return f.walk(binary.BigEndian.Uint32(b[h+8:]), after, fn, depth+1)
	case 0x0d: // leaf
		for i := 0; i < cells; i++ {
			row, err := f.cell(b, int(binary.BigEndian.Uint16(b[h+8+2*i:])), after)
			if err != nil {
				return false, err
			}
			if row != nil && !fn(*row) {
				return false, nil
			}
		}
		return true, nil
	}
	return false, errSQLite
}

// cmpErr is err, or errSQLite for a read cut short with none.
func cmpErr(err error) error {
	if err == nil {
		return errSQLite
	}
	return err
}

// get reads the row with the given rowid from the table rooted at page root (nil if there is none).
func (f *sqliteFile) get(root uint32, id int64) (*sqliteRow, error) {
	n := root
	for depth := 0; depth <= 20; depth++ {
		b, err := f.page(n)
		if err != nil {
			return nil, err
		}
		h := 0
		if n == 1 {
			h = 100
		}
		cells := int(binary.BigEndian.Uint16(b[h+3:]))
		switch b[h] {
		case 0x05:
			n = binary.BigEndian.Uint32(b[h+8:])
			for i := 0; i < cells; i++ {
				c := int(binary.BigEndian.Uint16(b[h+12+2*i:]))
				if c+4 > len(b) {
					return nil, errSQLite
				}
				if key, _ := varint(b, c+4); int64(key) >= id {
					n = binary.BigEndian.Uint32(b[c:])
					break
				}
			}
		case 0x0d:
			for i := 0; i < cells; i++ {
				c := int(binary.BigEndian.Uint16(b[h+8+2*i:]))
				if _, l := varint(b, c); l > 0 {
					if rid, _ := varint(b, c+l); int64(rid) == id {
						return f.cell(b, c, id-1)
					}
				}
			}
			return nil, nil
		default:
			return nil, errSQLite
		}
	}
	return nil, errSQLite
}

// cell decodes the leaf cell at b[c:] (nil if its rowid is at or below after): its payload, with the part that
// spilled onto overflow pages, as a record.
func (f *sqliteFile) cell(b []byte, c int, after int64) (*sqliteRow, error) {
	size, l1 := varint(b, c)
	rid, l2 := varint(b, c+l1)
	if l1 == 0 || l2 == 0 {
		return nil, errSQLite
	}
	if int64(rid) <= after {
		return nil, nil
	}
	p, u := int64(size), f.usable
	local := p
	if x := u - 35; p > x {
		m := (u-12)*32/255 - 23
		local = m + (p-m)%(u-4)
		if local > x {
			local = m
		}
	}
	at := c + l1 + l2
	if at+int(local) > len(b) {
		return nil, errSQLite
	}
	pay := append(make([]byte, 0, p), b[at:at+int(local)]...)
	if local < p {
		if at+int(local)+4 > len(b) {
			return nil, errSQLite
		}
		for next := binary.BigEndian.Uint32(b[at+int(local):]); int64(len(pay)) < p; {
			o, err := f.page(next)
			if err != nil {
				return nil, err
			}
			next = binary.BigEndian.Uint32(o)
			pay = append(pay, o[4:min(int64(len(o)), 4+p-int64(len(pay)))]...)
		}
	}
	cols, err := record(pay)
	return &sqliteRow{ID: int64(rid), Cols: cols}, err
}

// record decodes a record: a header of serial types, then the values.
func record(b []byte) ([]any, error) {
	hs, l := varint(b, 0)
	if l == 0 || int(hs) > len(b) {
		return nil, errSQLite
	}
	var cols []any
	body := int(hs)
	for i := l; i < int(hs); {
		t, n := varint(b, i)
		if n == 0 {
			return nil, errSQLite
		}
		i += n
		var size int
		switch {
		case t <= 4:
			size = int(t)
		case t == 5:
			size = 6
		case t == 6 || t == 7:
			size = 8
		case t >= 12:
			size = int(t-12) / 2
		}
		if body+size > len(b) {
			return nil, errSQLite
		}
		v := b[body : body+size]
		body += size
		switch {
		case t == 0:
			cols = append(cols, nil)
		case t <= 6:
			x := int64(int8(v[0])) // big-endian two's complement of 1 to 8 bytes
			for _, c := range v[1:] {
				x = x<<8 | int64(c)
			}
			cols = append(cols, x)
		case t == 7:
			cols = append(cols, math.Float64frombits(binary.BigEndian.Uint64(v)))
		case t == 8, t == 9:
			cols = append(cols, int64(t-8))
		case t >= 12 && t%2 == 0:
			cols = append(cols, append([]byte(nil), v...))
		case t >= 13:
			cols = append(cols, string(v))
		default:
			return nil, errSQLite
		}
	}
	return cols, nil
}

// sqliteTable is a table's root page, from the schema table on page 1 (0 if there is no such table).
func (f *sqliteFile) table(name string) (uint32, error) {
	var root uint32
	err := f.scan(1, 0, func(r sqliteRow) bool {
		if len(r.Cols) >= 4 && r.Cols[0] == "table" && r.Cols[1] == name {
			if n, ok := r.Cols[3].(int64); ok {
				root = uint32(n)
			}
			return false
		}
		return true
	})
	return root, err
}

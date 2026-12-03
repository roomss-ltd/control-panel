package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestDocFileReMedia: the chat offers file cards for slides, OpenDocument files, RTF, audio and video too (the
// viewer opens them all), still case-insensitively, and still not for code or look-alike extensions.
func TestDocFileReMedia(t *testing.T) {
	for _, name := range []string{
		"deck.pptx", "letter.odt", "budget.ods", "talk.odp", "memo.rtf",
		"voice.mp3", "take.wav", "memo.m4a", "loop.ogg", "master.flac",
		"demo.mp4", "clip.webm", "screen.MOV", "~/out/Song.MP3", "/tmp/a/b.webm",
		"report.pdf", "sheet.xlsx", "notes.md", // the old ones still match
	} {
		if !docFileRe.MatchString(name) {
			t.Errorf("%q should be a file card", name)
		}
	}
	for _, name := range []string{"main.go", "song.mp3x", "movie.mp", "x.ppt.bak", ".mp4", "notes.wavy"} {
		if docFileRe.MatchString(name) {
			t.Errorf("%q should not be a file card", name)
		}
	}

	// and a message naming a fresh recording and a deck hands both over
	work := t.TempDir()
	for _, p := range []string{"out/voice.mp3", "out/deck.pptx"} {
		os.MkdirAll(filepath.Join(work, filepath.Dir(p)), 0o755)
		os.WriteFile(filepath.Join(work, p), []byte("x"), 0o644)
	}
	got := mentionedFiles("Recorded `out/voice.mp3` and built out/deck.pptx.", work, t.TempDir(), time.Now().Unix())
	if want := filepath.Join(work, "out/voice.mp3") + "," + filepath.Join(work, "out/deck.pptx"); strings.Join(got, ",") != want {
		t.Fatalf("mentionedFiles = %q, want %q", got, want)
	}
}

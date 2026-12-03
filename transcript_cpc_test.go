package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// cpcTextLine is a transcript line with one assistant text block.
func cpcTextLine(t *testing.T, text string) []byte {
	t.Helper()
	b, err := json.Marshal(map[string]any{"type": "assistant", "timestamp": "2026-09-30T01:00:00.000Z",
		"message": map[string]any{"content": []map[string]any{{"type": "text", "text": text}}}})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// TestChatKeepsComponentText: a reply carrying a fenced block (a component's body) reaches the chat whole up to
// 256 KB; any other text is still cut at 16,000 characters.
func TestChatKeepsComponentText(t *testing.T) {
	block := "Here it is:\n\n```cp:chart\n{\"labels\":[\"" + strings.Repeat("x", 100<<10) + "\"]}\n```\n\nDone."
	plain := strings.Repeat("words ", 5000)
	huge := "```cp:snap\n" + strings.Repeat("<p>y</p>\n", 40<<10) + "```"
	items, _ := parseChat([][]byte{cpcTextLine(t, block), cpcTextLine(t, plain), cpcTextLine(t, huge)})
	if len(items) != 3 {
		t.Fatalf("items = %d", len(items))
	}
	if items[0].Text != block {
		t.Fatalf("the component reply was cut: %d of %d bytes", len(items[0].Text), len(block))
	}
	if n := len(items[1].Text); n > 16000 || n < 15000 {
		t.Fatalf("plain text kept %d bytes, want the 16000 cut", n)
	}
	if n := len(items[2].Text); n > 256<<10 || n < 250<<10 {
		t.Fatalf("an over-size block kept %d bytes, want the 256 KB cut", n)
	}
}

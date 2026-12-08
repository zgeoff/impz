package hostname

import (
	"strings"
	"testing"

	"gotest.tools/v3/assert"
)

func TestValid(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want bool
	}{
		{"a plain name", "web", true},
		{"an underscore", "node_1", true},
		{"a leading dash", "-web", true},
		{"dots", "web.fork.internal", true},
		{"a non-ASCII letter", "web-förk", true},
		{"64 bytes", strings.Repeat("a", 64), true},
		{"an empty name", "", false},
		{"65 bytes", strings.Repeat("a", 65), false},
		{"a space", "web fork", false},
		{"a tab", "web\tfork", false},
		{"a newline", "web\n127.0.0.1 evil", false},
		{"a control character", "web\x07fork", false},
		{"a delete character", "web\x7ffork", false},
		{"a Unicode space", "web fork", false},
		{"bytes that are not UTF-8", "web-f\xf6rk", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, Valid(tt.in), tt.want)
		})
	}
}

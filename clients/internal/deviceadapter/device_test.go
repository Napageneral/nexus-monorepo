package deviceadapter

import "testing"

func TestSanitizeToken(t *testing.T) {
	for input, want := range map[string]string{
		"":            "default",
		" ._- ":       "default",
		"  A_B.c/9  ": "a_b.c-9",
		"A☃B":         "a-b",
		"one  two":    "one--two",
	} {
		if got := sanitizeToken(input); got != want {
			t.Errorf("sanitizeToken(%q) = %q, want %q", input, got, want)
		}
	}
}

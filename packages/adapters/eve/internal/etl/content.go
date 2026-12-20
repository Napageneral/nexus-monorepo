package etl

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// normalizePhoneNumber mirrors ChatStats' normalize_phone_number():
// - remove all non-digit chars
// - if 11 digits starting with 1, drop the leading 1 (US numbers)
func normalizePhoneNumber(phone string) string {
	digits := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, phone)

	// If it's a US number (11 digits starting with 1), remove the leading 1
	if len(digits) == 11 && strings.HasPrefix(digits, "1") {
		return digits[1:]
	}
	return digits
}

func normalizeIdentifier(identifier string) (normalized string, typ string) {
	id := strings.TrimSpace(identifier)
	if id == "" {
		return "", "phone"
	}
	if strings.Contains(id, "@") {
		return strings.ToLower(id), "email"
	}
	return normalizePhoneNumber(id), "phone"
}

// decodeAttributedBody mirrors the (admittedly hacky) ChatStats decode_attributed_body()
// behavior, which is optimized for the common macOS Messages typedstream payloads.
//
// This is intentionally not a full NSAttributedString decoder; it is a pragmatic
// extraction of the embedded NSString content that ChatStats relied on.
func decodeAttributedBody(attributedBody []byte) string {
	// NOTE: Python used .decode('utf-8', errors='surrogateescape') and then searched
	// for ASCII markers. In Go, treating bytes as string preserves raw bytes for
	// substring search of ASCII markers.
	s := string(attributedBody)

	// Take everything before NSNumber
	s, _, found := strings.Cut(s, "NSNumber")
	if !found {
		return ""
	}

	// Take everything after NSString
	_, s, found = strings.Cut(s, "NSString")
	if !found {
		return ""
	}

	// Take everything before NSDictionary
	s, _, found = strings.Cut(s, "NSDictionary")
	if !found {
		return ""
	}

	// ChatStats slices [6:-12] and then .strip()
	runes := []rune(s)
	if len(runes) < 6+12 {
		return strings.TrimSpace(s)
	}
	s = string(runes[6 : len(runes)-12])
	return strings.TrimSpace(s)
}

// cleanMessageContent mirrors ChatStats _clean_message_content().
func cleanMessageContent(content string) string {
	// Keep printable characters, tabs and newlines, excluding object and
	// replacement characters. The printable check also drops NUL and U+0001.
	cleaned := strings.Map(func(r rune) rune {
		if r == '\uFFFC' || r == utf8.RuneError {
			return -1
		}
		if unicode.IsPrint(r) || r == '\n' || r == '\t' {
			return r
		}
		return -1
	}, content)
	cleaned = strings.TrimSpace(cleaned)
	if rest, ok := strings.CutPrefix(cleaned, "="); ok {
		if next, _ := utf8.DecodeRuneInString(rest); unicode.IsLetter(next) {
			return strings.TrimSpace(rest)
		}
	}
	return cleaned
}

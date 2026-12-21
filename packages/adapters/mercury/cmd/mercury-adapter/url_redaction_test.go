package main

import (
	"strings"
	"testing"
)

func TestMercuryBaseURLErrorOmitsCredentials(t *testing.T) {
	for _, raw := range []string{
		"https://user:dummy-password@example.invalid:bad/api",
		"https://example.invalid/%zz?access_token=dummy-token",
		"https://user:dummy-password@example.invalid/",
		officialMercuryBaseURL + "?api_key=dummy-key",
	} {
		got, err := validatedMercuryBaseURL(raw, false)
		if err == nil || got != "" {
			t.Fatal("expected an invalid base URL to be rejected")
		}
		if strings.Contains(err.Error(), "dummy-") || !strings.Contains(err.Error(), "Mercury base URL") {
			t.Error("expected a safe, identifiable Mercury base URL error")
		}
	}
}

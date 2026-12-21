package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestArchiveCleanup(t *testing.T) {
	t.Parallel()
	source := t.TempDir()
	out := filepath.Join(t.TempDir(), "release.tar.gz")
	// A single path component over 100 bytes cannot be represented in USTAR.
	long := filepath.Join(source, strings.Repeat("a", 101))
	if err := os.WriteFile(long, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := writeArchive(source, out, []string{filepath.Base(long)}); err == nil || !strings.Contains(err.Error(), "add ") {
		t.Fatalf("expected entry error, got %v", err)
	}
	if _, err := os.Stat(out); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("partial archive still present or inaccessible: %v", err)
	}
	if err := os.Rename(long, filepath.Join(source, "short")); err != nil {
		t.Fatal(err)
	}
	if err := writeArchive(source, out, []string{"short"}); err != nil {
		t.Fatal(err)
	}
	if err := writeArchive(source, out, []string{"short"}); !errors.Is(err, os.ErrExist) {
		t.Fatalf("expected existing output to be protected, got %v", err)
	}
	if info, err := os.Stat(out); err != nil || info.Size() == 0 {
		t.Fatalf("lost completed archive: %v", err)
	}
}

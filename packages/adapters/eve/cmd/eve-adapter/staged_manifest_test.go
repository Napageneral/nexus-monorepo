package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"testing"
)

func TestStagedManifestFirstPublication(t *testing.T) {
	dir := t.TempDir()
	writer := newStagedChunkWriter(dir)
	if _, err := writer.finish(); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "manifest.json" {
		t.Fatalf("unexpected stage contents: %v, %v", entries, err)
	}
}

func TestStagedManifestReplacement(t *testing.T) {
	writer := newStagedChunkWriter(t.TempDir())
	path := writer.manifest.ManifestPath
	previous := []byte(`{"version":1}`)
	if err := os.WriteFile(path, previous, 0o600); err != nil {
		t.Fatal(err)
	}
	reader, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()

	manifest, err := writer.finish()
	if err != nil {
		t.Fatal(err)
	}
	want, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("published manifest = %q, error = %v", got, err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("private manifest permissions changed: %v, %v", info, err)
	}
	if old, err := io.ReadAll(reader); err != nil || !bytes.Equal(old, previous) {
		t.Fatalf("prior reader saw %q, error = %v", old, err)
	}
}

func TestStagedManifestRenameFailure(t *testing.T) {
	dir := t.TempDir()
	writer := newStagedChunkWriter(dir)
	if err := os.Mkdir(writer.manifest.ManifestPath, 0o700); err != nil {
		t.Fatal(err)
	}
	if result, err := writer.finish(); err == nil || result != nil {
		t.Fatalf("expected publication failure, got %v, %v", result, err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "manifest.json" || !entries[0].IsDir() {
		t.Fatalf("unexpected stage contents: %v, %v", entries, err)
	}
}

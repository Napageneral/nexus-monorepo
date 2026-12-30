package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

func requireEmptyPublication(t *testing.T, writer *stagedChunkWriter) {
	t.Helper()
	result, err := writer.stage(context.Background(), func(backfillEmitter) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	returned, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	published, err := os.ReadFile(writer.manifest.ManifestPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(published, returned) {
		t.Fatalf("published manifest = %s, returned = %s", published, returned)
	}
	for source, raw := range map[string][]byte{"file": published, "result": returned} {
		var manifest map[string]any
		if err := json.Unmarshal(raw, &manifest); err != nil {
			t.Fatalf("%s: %v", source, err)
		}
		if chunks, ok := manifest["chunks"].([]any); !ok || len(chunks) != 0 {
			t.Errorf("%s: want empty chunks array, got %s", source, raw)
		}
		if totals, ok := manifest["totals"].(map[string]any); !ok || totals["records"] != float64(0) {
			t.Errorf("%s: want zero records, got %s", source, raw)
		}
	}
	entries, err := os.ReadDir(writer.stageDir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "manifest.json" {
		t.Fatalf("unexpected stage contents: %v, %v", entries, err)
	}
}

func TestStagedManifestFirstPublication(t *testing.T) {
	requireEmptyPublication(t, newStagedChunkWriter(t.TempDir()))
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

	requireEmptyPublication(t, writer)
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
	result, err := writer.stage(context.Background(), func(emit backfillEmitter) error {
		return emit(stagedRecord("unpublished"))
	})
	if err == nil || result != nil {
		t.Fatalf("expected publication failure, got %v, %v", result, err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "manifest.json" || !entries[0].IsDir() {
		t.Fatalf("unexpected stage contents: %v, %v", entries, err)
	}
}

func stagedRecord(id string) nexadapter.AdapterInboundRecord {
	return nexadapter.AdapterInboundRecord{Payload: nexadapter.AdapterInboundPayload{ExternalRecordID: id}}
}

func requireStageBytes(t *testing.T, path string, want []byte) {
	t.Helper()
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("%s = %q, error = %v, want %q", path, got, err, want)
	}
}

func TestStagedAttemptIsolation(t *testing.T) {
	dir := t.TempDir()
	// Seed the exact path used by writers before attempt isolation.
	old := newStagedChunkWriter(dir).manifest
	oldPath := filepath.Join(dir, "chunk-00000.jsonl")
	old.Chunks = []stagedBackfillChunk{{Path: oldPath, Records: 1, FirstRecordID: "old", LastRecordID: "old"}}
	old.Totals.Records = 1
	oldRow, err := json.Marshal(stagedRecord("old"))
	if err != nil {
		t.Fatal(err)
	}
	oldRow = append(oldRow, '\n')
	if err := os.WriteFile(oldPath, oldRow, 0o600); err != nil {
		t.Fatal(err)
	}
	oldManifest, err := json.MarshalIndent(old, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(old.ManifestPath, oldManifest, 0o600); err != nil {
		t.Fatal(err)
	}

	queryErr := errors.New("second page failed")
	for _, failure := range []string{"cancel", "query", "encode"} {
		t.Run(failure, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			writer := newStagedChunkWriter(dir)
			writer.chunkSize = 2
			var files []*os.File
			result, err := writer.stage(ctx, func(emit backfillEmitter) error {
				if err := emit(stagedRecord("one")); err != nil {
					return err
				}
				files = append(files, writer.currentFile)
				requireStageBytes(t, oldPath, oldRow)
				if failure == "cancel" {
					cancel()
					return nil // A producer can finish before observing cancellation.
				}
				// Leave both a completed chunk and a partial chunk to clean up.
				for _, id := range []string{"two", "three"} {
					if err := emit(stagedRecord(id)); err != nil {
						return err
					}
				}
				files = append(files, writer.currentFile)
				if failure == "query" {
					return queryErr
				}
				bad := stagedRecord("bad")
				bad.Routing.Metadata = map[string]any{"invalid": make(chan int)}
				return emit(bad)
			})
			var encodeErr *json.UnsupportedTypeError
			if result != nil || err == nil ||
				(failure == "cancel" && !errors.Is(err, context.Canceled)) ||
				(failure == "query" && !errors.Is(err, queryErr)) ||
				(failure == "encode" && !errors.As(err, &encodeErr)) {
				t.Fatalf("unexpected staging result %v, error %v", result, err)
			}
			for _, file := range files {
				if _, err := file.Stat(); !errors.Is(err, os.ErrClosed) {
					t.Fatalf("expected closed file %s, stat error = %v", file.Name(), err)
				}
			}
			requireStageBytes(t, old.ManifestPath, oldManifest)
			requireStageBytes(t, oldPath, oldRow)
			if entries, err := os.ReadDir(dir); err != nil || len(entries) != 2 {
				t.Fatalf("unexpected stage contents: %v, %v", entries, err)
			}
		})
	}

	reader, err := os.Open(old.ManifestPath)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	writer := newStagedChunkWriter(dir)
	writer.chunkSize = 2
	result, err := writer.stage(context.Background(), func(emit backfillEmitter) error {
		for _, id := range []string{"one", "two", "three"} {
			if err := emit(stagedRecord(id)); err != nil {
				return err
			}
		}
		requireStageBytes(t, old.ManifestPath, oldManifest)
		requireStageBytes(t, oldPath, oldRow)
		return nil
	})
	if err != nil || result == nil {
		t.Fatalf("retry result %v, error %v", result, err)
	}
	if got, err := io.ReadAll(reader); err != nil || !bytes.Equal(got, oldManifest) {
		t.Fatalf("prior reader saw %q, error = %v", got, err)
	}
	requireStageBytes(t, oldPath, oldRow)
	raw, err := os.ReadFile(old.ManifestPath)
	if err != nil {
		t.Fatal(err)
	}
	var published stagedBackfillManifest
	if err := json.Unmarshal(raw, &published); err != nil {
		t.Fatal(err)
	}
	if published.Totals.Records != 3 || len(published.Chunks) != 2 {
		t.Fatalf("incomplete manifest: %+v", published)
	}
	for i, ids := range [][]string{{"one", "two"}, {"three"}} {
		chunk := published.Chunks[i]
		if chunk.Path == oldPath || filepath.Dir(chunk.Path) != dir || chunk.Records != len(ids) {
			t.Fatalf("unexpected chunk: %+v", chunk)
		}
		var want bytes.Buffer
		for _, id := range ids {
			if err := json.NewEncoder(&want).Encode(stagedRecord(id)); err != nil {
				t.Fatal(err)
			}
		}
		requireStageBytes(t, chunk.Path, want.Bytes())
	}
}

func TestStagedChunkCollision(t *testing.T) {
	dir := t.TempDir()
	writer := newStagedChunkWriter(dir)
	writer.attemptID = "taken"
	path := filepath.Join(dir, "chunk-taken-00000.jsonl")
	previous := []byte("another attempt\n")
	if err := os.WriteFile(path, previous, 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := writer.stage(context.Background(), func(emit backfillEmitter) error {
		return emit(stagedRecord("new"))
	})
	if result != nil || !errors.Is(err, os.ErrExist) {
		t.Fatalf("expected exclusive create failure, got %v, %v", result, err)
	}
	requireStageBytes(t, path, previous)
}

func TestWarehouseBackfillCutoffs(t *testing.T) {
	db := monitorFixture(t)
	base := time.Date(2026, 1, 4, 0, 0, 0, 0, time.UTC)
	rows := []struct {
		id     int64
		guid   string
		offset time.Duration
	}{
		{40, "whole", 0},
		{41, "early", 125 * time.Millisecond},
		{42, "equal", 750 * time.Millisecond},
		{43, "later", 875 * time.Millisecond},
	}
	for _, stream := range []struct {
		table, prefix string
		backfill      func(*sql.DB, time.Time, int64, int, string) ([]nexadapter.AdapterInboundRecord, int64, error)
		monitor       func(*sql.DB, int64, int, string) ([]nexadapter.AdapterInboundRecord, int64, error)
	}{
		{"messages", "imessage:", queryMessagesSince, queryNewMessages},
		{"reactions", "imessage:reaction:", queryReactionsSince, queryNewReactions},
		{"membership_events", "imessage:membership:", queryMembershipEventsSince, queryNewMembershipEvents},
	} {
		t.Run(stream.table, func(t *testing.T) {
			insert := "INSERT INTO " + stream.table + " (id, guid, timestamp) VALUES (?, ?, ?)"
			for _, row := range rows {
				// Bind UTC time.Time values just as the warehouse ETL does.
				if _, err := db.Exec(insert, row.id, row.guid, base.Add(row.offset)); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := db.Exec(insert, 44, "undated", nil); err != nil {
				t.Fatal(err)
			}
			for _, tc := range []struct {
				since string
				first int
			}{
				{"2026-01-04T00:00:00.750Z", 2},
				{"2026-01-03T19:00:00.750-05:00", 2},
				{"2026-01-04T00:00:00.750000001Z", 3},
				{"2026-01-04T00:00:00Z", 0},
			} {
				t.Run(tc.since, func(t *testing.T) {
					since, err := resolveStagedBackfillSince(map[string]any{"since": tc.since})
					if err != nil {
						t.Fatal(err)
					}
					var after int64
					for _, want := range rows[tc.first:] {
						events, next, err := stream.backfill(db, since, after, 1, "")
						if err != nil || next != want.id || len(events) != 1 || events[0].Payload.ExternalRecordID != stream.prefix+want.guid {
							t.Fatalf("after %d: events=%v next=%d err=%v, want %s at %d", after, events, next, err, want.guid, want.id)
						}
						after = next
					}
					if events, next, err := stream.backfill(db, since, after, 1, ""); err != nil || len(events) != 0 || next != after {
						t.Fatalf("expected end after %d: events=%v next=%d err=%v", after, events, next, err)
					}
				})
			}
			events, next, err := stream.monitor(db, 43, 1, "")
			if err != nil || next != 44 || len(events) != 1 || events[0].Payload.ExternalRecordID != stream.prefix+"undated" {
				t.Fatalf("monitor skipped NULL timestamp: events=%v next=%d err=%v", events, next, err)
			}
		})
	}
}

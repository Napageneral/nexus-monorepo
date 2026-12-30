package nexadapter

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"
)

func TestRuntimeContextCheckpointsAreOptionalAndDecode(t *testing.T) {
	dir := t.TempDir()
	v1 := filepath.Join(dir, "v1.json")
	if err := os.WriteFile(v1, []byte(`{"version":1,"platform":"gmail","connection_id":"a@b.co","config":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	legacy, err := LoadRuntimeContextFile(v1)
	if err != nil {
		t.Fatal(err)
	}
	if legacy.ManagedCheckpoints() {
		t.Fatal("a version 1 context must not report managed checkpoints")
	}
	var state struct {
		HistoryID string `json:"history_id"`
	}
	if found, err := legacy.Checkpoint("monitor", "history", &state); err != nil || found {
		t.Fatalf("legacy context: found=%v err=%v", found, err)
	}

	v2 := filepath.Join(dir, "v2.json")
	if err := os.WriteFile(v2, []byte(`{"version":2,"platform":"gmail","connection_id":"a@b.co","config":{},"checkpoints":{"monitor/history":{"history_id":"3332306"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	managed, err := LoadRuntimeContextFile(v2)
	if err != nil {
		t.Fatal(err)
	}
	if !managed.ManagedCheckpoints() {
		t.Fatal("a version 2 context reports managed checkpoints")
	}
	found, err := managed.Checkpoint("monitor", "history", &state)
	if err != nil || !found || state.HistoryID != "3332306" {
		t.Fatalf("checkpoint decode: found=%v err=%v state=%+v", found, err, state)
	}
	if found, _ := managed.Checkpoint("monitor", "missing", &state); found {
		t.Fatal("an absent key is a cold start, not a value")
	}
	empty := &RuntimeContext{Checkpoints: map[string]json.RawMessage{}}
	if !empty.ManagedCheckpoints() {
		t.Fatal("an empty checkpoint map still means the runtime owns checkpoints")
	}
}

func TestEmitCheckpointWritesTheLineBehindRecords(t *testing.T) {
	var lines []any
	emit := func(record any) { lines = append(lines, record) }
	emit(map[string]any{"operation": "record.ingest"})
	if err := EmitCheckpoint(emit, NewCheckpoint("monitor", "history", map[string]any{"history_id": "1"})); err != nil {
		t.Fatal(err)
	}
	if len(lines) != 2 {
		t.Fatalf("lines=%d", len(lines))
	}
	encoded, err := json.Marshal(lines[1])
	if err != nil {
		t.Fatal(err)
	}
	if string(encoded) != `{"nex":"checkpoint","scope":"monitor","key":"history","value":{"history_id":"1"}}` {
		t.Fatalf("line=%s", encoded)
	}
	if err := EmitCheckpoint(emit, NewCheckpoint("Monitor", "history", nil)); err == nil {
		t.Fatal("an uppercase scope must be refused")
	}
	if err := EmitCheckpoint(emit, NewCheckpoint("monitor", "bad\nkey", nil)); err == nil {
		t.Fatal("a control character in the key must be refused")
	}
}

func TestWithCheckpointAttachesTheResultField(t *testing.T) {
	type result struct {
		Family string `json:"family"`
	}
	object, err := WithCheckpoint(result{Family: "orders.delta"}, NewCheckpoint("source", "orders.delta", map[string]any{"cursor_iso": "x"}))
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(object)
	if err != nil {
		t.Fatal(err)
	}
	if string(encoded) != `{"checkpoint":[{"nex":"checkpoint","scope":"source","key":"orders.delta","value":{"cursor_iso":"x"}}],"family":"orders.delta"}` {
		t.Fatalf("object=%s", encoded)
	}
}

func TestWithCheckpointPreservesExactIntegers(t *testing.T) {
	type item struct {
		ID     uint64 `json:"id"`
		Offset int64  `json:"offset"`
	}
	type result struct {
		ID   uint64 `json:"id"`
		Item item   `json:"item"`
	}
	want := result{ID: 9007199254740993, Item: item{ID: math.MaxUint64, Offset: -9007199254740993}}
	for _, tc := range []struct {
		name        string
		checkpoints []Checkpoint
	}{
		{"without checkpoint", nil},
		{"with checkpoint", []Checkpoint{NewCheckpoint("source", "orders.delta", 1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			object, err := WithCheckpoint(want, tc.checkpoints...)
			if err != nil {
				t.Fatal(err)
			}
			if _, ok := object["checkpoint"]; ok != (len(tc.checkpoints) > 0) {
				t.Fatalf("unexpected checkpoint presence: %v", object)
			}
			encoded, err := json.Marshal(object)
			if err != nil {
				t.Fatal(err)
			}
			var got result
			if err := json.Unmarshal(encoded, &got); err != nil {
				t.Fatal(err)
			}
			if got != want {
				t.Fatalf("got %+v, want %+v", got, want)
			}
		})
	}
}

func TestWithCheckpointRequiresJSONObject(t *testing.T) {
	checkpoint := NewCheckpoint("source", "orders.delta", 1)
	for name, result := range map[string]any{
		"nil":            nil,
		"nil pointer":    (*struct{})(nil),
		"nil map":        map[string]any(nil),
		"null":           json.RawMessage(`null`),
		"array":          []int{1},
		"number":         1,
		"string":         "orders",
		"boolean":        true,
		"trailing value": json.RawMessage(`{} {}`),
	} {
		t.Run(name, func(t *testing.T) {
			if object, err := WithCheckpoint(result, checkpoint); err == nil || object != nil {
				t.Fatalf("expected rejection, got %v, %v", object, err)
			}
		})
	}
	if object, err := WithCheckpoint(nil); err == nil || object != nil {
		t.Fatalf("expected nil rejection without checkpoints, got %v, %v", object, err)
	}
	object, err := WithCheckpoint(struct{}{}, checkpoint)
	if err != nil || len(object) != 1 || object["checkpoint"] == nil {
		t.Fatalf("empty object: %v, %v", object, err)
	}
}

func TestWithCheckpointRejectsInvalidCheckpoint(t *testing.T) {
	valid := NewCheckpoint("source", "orders.delta", 1)
	invalid := NewCheckpoint("Source", "orders.delta", 2)
	if object, err := WithCheckpoint(struct{}{}, valid, invalid); err == nil || object != nil {
		t.Fatalf("expected invalid scope rejection, got %v, %v", object, err)
	}
}

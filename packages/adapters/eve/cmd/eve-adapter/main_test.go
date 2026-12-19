package main

import (
	"database/sql"
	"strings"
	"testing"
	"time"
)

func warehouseFixture(t *testing.T, setup string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`
		CREATE TABLE contacts (id, name);
		CREATE TABLE contact_identifiers (contact_id, identifier, is_primary);
		CREATE TABLE chats (id, chat_identifier, is_group, chat_name);
		INSERT INTO chats VALUES (1, 'peer', 0, NULL);
		CREATE TABLE messages (id INTEGER PRIMARY KEY, timestamp, guid, chat_id DEFAULT 1,
			sender_id, content, is_from_me DEFAULT 0, service_name, reply_to_guid);
		INSERT INTO messages (id, timestamp, guid) VALUES
			(9, '2026-01-02 00:00:00+00:00', 'nine'),
			(4, '2026-01-03 00:00:00+00:00', 'four'),
			(6, '2026-01-01 00:00:00+00:00', 'six');
	` + setup)
	if err != nil {
		t.Fatal(err)
	}
	return db
}

func TestWarehouseEmpty(t *testing.T) {
	// No attachments table: an empty result must skip the attachment query.
	db := warehouseFixture(t, "")
	events, last, err := queryNewMessages(db, 12, "")
	if err != nil || events == nil || len(events) != 0 || last != 12 {
		t.Fatalf("new: events=%v last=%d err=%v", events, last, err)
	}
	events, last, err = queryMessagesSince(db, time.Time{}, 15, 2, "")
	if err != nil || events == nil || len(events) != 0 || last != 15 {
		t.Fatalf("since: events=%v last=%d err=%v", events, last, err)
	}
}

func TestWarehouseOrderAndCursors(t *testing.T) {
	db := warehouseFixture(t, `
		CREATE TABLE attachments (id, message_id, file_name, mime_type, size, guid);
		INSERT INTO attachments (id, message_id, guid) VALUES (1, 9, 'end'), (2, 4, 'start');
	`)
	events, last, err := queryNewMessages(db, 4, "")
	if err != nil || last != 9 || len(events) != 2 ||
		events[0].Payload.ExternalRecordID != "imessage:six" || events[1].Payload.ExternalRecordID != "imessage:nine" {
		t.Fatalf("new: events=%v last=%d err=%v", events, last, err)
	}

	since := time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)
	events, last, err = queryMessagesSince(db, since, 3, 2, "")
	if err != nil || last != 9 || len(events) != 2 {
		t.Fatalf("since: events=%v last=%d err=%v", events, last, err)
	}
	for i, want := range []string{"start", "end"} {
		a := events[i].Payload.Attachments
		if len(a) != 1 || a[0].ID != "imessage:attachment:"+want {
			t.Fatalf("event %d: attachments=%v, want %s", i, a, want)
		}
	}
	events, last, err = queryMessagesSince(db, time.Time{}, 4, 1, "")
	if err != nil || last != 6 || len(events) != 1 || events[0].Payload.ExternalRecordID != "imessage:six" {
		t.Fatalf("page: events=%v last=%d err=%v", events, last, err)
	}
}

func TestWarehouseErrors(t *testing.T) {
	for _, tc := range []struct {
		name, setup, wantErr string
		last                 int64
	}{
		{"scan", "UPDATE messages SET guid = NULL WHERE id = 6", "Scan error", 4},
		// SQLite evaluates the generated column as it steps to the second row.
		{"iteration", `ALTER TABLE messages RENAME COLUMN content TO unused;
			ALTER TABLE messages ADD COLUMN content AS (CASE WHEN id = 6 THEN abs(-9223372036854775808) END)`,
			"integer overflow", 4},
		{"attachments", "", "attachments query failed", 9},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := warehouseFixture(t, tc.setup)
			events, last, err := queryNewMessages(db, 3, "")
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) || events != nil || last != tc.last {
				t.Fatalf("events=%v last=%d err=%v, want nil, %d, %q", events, last, err, tc.last, tc.wantErr)
			}
		})
	}
}

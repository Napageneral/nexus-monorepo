package main

import (
	"context"
	"database/sql"
	"slices"
	"strings"
	"testing"
	"time"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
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
	events, last, err := queryNewMessages(db, 12, warehouseBatchSize, "")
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
	events, last, err := queryNewMessages(db, 4, warehouseBatchSize, "")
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
			events, last, err := queryNewMessages(db, 3, warehouseBatchSize, "")
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) || events != nil || last != tc.last {
				t.Fatalf("events=%v last=%d err=%v, want nil, %d, %q", events, last, err, tc.last, tc.wantErr)
			}
		})
	}
}

func monitorFixture(t *testing.T) *sql.DB {
	t.Helper()
	// Include ID gaps and NULL timestamps. Monitor reads are ID-only.
	return warehouseFixture(t, `
		INSERT INTO messages (id, guid) VALUES
			(12, 'twelve'), (19, 'nineteen'), (29, 'twenty-nine'), (30, 'thirty');
		CREATE TABLE attachments (id, message_id, file_name, mime_type, size, guid);
		INSERT INTO attachments (id, message_id, guid) VALUES
			(1, 9, 'b'), (2, 6, 'a'), (3, 9, 'c');
		CREATE TABLE reactions (id INTEGER PRIMARY KEY, guid, original_message_guid DEFAULT 'four',
			timestamp, is_from_me DEFAULT 0, chat_id DEFAULT 1, sender_id, reaction_type);
		INSERT INTO reactions (id, guid) VALUES (5, 'r5'), (10, 'r10'), (20, 'r20'), (34, 'r34');
		CREATE TABLE membership_events (id INTEGER PRIMARY KEY, guid, actor_id, member_id,
			action_type, item_type, message_action_type, group_title, timestamp,
			is_from_me DEFAULT 0, chat_id DEFAULT 1);
		INSERT INTO membership_events (id, guid) VALUES (2, 'm2'), (8, 'm8'), (11, 'm11');
	`)
}

func TestMonitorRoundRobin(t *testing.T) {
	db := monitorFixture(t)
	var cursors monitorCursors
	var ids []string
	emit := func(record any) {
		event := record.(nexadapter.AdapterInboundRecord)
		if event.Routing.ConnectionID != "test" {
			t.Fatalf("connection = %q", event.Routing.ConnectionID)
		}
		id := event.Payload.ExternalRecordID
		ids = append(ids, id)
		var attachments, want []string
		for _, a := range event.Payload.Attachments {
			attachments = append(attachments, a.ID)
		}
		switch id {
		case "imessage:six": // Last message of page one.
			want = []string{"imessage:attachment:a"}
		case "imessage:nine": // First message of page two.
			want = []string{"imessage:attachment:b", "imessage:attachment:c"}
		}
		if !slices.Equal(attachments, want) {
			t.Fatalf("%s attachments = %v, want %v", id, attachments, want)
		}
	}

	cursors.drain(context.Background(), db, 2, "", "test", emit)
	// Reactions end on a full page, memberships on a short page.
	want := []string{
		"imessage:four", "imessage:six",
		"imessage:reaction:r5", "imessage:reaction:r10",
		"imessage:membership:m2", "imessage:membership:m8",
		"imessage:nine", "imessage:twelve",
		"imessage:reaction:r20", "imessage:reaction:r34",
		"imessage:membership:m11",
		"imessage:nineteen", "imessage:twenty-nine",
		"imessage:thirty",
	}
	if !slices.Equal(ids, want) || cursors != (monitorCursors{messages: 30, reactions: 34, memberships: 11}) {
		t.Fatalf("ids = %v, cursors = %+v", ids, cursors)
	}
	cursors.drain(context.Background(), db, 2, "", "test", func(record any) {
		t.Fatalf("repeated on next tick: %v", record)
	})
}

func TestMonitorCancellationBetweenPages(t *testing.T) {
	db := monitorFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cursors := monitorCursors{messages: 4, reactions: 5, memberships: 2}
	var ids []string
	cursors.drain(ctx, db, 2, "", "test", func(record any) {
		id := record.(nexadapter.AdapterInboundRecord).Payload.ExternalRecordID
		ids = append(ids, id)
		if id == "imessage:reaction:r20" {
			cancel()
		}
	})
	want := []string{"imessage:six", "imessage:nine", "imessage:reaction:r10", "imessage:reaction:r20"}
	if !slices.Equal(ids, want) || cursors != (monitorCursors{messages: 9, reactions: 20, memberships: 2}) {
		t.Fatalf("ids = %v, cursors = %+v", ids, cursors)
	}
}

func TestMonitorSecondPageReadFailure(t *testing.T) {
	db := monitorFixture(t)
	// Page two scans message 9 before failing on 12. Neither may be committed.
	if _, err := db.Exec("UPDATE messages SET guid = NULL WHERE id = 12"); err != nil {
		t.Fatal(err)
	}
	var cursors monitorCursors
	var ids []string
	emit := func(record any) {
		id := record.(nexadapter.AdapterInboundRecord).Payload.ExternalRecordID
		ids = append(ids, id)
		if id == "imessage:reaction:r20" {
			// Repair the row before pass three. Retry must wait until next tick.
			if _, err := db.Exec("UPDATE messages SET guid = 'twelve' WHERE id = 12"); err != nil {
				t.Fatal(err)
			}
		}
	}
	cursors.drain(context.Background(), db, 2, "", "test", emit)
	want := []string{
		"imessage:four", "imessage:six",
		"imessage:reaction:r5", "imessage:reaction:r10",
		"imessage:membership:m2", "imessage:membership:m8",
		"imessage:reaction:r20", "imessage:reaction:r34", "imessage:membership:m11",
	}
	if !slices.Equal(ids, want) || cursors != (monitorCursors{messages: 6, reactions: 34, memberships: 11}) {
		t.Fatalf("ids = %v, cursors = %+v", ids, cursors)
	}
	ids = nil
	cursors.drain(context.Background(), db, 2, "", "test", emit)
	want = []string{"imessage:nine", "imessage:twelve", "imessage:nineteen", "imessage:twenty-nine", "imessage:thirty"}
	if !slices.Equal(ids, want) || cursors.messages != 30 {
		t.Fatalf("retry ids = %v, cursors = %+v", ids, cursors)
	}
}

func TestMonitorInterruptedEmitDoesNotCommitPage(t *testing.T) {
	db := monitorFixture(t)
	var cursors monitorCursors
	// Simulate the SDK's non-returning write failure without exiting the test process.
	defer func() {
		if r := recover(); r != "write failed" || cursors != (monitorCursors{messages: 6, reactions: 10, memberships: 8}) {
			t.Fatalf("panic = %v, cursors = %+v", r, cursors)
		}
	}()
	cursors.drain(context.Background(), db, 2, "", "test", func(record any) {
		if record.(nexadapter.AdapterInboundRecord).Payload.ExternalRecordID == "imessage:twelve" {
			panic("write failed")
		}
	})
}

package etl

import (
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/nexus-project/adapter-eve/internal/migrate"
)

func openWatermarkDB(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	return db
}

func TestFullSyncDoesNotSkipArrivalsDuringWarehouseWrite(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	path := filepath.Join(dir, "chat.db")
	source := openWatermarkDB(t, path)
	if _, err := source.Exec(`
		CREATE TABLE handle(id);
		CREATE TABLE chat(chat_identifier, display_name, service_name, style);
		CREATE TABLE chat_handle_join(chat_id,handle_id);
		CREATE TABLE chat_message_join(chat_id,message_id);
		CREATE TABLE message(guid, text, attributedBody, handle_id, date DEFAULT 1, is_from_me DEFAULT 1,
		 type DEFAULT 0, service, associated_message_guid, reply_to_guid, group_action_type,
		 other_handle, item_type, message_action_type, group_title);
		CREATE TABLE attachment(guid,created_date,filename,uti,mime_type,total_bytes,is_sticker);
		CREATE TABLE message_attachment_join(message_id,attachment_id);
		INSERT INTO chat VALUES('chat',NULL,'iMessage',45);
		INSERT INTO message(guid,text) VALUES('first','one');
		INSERT INTO chat_message_join VALUES(1,1);
		`); err != nil {
		t.Fatal(err)
	}
	warehousePath := filepath.Join(dir, "warehouse.db")
	if err := migrate.MigrateWarehouse(warehousePath); err != nil {
		t.Fatal(err)
	}
	warehouse := openWatermarkDB(t, warehousePath)
	if _, err := warehouse.Exec("ATTACH DATABASE ? AS incoming", path); err != nil {
		t.Fatal(err)
	}
	// Append after the message scan, far enough apart to defeat the monitor's
	// 5,000-row lookback if it uses the end-of-pass maximum. No timing race.
	if _, err := warehouse.Exec(`
		CREATE TEMP TRIGGER arrivals AFTER INSERT ON main.messages WHEN NEW.guid='first'
		BEGIN
		 INSERT INTO message(rowid,guid,text) VALUES(2,'late','two'),(5002,'tail','three');
		 INSERT INTO chat_message_join VALUES(1,2),(1,5002);
		END;`); err != nil {
		t.Fatal(err)
	}
	chat := &ChatDB{db: source}
	first, err := FullSync(chat, warehouse, 0)
	if err != nil {
		t.Fatal(err)
	}
	if first.MaxMessageRowID != 1 {
		t.Errorf("watermark = %d, want 1", first.MaxMessageRowID)
	}
	second, err := FullSync(chat, warehouse, max(0, first.MaxMessageRowID-5000))
	if err != nil {
		t.Fatal(err)
	}
	var count int
	if err := warehouse.QueryRow("SELECT count(*) FROM messages").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 3 || second.MaxMessageRowID != 5002 {
		t.Fatalf("after retry: %d messages, watermark %d; want 3 and 5002", count, second.MaxMessageRowID)
	}

	// A restored source below the old monitor range must still be readable.
	if _, err := warehouse.Exec("DELETE FROM messages WHERE guid='late'"); err != nil {
		t.Fatal(err)
	}
	if _, err := FullSync(chat, warehouse, 9000); err != nil {
		t.Fatal(err)
	}
	if err := warehouse.QueryRow("SELECT count(*) FROM messages WHERE guid='late'").Scan(&count); err != nil || count != 1 {
		t.Fatalf("restored source: got %d late messages, want 1 (err %v)", count, err)
	}
}

func TestMessageWatermarkRejectsLateCompletion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "warehouse.db")
	if err := migrate.MigrateWarehouse(path); err != nil {
		t.Fatal(err)
	}
	db := openWatermarkDB(t, path)
	// Monitor commits first. An older backfill finishes last.
	for _, id := range []int64{10, 30, 20} {
		if err := SetWatermark(db, "chatdb", "message_rowid", &id, nil); err != nil {
			t.Fatal(err)
		}
	}
	got, err := GetWatermark(db, "chatdb", "message_rowid")
	if err != nil {
		t.Fatal(err)
	}
	if got == nil || !got.ValueInt.Valid || got.ValueInt.Int64 != 30 {
		t.Fatalf("watermark = %+v, want 30", got)
	}
}

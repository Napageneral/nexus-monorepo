package etl

import (
	"database/sql"
	"fmt"
	"time"
)

// Attachment represents an attachment from chat.db
type Attachment struct {
	ROWID       int64
	GUID        string
	CreatedDate int64 // Apple timestamp (nanoseconds since 2001-01-01)
	Filename    sql.NullString
	UTI         sql.NullString
	MimeType    sql.NullString
	TotalBytes  sql.NullInt64
	IsSticker   bool
	MessageGUID string // From message_attachment_join + message
}

// SyncAttachments copies attachments from chat.db to attachments table in eve.db
// Reads attachments via message_attachment_join and maps to messages by guid
// Returns the number of attachments synced
func SyncAttachments(chatDB *ChatDB, warehouseDB *sql.DB) (int, error) {
	// Read attachments from chat.db
	attachments, err := chatDB.GetAttachments()
	if err != nil {
		return 0, fmt.Errorf("failed to read attachments: %w", err)
	}

	if len(attachments) == 0 {
		return 0, nil
	}

	return writeBatch(warehouseDB, func(tx *sql.Tx) (int, error) {
		// Build message guid -> message id mapping
		messageMap, err := buildMessageMap(tx)
		if err != nil {
			return 0, fmt.Errorf("failed to build message map: %w", err)
		}

		// Insert attachments
		syncedCount := 0
		for _, att := range attachments {
			messageID, ok := messageMap[att.MessageGUID]
			if !ok {
				// Skip if message not found (message may not have been synced yet)
				continue
			}

			if err := insertAttachment(tx, &att, messageID); err != nil {
				return 0, fmt.Errorf("failed to insert attachment %d: %w", att.ROWID, err)
			}
			syncedCount++
		}
		return syncedCount, nil
	})
}

// GetAttachments reads attachments from chat.db via message_attachment_join
// Joins with message table to get message guid for foreign key mapping
func (c *ChatDB) GetAttachments() ([]Attachment, error) {
	query := `
		SELECT
			a.ROWID,
			a.guid,
			a.created_date,
			a.filename,
			a.uti,
			a.mime_type,
			a.total_bytes,
			a.is_sticker,
			m.guid as message_guid
		FROM attachment a
		INNER JOIN message_attachment_join maj ON a.ROWID = maj.attachment_id
		INNER JOIN message m ON maj.message_id = m.ROWID
		ORDER BY a.ROWID
	`

	return readRows(c.db, "attachment", query, func(rows *sql.Rows, att *Attachment) error {
		return rows.Scan(
			&att.ROWID,
			&att.GUID,
			&att.CreatedDate,
			&att.Filename,
			&att.UTI,
			&att.MimeType,
			&att.TotalBytes,
			&att.IsSticker,
			&att.MessageGUID,
		)
	})
}

// buildMessageMap creates a mapping from message guid to message id
func buildMessageMap(tx *sql.Tx) (map[string]int64, error) {
	return readIdentifierMap(tx, "SELECT guid, id FROM messages", "messages", "message mapping")
}

func readIdentifierMap(tx *sql.Tx, query, source, label string) (map[string]int64, error) {
	rows, err := tx.Query(query)
	if err != nil {
		return nil, fmt.Errorf("failed to query %s: %w", source, err)
	}
	defer rows.Close()

	result := make(map[string]int64)
	for rows.Next() {
		var key string
		var id int64
		if err := rows.Scan(&key, &id); err != nil {
			return nil, fmt.Errorf("failed to scan %s: %w", label, err)
		}
		result[key] = id
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("error iterating %s: %w", label, err)
	}
	return result, nil
}

// insertAttachment inserts an attachment into the attachments table
// Converts Apple timestamp to Unix timestamp
func insertAttachment(tx *sql.Tx, att *Attachment, messageID int64) error {
	// Convert Apple timestamp to Go time
	// Apple epoch: 2001-01-01 00:00:00 UTC
	appleEpoch := time.Date(2001, 1, 1, 0, 0, 0, 0, time.UTC)
	createdDate := appleEpoch.Add(time.Duration(att.CreatedDate) * time.Nanosecond)

	// Extract nullable fields
	filename := stringOrEmpty(att.Filename)

	uti := stringOrEmpty(att.UTI)

	mimeType := stringOrEmpty(att.MimeType)

	var size *int64
	if att.TotalBytes.Valid {
		size = &att.TotalBytes.Int64
	}

	// Insert into attachments table
	// Idempotent via guid UNIQUE constraint
	query := `
		INSERT INTO attachments (
			message_id,
			file_name,
			mime_type,
			size,
			created_date,
			is_sticker,
			guid,
			uti
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(guid) DO UPDATE SET
			message_id = excluded.message_id,
			file_name = excluded.file_name,
			mime_type = excluded.mime_type,
			size = excluded.size,
			created_date = excluded.created_date,
			is_sticker = excluded.is_sticker,
			uti = excluded.uti
	`

	if _, err := tx.Exec(query,
		messageID,
		filename,
		mimeType,
		size,
		createdDate,
		att.IsSticker,
		att.GUID,
		uti,
	); err != nil {
		return fmt.Errorf("failed to insert attachment: %w", err)
	}

	return nil
}

package etl

import (
	"database/sql"
	"fmt"
	"strings"
)

// Reaction represents a reaction extracted from chat.db messages
type Reaction struct {
	ROWID                 int64
	GUID                  string
	AssociatedMessageGUID string
	HandleID              sql.NullInt64
	Date                  int64
	IsFromMe              bool
	ReactionType          int // 2000-2005 (legacy) or 0 (modern text-based)
	Text                  sql.NullString
	ChatID                int64
	ChatIdentifier        string
}

// Both message queries must agree on which text patterns denote reactions.
const reactionTextPredicate = `m.type = 0 AND m.text IS NOT NULL AND m.text != '' AND (
	m.text LIKE 'Loved %' OR
	m.text LIKE 'Liked %' OR
	m.text LIKE 'Disliked %' OR
	m.text LIKE 'Laughed at %' OR
	m.text LIKE 'Emphasized %' OR
	m.text LIKE 'Questioned %')`

// GetReactions reads reaction messages from chat.db
// Reactions are stored differently across macOS/iOS versions:
// - Older: type 2000-2005 (love, like, dislike, laugh, emphasis, question)
// - Newer: type 0 with text starting with "Loved", "Liked", etc.
func (c *ChatDB) GetReactions(sinceRowID int64) ([]Reaction, error) {
	query := `
		SELECT
			m.ROWID,
			m.guid,
			m.associated_message_guid,
			m.handle_id,
			m.date,
			m.is_from_me,
			m.type,
			m.text,
			cmj.chat_id,
			c.chat_identifier
		FROM message m
		INNER JOIN chat_message_join cmj ON m.ROWID = cmj.message_id
		INNER JOIN chat c ON c.ROWID = cmj.chat_id
		WHERE m.ROWID > ?
		  AND m.associated_message_guid IS NOT NULL
		  AND m.associated_message_guid != ''
		  AND (
		    -- Legacy format: type 2000-2005
		    (m.type >= 2000 AND m.type <= 2005)
		    OR
		    -- Modern format: type 0 with reaction text patterns
		    (` + reactionTextPredicate + `)
		  )
		ORDER BY m.ROWID
	`

	return readRows(c.db, "reaction", query, func(rows *sql.Rows, r *Reaction) error {
		return rows.Scan(
			&r.ROWID,
			&r.GUID,
			&r.AssociatedMessageGUID,
			&r.HandleID,
			&r.Date,
			&r.IsFromMe,
			&r.ReactionType,
			&r.Text,
			&r.ChatID,
			&r.ChatIdentifier,
		)
	}, sinceRowID)
}

// SyncReactions copies reactions from chat.db to reactions table in eve.db
// Supports incremental sync via sinceRowID watermark
// Returns the number of reactions synced
func SyncReactions(chatDB *ChatDB, warehouseDB *sql.DB, sinceRowID int64) (int, error) {
	reactions, err := chatDB.GetReactions(sinceRowID)
	if err != nil {
		return 0, fmt.Errorf("failed to read reactions: %w", err)
	}
	return writeChatEvents(warehouseDB, len(reactions), func(tx *sql.Tx, chatMap map[string]int64) error {
		for _, r := range reactions {
			if err := insertReaction(tx, chatMap, &r); err != nil {
				return fmt.Errorf("failed to insert reaction %d: %w", r.ROWID, err)
			}
		}
		return nil
	})
}

func insertReaction(tx *sql.Tx, chatMap map[string]int64, r *Reaction) error {
	reactionType := r.ReactionType
	if reactionType < 2000 || reactionType > 2005 {
		reactionType = reactionTextToType(stringOrEmpty(r.Text))
		if reactionType == 0 {
			return nil
		}
	}

	originalGUID := strings.TrimSpace(r.AssociatedMessageGUID)
	if originalGUID == "" {
		return nil
	}
	if idx := len(originalGUID) - 36; idx > 0 {
		originalGUID = originalGUID[idx:]
	}

	warehouseChatID, ok := chatMap[r.ChatIdentifier]
	if !ok {
		return fmt.Errorf("failed to map chat_identifier to warehouse chat id (chat_identifier=%q)", r.ChatIdentifier)
	}

	var senderID *int64
	if r.HandleID.Valid && r.HandleID.Int64 > 0 {
		senderID = &r.HandleID.Int64
	}

	query := `
		INSERT INTO reactions (
			original_message_guid,
			timestamp,
			sender_id,
			chat_id,
			reaction_type,
			is_from_me,
			guid
		) VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(guid) DO UPDATE SET
			original_message_guid = excluded.original_message_guid,
			timestamp = excluded.timestamp,
			sender_id = excluded.sender_id,
			chat_id = excluded.chat_id,
			reaction_type = excluded.reaction_type,
			is_from_me = excluded.is_from_me
	`

	if _, err := tx.Exec(query,
		originalGUID,
		appleTime(r.Date),
		senderID,
		warehouseChatID,
		reactionType,
		r.IsFromMe,
		r.GUID,
	); err != nil {
		return fmt.Errorf("failed to insert reaction: %w", err)
	}

	return nil
}

func reactionTextToType(text string) int {
	text = strings.TrimSpace(text)
	prefixes := [...]string{"Loved", "Liked", "Disliked", "Laughed at", "Emphasized", "Questioned"}
	for i, prefix := range prefixes {
		if strings.HasPrefix(text, prefix) {
			return 2000 + i
		}
	}
	return 0
}

func loadWarehouseChatMap(tx *sql.Tx) (map[string]int64, error) {
	rows, err := tx.Query(`SELECT id, chat_identifier FROM chats`)
	if err != nil {
		return nil, fmt.Errorf("failed to query warehouse chats: %w", err)
	}
	defer rows.Close()

	chatMap := make(map[string]int64)
	for rows.Next() {
		var id int64
		var identifier string
		if err := rows.Scan(&id, &identifier); err != nil {
			return nil, fmt.Errorf("failed to scan chat map: %w", err)
		}
		chatMap[identifier] = id
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("error iterating chat map: %w", err)
	}
	return chatMap, nil
}

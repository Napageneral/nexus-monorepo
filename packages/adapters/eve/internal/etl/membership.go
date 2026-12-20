package etl

import (
	"database/sql"
	"fmt"
)

// GroupAction represents a group membership change from chat.db
type GroupAction struct {
	ROWID             int64
	GUID              string
	HandleID          sql.NullInt64
	OtherHandleID     sql.NullInt64
	GroupActionType   int64
	ItemType          sql.NullInt64
	MessageActionType sql.NullInt64
	GroupTitle        sql.NullString
	Date              int64
	IsFromMe          bool
	ChatID            int64
	ChatIdentifier    string
}

// GetGroupActions reads group membership events from chat.db
func (c *ChatDB) GetGroupActions(sinceRowID int64) ([]GroupAction, error) {
	query := `
		SELECT
			m.ROWID,
			m.guid,
			m.handle_id,
			m.other_handle,
			m.group_action_type,
			m.item_type,
			m.message_action_type,
			m.group_title,
			m.date,
			m.is_from_me,
			cmj.chat_id,
			c.chat_identifier
		FROM message m
		INNER JOIN chat_message_join cmj ON m.ROWID = cmj.message_id
		INNER JOIN chat c ON c.ROWID = cmj.chat_id
		WHERE m.ROWID > ?
		  AND m.group_action_type IS NOT NULL
		  AND m.group_action_type != 0
		ORDER BY m.ROWID
	`

	return readRows(c.db, "group action", query, func(rows *sql.Rows, a *GroupAction) error {
		return rows.Scan(
			&a.ROWID,
			&a.GUID,
			&a.HandleID,
			&a.OtherHandleID,
			&a.GroupActionType,
			&a.ItemType,
			&a.MessageActionType,
			&a.GroupTitle,
			&a.Date,
			&a.IsFromMe,
			&a.ChatID,
			&a.ChatIdentifier,
		)
	}, sinceRowID)
}

// Membership events and reactions both need canonical chat IDs in the write transaction.
func writeChatEvents(db *sql.DB, count int, insert func(*sql.Tx, map[string]int64) error) (int, error) {
	if count == 0 {
		return 0, nil
	}
	return writeBatch(db, func(tx *sql.Tx) (int, error) {
		chatMap, err := loadWarehouseChatMap(tx)
		if err != nil {
			return 0, err
		}
		return count, insert(tx, chatMap)
	})
}

// SyncMembershipEvents copies group membership events from chat.db to eve.db
// Returns the number of membership events synced
func SyncMembershipEvents(chatDB *ChatDB, warehouseDB *sql.DB, sinceRowID int64) (int, error) {
	actions, err := chatDB.GetGroupActions(sinceRowID)
	if err != nil {
		return 0, fmt.Errorf("failed to read group actions: %w", err)
	}
	return writeChatEvents(warehouseDB, len(actions), func(tx *sql.Tx, chatMap map[string]int64) error {
		handleMap, err := loadWarehouseHandleMap(tx, chatDB)
		if err != nil {
			return err
		}

		meContactID, err := loadWarehouseMeContactID(tx)
		if err != nil {
			return err
		}

		for _, action := range actions {
			if err := insertMembershipEvent(tx, chatMap, handleMap, meContactID, &action); err != nil {
				return fmt.Errorf("failed to insert membership event %d: %w", action.ROWID, err)
			}
		}
		return nil
	})
}

func insertMembershipEvent(tx *sql.Tx, chatMap map[string]int64, handleMap map[int64]int64, meContactID *int64, action *GroupAction) error {
	warehouseChatID, ok := chatMap[action.ChatIdentifier]
	if !ok {
		return fmt.Errorf("failed to map chat_identifier to warehouse chat id (chat_identifier=%q)", action.ChatIdentifier)
	}

	actorID := resolveContactID(handleMap, action.HandleID)
	memberID := resolveContactID(handleMap, action.OtherHandleID)
	if (!action.HandleID.Valid || action.HandleID.Int64 == 0) && !action.IsFromMe {
		// For incoming actions on me, other_handle identifies the actor.
		actorID, memberID = memberID, nil
	}
	if !action.OtherHandleID.Valid || action.OtherHandleID.Int64 == 0 {
		memberID = meContactID
	}

	query := `
		INSERT INTO membership_events (
			chat_id,
			actor_id,
			member_id,
			action_type,
			item_type,
			message_action_type,
			group_title,
			timestamp,
			is_from_me,
			guid
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(guid) DO UPDATE SET
			chat_id = excluded.chat_id,
			actor_id = excluded.actor_id,
			member_id = excluded.member_id,
			action_type = excluded.action_type,
			item_type = excluded.item_type,
			message_action_type = excluded.message_action_type,
			group_title = excluded.group_title,
			timestamp = excluded.timestamp,
			is_from_me = excluded.is_from_me
	`

	if _, err := tx.Exec(query,
		warehouseChatID,
		actorID,
		memberID,
		action.GroupActionType,
		action.ItemType,
		action.MessageActionType,
		stringOrEmpty(action.GroupTitle),
		appleTime(action.Date),
		action.IsFromMe,
		action.GUID,
	); err != nil {
		return fmt.Errorf("failed to insert membership event: %w", err)
	}

	return nil
}

func resolveContactID(handleMap map[int64]int64, handle sql.NullInt64) *int64 {
	if handle.Valid && handle.Int64 > 0 {
		if id, ok := handleMap[handle.Int64]; ok {
			return &id
		}
	}
	return nil
}

func loadWarehouseHandleMap(tx *sql.Tx, chatDB *ChatDB) (map[int64]int64, error) {
	handles, err := chatDB.GetHandles()
	if err != nil {
		return nil, fmt.Errorf("failed to read handles: %w", err)
	}

	stmt, err := tx.Prepare(`
		SELECT contact_id
		FROM contact_identifiers
		WHERE identifier = ? AND type = ?
		LIMIT 1
	`)
	if err != nil {
		return nil, fmt.Errorf("failed to prepare handle lookup: %w", err)
	}
	defer stmt.Close()

	handleMap := make(map[int64]int64, len(handles))
	for _, handle := range handles {
		normalized, identifierType := normalizeIdentifier(handle.ID)
		if normalized == "" {
			continue
		}
		var contactID int64
		if err := stmt.QueryRow(normalized, identifierType).Scan(&contactID); err == nil {
			handleMap[handle.ROWID] = contactID
		}
	}
	return handleMap, nil
}

func loadWarehouseMeContactID(tx *sql.Tx) (*int64, error) {
	var id sql.NullInt64
	if err := tx.QueryRow(`SELECT id FROM contacts WHERE is_me = 1 LIMIT 1`).Scan(&id); err != nil {
		if err == sql.ErrNoRows {
			return nil, nil
		}
		return nil, fmt.Errorf("failed to query me contact: %w", err)
	}
	if !id.Valid {
		return nil, nil
	}
	return &id.Int64, nil
}

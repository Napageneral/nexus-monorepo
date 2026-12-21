package etl

import (
	"database/sql"
	"fmt"
)

func stringOrEmpty(value sql.NullString) string {
	if value.Valid {
		return value.String
	}
	return ""
}

// SyncResult contains statistics from a full ETL sync operation
type SyncResult struct {
	HandlesCount       int
	ChatsCount         int
	MessagesCount      int
	ReactionsCount     int
	MembershipCount    int
	AttachmentsCount   int
	ConversationsCount int
	MaxMessageRowID    int64
}

// FullSync runs the complete ETL pipeline:
// 1. Sync handles from chat.db to contacts + contact_identifiers
// 2. Sync chats from chat.db to chats
// 2b. Sync chat participants from chat.db to chat_participants
// 3. Sync messages from chat.db to messages (incremental via watermark)
// 4. Sync attachments from chat.db to attachments
// 5. Build conversations from messages
// 6. Return the pre-scan watermark only after all required writes succeed
//
// Returns SyncResult with counts and the max message ROWID for watermark updates
func FullSync(chatDB *ChatDB, warehouseDB *sql.DB, sinceRowID int64) (*SyncResult, error) {
	// Never acknowledge arrivals that raced the message scan. Rows seen by
	// later steps beyond this boundary replay safely under their GUIDs.
	maxRowID, err := chatDB.GetMaxMessageRowID()
	if err != nil {
		return nil, fmt.Errorf("failed to get max message ROWID: %w", err)
	}
	// A rebuilt source can be entirely below the saved lookback range.
	if maxRowID <= sinceRowID {
		sinceRowID = 0
	}
	result := &SyncResult{}

	// Step 1: Sync handles (must run first for FK references)
	handlesCount, err := SyncHandles(chatDB, warehouseDB)
	if err != nil {
		return nil, fmt.Errorf("handle sync failed: %w", err)
	}
	result.HandlesCount = handlesCount

	// Step 1b: Hydrate contact names from AddressBook (best-effort; no hard failure)
	// This resolves contacts.name for handle-based contacts so queries/encoding can show real names.
	_, _ = HydrateContactNamesFromAddressBook(warehouseDB)

	// Step 2: Sync chats (must run before messages for FK references)
	chatsCount, err := SyncChats(chatDB, warehouseDB)
	if err != nil {
		return nil, fmt.Errorf("chat sync failed: %w", err)
	}
	result.ChatsCount = chatsCount

	// Step 2b: Sync chat participants (best-effort, but should normally succeed)
	_, _ = SyncChatParticipants(chatDB, warehouseDB)

	// Step 3: Sync messages (incremental via watermark)
	messagesCount, err := SyncMessages(chatDB, warehouseDB, sinceRowID)
	if err != nil {
		return nil, fmt.Errorf("message sync failed: %w", err)
	}
	result.MessagesCount = messagesCount

	// Step 4: Sync reactions (requires messages to exist first)
	reactionsCount, err := SyncReactions(chatDB, warehouseDB, sinceRowID)
	if err != nil {
		return nil, fmt.Errorf("reaction sync failed: %w", err)
	}
	result.ReactionsCount = reactionsCount

	// Step 4b: Sync membership events (requires messages to exist first)
	membershipCount, err := SyncMembershipEvents(chatDB, warehouseDB, sinceRowID)
	if err != nil {
		return nil, fmt.Errorf("membership sync failed: %w", err)
	}
	result.MembershipCount = membershipCount

	// Step 5: Sync attachments (requires messages to exist first)
	attachmentsCount, err := SyncAttachments(chatDB, warehouseDB)
	if err != nil {
		return nil, fmt.Errorf("attachment sync failed: %w", err)
	}
	result.AttachmentsCount = attachmentsCount

	// Step 6: Build conversations from messages
	conversationsCount, err := BuildConversations(warehouseDB)
	if err != nil {
		return nil, fmt.Errorf("conversation building failed: %w", err)
	}
	result.ConversationsCount = conversationsCount

	result.MaxMessageRowID = maxRowID

	return result, nil
}

// GetMaxMessageRowID returns the maximum ROWID from the message table
func (c *ChatDB) GetMaxMessageRowID() (int64, error) {
	var maxRowID int64
	query := `SELECT COALESCE(MAX(ROWID), 0) FROM message`

	err := c.db.QueryRow(query).Scan(&maxRowID)
	if err != nil {
		return 0, fmt.Errorf("failed to query max message ROWID: %w", err)
	}

	return maxRowID, nil
}

func writeBatch(db *sql.DB, write func(*sql.Tx) (int, error)) (int, error) {
	tx, err := db.Begin()
	if err != nil {
		return 0, fmt.Errorf("failed to begin transaction: %w", err)
	}
	defer tx.Rollback()

	count, err := write(tx)
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("failed to commit transaction: %w", err)
	}
	return count, nil
}

func readRows[T any](db *sql.DB, name, query string, scan func(*sql.Rows, *T) error, args ...any) ([]T, error) {
	rows, err := db.Query(query, args...)
	if err != nil {
		return nil, fmt.Errorf("failed to query %ss: %w", name, err)
	}
	defer rows.Close()

	var results []T
	for rows.Next() {
		var item T
		if err := scan(rows, &item); err != nil {
			return nil, fmt.Errorf("failed to scan %s: %w", name, err)
		}
		results = append(results, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("error iterating %ss: %w", name, err)
	}
	return results, nil
}

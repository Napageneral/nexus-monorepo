package etl

import (
	"database/sql"
	"fmt"
)

// Handle represents a contact from chat.db
type Handle struct {
	ROWID int64
	ID    string // phone number or email
}

// SyncHandles copies handles from chat.db to contacts + contact_identifiers in eve.db
// Returns the number of handles synced
func SyncHandles(chatDB *ChatDB, warehouseDB *sql.DB) (int, error) {
	// Read all handles from chat.db
	handles, err := chatDB.GetHandles()
	if err != nil {
		return 0, fmt.Errorf("failed to read handles: %w", err)
	}

	return writeBatch(warehouseDB, func(tx *sql.Tx) (int, error) {
		// Insert handles into contacts and contact_identifiers
		for _, handle := range handles {
			if err := insertHandle(tx, &handle); err != nil {
				return 0, fmt.Errorf("failed to insert handle %d: %w", handle.ROWID, err)
			}
		}
		return len(handles), nil
	})
}

// GetHandles reads all handles from chat.db
func (c *ChatDB) GetHandles() ([]Handle, error) {
	query := `
		SELECT ROWID, id
		FROM handle
		ORDER BY ROWID
	`

	return readRows(c.db, "handle", query, func(rows *sql.Rows, h *Handle) error {
		return rows.Scan(&h.ROWID, &h.ID)
	})
}

// isNumericOrEmpty checks if a name is empty, numeric-only, or just the identifier itself
func isNumericOrEmpty(name string, identifier string) bool {
	if name == identifier {
		return true
	}
	for _, r := range name {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// insertHandle inserts a handle into contacts and contact_identifiers
// Uses normalization and deduplication: looks up existing contact by normalized identifier
// before creating a new one. Reuses contact_id if found and updates name if needed.
func insertHandle(tx *sql.Tx, handle *Handle) error {
	normalized, identifierType := normalizeIdentifier(handle.ID)
	if normalized == "" {
		// Skip empty identifiers
		return nil
	}

	// Lookup existing contact by normalized identifier
	var existingContactID sql.NullInt64
	var existingName sql.NullString
	lookupQuery := `
		SELECT ci.contact_id, c.name
		FROM contact_identifiers ci
		JOIN contacts c ON ci.contact_id = c.id
		WHERE ci.identifier = ? AND ci.type = ?
		LIMIT 1
	`
	err := tx.QueryRow(lookupQuery, normalized, identifierType).Scan(&existingContactID, &existingName)

	// chat.db supplies no names. Only replace a placeholder with the normalized ID.
	contactID := existingContactID.Int64
	switch err {
	case sql.ErrNoRows:
		contactID = handle.ROWID
		contactQuery := `
			INSERT INTO contacts (id, name, data_source, last_updated)
			VALUES (?, ?, 'chat.db', CURRENT_TIMESTAMP)
			ON CONFLICT(id) DO UPDATE SET
				name = CASE
					WHEN contacts.name IS NULL OR contacts.name = '' OR 
					     (SELECT 1 FROM (SELECT 1) WHERE contacts.name GLOB '[0-9]*' AND contacts.name NOT GLOB '*[^0-9]*') THEN excluded.name
					ELSE contacts.name
				END,
				last_updated = CURRENT_TIMESTAMP
		`
		if _, err := tx.Exec(contactQuery, contactID, normalized); err != nil {
			return fmt.Errorf("failed to insert contact: %w", err)
		}
	case nil:
		if isNumericOrEmpty(stringOrEmpty(existingName), normalized) {
			updateQuery := `
				UPDATE contacts
				SET name = ?, last_updated = CURRENT_TIMESTAMP
				WHERE id = ?
			`
			if _, err := tx.Exec(updateQuery, normalized, contactID); err != nil {
				return fmt.Errorf("failed to update contact name: %w", err)
			}
		}
	default:
		return fmt.Errorf("failed to lookup existing contact: %w", err)
	}

	// Insert into contact_identifiers table
	// Use ON CONFLICT to handle UNIQUE(identifier, type) constraint gracefully
	// If identifier already exists, update last_used and ensure contact_id matches
	identifierQuery := `
		INSERT INTO contact_identifiers (contact_id, identifier, type, is_primary, last_used)
		VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP)
		ON CONFLICT(identifier, type) DO UPDATE SET
			contact_id = excluded.contact_id,
			last_used = CURRENT_TIMESTAMP
	`
	if _, err := tx.Exec(identifierQuery, contactID, normalized, identifierType); err != nil {
		return fmt.Errorf("failed to insert/update contact_identifier: %w", err)
	}

	return nil
}

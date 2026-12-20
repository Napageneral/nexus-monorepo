package etl

import (
	"database/sql"
	"fmt"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

// Watermark represents a sync progress marker
type Watermark struct {
	Source    string
	Name      string
	ValueInt  sql.NullInt64
	ValueText sql.NullString
	UpdatedTS int64
}

// GetWatermark retrieves a watermark from the warehouse DB
func GetWatermark(db *sql.DB, source, name string) (*Watermark, error) {
	query := `
		SELECT source, name, value_int, value_text, updated_ts
		FROM watermarks
		WHERE source = ? AND name = ?
	`

	var wm Watermark
	err := db.QueryRow(query, source, name).Scan(
		&wm.Source,
		&wm.Name,
		&wm.ValueInt,
		&wm.ValueText,
		&wm.UpdatedTS,
	)

	if err == sql.ErrNoRows {
		// No watermark exists yet
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("failed to get watermark: %w", err)
	}

	return &wm, nil
}

// SetWatermark upserts a watermark in the warehouse DB. Monitor and backfill
// can finish out of order. Compare their message positions in the write itself.
func SetWatermark(db *sql.DB, source, name string, valueInt *int64, valueText *string) error {
	now := time.Now().Unix()

	query := `
		INSERT INTO watermarks (source, name, value_int, value_text, updated_ts)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(source, name) DO UPDATE SET
			value_int = excluded.value_int,
			value_text = excluded.value_text,
			updated_ts = excluded.updated_ts
		WHERE excluded.source != 'chatdb' OR excluded.name != 'message_rowid'
			OR watermarks.value_int IS NULL OR excluded.value_int IS NULL
			OR excluded.value_int >= watermarks.value_int
	`

	_, err := db.Exec(query, source, name, valueInt, valueText, now)
	if err != nil {
		return fmt.Errorf("failed to set watermark: %w", err)
	}

	return nil
}

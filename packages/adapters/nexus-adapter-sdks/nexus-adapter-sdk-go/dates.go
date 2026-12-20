package nexadapter

import (
	"strings"
	"time"
)

const isoDateLayout = "2006-01-02"

// MetricTimestamp converts an ISO date string (YYYY-MM-DD) to Unix milliseconds
// at noon in the given timezone. If tz is nil, defaults to UTC.
//
// Anchoring at noon avoids ambiguity around day boundaries and DST transitions.
// The timezone parameter allows clinics to anchor metrics in their local business
// day rather than UTC.
//
// Falls back to the current time if parsing fails.
func MetricTimestamp(isoDate string, tz *time.Location) int64 {
	if tz == nil {
		tz = time.UTC
	}
	trimmed := strings.TrimSpace(isoDate)
	if trimmed == "" {
		return time.Now().UnixMilli()
	}

	// Parse as a date in the specified timezone
	parsed, err := time.ParseInLocation(isoDateLayout, trimmed, tz)
	if err != nil {
		return time.Now().UnixMilli()
	}
	return parsed.Add(12 * time.Hour).UnixMilli()
}

// ExtractISODate returns a valid YYYY-MM-DD prefix, regardless of any trailing time or offset.
//
// Returns "" if no date could be extracted.
func ExtractISODate(timestamp string) string {
	trimmed := strings.TrimSpace(timestamp)
	if len(trimmed) >= 10 {
		candidate := trimmed[:10]
		if _, err := time.Parse(isoDateLayout, candidate); err == nil {
			return candidate
		}
	}
	return ""
}

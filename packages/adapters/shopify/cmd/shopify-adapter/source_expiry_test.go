package main

import (
	"testing"
	"time"
)

func TestExpiredFinanceCaptureDiscardsOnlyUncommittedProgress(t *testing.T) {
	sourceStateFixture(t)
	const connection = "finance-retry"
	const family = "finance.transactions"
	spec := shopifySourceFamilies[family]
	now := time.Date(2026, 7, 28, 18, 0, 0, 0, time.UTC)
	// A prior page committed 200 within this window. The stable cursor is
	// still 100 until the terminal page is acknowledged.
	_, err := withLockedSourceState(connection, func(state *shopifySourceState) (struct{}, error) {
		state.Families[family] = shopifySourceFamilyState{
			ProviderCursor: "100", WindowProviderCursor: "200", PageCursor: "page-2",
			WindowSince: now.Add(-time.Hour).Format(time.RFC3339Nano), WindowThrough: now.Format(time.RFC3339Nano),
		}
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	abandoned, err := beginSourceCapture(connection, spec, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := finishSourceCapture(connection, family, abandoned.CaptureID, "", "300", true); err != nil {
		t.Fatal(err)
	}
	// The consumer dies before commit. The replay returns an empty terminal page.
	retry, err := beginSourceCapture(connection, spec, now.Add(shopifySourceLeaseTTL))
	if err != nil {
		t.Fatal(err)
	}
	if retry.PageCursor != "page-2" || retry.NextProviderCursor != "200" {
		t.Errorf("retry resumed page %q with provider cursor %q, want page-2 and 200", retry.PageCursor, retry.NextProviderCursor)
	}
	if err := finishSourceCapture(connection, family, retry.CaptureID, "", retry.NextProviderCursor, true); err != nil {
		t.Fatal(err)
	}
	result, err := commitSourceCapture(connection, family, retry.CaptureID)
	if err != nil {
		t.Fatal(err)
	}
	if result.ProviderCursor != "200" {
		t.Fatalf("committed provider cursor %q, want 200", result.ProviderCursor)
	}
}

package nexadapter

import (
	"encoding/json"
	"testing"
)

func TestAdapterHealthAccountContact(t *testing.T) {
	checkJSON := func(health AdapterHealth, want string) {
		t.Helper()
		got, err := json.Marshal(health)
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != want {
			t.Fatalf("marshaled health = %s, want %s", got, want)
		}
	}

	contact := ConnectionAccountContact{Platform: "slack", SpaceID: "T0987654", ContactID: "U9999999"}
	health := AdapterHealth{Connected: true, ConnectionID: "echo-bot", AccountContact: &contact}
	const wire = `{"connected":true,"connection_id":"echo-bot","account_contact":{"platform":"slack","space_id":"T0987654","contact_id":"U9999999"}}`
	checkJSON(health, wire)

	var decoded AdapterHealth
	if err := json.Unmarshal([]byte(wire), &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.AccountContact == nil || *decoded.AccountContact != contact {
		t.Fatalf("decoded account_contact = %+v, want %+v", decoded.AccountContact, contact)
	}
	checkJSON(decoded, wire)

	health.AccountContact = &ConnectionAccountContact{}
	checkJSON(health, `{"connected":true,"connection_id":"echo-bot","account_contact":{"platform":"","space_id":"","contact_id":""}}`)

	health.AccountContact = nil
	health.Account = "vrtly-agent"
	health.LastEventAt = 1707235200000
	health.Details = map[string]any{"note": "ok"}
	checkJSON(health, `{"connected":true,"connection_id":"echo-bot","account":"vrtly-agent","last_event_at":1707235200000,"details":{"note":"ok"}}`)
}

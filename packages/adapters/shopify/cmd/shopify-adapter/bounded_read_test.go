package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/iotest"
)

type tokenResponseBody struct {
	io.Reader
	closed bool
}

func (b *tokenResponseBody) Close() error {
	b.closed = true
	return nil
}

func (b *tokenResponseBody) RoundTrip(req *http.Request) (*http.Response, error) {
	req.Body.Close()
	return &http.Response{StatusCode: http.StatusOK, Body: b}, nil
}

func TestShopifyTokenReadBoundaries(t *testing.T) {
	originalClient, originalCache := shopifyHTTPClient, tokenCache
	t.Cleanup(func() { shopifyHTTPClient, tokenCache = originalClient, originalCache })
	t.Setenv(nexadapterStateDirEnvName, "")
	const payload = `{"access_token":"fixture"}`
	atLimit := payload + strings.Repeat(" ", maxOAuthResponseBytes-len(payload))
	for _, tc := range []struct {
		name      string
		reader    io.Reader
		wantError bool
		cause     error
	}{
		{"read failure after valid JSON", io.MultiReader(strings.NewReader(payload), iotest.ErrReader(io.ErrUnexpectedEOF)), true, io.ErrUnexpectedEOF},
		{"one byte over", strings.NewReader(atLimit + " "), true, nil},
		{"exact limit", strings.NewReader(atLimit), false, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := &tokenResponseBody{Reader: tc.reader}
			shopifyHTTPClient = &http.Client{Transport: body, Timeout: defaultHTTPTimeout}
			tokenCache = nil
			token, err := fetchFreshShopifyAccessToken(context.Background(), &shopifyState{ShopDomain: "fixture.invalid"})
			if !body.closed {
				t.Error("token response body left open")
			}
			if tc.wantError {
				if err == nil || token.Value != "" || tokenCache != nil {
					t.Fatal("accepted or cached an incomplete response")
				}
				if tc.cause != nil && !errors.Is(err, tc.cause) {
					t.Fatalf("lost read error: %v", err)
				}
				return
			}
			if err != nil || token.Value != "fixture" || tokenCache == nil {
				t.Fatalf("rejected exact-limit response: %v", err)
			}
		})
	}
}

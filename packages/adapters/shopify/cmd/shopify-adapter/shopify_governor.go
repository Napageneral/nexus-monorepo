package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

const (
	shopifyGovernorSlots          = 2
	shopifyGovernorRequestSpacing = time.Second
	shopifyGovernorPollInterval   = 25 * time.Millisecond
	shopifyGovernorDefaultBackoff = 30 * time.Second
	shopifyGovernorMaxBackoff     = time.Hour
)

type shopifyGovernorState struct {
	Version       int    `json:"version"`
	NextRequestAt string `json:"next_request_at,omitempty"`
	BackoffUntil  string `json:"backoff_until,omitempty"`
}

type shopifyGovernorLease struct {
	file         *os.File
	localRelease func()
}

func (lease *shopifyGovernorLease) release() {
	if lease == nil || lease.file == nil {
		return
	}
	_ = syscall.Flock(int(lease.file.Fd()), syscall.LOCK_UN)
	_ = lease.file.Close()
	lease.file = nil
	if lease.localRelease != nil {
		lease.localRelease()
		lease.localRelease = nil
	}
}

var shopifyLocalGovernor sync.Map // directory -> chan struct{}

func acquireShopifyLocalGovernorSlot(ctx context.Context, dir string) (func(), error) {
	value, ok := shopifyLocalGovernor.Load(dir)
	if !ok {
		value, _ = shopifyLocalGovernor.LoadOrStore(dir, make(chan struct{}, shopifyGovernorSlots))
	}
	slots := value.(chan struct{})
	select {
	case slots <- struct{}{}:
		return func() { <-slots }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

type shopifyGovernedBody struct {
	io.ReadCloser
	lease *shopifyGovernorLease
}

func (body *shopifyGovernedBody) Close() error {
	err := body.ReadCloser.Close()
	body.lease.release()
	return err
}

func shopifyGovernorDir(connectionID string) (string, error) {
	statePath, _, err := sourceStatePaths(connectionID)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(filepath.Dir(statePath), "request-governor")
	if err := secureShopifyStateDirectory(dir); err != nil {
		return "", fmt.Errorf("create Shopify request governor directory: %w", err)
	}
	return dir, nil
}

func acquireShopifyGovernorSlot(ctx context.Context, dir string) (*shopifyGovernorLease, error) {
	localRelease, err := acquireShopifyLocalGovernorSlot(ctx, dir)
	if err != nil {
		return nil, err
	}
	for {
		for slot := 0; slot < shopifyGovernorSlots; slot++ {
			path := filepath.Join(dir, fmt.Sprintf("slot-%d.lock", slot))
			file, err := openShopifyPrivateFile(path, syscall.O_RDWR, true)
			if err != nil {
				localRelease()
				return nil, fmt.Errorf("open Shopify request governor slot: %w", err)
			}
			if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
				return &shopifyGovernorLease{file: file, localRelease: localRelease}, nil
			}
			_ = file.Close()
		}
		if err := nexadapter.SleepContext(ctx, shopifyGovernorPollInterval); err != nil {
			localRelease()
			return nil, err
		}
	}
}

func parseGovernorTime(value string) time.Time {
	parsed, _ := time.Parse(time.RFC3339Nano, strings.TrimSpace(value))
	return parsed
}

func lockShopifyState(path, label string) (*shopifyGovernorLease, error) {
	file, err := openShopifyPrivateFile(path, syscall.O_RDWR, true)
	if err != nil {
		if label != "" {
			err = fmt.Errorf("open Shopify %s lock: %w", label, err)
		}
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		_ = file.Close()
		if label != "" {
			err = fmt.Errorf("lock Shopify %s: %w", label, err)
		}
		return nil, err
	}
	return &shopifyGovernorLease{file: file}, nil
}

func writeShopifyStateJSON(path string, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return writeShopifyPrivateFileAtomic(path, append(raw, '\n'))
}

func editGovernorState(dir, label string, update func(*shopifyGovernorState) time.Duration) (time.Duration, error) {
	lock, err := lockShopifyState(filepath.Join(dir, "state.lock"), label)
	if err != nil {
		return 0, err
	}
	defer lock.release()
	path := filepath.Join(dir, "state.json")
	state := shopifyGovernorState{Version: 1}
	if raw, readErr := readShopifyPrivateFile(path); readErr == nil {
		if err := json.Unmarshal(raw, &state); err != nil || state.Version != 1 {
			return 0, errors.New("Shopify request governor state is invalid")
		}
	} else if !errors.Is(readErr, os.ErrNotExist) {
		return 0, fmt.Errorf("read Shopify request governor state: %w", readErr)
	}
	if wait := update(&state); wait > 0 {
		return wait, nil
	}
	err = writeShopifyStateJSON(path, state)
	if err != nil && label != "" {
		return 0, fmt.Errorf("persist Shopify request governor reservation: %w", err)
	}
	return 0, err
}

func reserveShopifyRequest(ctx context.Context, dir string, now func() time.Time) error {
	for {
		wait, err := editGovernorState(dir, "request governor", func(state *shopifyGovernorState) time.Duration {
			current := now().UTC()
			readyAt := parseGovernorTime(state.NextRequestAt)
			if backoff := parseGovernorTime(state.BackoffUntil); backoff.Sub(current) > shopifyGovernorMaxBackoff {
				// Older governors persisted unbounded Retry-After dates.
				state.BackoffUntil = ""
			} else if backoff.After(readyAt) {
				readyAt = backoff
			}
			if readyAt.After(current) {
				return readyAt.Sub(current)
			}
			state.NextRequestAt = current.Add(shopifyGovernorRequestSpacing).Format(time.RFC3339Nano)
			return 0
		})
		if err != nil || wait == 0 {
			return err
		}
		if err := nexadapter.SleepContext(ctx, wait); err != nil {
			return err
		}
	}
}

func updateShopifyGovernorBackoff(dir string, until time.Time) error {
	_, err := editGovernorState(dir, "", func(state *shopifyGovernorState) time.Duration {
		if until.After(parseGovernorTime(state.BackoffUntil)) {
			state.BackoffUntil = until.UTC().Format(time.RFC3339Nano)
		}
		return 0
	})
	return err
}

func shopifyRetryAfter(response *http.Response, now time.Time) time.Time {
	value := strings.TrimSpace(response.Header.Get("Retry-After"))
	if seconds, err := strconv.Atoi(value); err == nil && seconds > 0 && seconds <= int(shopifyGovernorMaxBackoff/time.Second) {
		return now.Add(time.Duration(seconds) * time.Second)
	}
	if parsed, err := http.ParseTime(value); err == nil && parsed.After(now) && parsed.Sub(now) <= shopifyGovernorMaxBackoff {
		return parsed
	}
	return now.Add(shopifyGovernorDefaultBackoff)
}

func shopifyRESTPressureDelay(response *http.Response) time.Duration {
	parts := strings.Split(strings.TrimSpace(response.Header.Get("X-Shopify-Shop-Api-Call-Limit")), "/")
	if len(parts) != 2 {
		return 0
	}
	used, usedErr := strconv.Atoi(strings.TrimSpace(parts[0]))
	limit, limitErr := strconv.Atoi(strings.TrimSpace(parts[1]))
	if usedErr != nil || limitErr != nil || used < 0 || limit <= 0 || used > limit || limit > math.MaxInt/100 {
		return 0
	}
	percent := used * 100 / limit
	if percent < 80 {
		return 0
	}
	return time.Duration(percent-79) * 250 * time.Millisecond
}

func doShopifyRequest(ctx context.Context, state *shopifyState, request *http.Request) (*http.Response, error) {
	if state == nil || strings.TrimSpace(state.ConnectionID) == "" || os.Getenv(nexadapterStateDirEnvName) == "" {
		return shopifyHTTPClient.Do(request)
	}
	dirStartedAt := time.Now()
	dir, err := shopifyGovernorDir(state.ConnectionID)
	recordShopifyHealthLatency(ctx, "governor_state", dirStartedAt)
	if err != nil {
		return nil, err
	}
	slotStartedAt := time.Now()
	lease, err := acquireShopifyGovernorSlot(ctx, dir)
	recordShopifyHealthLatency(ctx, "governor_slot_wait", slotStartedAt)
	if err != nil {
		return nil, fmt.Errorf("acquire Shopify request governor: %w", err)
	}
	reservationStartedAt := time.Now()
	if err := reserveShopifyRequest(ctx, dir, time.Now); err != nil {
		lease.release()
		return nil, err
	}
	recordShopifyHealthLatency(ctx, "governor_reservation_wait", reservationStartedAt)
	httpStartedAt := time.Now()
	response, err := shopifyHTTPClient.Do(request)
	recordShopifyHealthLatency(ctx, "http_headers", httpStartedAt)
	if err != nil {
		lease.release()
		return nil, err
	}
	response.Body = &shopifyGovernedBody{ReadCloser: response.Body, lease: lease}
	now := time.Now().UTC()
	if response.StatusCode == http.StatusUnauthorized && strings.TrimSpace(request.Header.Get("X-Shopify-Access-Token")) != "" {
		if err := invalidateShopifyAccessToken(state); err != nil {
			_ = response.Body.Close()
			return nil, fmt.Errorf("invalidate rejected Shopify token: %w", err)
		}
	}
	var until time.Time
	var reason string
	if response.StatusCode == http.StatusTooManyRequests {
		until, reason = shopifyRetryAfter(response, now), "429 backoff"
	} else if delay := shopifyRESTPressureDelay(response); delay > 0 {
		until, reason = now.Add(delay), "request pressure delay"
	}
	if reason != "" {
		if err := updateShopifyGovernorBackoff(dir, until); err != nil {
			_ = response.Body.Close()
			return nil, fmt.Errorf("persist Shopify %s: %w", reason, err)
		}
	}
	return response, nil
}

// Keep the environment-variable name local so the governor does not depend on
// SDK implementation details beyond the documented process contract.
const nexadapterStateDirEnvName = "NEXUS_ADAPTER_STATE_DIR"

package pipeline

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"
)

type Bridge struct {
	URL, Token string
	HTTP       *http.Client
	mu         sync.Mutex
	permit     permitState
}

type permitState int

const (
	permitHeld permitState = iota
	permitSuspended
	permitResumePending
)

// Call sends a callback declared in bridge_contract.json. Results that fit the
// declared result limit always fit the encoded request limit; a larger
// envelope fails here instead of being rejected after a paid call.
func (b *Bridge) Call(ctx context.Context, operation string, input, output any) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.call(ctx, operation, input, output)
}

// call holds mu so concurrent render chunks share one permit transition.
func (b *Bridge) call(ctx context.Context, operation string, input, output any) error {
	declared, ok := bridgeContract.operation(operation)
	if !ok {
		return fmt.Errorf("undeclared processor callback %s", operation)
	}
	data, err := encodeBridgeMessage(input)
	if err != nil {
		return err
	}
	limits := bridgeContract.Limits
	if int64(len(data)) > limits.RequestBytes {
		return &GatewayFailure{Message: "Processor callback exceeds its encoded size limit", Code: "processor_callback_too_large"}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.URL+"/"+operation, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+b.Token)
	req.Header.Set("Content-Type", "application/json")
	resume := b.permit == permitResumePending && !declared.AfterCancellation
	if resume {
		req.Header.Set(bridgeContract.ResumeHeader, "1")
	}
	res, err := b.HTTP.Do(req)
	if err != nil {
		return errors.New("durable adapter unavailable")
	}
	defer res.Body.Close()
	if resume {
		// The adapter reacquires the permit before running the operation, even
		// when the operation itself then fails.
		b.permit = permitHeld
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, limits.ResponseBytes+1))
	if err != nil {
		return err
	}
	if int64(len(body)) > limits.ResponseBytes {
		return fmt.Errorf("durable adapter response to %s exceeds its size limit", operation)
	}
	if res.StatusCode != 200 {
		var failure GatewayFailure
		if res.StatusCode == bridgeContract.Rejection.Status && bridgeContract.decodes(bridgeContract.Rejection.Body, body) &&
			json.Unmarshal(body, &failure) == nil && failure.Message != "" {
			return &failure
		}
		return fmt.Errorf("durable adapter rejected operation %s (%d)", operation, res.StatusCode)
	}
	// Only responses Go uses are checked against the declared schema.
	if output == nil {
		return nil
	}
	if !bridgeContract.decodes(declared.Response, body) {
		return fmt.Errorf("durable adapter returned an invalid response to %s", operation)
	}
	return json.Unmarshal(body, output)
}

func (b *Bridge) finishCall(ctx context.Context, receipt any) {
	finishCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	// A failed callback leaves a durable receipt with unknown usage.
	_ = b.Call(finishCtx, "call/finish", receipt, nil)
}

// Suspend releases the job's local processing permit while keeping durable job
// ownership. The permit stays released until Resume; repeated calls are free.
func (b *Bridge) Suspend(ctx context.Context) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.permit != permitHeld {
		b.permit = permitSuspended
		return nil
	}
	if err := b.call(ctx, "capacity/suspend", nil, nil); err != nil {
		return err
	}
	b.permit = permitSuspended
	return nil
}

// Resume marks the permit to be reacquired by the next adapter call, which waits
// for it there; returning responses take priority over new work. This saves a
// round trip per model call. Response bodies read before that call are bounded
// by the response byte budget, not the permit.
func (b *Bridge) Resume(ctx context.Context) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.permit == permitSuspended {
		b.permit = permitResumePending
	}
	return ctx.Err()
}

// Wait runs wait without a local permit unless try obtains the resource at once.
func (b *Bridge) Wait(ctx context.Context, try func() bool, wait func() error) error {
	if try != nil && try() {
		return nil
	}
	if err := b.Suspend(ctx); err != nil {
		return err
	}
	return wait()
}

// waitForSlot keeps local capacity when the channel can admit work immediately.
func (b *Bridge) waitForSlot(ctx context.Context, slot chan<- struct{}) error {
	return b.Wait(ctx, func() bool {
		select {
		case slot <- struct{}{}:
			return true
		default:
			return false
		}
	}, func() error {
		select {
		case slot <- struct{}{}:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
}

// StartCall records the pending usage receipt; the adapter also releases the
// local permit for the provider wait, saving a separate suspension round trip.
func (b *Bridge) StartCall(ctx context.Context) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var receipt struct {
		ID string `json:"id"`
	}
	if err := b.call(ctx, "call/start", nil, &receipt); err != nil {
		return "", err
	}
	b.permit = permitSuspended
	return receipt.ID, nil
}

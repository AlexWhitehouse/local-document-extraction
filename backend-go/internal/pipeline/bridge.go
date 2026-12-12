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
	// mu serializes permit releases; state guards the flags below.
	mu        sync.Mutex
	state     sync.Mutex
	suspended bool
	// resume asks the next adapter call to reacquire the permit before it runs.
	resume bool
}

// Call sends a callback declared in bridge_contract.json. Results that fit the
// declared result limit always fit the encoded request limit; a larger
// envelope fails here instead of being rejected after a paid call.
func (b *Bridge) Call(ctx context.Context, operation string, input, output any) error {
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
	b.state.Lock()
	resume := b.resume && !declared.AfterCancellation
	b.state.Unlock()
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
		b.state.Lock()
		if b.resume {
			b.resume, b.suspended = false, false
		}
		b.state.Unlock()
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
	// Acknowledgements are not read, so only responses Go uses are checked.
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
	b.state.Lock()
	suspended := b.suspended
	// A pending resume has not reached the adapter yet, so nothing to release.
	b.resume = false
	b.state.Unlock()
	if suspended {
		return nil
	}
	if err := b.Call(ctx, "capacity/suspend", nil, nil); err != nil {
		return err
	}
	b.state.Lock()
	b.suspended = true
	b.state.Unlock()
	return nil
}

// Resume marks the permit to be reacquired by the next adapter call, which waits
// for it there; returning responses take priority over new work. This saves a
// round trip per model call. Response bodies read before that call are bounded
// by the response byte budget, not the permit.
func (b *Bridge) Resume(ctx context.Context) error {
	b.state.Lock()
	defer b.state.Unlock()
	if b.suspended {
		b.resume = true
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
	var receipt struct {
		ID string `json:"id"`
	}
	if err := b.Call(ctx, "call/start", nil, &receipt); err != nil {
		return "", err
	}
	b.state.Lock()
	b.suspended, b.resume = true, false
	b.state.Unlock()
	return receipt.ID, nil
}

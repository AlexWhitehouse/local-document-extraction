package pipeline

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"

	"document-extraction.local/backend/internal/pdfwire"
)

type RunRequest struct {
	Bridge    string `json:"bridge"`
	Token     string `json:"token"`
	Workspace string `json:"workspace"`
	Directory string `json:"directory"`
}

type Engine struct {
	transport   *Transport
	adapterHTTP *http.Client
	Active      atomic.Int64
	Completed   atomic.Uint64
	Failed      atomic.Uint64
}

func NewEngine(transport *Transport) *Engine {
	return &Engine{
		transport: transport,
		adapterHTTP: &http.Client{Transport: &http.Transport{
			MaxIdleConns: 128, MaxIdleConnsPerHost: 128, IdleConnTimeout: 90 * time.Second,
		}},
	}
}

// step is the adapter's next stage together with its durable claim.
type step struct {
	Stage string          `json:"stage"`
	Task  json.RawMessage `json:"task"`
}

func (e *Engine) Run(ctx context.Context, input RunRequest) error {
	e.Active.Add(1)

	defer e.Active.Add(-1)
	bridge := &Bridge{URL: input.Bridge, Token: input.Token, HTTP: e.adapterHTTP}
	cache := &preparationCache{paths: make(map[string][]string)}
	defer func() {
		e.transport.releaseResponse(cache)
		e.transport.releaseSharedPages(cache)
		os.RemoveAll(input.Directory)
		e.transport.Artifacts.release(cache.bytes)
	}()
	for {
		var next step
		if err := bridge.Call(ctx, "next", nil, &next); err != nil {
			return e.fail(ctx, bridge, "", err)
		}
		if next.Stage == "done" {
			e.Completed.Add(1)
			return nil
		}
		if next.Stage == "materialize" {
			if err := e.materialize(ctx, bridge, input, cache, next.Task); err != nil {
				return e.fail(ctx, bridge, "materialize", err)
			}
			e.Completed.Add(1)
			return nil
		}
		stage := next.Stage
		if stage != "split" && stage != "route" && stage != "extract" {
			return errors.New("unknown processing stage")
		}
		var task ModelTask
		if err := json.Unmarshal(next.Task, &task); err != nil {
			return e.fail(ctx, bridge, stage, err)
		}
		if task.Done {
			return nil
		}
		task.Continuation = stage != "split"
		task.Final = stage == "extract"
		tries := 1
		if stage != "extract" {
			tries = 3
		}
		var result json.RawMessage
		var err error
		for attempt := 0; attempt < tries; attempt++ {
			result, err = e.transport.Call(ctx, input.Workspace, task, input.Directory, cache, bridge)
			if err == nil {
				err = bridge.Call(ctx, stage+"/complete-with-usage", map[string]any{"result": result, "receipt": cache.receipt}, nil)
				cache.receipt = nil
			}
			e.transport.releaseResponse(cache)
			result = nil
			if err == nil {
				break
			}
			var failure *GatewayFailure
			if !errors.As(err, &failure) || !failure.Retryable || attempt+1 >= tries {
				break
			}
			delay := max(time.Duration(250*(1<<attempt))*time.Millisecond, time.Duration(failure.RetryAfterMS)*time.Millisecond)
			if delay > 60*time.Second {
				break
			}
			if err := bridge.Wait(ctx, nil, func() error {
				timer := time.NewTimer(delay)
				defer timer.Stop()
				select {
				case <-timer.C:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}); err != nil {
				return err
			}
		}
		if err != nil {
			return e.fail(ctx, bridge, stage, err)
		}
		if stage == "extract" {
			e.Completed.Add(1)
			return nil
		}
	}
}

func (e *Engine) fail(ctx context.Context, b *Bridge, stage string, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	failure := &GatewayFailure{Message: "Document processing failed"}
	var typed *GatewayFailure
	if errors.As(err, &typed) {
		failure = typed
	}
	e.Failed.Add(1)
	return b.Call(ctx, "failure", map[string]any{"stage": stage, "failure": failure}, nil)
}

func (e *Engine) materialize(ctx context.Context, b *Bridge, input RunRequest, cache *preparationCache, claim json.RawMessage) error {
	var task struct {
		Source  string  `json:"source"`
		Groups  [][]int `json:"groups"`
		Virtual bool    `json:"virtual"`
	}
	if err := json.Unmarshal(claim, &task); err != nil {
		return err
	}
	if task.Virtual {
		if err := b.Call(ctx, "materialize/complete", map[string]any{}, nil); err != nil {
			return err
		}
		keep := make(map[int]bool)
		for _, group := range task.Groups {
			for _, page := range group {
				keep[page] = true
			}
		}
		var excluded []string
		for page, key := range cache.published {
			if !keep[page] {
				excluded = append(excluded, key)
			}
		}
		if e.transport.pages != nil {
			e.transport.pages.remove(excluded)
		}
		cache.handedOff = true
		return nil
	}
	if err := e.transport.clearPreparation(input.Directory, cache); err != nil {
		return err
	}
	artifacts := []string{}
	if len(task.Groups) > 0 {
		reserve := func() error {
			if err := e.transport.reserveArtifacts(ctx, b, pdfwire.Contract.MaxTotalArtifactBytes); err != nil {
				return err
			}
			cache.bytes += pdfwire.Contract.MaxTotalArtifactBytes
			return nil
		}
		paths, err := runPDF(ctx, b, e.transport.PDF, task.Source, input.Directory, map[string]any{"operation": "materialize", "groups": task.Groups}, true, reserve)
		if err != nil {
			return err
		}
		if len(paths) != len(task.Groups) {
			return errors.New("PDF child count mismatch")
		}
		for _, path := range paths {
			artifacts = append(artifacts, filepath.Base(path))
		}
	}
	return b.Call(ctx, "materialize/complete", map[string]any{"artifacts": artifacts}, nil)
}

package pipeline

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/http/httptrace"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"document-extraction.local/backend/internal/pdf"
)

type ModelTask struct {
	Final                bool   `json:"-"`
	CacheID              string `json:"cache_id"`
	Continuation         bool   `json:"-"`
	Done                 bool   `json:"done"`
	URL                  string `json:"url"`
	Credential           string `json:"credential"`
	Prefix               string `json:"prefix"`
	Suffix               string `json:"suffix"`
	Source               string `json:"source"`
	Mime                 string `json:"mime"`
	Render               bool   `json:"render"`
	Sequential           bool   `json:"sequential"`
	Pages                []int  `json:"pages"`
	PageCount            int    `json:"page_count"`
	TimeoutMS            int    `json:"timeout_ms"`
	MaximumResponseBytes int64  `json:"maximum_response_bytes"`
}

type GatewayFailure struct {
	Message      string `json:"message"`
	Retryable    bool   `json:"retryable"`
	RetryAfterMS int64  `json:"retry_after_ms"`
	Status       int    `json:"status"`
	Code         string `json:"code,omitempty"`
}

func (e *GatewayFailure) Error() string { return e.Message }

type Transport struct {
	pages      *pageCache
	Responses  *responseBudget
	Artifacts  *byteBudget
	HTTP       *http.Client
	PDF        *pdf.Pool
	Renderer   *pdf.Pool
	slots      *providerLimiter
	uploads    chan struct{}
	InFlight   atomic.Int64
	Uploading  atomic.Int64
	mu         sync.Mutex
	sequential map[string]*workspaceTurn
}
type workspaceTurn struct {
	slot chan struct{}
	refs int
}

func NewTransport(pool, renderer *pdf.Pool, capacity int, artifactBytes, responseBytes int64) *Transport {
	return &Transport{Responses: newResponseBudget(responseBytes), Artifacts: newByteBudget(artifactBytes), PDF: pool, Renderer: renderer, slots: newProviderLimiter(capacity), uploads: make(chan struct{}, max(1, runtime.GOMAXPROCS(0)*2)), sequential: make(map[string]*workspaceTurn), HTTP: &http.Client{
		Transport:     &http.Transport{ForceAttemptHTTP2: true, HTTP2: &http.HTTP2Config{MaxReceiveBufferPerStream: 256 << 10, MaxReceiveBufferPerConnection: (4 << 20) - 1}, MaxIdleConns: capacity * 2, MaxIdleConnsPerHost: capacity, MaxConnsPerHost: capacity, IdleConnTimeout: 90 * time.Second, ResponseHeaderTimeout: 300 * time.Second},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

// turn serializes provider calls for Workspaces that require it. Only waiting
// for another call's turn releases the local permit.
func (t *Transport) turn(ctx context.Context, workspace string, b *Bridge) (func(), error) {
	t.mu.Lock()
	turn := t.sequential[workspace]
	if turn == nil {
		turn = &workspaceTurn{slot: make(chan struct{}, 1)}
		t.sequential[workspace] = turn
	}
	turn.refs++
	t.mu.Unlock()
	releaseRef := func() {
		t.mu.Lock()
		turn.refs--
		if turn.refs == 0 {
			delete(t.sequential, workspace)
		}
		t.mu.Unlock()
	}
	err := b.waitForSlot(ctx, turn.slot)
	if err != nil {
		releaseRef()
		return nil, err
	}
	return func() { <-turn.slot; releaseRef() }, nil
}

func (t *Transport) releaseResponse(cache *preparationCache) {
	t.Responses.refund(&cache.response, cache.response.held())
}

// A 429 retries the transport, keeping the same durable attempt and assessment
// round. Each send still goes through preparation, admission and accounting.
func (t *Transport) Call(ctx context.Context, workspace string, task ModelTask, dir string, cache *preparationCache, b *Bridge) (json.RawMessage, error) {
	callCtx := ctx
	backoff := 250 * time.Millisecond
	var deadline time.Time
	for {
		body, err := t.callOnce(callCtx, workspace, task, dir, cache, b)
		if err == nil {
			return body, nil
		}
		if callCtx.Err() != nil {
			break
		}
		var failure *GatewayFailure
		if !errors.As(err, &failure) || failure.Status != http.StatusTooManyRequests || !failure.Retryable {
			return nil, err
		}
		if deadline.IsZero() {
			deadline = time.Now().Add(5 * time.Minute)
			var cancel context.CancelFunc
			callCtx, cancel = context.WithDeadline(ctx, deadline)
			defer cancel()
		}
		delay := time.Duration(failure.RetryAfterMS) * time.Millisecond
		if delay == 0 {
			delay = rand.N(backoff)
		}
		if delay >= time.Until(deadline) {
			break
		}
		backoff = min(30*time.Second, 2*backoff)
		if err := b.Suspend(ctx); err != nil {
			return nil, err
		}
		select {
		case <-time.After(delay):
			continue
		case <-callCtx.Done():
		}
		break
	}
	if err := b.Resume(ctx); err != nil {
		return nil, err
	}
	return nil, &GatewayFailure{Message: "Model gateway rate limit exceeded the retry window", Status: http.StatusTooManyRequests, Code: "provider_rate_limited"}
}

func (t *Transport) callOnce(ctx context.Context, workspace string, task ModelTask, dir string, cache *preparationCache, b *Bridge) (json.RawMessage, error) {
	if task.CacheID != "" {
		task.CacheID = workspace + "/" + task.CacheID
	}
	parts, err := t.prepare(ctx, task, dir, cache, b)
	if err != nil {
		return nil, err
	}
	// Sequential Workspaces serialize provider calls, not local preparation.
	if task.Sequential {
		release, err := t.turn(ctx, workspace, b)
		if err != nil {
			return nil, err
		}
		defer release()
	}
	generation, err := t.slots.acquire(ctx, b)
	if err != nil {
		return nil, err
	}
	t.InFlight.Add(1)
	defer t.InFlight.Add(-1)
	successful := false
	defer func() { t.slots.release(generation, successful) }()
	receiptID, err := b.StartCall(ctx)
	if err != nil {
		return nil, err
	}
	var accounting any = struct{}{}
	headers := map[string]string{}
	defer func() {
		receipt := map[string]any{"id": receiptID, "body": accounting, "headers": headers}
		if successful {
			cache.receipt = receipt
			return
		}
		b.finishCall(ctx, receipt)
	}()
	timeout := time.Duration(task.TimeoutMS) * time.Millisecond
	if timeout <= 0 {
		timeout = 300 * time.Second
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	select {
	case t.uploads <- struct{}{}:
	case <-callCtx.Done():
		return nil, callCtx.Err()
	}
	t.Uploading.Add(1)
	var uploaded sync.Once
	releaseUpload := func() { uploaded.Do(func() { <-t.uploads; t.Uploading.Add(-1) }) }
	defer releaseUpload()
	var releasedPreparation sync.Once
	releasePreparation := func() {
		if task.Final {
			releasedPreparation.Do(func() { _ = t.clearPreparation(dir, cache) })
		}
	}
	defer releasePreparation()
	callCtx = httptrace.WithClientTrace(callCtx, &httptrace.ClientTrace{WroteRequest: func(info httptrace.WroteRequestInfo) {
		releaseUpload()
		if info.Err == nil {
			releasePreparation()
		}
	}})
	stream, length := streamBody(task, parts)
	defer stream.Close()
	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, task.URL, stream)
	if err != nil {
		return nil, err
	}
	req.ContentLength = length
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+task.Credential)
	response, err := t.HTTP.Do(req)
	// Once also joins an in-progress trace callback before response processing
	// or a retry can touch the run cache. Durable sources are never removed here.
	releasePreparation()
	releaseUpload()
	var retryAfterMS int64
	if response != nil {
		defer response.Body.Close()
		retryAfterMS = retryAfterAt(response.Header.Get("Retry-After"), time.Now())
		t.slots.observe(generation, response.StatusCode, retryAfterMS)
		for _, name := range usageHeaderNames {
			if value := response.Header.Get(name); value != "" {
				headers[name] = value
			}
		}
	}
	// Normalization reacquires local capacity on the completion call. The
	// response byte budget and TCP backpressure keep a simultaneous burst of
	// provider responses from becoming unbounded RAM.
	if resumeErr := b.Resume(ctx); resumeErr != nil {
		return nil, resumeErr
	}
	if err != nil {
		return nil, &GatewayFailure{Message: "Model gateway request failed or timed out", Retryable: true}
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, &GatewayFailure{
			Message:      fmt.Sprintf("Model gateway request failed with HTTP %d", response.StatusCode),
			Retryable:    response.StatusCode == 408 || response.StatusCode == 429 || response.StatusCode >= 500,
			RetryAfterMS: retryAfterMS,
			Status:       response.StatusCode,
		}
	}
	limit := task.MaximumResponseBytes
	if limit <= 0 || limit > maxResponseBytes {
		limit = maxResponseBytes
	}
	// The provider deadline also bounds waiting for response credit.
	body, err := t.readResponse(callCtx, b, response, limit, cache)
	if err != nil {
		if ctx.Err() == nil && callCtx.Err() != nil {
			return nil, &GatewayFailure{Message: "Model gateway request failed or timed out", Retryable: true}
		}
		return nil, err
	}
	projected, err := projectUsageBody(body)
	if err != nil {
		return nil, &GatewayFailure{Message: "Model gateway returned invalid JSON", Retryable: true}
	}
	accounting = projected
	successful = true
	return body, nil
}

// A known length is taken whole before reading, so that reader waits holding
// nothing. An unknown length starts at one chunk and doubles as bytes arrive;
// the response reserve lets one such reader finish when others hold the rest.
const responseChunk = 1 << 20

func (t *Transport) readResponse(ctx context.Context, b *Bridge, response *http.Response, limit int64, cache *preparationCache) ([]byte, error) {
	exceeded := &GatewayFailure{Message: "Model gateway response exceeds limit"}
	// Go reports -1 when it decompresses transparently, so a non-negative
	// length is the exact number of bytes the body yields.
	known := response.ContentLength >= 0
	if response.ContentLength > limit {
		return nil, exceeded
	}
	grow := func(bytes int64) error {
		if bytes == 0 || t.Responses.tryGrow(&cache.response, bytes) {
			return nil
		}
		if err := b.Suspend(ctx); err != nil {
			return err
		}
		if err := t.Responses.grow(ctx, &cache.response, bytes); err != nil {
			return err
		}
		// Keep the credit through normalization and the durable adapter commit.
		return b.Resume(ctx)
	}
	initial := min(limit, responseChunk)
	if known {
		initial = response.ContentLength
	}
	if err := grow(initial); err != nil {
		return nil, err
	}
	body := make([]byte, 0, initial)
	for {
		held := cache.response.held()
		var n int
		var err error
		if int64(len(body)) < held {
			n, err = response.Body.Read(body[len(body):held])
			body = body[:len(body)+n]
		} else {
			// Probe before growing, so an exact length needs no extra credit
			// and a byte beyond the limit is rejected without holding it.
			var probe [1]byte
			if n, err = response.Body.Read(probe[:]); n > 0 {
				if known || held >= limit {
					return nil, exceeded
				}
				if growErr := grow(min(max(held, responseChunk), limit-held)); growErr != nil {
					return nil, growErr
				}
				body = append(slices.Grow(body, int(cache.response.held())-len(body)), probe[0])
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, &GatewayFailure{Message: "Model gateway response interrupted", Retryable: true}
		}
	}
	// A small chunked response can otherwise pin a whole MiB until commit
	// after we refund all but a few KiB of credit.
	if cap(body) > len(body) {
		compact := make([]byte, len(body))
		copy(compact, body)
		body = compact
	}
	t.Responses.refund(&cache.response, cache.response.held()-int64(len(body)))
	return body, nil
}

// retryAfterAt reads RFC 9110 delay-seconds (digits only, at most a year) or an HTTP-date.
// Zero means no usable hint. testdata/retry_after.json is shared with the Bun transport.
func retryAfterAt(value string, now time.Time) int64 {
	value = strings.TrimSpace(value)
	if value != "" && strings.Trim(value, "0123456789") == "" {
		if seconds, err := strconv.ParseInt(value, 10, 64); err == nil && seconds <= int64(maxRetryAfter/time.Second) {
			return seconds * 1000
		}
		return 0
	}
	for _, layout := range httpDateLayouts {
		// A round trip rejects what time.Parse tolerates: other zones, unpadded days and wrong weekdays.
		if deadline, err := time.Parse(layout, value); err == nil && deadline.Format(layout) == value {
			if delay := deadline.Sub(now); delay <= maxRetryAfter {
				return max(0, delay.Milliseconds())
			}
			return 0
		}
	}
	return 0
}

const maxRetryAfter = 365 * 24 * time.Hour

// The three HTTP-date forms of RFC 9110 section 5.6.7. Two-digit years use Go's fixed pivot at 69.
var httpDateLayouts = [...]string{http.TimeFormat, "Monday, 02-Jan-06 15:04:05 GMT", time.ANSIC}

package pipeline

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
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
	Responses  *byteBudget
	Artifacts  *byteBudget
	HTTP       *http.Client
	PDF        *pdf.Pool
	Renderer   *pdf.Pool
	slots      chan struct{}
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
	return &Transport{Responses: newByteBudget(responseBytes), Artifacts: newByteBudget(artifactBytes), PDF: pool, Renderer: renderer, slots: make(chan struct{}, capacity), uploads: make(chan struct{}, max(1, runtime.GOMAXPROCS(0)*2)), sequential: make(map[string]*workspaceTurn), HTTP: &http.Client{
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
	t.Responses.release(cache.responseBytes)
	cache.responseBytes = 0
}

func (t *Transport) Call(ctx context.Context, workspace string, task ModelTask, dir string, cache *preparationCache, b *Bridge) (json.RawMessage, error) {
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
	err = b.waitForSlot(ctx, t.slots)
	if err != nil {
		return nil, err
	}
	t.InFlight.Add(1)
	defer t.InFlight.Add(-1)
	defer func() { <-t.slots }()
	receiptID, err := b.StartCall(ctx)
	if err != nil {
		return nil, err
	}
	var body json.RawMessage
	var accounting any = struct{}{}
	headers := map[string]string{}
	successful := false
	defer func() {
		receipt := map[string]any{"id": receiptID, "body": accounting, "headers": headers}
		if successful {
			cache.receipt = receipt
			return
		}
		finishCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		// Failure accounting is best effort. If the callback fails, the durable
		// pending receipt remains unknown and the original provider error is preserved.
		_ = b.Call(finishCtx, "call/finish", receipt, nil)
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
	if response != nil {
		defer response.Body.Close()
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
	for _, name := range usageHeaderNames {
		if value := response.Header.Get(name); value != "" {
			headers[name] = value
		}
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, &GatewayFailure{Message: fmt.Sprintf("Model gateway request failed with HTTP %d", response.StatusCode), Retryable: response.StatusCode == 408 || response.StatusCode == 429 || response.StatusCode >= 500, RetryAfterMS: retryAfter(response.Header.Get("Retry-After")), Status: response.StatusCode}
	}
	limit := task.MaximumResponseBytes
	if limit <= 0 {
		limit = 32 << 20
	}
	body, err = t.readResponse(ctx, b, response, limit, cache)
	if err != nil {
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

// Response credit starts at the known length, or one chunk when unknown, and
// grows as bytes arrive. Unknown-length bodies no longer reserve the whole limit.
const responseChunk = 1 << 20

func (t *Transport) readResponse(ctx context.Context, b *Bridge, response *http.Response, limit int64, cache *preparationCache) ([]byte, error) {
	held := int64(0)
	grow := func(bytes int64) error {
		if !t.Responses.tryAcquire(bytes) {
			if err := b.Suspend(ctx); err != nil {
				return err
			}
			if err := t.Responses.acquire(ctx, bytes); err != nil {
				return err
			}
			if err := b.Resume(ctx); err != nil {
				t.Responses.release(bytes)
				return err
			}
		}
		// Keep the credit through normalization and the durable adapter commit.
		held += bytes
		cache.responseBytes += bytes
		return nil
	}
	initial := min(limit+1, responseChunk)
	if response.ContentLength >= 0 {
		initial = min(limit+1, response.ContentLength)
	}
	if err := grow(initial); err != nil {
		return nil, err
	}
	body := make([]byte, 0, initial)
	for {
		if int64(len(body)) > limit {
			return nil, &GatewayFailure{Message: "Model gateway response exceeds limit"}
		}
		var n int
		var err error
		if int64(len(body)) < held {
			n, err = response.Body.Read(body[len(body):held])
			body = body[:len(body)+n]
		} else {
			// Probe before growing, so an exact Content-Length needs no extra credit.
			var probe [1]byte
			if n, err = response.Body.Read(probe[:]); n > 0 {
				if growErr := grow(min(max(held, responseChunk), limit+1-held)); growErr != nil {
					return nil, growErr
				}
				body = append(slices.Grow(body, int(held)-len(body)), probe[0])
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, &GatewayFailure{Message: "Model gateway response interrupted", Retryable: true}
		}
	}
	if int64(len(body)) > limit {
		return nil, &GatewayFailure{Message: "Model gateway response exceeds limit"}
	}
	unused := held - int64(len(body))
	t.Responses.release(unused)
	cache.responseBytes -= unused
	return body, nil
}

func retryAfter(value string) int64 {
	return retryAfterAt(value, time.Now())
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

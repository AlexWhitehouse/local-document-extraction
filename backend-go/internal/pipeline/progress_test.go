package pipeline

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"document-extraction.local/backend/internal/pdf"
	"document-extraction.local/backend/internal/pdfwire"
)

// fakeWorkerEnv makes the test binary serve the PDF worker protocol, so pool
// tests control artifact sizes and timing without PDFium.
const fakeWorkerEnv = "PIPELINE_FAKE_PDF_WORKER"

type fakeWorkerConfig struct {
	// Fast and Best are the bytes emitted per page for each compression level.
	Fast, Best int
	// Gate delays every response until the file exists.
	Gate string
	// PageDelay simulates rasterization time.
	PageDelay time.Duration
	// Pages is the page count of a render request that names no pages.
	Pages int
}

func TestMain(m *testing.M) {
	if config := os.Getenv(fakeWorkerEnv); config != "" {
		serveFakeWorker(config)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func serveFakeWorker(encoded string) {
	var config fakeWorkerConfig
	if err := json.Unmarshal([]byte(encoded), &config); err != nil {
		os.Exit(2)
	}
	in := bufio.NewReader(os.Stdin)
	out := bufio.NewWriter(os.Stdout)
	header := make([]byte, pdfwire.Contract.HeaderBytes)
	page := make([]byte, max(config.Fast, config.Best))
	for {
		if _, err := io.ReadFull(in, header); err != nil {
			return
		}
		metadata := make([]byte, binary.BigEndian.Uint32(header))
		if _, err := io.ReadFull(in, metadata); err != nil {
			return
		}
		if _, err := io.ReadFull(in, header); err != nil {
			return
		}
		var request struct {
			Operation   string  `json:"operation"`
			Pages       []int   `json:"pages"`
			Groups      [][]int `json:"groups"`
			Compression string  `json:"compression"`
		}
		if json.Unmarshal(metadata, &request) != nil {
			return
		}
		for config.Gate != "" {
			if _, err := os.Stat(config.Gate); err == nil {
				break
			}
			time.Sleep(time.Millisecond)
		}
		size, count := config.Fast, len(request.Pages)
		if count == 0 {
			count = max(1, config.Pages)
		}
		if request.Compression == "best" {
			size = config.Best
		}
		if request.Operation == "materialize" {
			count = len(request.Groups)
		}
		written := int64(0)
		for range count {
			time.Sleep(config.PageDelay)
			written += int64(size)
			if written > pdfwire.Contract.MaxTotalArtifactBytes {
				binary.BigEndian.PutUint32(header, uint32(-pdfwire.Contract.StatusLimit))
				out.Write(header)
				out.Flush()
				return
			}
			binary.BigEndian.PutUint32(header, uint32(size))
			out.Write(header)
			out.Write(page[:size])
		}
		binary.BigEndian.PutUint32(header, 0)
		out.Write(header)
		out.WriteByte(byte(pdfwire.Contract.KeepAlive))
		if out.Flush() != nil {
			return
		}
	}
}

func fakeRenderer(tb testing.TB, capacity int, config fakeWorkerConfig) *pdf.Pool {
	tb.Helper()
	executable, err := os.Executable()
	if err != nil {
		tb.Fatal(err)
	}
	encoded, err := json.Marshal(config)
	if err != nil {
		tb.Fatal(err)
	}
	pool := pdf.New([]string{executable}, []string{fakeWorkerEnv + "=" + string(encoded)}, capacity, true)
	tb.Cleanup(pool.Close)
	return pool
}

// quietBridge accepts every adapter operation without recording it.
func quietBridge(tb testing.TB) *httptest.Server {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "call/start") {
			io.WriteString(w, `{"id":"receipt"}`)
			return
		}
		io.WriteString(w, `{}`)
	}))
	tb.Cleanup(server.Close)
	return server
}

func writeSource(tb testing.TB) string {
	tb.Helper()
	source := filepath.Join(tb.TempDir(), "source.pdf")
	if err := os.WriteFile(source, []byte("%PDF-1.7 fake"), 0o600); err != nil {
		tb.Fatal(err)
	}
	return source
}

// prepareAndUpload renders one document, then frees its artifacts as an upload would.
func prepareAndUpload(ctx context.Context, transport *Transport, server *httptest.Server, task ModelTask, dir string) error {
	bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
	cache := &preparationCache{paths: map[string][]string{}}
	defer func() { transport.refundArtifacts(cache, cache.bytes) }()
	if _, err := transport.prepare(ctx, task, dir, cache, bridge); err != nil {
		return err
	}
	return transport.clearPreparation(dir, cache)
}

func BenchmarkRenderPreparation(b *testing.B) {
	for _, c := range []struct {
		name   string
		pages  int
		budget int64
	}{
		{"chunked-ample-budget", 20, 1 << 30},
		{"single-chunk-tight-budget", 8, 128 << 20},
		{"chunked-tight-budget", 20, 256 << 20},
	} {
		b.Run(c.name, func(b *testing.B) {
			const documents = 16
			renderer := fakeRenderer(b, 4, fakeWorkerConfig{Fast: 64 << 10, Best: 32 << 10, PageDelay: 500 * time.Microsecond, Pages: 8})
			transport := NewTransport(nil, renderer, 4, c.budget, 64<<20)
			server := quietBridge(b)
			source := writeSource(b)
			b.ResetTimer()
			for range b.N {
				var wg sync.WaitGroup
				for i := range documents {
					wg.Go(func() {
						dir := b.TempDir()
						task := ModelTask{Source: source, Render: true, PageCount: c.pages, Continuation: i%2 == 0}
						if err := prepareAndUpload(context.Background(), transport, server, task, dir); err != nil {
							b.Error(err)
						}
					})
				}
				wg.Wait()
			}
			b.ReportMetric(float64(b.N*documents)/b.Elapsed().Seconds(), "docs/s")
		})
	}
}

func BenchmarkResponseRead(b *testing.B) {
	for _, chunked := range []bool{true, false} {
		name := "content-length"
		if chunked {
			name = "chunked"
		}
		b.Run(name, func(b *testing.B) {
			const readers = 16
			answer := `{"choices":[{"message":{"content":"` + strings.Repeat("x", 512<<10) + `"}}]}`
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				io.Copy(io.Discard, r.Body)
				if chunked {
					io.WriteString(w, answer[:10])
					w.(http.Flusher).Flush()
					io.WriteString(w, answer[10:])
					return
				}
				w.Header().Set("Content-Length", fmt.Sprint(len(answer)))
				io.WriteString(w, answer)
			}))
			b.Cleanup(gateway.Close)
			server := quietBridge(b)
			source := writeSource(b)
			transport := NewTransport(nil, nil, readers, 1<<30, 64<<20)
			b.SetBytes(int64(len(answer) * readers))
			b.ResetTimer()
			for range b.N {
				var wg sync.WaitGroup
				for range readers {
					wg.Go(func() {
						bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
						cache := &preparationCache{paths: map[string][]string{source + "[]false": {source}}}
						defer transport.releaseResponse(cache)
						if _, err := transport.Call(context.Background(), "workspace", ModelTask{URL: gateway.URL, Source: source, Mime: "application/pdf"}, b.TempDir(), cache, bridge); err != nil {
							b.Error(err)
						}
					})
				}
				wg.Wait()
			}
		})
	}
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition not reached")
		}
		time.Sleep(time.Millisecond)
	}
}

func (b *byteBudget) queued() int { b.mu.Lock(); defer b.mu.Unlock(); return len(b.waiters) }

func artifactFiles(t *testing.T, dir string) int {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, pdf.ArtifactPrefix+"*"))
	if err != nil {
		t.Fatal(err)
	}
	return len(files)
}

// H1: A holds credit between its chunks while B, preferred for admission as
// continuation work, would take the only renderer and wait for that credit.
func TestOneRendererFinishesTwoChunkedDocumentsSharingTheBudget(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	gate := filepath.Join(t.TempDir(), "gate")
	renderer := fakeRenderer(t, 1, fakeWorkerConfig{Fast: 1 << 20, Best: 1 << 20, Gate: gate})
	transport := NewTransport(nil, renderer, 2, 64<<20, 64<<20)
	server := quietBridge(t)
	source := writeSource(t)
	done := make(chan error, 2)
	go func() {
		done <- prepareAndUpload(ctx, transport, server, ModelTask{Source: source, Render: true, PageCount: 16}, t.TempDir())
	}()
	waitFor(t, func() bool { return transport.Artifacts.Used() == 64<<20 })
	// Let A's first chunk reach the gated worker and its second queue for the renderer.
	time.Sleep(50 * time.Millisecond)
	go func() {
		done <- prepareAndUpload(ctx, transport, server, ModelTask{Source: source, Render: true, PageCount: 16, Continuation: true}, t.TempDir())
	}()
	// B waits for credit here; before the fix it took the renderer and then waited.
	time.Sleep(50 * time.Millisecond)
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if ops := renderer.Operations.Load(); ops != 4 {
		t.Fatalf("expected 4 chunk operations, got %d", ops)
	}
	if transport.Artifacts.Used() != 0 {
		t.Fatal("artifact credit leaked")
	}
}

func renderOnce(t *testing.T, transport *Transport, pages int) ([]sourcePart, *preparationCache, string, error) {
	t.Helper()
	server := quietBridge(t)
	bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
	cache := &preparationCache{paths: map[string][]string{}}
	dir := t.TempDir()
	parts, err := transport.prepare(t.Context(), ModelTask{Source: writeSource(t), Render: true, PageCount: pages}, dir, cache, bridge)
	return parts, cache, dir, err
}

func assertPartSizes(t *testing.T, parts []sourcePart, count int, size int64) {
	t.Helper()
	if len(parts) != count {
		t.Fatalf("rendered %d pages, want %d", len(parts), count)
	}
	for _, part := range parts {
		info, err := os.Stat(part.path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Size() != size {
			t.Fatalf("page has %d bytes, want %d", info.Size(), size)
		}
	}
}

// M1: three chunks of 24 MiB each fit the per-operation limit but not 64 MiB together.
func TestChunksThatOverflowTogetherRetryWithBestCompression(t *testing.T) {
	renderer := fakeRenderer(t, 3, fakeWorkerConfig{Fast: 3 << 20, Best: 2 << 20})
	transport := NewTransport(nil, renderer, 2, 64<<20, 64<<20)
	parts, cache, dir, err := renderOnce(t, transport, 24)
	if err != nil {
		t.Fatal(err)
	}
	assertPartSizes(t, parts, 24, 2<<20)
	if cache.bytes != 48<<20 || transport.Artifacts.Used() != 48<<20 {
		t.Fatalf("held %d, budget used %d", cache.bytes, transport.Artifacts.Used())
	}
	if err := transport.clearPreparation(dir, cache); err != nil {
		t.Fatal(err)
	}
	if transport.Artifacts.Used() != 0 || artifactFiles(t, dir) != 0 {
		t.Fatal("artifacts leaked")
	}
}

func TestArtifactsExactlyAtTheLimitNeedNoRetry(t *testing.T) {
	renderer := fakeRenderer(t, 2, fakeWorkerConfig{Fast: 4 << 20, Best: 1})
	transport := NewTransport(nil, renderer, 2, 64<<20, 64<<20)
	parts, cache, dir, err := renderOnce(t, transport, 16)
	if err != nil {
		t.Fatal(err)
	}
	assertPartSizes(t, parts, 16, 4<<20)
	if ops := renderer.Operations.Load(); ops != 2 || transport.Artifacts.Used() != 64<<20 {
		t.Fatalf("%d operations, budget used %d", ops, transport.Artifacts.Used())
	}
	if err := transport.clearPreparation(dir, cache); err != nil {
		t.Fatal(err)
	}
	if transport.Artifacts.Used() != 0 {
		t.Fatal("artifact credit leaked")
	}
}

func TestArtifactOverflowAfterRetryRefundsEverything(t *testing.T) {
	renderer := fakeRenderer(t, 3, fakeWorkerConfig{Fast: 3 << 20, Best: 3 << 20})
	transport := NewTransport(nil, renderer, 2, 64<<20, 64<<20)
	_, cache, dir, err := renderOnce(t, transport, 24)
	if !errors.Is(err, pdf.ErrArtifactLimit) {
		t.Fatalf("expected artifact limit, got %v", err)
	}
	if cache.bytes != 0 || transport.Artifacts.Used() != 0 || artifactFiles(t, dir) != 0 {
		t.Fatalf("held %d, budget used %d after overflow", cache.bytes, transport.Artifacts.Used())
	}
}

func TestCanceledPreparationRefundsArtifactCredit(t *testing.T) {
	cases := []struct {
		name string
		// block arranges for preparation to stall; reached reports that it has.
		block   func(t *testing.T, transport *Transport, renderer *pdf.Pool) (reached func() bool, unblock func())
		holding int64
	}{
		{"waiting for credit", func(t *testing.T, transport *Transport, _ *pdf.Pool) (func() bool, func()) {
			if !transport.Artifacts.tryAcquire(1) {
				t.Fatal("reservation failed")
			}
			return func() bool { return transport.Artifacts.queued() == 1 }, func() { transport.Artifacts.release(1) }
		}, 1},
		{"waiting for the renderer", func(t *testing.T, transport *Transport, renderer *pdf.Pool) (func() bool, func()) {
			release, ok := renderer.TryAdmit()
			if !ok {
				t.Fatal("renderer busy")
			}
			return func() bool { return transport.Artifacts.Used() == 64<<20 }, release
		}, 0},
		{"rendering", func(t *testing.T, transport *Transport, _ *pdf.Pool) (func() bool, func()) {
			return func() bool { return transport.Artifacts.Used() == 64<<20 }, func() {}
		}, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			// The gate never opens, so a started render cannot finish.
			renderer := fakeRenderer(t, 1, fakeWorkerConfig{Fast: 1 << 20, Gate: filepath.Join(t.TempDir(), "closed")})
			transport := NewTransport(nil, renderer, 2, 64<<20, 64<<20)
			reached, unblock := c.block(t, transport, renderer)
			defer unblock()
			server := quietBridge(t)
			bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
			cache := &preparationCache{paths: map[string][]string{}}
			dir := t.TempDir()
			ctx, cancel := context.WithCancel(t.Context())
			done := make(chan error, 1)
			go func() {
				_, err := transport.prepare(ctx, ModelTask{Source: writeSource(t), Render: true, PageCount: 16}, dir, cache, bridge)
				done <- err
			}()
			waitFor(t, reached)
			time.Sleep(20 * time.Millisecond)
			cancel()
			select {
			case err := <-done:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("expected cancellation, got %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("cancellation did not end preparation")
			}
			if cache.bytes != 0 || transport.Artifacts.Used() != c.holding || transport.Artifacts.queued() != 0 || artifactFiles(t, dir) != 0 {
				t.Fatalf("held %d, budget used %d after cancellation", cache.bytes, transport.Artifacts.Used())
			}
		})
	}
}

func chunkedGateway(t *testing.T, size int, arrived func()) *httptest.Server {
	t.Helper()
	answer := `{"choices":[{"message":{"content":"` + strings.Repeat("x", size) + `"}}]}`
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		arrived()
		io.WriteString(w, answer[:10])
		w.(http.Flusher).Flush()
		io.WriteString(w, answer[10:])
	}))
	t.Cleanup(gateway.Close)
	return gateway
}

// H2: four unknown-length 17 MiB bodies against 64 MiB. Without a reserve, all
// four can hold 16 MiB and wait for more that nobody releases.
func TestFourChunkedReadersFinishAgainstASharedBudget(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	const readers = 4
	var arrivals sync.WaitGroup
	arrivals.Add(readers)
	gateway := chunkedGateway(t, 17<<20, func() {
		// Every response starts streaming only once all four requests are in flight.
		arrivals.Done()
		arrivals.Wait()
	})
	server := quietBridge(t)
	source := writeSource(t)
	transport := NewTransport(nil, nil, readers, 1<<30, 64<<20)
	errs := make(chan error, readers)
	for range readers {
		go func() {
			bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
			cache := &preparationCache{paths: map[string][]string{source + "[]false": {source}}}
			// Release as the engine does once normalization commits the result.
			defer transport.releaseResponse(cache)
			_, err := transport.Call(ctx, "workspace", ModelTask{URL: gateway.URL, Source: source, Mime: "application/pdf", MaximumResponseBytes: 32 << 20}, t.TempDir(), cache, bridge)
			errs <- err
		}()
	}
	for range readers {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	if transport.Responses.Used() != 0 {
		t.Fatal("response credit leaked")
	}
}

func TestResponseCreditWaitEndsAtTheProviderDeadline(t *testing.T) {
	for _, chunked := range []bool{true, false} {
		t.Run(fmt.Sprint("chunked=", chunked), func(t *testing.T) {
			answer := `{"choices":[]}`
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				io.Copy(io.Discard, r.Body)
				if chunked {
					w.(http.Flusher).Flush()
				} else {
					w.Header().Set("Content-Length", fmt.Sprint(len(answer)))
				}
				io.WriteString(w, answer)
			}))
			t.Cleanup(gateway.Close)
			server := quietBridge(t)
			source := writeSource(t)
			transport := NewTransport(nil, nil, 2, 1<<30, 64<<20)
			// Another job holds all ordinary credit and the reserve.
			other := &responseLease{}
			if !transport.Responses.tryGrow(other, 32<<20) {
				t.Fatal("ordinary credit refused")
			}
			if err := transport.Responses.grow(t.Context(), other, 32<<20); err != nil || other.reserved != 32<<20 {
				t.Fatalf("reserve not owned: %v", err)
			}
			bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
			cache := &preparationCache{paths: map[string][]string{source + "[]false": {source}}}
			started := time.Now()
			_, err := transport.Call(t.Context(), "workspace", ModelTask{URL: gateway.URL, Source: source, Mime: "application/pdf", TimeoutMS: 200}, t.TempDir(), cache, bridge)
			var failure *GatewayFailure
			if !errors.As(err, &failure) || !failure.Retryable {
				t.Fatalf("expected a retryable timeout, got %v", err)
			}
			if elapsed := time.Since(started); elapsed > 5*time.Second {
				t.Fatalf("credit wait took %v", elapsed)
			}
			transport.releaseResponse(cache)
			if transport.Responses.Used() != 64<<20 || transport.Responses.ordinary.queued() != 0 {
				t.Fatal("timed-out reader kept credit")
			}
			transport.Responses.refund(other, other.held())
			if transport.Responses.Used() != 0 {
				t.Fatal("response credit leaked")
			}
		})
	}
}

func TestResponsesExactlyAtTheLimit(t *testing.T) {
	const limit = 4096
	for _, c := range []struct {
		chunked bool
		size    int
		ok      bool
	}{{true, limit, true}, {false, limit, true}, {true, limit + 1, false}, {false, limit + 1, false}} {
		t.Run(fmt.Sprintf("chunked=%v/size=%d", c.chunked, c.size), func(t *testing.T) {
			answer := strings.Repeat(" ", c.size-2) + "{}"
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				io.Copy(io.Discard, r.Body)
				if c.chunked {
					w.(http.Flusher).Flush()
				} else {
					w.Header().Set("Content-Length", fmt.Sprint(len(answer)))
				}
				io.WriteString(w, answer)
			}))
			t.Cleanup(gateway.Close)
			server := quietBridge(t)
			source := writeSource(t)
			transport := NewTransport(nil, nil, 2, 1<<30, 64<<20)
			bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
			cache := &preparationCache{paths: map[string][]string{source + "[]false": {source}}}
			body, err := transport.Call(t.Context(), "workspace", ModelTask{URL: gateway.URL, Source: source, Mime: "application/pdf", MaximumResponseBytes: limit}, t.TempDir(), cache, bridge)
			if c.ok && (err != nil || len(body) != limit || cache.response.held() != limit) {
				t.Fatalf("exact limit refused: %v, held %d", err, cache.response.held())
			}
			if !c.ok && (err == nil || !strings.Contains(err.Error(), "exceeds limit") || cache.response.held() > limit) {
				t.Fatalf("oversize accepted: %v, held %d", err, cache.response.held())
			}
			transport.releaseResponse(cache)
			if transport.Responses.Used() != 0 {
				t.Fatal("response credit leaked")
			}
		})
	}
}

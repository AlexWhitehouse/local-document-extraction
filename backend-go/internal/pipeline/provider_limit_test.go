package pipeline

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestProviderLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		transport := NewTransport(nil, nil, 8, 1<<20, 1<<20)
		p := transport.slots
		b := &Bridge{permit: permitSuspended}
		acquire := func() uint64 {
			generation, err := p.acquire(t.Context(), b)
			if err != nil {
				t.Fatal(err)
			}
			return generation
		}
		check := func(want int, count uint64) {
			t.Helper()
			if limit, throttles := transport.ProviderStats(); limit != want || throttles != count {
				t.Fatalf("limit %d, throttles %d, want %d, %d", limit, throttles, want, count)
			}
		}
		for range 8 {
			acquire()
		}
		p.observe(0, 500, 0)
		check(8, 0)
		p.observe(0, 429, 1000)
		p.observe(0, 429, 1000)
		for range 8 {
			p.release(0, true)
		}
		check(6, 2)
		start := time.Now()
		for range 6 {
			p.release(acquire(), true)
		}
		if time.Since(start) != time.Second {
			t.Fatal("backlog ignored throttle pause")
		}
		check(7, 2)
		for range 20 {
			p.release(acquire(), true)
		}
		check(8, 2)
		for i, signal := range []struct {
			status int
			delay  int64
		}{{503, 0}, {500, 2000}, {429, 0}} {
			generation := acquire()
			p.observe(generation, signal.status, signal.delay)
			p.release(generation, false)
			check(1, uint64(i+3))
		}
	})
}

func TestProviderLimitCancelledWaiter(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := newProviderLimiter(1)
		b := &Bridge{permit: permitSuspended}
		generation, err := p.acquire(t.Context(), b)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		go func() {
			if _, err := p.acquire(ctx, b); !errors.Is(err, context.Canceled) {
				t.Errorf("cancelled wait returned %v", err)
			}
		}()
		synctest.Wait()
		cancel()
		synctest.Wait()
		p.release(generation, false)
		if len(p.waiters) != 0 || p.active != 0 {
			t.Fatal("cancelled waiter leaked provider capacity")
		}
	})
}

type rateLimitedGateway struct {
	calls, starts, finishes int
}

func (g *rateLimitedGateway) RoundTrip(req *http.Request) (*http.Response, error) {
	defer req.Body.Close()
	_, _ = io.Copy(io.Discard, req.Body)
	res := &http.Response{StatusCode: 200, Body: http.NoBody, Header: make(http.Header)}
	switch req.URL.Path {
	case "/call/start":
		g.starts++
		res.Body = io.NopCloser(strings.NewReader(`{"id":"receipt"}`))
	case "/call/finish":
		g.finishes++
	case "/provider":
		g.calls++
		res.StatusCode = 429
		res.Header.Set("Retry-After", "60")
	default:
		return nil, errors.New("unexpected request")
	}
	return res, nil
}

func TestRepeatedRateLimitsStopWithinOneAttempt(t *testing.T) {
	source := writeSource(t)
	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		gateway := &rateLimitedGateway{}
		transport := NewTransport(nil, nil, 4, 1<<20, 1<<20)
		transport.HTTP.Transport = gateway
		b := &Bridge{URL: "http://example.test", HTTP: transport.HTTP}
		task := ModelTask{Source: source, URL: b.URL + "/provider", Mime: "application/pdf", Final: true, Sequential: true}
		start := time.Now()
		_, err := transport.Call(t.Context(), "workspace", task, dir, &preparationCache{}, b)
		var failure *GatewayFailure
		if !errors.As(err, &failure) || failure.Retryable || failure.Code != "provider_rate_limited" {
			t.Fatalf("expected terminal rate limit, got %v", err)
		}
		if time.Since(start) != 4*time.Minute || gateway.calls != 5 || gateway.starts != 5 || gateway.finishes != 5 {
			t.Fatalf("after %v: %+v", time.Since(start), gateway)
		}
		if transport.InFlight.Load() != 0 || transport.Uploading.Load() != 0 || len(transport.sequential) != 0 {
			t.Fatal("leaked capacity")
		}
	})
}

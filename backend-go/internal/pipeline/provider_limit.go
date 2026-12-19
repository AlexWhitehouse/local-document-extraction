package pipeline

import (
	"context"
	"net/http"
	"slices"
	"sync"
	"time"
)

// One window per processor. Calls admitted together can all be rejected at
// once. Count every rejection, but reduce the window only once per generation.
type providerLimiter struct {
	mu                                sync.Mutex
	ceiling, limit, active, successes int
	generation, throttles             uint64
	paused                            bool
	waiters                           []chan uint64
}

func newProviderLimiter(ceiling int) *providerLimiter {
	return &providerLimiter{ceiling: ceiling, limit: ceiling}
}

func (t *Transport) ProviderStats() (limit int, throttles uint64) {
	t.slots.mu.Lock()
	defer t.slots.mu.Unlock()
	return t.slots.limit, t.slots.throttles
}

func (p *providerLimiter) acquire(ctx context.Context, b *Bridge) (uint64, error) {
	p.mu.Lock()
	if !p.paused && p.active < p.limit {
		p.active++
		generation := p.generation
		p.mu.Unlock()
		return generation, nil
	}
	p.mu.Unlock()
	if err := b.Suspend(ctx); err != nil {
		return 0, err
	}
	ready := make(chan uint64, 1)
	p.mu.Lock()
	p.waiters = append(p.waiters, ready)
	p.grantLocked()
	p.mu.Unlock()
	select {
	case generation := <-ready:
		return generation, nil
	case <-ctx.Done():
		p.mu.Lock()
		if i := slices.Index(p.waiters, ready); i >= 0 {
			p.waiters = slices.Delete(p.waiters, i, i+1)
		} else {
			// Cancellation raced a grant.
			p.active--
			p.grantLocked()
		}
		p.mu.Unlock()
		return 0, ctx.Err()
	}
}

func (p *providerLimiter) grantLocked() {
	for !p.paused && p.active < p.limit && len(p.waiters) > 0 {
		p.active++
		p.waiters[0] <- p.generation
		p.waiters[0] = nil
		p.waiters = p.waiters[1:]
	}
}

func (p *providerLimiter) release(generation uint64, success bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.active--
	if success && generation == p.generation && p.limit < p.ceiling {
		p.successes++
		if p.successes >= p.limit {
			p.limit++
			p.successes = 0
		}
	}
	p.grantLocked()
}

func (p *providerLimiter) observe(generation uint64, status int, retryAfterMS int64) {
	if status != http.StatusTooManyRequests && status != http.StatusServiceUnavailable && retryAfterMS == 0 {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.throttles++
	if generation != p.generation {
		return
	}
	p.generation++
	p.successes = 0
	// A lightly loaded processor may be far below its configured ceiling.
	p.limit = max(1, min(p.limit, p.active)*3/4)
	// Avoid immediately replacing rejected calls from a deep backlog. A
	// Workspace's long Retry-After applies in full to its retry, but must
	// not block unrelated Workspaces for the same duration.
	p.paused = true
	time.AfterFunc(min(2*time.Second, max(250*time.Millisecond, time.Duration(retryAfterMS)*time.Millisecond)), func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.paused = false
		p.grantLocked()
	})
}

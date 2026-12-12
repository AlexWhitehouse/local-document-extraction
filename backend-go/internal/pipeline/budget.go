package pipeline

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
)

// byteBudget reserves the worst case before PDF work, then refunds unused bytes.
// Waiters are granted in FIFO order; tryAcquire never overtakes a waiter.
type byteBudget struct {
	mu          sync.Mutex
	limit, used int64
	waiters     []*budgetWaiter
}

type budgetWaiter struct {
	bytes   int64
	ready   chan struct{}
	granted bool
}

var errBudgetExceeded = errors.New("artifact exceeds byte budget")

func newByteBudget(limit int64) *byteBudget {
	return &byteBudget{limit: limit}
}

func (b *byteBudget) tryAcquire(bytes int64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if bytes < 0 || len(b.waiters) > 0 || b.used+bytes > b.limit {
		return false
	}
	b.used += bytes
	return true
}

func (b *byteBudget) acquire(ctx context.Context, bytes int64) error {
	waiter, err := b.enqueue(bytes)
	if err != nil {
		return err
	}
	select {
	case <-waiter.ready:
		return nil
	case <-ctx.Done():
		b.abandon(waiter)
		return ctx.Err()
	}
}

// enqueue returns a waiter whose ready channel closes once the bytes are held.
// A request larger than the limit could never be granted and would block every
// later waiter, so it is refused.
func (b *byteBudget) enqueue(bytes int64) (*budgetWaiter, error) {
	if bytes < 0 || bytes > b.limit {
		return nil, errBudgetExceeded
	}
	waiter := &budgetWaiter{bytes: bytes, ready: make(chan struct{})}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.waiters = append(b.waiters, waiter)
	b.grantLocked()
	return waiter, nil
}

// abandon withdraws a waiter, returning its bytes if they were already granted.
func (b *byteBudget) abandon(waiter *budgetWaiter) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if waiter.granted {
		b.used -= waiter.bytes
	} else {
		for i, candidate := range b.waiters {
			if candidate == waiter {
				b.waiters = append(b.waiters[:i], b.waiters[i+1:]...)
				break
			}
		}
	}
	b.grantLocked()
}

func (b *byteBudget) release(bytes int64) {
	if bytes == 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.used -= bytes
	if b.used < 0 {
		panic("artifact budget released twice")
	}
	b.grantLocked()
}

func (b *byteBudget) grantLocked() {
	for len(b.waiters) > 0 && b.used+b.waiters[0].bytes <= b.limit {
		waiter := b.waiters[0]
		b.waiters = b.waiters[1:]
		b.used += waiter.bytes
		waiter.granted = true
		close(waiter.ready)
	}
}

func (b *byteBudget) Used() int64 { b.mu.Lock(); defer b.mu.Unlock(); return b.used }

// maxResponseBytes is the largest provider response a task may buffer. The
// Bun session never asks for more, and the response reserve is sized for it.
const maxResponseBytes = 32 << 20

// responseLease is the response credit one job holds. reserved is the part
// taken from the reserve; while it is positive the job owns the reserve.
type responseLease struct {
	ordinary, reserved int64
}

func (l *responseLease) held() int64 { return l.ordinary + l.reserved }

// responseBudget bounds buffered provider responses. A body of unknown length
// grows while it holds what it has read, so readers that all wait to grow
// would never release anything. Ordinary grants therefore stop short of a
// reserve that one reader at a time may own: the owner can always grow to a
// whole response, finish and release, after which another waiter takes over.
type responseBudget struct {
	ordinary *byteBudget
	reserve  int64
	// owner holds one token while a lease has reserved bytes.
	owner        chan struct{}
	reservedUsed atomic.Int64
}

func newResponseBudget(limit int64) *responseBudget {
	reserve := min(limit/2, maxResponseBytes)
	return &responseBudget{ordinary: newByteBudget(limit - reserve), reserve: reserve, owner: make(chan struct{}, 1)}
}

// tryGrow adds bytes to the lease without waiting.
func (r *responseBudget) tryGrow(lease *responseLease, bytes int64) bool {
	if r.ordinary.tryAcquire(bytes) {
		lease.ordinary += bytes
		return true
	}
	if lease.reserved > 0 && lease.reserved+bytes <= r.reserve {
		r.takeReserve(lease, bytes)
		return true
	}
	return false
}

// grow waits until the lease holds bytes more, from ordinary credit or by
// taking ownership of the reserve, whichever comes first.
func (r *responseBudget) grow(ctx context.Context, lease *responseLease, bytes int64) error {
	var waiter *budgetWaiter
	var ready chan struct{}
	if bytes <= r.ordinary.limit {
		var err error
		if waiter, err = r.ordinary.enqueue(bytes); err != nil {
			return err
		}
		ready = waiter.ready
	}
	// A nil channel never proceeds in select.
	var owner chan struct{}
	if lease.reserved == 0 && bytes <= r.reserve {
		owner = r.owner
	}
	if ready == nil && owner == nil {
		return errors.New("response exceeds byte budget")
	}
	select {
	case <-ready:
		lease.ordinary += bytes
		return nil
	case owner <- struct{}{}:
		if waiter != nil {
			r.ordinary.abandon(waiter)
		}
		r.takeReserve(lease, bytes)
		return nil
	case <-ctx.Done():
		if waiter != nil {
			r.ordinary.abandon(waiter)
		}
		return ctx.Err()
	}
}

func (r *responseBudget) takeReserve(lease *responseLease, bytes int64) {
	lease.reserved += bytes
	r.reservedUsed.Add(bytes)
}

// refund returns bytes from the lease, reserve first, so the reserve passes
// to the next owner as soon as possible.
func (r *responseBudget) refund(lease *responseLease, bytes int64) {
	fromReserve := min(bytes, lease.reserved)
	if fromReserve > 0 {
		lease.reserved -= fromReserve
		r.reservedUsed.Add(-fromReserve)
		if lease.reserved == 0 {
			<-r.owner
		}
	}
	r.ordinary.release(bytes - fromReserve)
	lease.ordinary -= bytes - fromReserve
}

func (r *responseBudget) Used() int64 { return r.ordinary.Used() + r.reservedUsed.Load() }

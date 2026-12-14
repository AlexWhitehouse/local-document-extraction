package pipeline

import (
	"context"
	"testing"
	"time"
)

func TestBudgetGrantsWaitersInOrder(t *testing.T) {
	b := newByteBudget(100)
	if !b.tryAcquire(100) {
		t.Fatal("initial reservation failed")
	}
	first, err := b.enqueue(60)
	if err != nil {
		t.Fatal(err)
	}
	second, err := b.enqueue(30)
	if err != nil {
		t.Fatal(err)
	}
	if b.tryAcquire(1) {
		t.Fatal("tryAcquire overtook waiters")
	}
	// 40 bytes fit the second waiter. FIFO keeps both waiting.
	b.release(40)
	select {
	case <-first.ready:
		t.Fatal("queue head granted without enough credit")
	case <-second.ready:
		t.Fatal("later waiter overtook the queue head")
	default:
	}
	b.release(20)
	select {
	case <-first.ready:
	default:
		t.Fatal("queue head did not get its credit")
	}
	b.release(30)
	select {
	case <-second.ready:
	default:
		t.Fatal("second waiter did not get its credit")
	}
	if b.Used() != 100 {
		t.Fatalf("used %d", b.Used())
	}
}

func TestArtifactBudgetRefundCancellationAndOversize(t *testing.T) {
	b := newByteBudget(100)
	if err := b.acquire(context.Background(), 80); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- b.acquire(ctx, 30) }()
	select {
	case <-done:
		t.Fatal("exceeded byte budget")
	case <-time.After(10 * time.Millisecond):
	}
	cancel()
	if <-done != context.Canceled {
		t.Fatal("cancellation lost")
	}
	if b.Used() != 80 {
		t.Fatal("canceled waiter reserved bytes")
	}
	go func() { done <- b.acquire(context.Background(), 30) }()
	b.release(20)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if b.Used() != 90 {
		t.Fatal("refund not reused")
	}
	b.release(90)
	if err := b.acquire(context.Background(), 101); err == nil {
		t.Fatal("oversize accepted")
	}
}

// Four growing readers fill the ordinary credit and all ask for more. The
// reserve lets one of them finish; each release lets another continue.
func TestResponseReserveLetsAGrowingReaderFinish(t *testing.T) {
	r := newResponseBudget(64 << 20)
	leases := make([]*responseLease, 4)
	for i := range leases {
		leases[i] = &responseLease{}
		if !r.tryGrow(leases[i], 8<<20) {
			t.Fatal("ordinary credit refused")
		}
	}
	if r.tryGrow(&responseLease{}, 1) {
		t.Fatal("ordinary grant entered the reserve")
	}
	grown := make(chan *responseLease, len(leases))
	for _, lease := range leases {
		go func() {
			if err := r.grow(context.Background(), lease, 16<<20); err != nil {
				t.Error(err)
			}
			grown <- lease
		}()
	}
	for i := range leases {
		var finished *responseLease
		select {
		case finished = <-grown:
		case <-time.After(5 * time.Second):
			t.Fatal("no growing reader could finish")
		}
		if i == 0 {
			if finished.reserved != 16<<20 {
				t.Fatalf("first grant did not come from the reserve: %+v", *finished)
			}
			select {
			case <-grown:
				t.Fatal("a second reader grew without released credit")
			case <-time.After(20 * time.Millisecond):
			}
		}
		r.refund(finished, finished.held())
	}
	if r.Used() != 0 || r.ordinary.queued() != 0 || len(r.owner) != 0 {
		t.Fatal("response credit leaked")
	}
}

func TestResponseBudgetExactLimitsAndOversize(t *testing.T) {
	r := newResponseBudget(64 << 20)
	first, second := &responseLease{}, &responseLease{}
	if !r.tryGrow(first, 32<<20) {
		t.Fatal("exact ordinary limit refused")
	}
	if err := r.grow(context.Background(), second, 32<<20); err != nil || second.reserved != 32<<20 {
		t.Fatalf("exact reserve refused: %v", err)
	}
	if r.Used() != 64<<20 {
		t.Fatalf("used %d", r.Used())
	}
	if err := r.grow(context.Background(), &responseLease{}, 32<<20+1); err == nil {
		t.Fatal("request larger than both regions accepted")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	third := &responseLease{}
	if err := r.grow(ctx, third, 1); err != context.DeadlineExceeded || third.held() != 0 {
		t.Fatalf("full budget granted: %v", err)
	}
	// Partial refunds return the reserve first and keep ownership until it is empty.
	r.refund(second, 16<<20)
	if second.reserved != 16<<20 || len(r.owner) != 1 {
		t.Fatal("reserve ownership lost early")
	}
	r.refund(second, second.held())
	r.refund(first, first.held())
	if r.Used() != 0 || r.ordinary.queued() != 0 || len(r.owner) != 0 {
		t.Fatal("response credit leaked")
	}
}

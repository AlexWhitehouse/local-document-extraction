// Package pdf supervises isolated PDFium processes that render pages and
// materialize subset PDFs.
package pdf

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"document-extraction.local/backend/internal/pdfwire"
)

type worker struct {
	cmd      *exec.Cmd
	lastUsed time.Time
	in       io.WriteCloser
	out      io.ReadCloser
}
type Pool struct {
	admission    *admission
	command, env []string
	renderer     bool
	sweepStop    chan struct{}
	sweepDone    chan struct{}
	slots        chan *worker
	mu           sync.Mutex
	closed       bool
	wg           sync.WaitGroup
	Operations   atomic.Uint64
	Starts       atomic.Uint64
	LoadMicros   atomic.Uint64
	RasterMicros atomic.Uint64
	EncodeMicros atomic.Uint64
	Pages        atomic.Uint64
	Recycles     atomic.Uint64
	PeakRSS      atomic.Uint64
}

// New supervises up to capacity processes running command. Renderers report
// phase metrics and run without the materialization deadline.
func New(command, env []string, capacity int, renderer bool) *Pool {
	p := &Pool{admission: &admission{capacity: capacity}, command: command, env: env, renderer: renderer, slots: make(chan *worker, capacity), sweepStop: make(chan struct{}), sweepDone: make(chan struct{})}
	for i := 0; i < capacity; i++ {
		p.slots <- nil
	}
	go p.sweep()
	return p
}

func (p *Pool) start() (*worker, error) {
	cmd := exec.Command(p.command[0], p.command[1:]...)
	cmd.Stderr = io.Discard
	cmd.Env = make([]string, 0, 5+len(p.env))
	for _, name := range []string{"PDFIUM_LIBRARY", "GO_PDF_WORKER_DOCUMENTS", "GO_PDF_WORKER_RECYCLE_RSS_MIB", "GO_PDF_WORKER_HARD_RSS_MIB", "TMPDIR"} {
		if value, ok := os.LookupEnv(name); ok {
			cmd.Env = append(cmd.Env, name+"="+value)
		}
	}
	cmd.Env = append(cmd.Env, p.env...)
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		in.Close()
		out.Close()
		return nil, err
	}
	p.Starts.Add(1)
	return &worker{cmd: cmd, in: in, out: out, lastUsed: time.Now()}, nil
}

func stop(w *worker) {
	if w == nil {
		return
	}
	w.in.Close()
	w.out.Close()
	w.cmd.Process.Kill()
	w.cmd.Wait()
}

// TryAdmit takes a free slot without waiting or overtaking queued work.
func (p *Pool) TryAdmit() (func(), bool) {
	if !p.track() {
		return nil, false
	}
	if !p.admission.tryAcquire() {
		p.wg.Done()
		return nil, false
	}
	return p.releaser(), true
}

// Admit waits for a slot: two continuation turns per new-document turn, FIFO
// within each class.
func (p *Pool) Admit(ctx context.Context, continuation bool) (func(), error) {
	if !p.track() {
		return nil, errors.New("PDF pool closed")
	}
	if err := p.admission.acquire(ctx, continuation); err != nil {
		p.wg.Done()
		return nil, err
	}
	return p.releaser(), nil
}

func (p *Pool) track() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return false
	}
	p.wg.Add(1)
	return true
}

func (p *Pool) releaser() func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			p.admission.release()
			p.wg.Done()
		})
	}
}

// Allowance bounds the artifact bytes that several operations write together,
// such as the chunks of one rendered document. Callers reserve its bytes
// before admission, so an admitted operation never waits for artifact credit.
type Allowance struct{ remaining atomic.Int64 }

func NewAllowance(bytes int64) *Allowance {
	a := &Allowance{}
	a.remaining.Store(bytes)
	return a
}

// take claims bytes before they reach disk. Once exceeded, it stays exceeded.
func (a *Allowance) take(bytes int64) bool {
	return a == nil || a.remaining.Add(-bytes) >= 0
}

// RunAdmitted runs one operation inside a slot obtained from Admit or TryAdmit.
// It writes artifacts into a private task directory, within allowance when it
// is not nil. The durable adapter promotes accepted child sources into
// authoritative storage.
func (p *Pool) RunAdmitted(ctx context.Context, source, dir string, metadata map[string]any, allowance *Allowance) ([]string, error) {
	var w *worker
	select {
	case w = <-p.slots:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	good := false
	defer func() {
		if !good {
			stop(w)
			w = nil
		}
		if w != nil {
			w.lastUsed = time.Now()
		}
		p.slots <- w
	}()
	var err error
	if w == nil {
		w, err = p.start()
		if err != nil {
			return nil, err
		}
	}
	if !p.renderer {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
	}
	finished := make(chan struct{})
	watchdogDone := make(chan struct{})
	process := w.cmd.Process
	go func() {
		defer close(watchdogDone)
		select {
		case <-ctx.Done():
			process.Kill()
		case <-finished:
		}
	}()
	defer func() { close(finished); <-watchdogDone }()
	file, err := os.Open(source)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if info.Size() < 1 || info.Size() > pdfwire.Contract.MaxSourceBytes {
		return nil, errors.New("PDF source exceeds limit")
	}
	if err := w.writeRequest(source, metadata); err != nil {
		return nil, err
	}
	paths, good, err := p.readArtifacts(ctx, w.out, dir, allowance)
	if err != nil {
		// The watchdog kills the worker on cancellation; report why.
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		return nil, err
	}
	if !good {
		p.Recycles.Add(1)
	}
	p.Operations.Add(1)
	return paths, nil
}

func (p *Pool) Stats() map[string]uint64 {
	return map[string]uint64{"operations": p.Operations.Load(), "starts": p.Starts.Load(), "recycles": p.Recycles.Load(), "pages": p.Pages.Load(), "load_micros": p.LoadMicros.Load(), "raster_micros": p.RasterMicros.Load(), "encode_micros": p.EncodeMicros.Load(), "peak_worker_rss": p.PeakRSS.Load()}
}

func (p *Pool) Close() {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	close(p.sweepStop)
	<-p.sweepDone
	p.wg.Wait()
	for i := 0; i < cap(p.slots); i++ {
		stop(<-p.slots)
	}
}

func (p *Pool) sweep() {
	defer close(p.sweepDone)
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-p.sweepStop:
			return
		case <-ticker.C:
			for i := 0; i < cap(p.slots); i++ {
				select {
				case w := <-p.slots:
					if w != nil && time.Since(w.lastUsed) >= 5*time.Second {
						stop(w)
						w = nil
					}
					p.slots <- w
				default:
				}
			}
		}
	}
}

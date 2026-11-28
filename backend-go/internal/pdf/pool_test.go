package pdf

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

func TestWarmWorkerSurvivesCompletedOperationCancellation(t *testing.T) {
	bun, err := exec.LookPath("bun")
	if err != nil {
		t.Skip("Bun is required for PDF integration")
	}
	backend, err := filepath.Abs("../../../backend")
	if err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(t.TempDir(), "fixture.pdf")
	generate := exec.Command(bun, "--no-env-file", "-e", `import {PDFDocument} from "pdf-lib";const doc=await PDFDocument.create();doc.addPage([100,100]);await Bun.write(process.env.PDF_TEST_FILE,await doc.save());`)
	generate.Dir = backend
	generate.Env = append(os.Environ(), "PDF_TEST_FILE="+source)
	if output, err := generate.CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v: %s", err, output)
	}
	pool := New(pdfiumWorker(t), nil, 2, true)
	defer pool.Close()
	for i := 0; i < 40; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		paths, err := runPDFTestOperation(t, ctx, pool, source, t.TempDir(), map[string]string{"operation": "render"})
		cancel()
		if err != nil {
			t.Fatalf("operation %d: %v", i, err)
		}
		if len(paths) != 1 {
			t.Fatalf("operation %d returned %d pages", i, len(paths))
		}
	}
	if starts := pool.Starts.Load(); starts > 4 {
		t.Fatalf("warm workers unexpectedly restarted %d times", starts)
	}
}

// pdfiumWorker returns the worker built by `bun run build:go`.
func pdfiumWorker(t *testing.T) []string {
	t.Helper()
	worker, err := filepath.Abs("../../bin/document-extraction-pdf")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(worker); err != nil {
		t.Skip("run bun run build:go to build the PDFium worker")
	}
	return []string{worker, "serve"}
}

func TestTryAdmitNeverOvertakesQueuedWork(t *testing.T) {
	pool := New([]string{"unused"}, nil, 1, true)
	defer pool.Close()
	release, ok := pool.TryAdmit()
	if !ok {
		t.Fatal("free slot refused")
	}
	if _, ok := pool.TryAdmit(); ok {
		t.Fatal("full pool admitted")
	}
	admitted := make(chan func(), 1)
	go func() {
		next, err := pool.Admit(context.Background(), false)
		if err != nil {
			t.Error(err)
		}
		admitted <- next
	}()
	for pool.admission.queued() == 0 {
		runtime.Gosched()
	}
	release()
	next := <-admitted
	if _, ok := pool.TryAdmit(); ok {
		t.Fatal("try overtook a granted waiter")
	}
	next()
}

func (a *admission) queued() int { a.mu.Lock(); defer a.mu.Unlock(); return len(a.waiting) }

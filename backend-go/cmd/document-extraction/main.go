package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"time"

	"document-extraction.local/backend/internal/pdf"
	"document-extraction.local/backend/internal/pipeline"
)

func positive(name string, fallback int) int {
	value := os.Getenv(name)
	if value == "" {
		return fallback
	}
	n, err := strconv.Atoi(value)
	if err != nil || n < 1 || n > 4096 {
		log.Fatalf("invalid %s", name)
	}
	return n
}

func workerBinary() string {
	if path := os.Getenv("GO_PDF_WORKER_BINARY"); path != "" {
		return path
	}
	executable, err := os.Executable()
	if err != nil {
		log.Fatal(err)
	}
	return filepath.Join(filepath.Dir(executable), "document-extraction-pdf")
}

type runner interface {
	Run(context.Context, pipeline.RunRequest) error
}

func runHandler(engine runner) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// Bun ends the request body only after this response arrives, so the
		// server cannot read the body to its end and reuse the connection.
		// Saying so stops Bun from pooling a connection that is about to close.
		w.Header().Set("Connection", "close")
		if err := http.NewResponseController(w).EnableFullDuplex(); err != nil {
			http.Error(w, "Full duplex required", 500)
			return
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		var input pipeline.RunRequest
		if err := decoder.Decode(&input); err != nil {
			http.Error(w, "Invalid task", 400)
			return
		}
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		// Bun ends the request body to cancel without closing the response.
		// The response acknowledges that the engine has returned, including receipt settlement.
		go func() {
			var unused json.RawMessage
			_ = decoder.Decode(&unused)
			cancel()
		}()
		if err := engine.Run(ctx, input); err != nil {
			http.Error(w, "Processing interrupted", 503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"ok":true}`))
	}
}

func main() {
	os.Setenv("GO_PDF_WORKER_DOCUMENTS", strconv.Itoa(positive("GO_PDF_WORKER_DOCUMENTS", 128)))
	token := os.Getenv("GO_PROCESSOR_TOKEN")
	if len(token) < 32 {
		log.Fatal("GO_PROCESSOR_TOKEN must contain at least 32 characters")
	}
	// Subset PDFs and rendering both use PDFium, in separate pools so neither
	// queues behind the other. Subsets keep the 20-second materialization deadline.
	command := []string{workerBinary(), "serve"}
	pool := pdf.New(command, nil, positive("GO_PDF_PREPARATION_WORKERS", 4), false)
	renderer := pdf.New(command, nil, positive("GO_PDF_WORKERS", runtime.GOMAXPROCS(0)), true)
	artifactMiB := positive("GO_PREPARED_ARTIFACT_MIB", 1024)
	if artifactMiB < 96 {
		log.Fatal("GO_PREPARED_ARTIFACT_MIB must be at least 96")
	}
	responseMiB := positive("GO_RESPONSE_BUFFER_MIB", 512)
	if responseMiB < 64 {
		log.Fatal("GO_RESPONSE_BUFFER_MIB must be at least 64")
	}
	cacheMiB := min(512, artifactMiB/3)
	cacheDirectory := os.Getenv("GO_PROCESSOR_PAGE_CACHE")
	if cacheDirectory == "" {
		cacheMiB = 0
	}
	transport := pipeline.NewTransport(pool, renderer, positive("GO_MODEL_CONCURRENCY", 2048), int64(artifactMiB-cacheMiB)<<20, int64(responseMiB)<<20)
	engine := pipeline.NewEngine(transport)
	if cacheMiB > 0 {
		transport.EnablePageCache(cacheDirectory, int64(cacheMiB)<<20)
		defer os.RemoveAll(cacheDirectory)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /run", runHandler(engine))
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		limit, throttles := transport.ProviderStats()
		json.NewEncoder(w).Encode(map[string]any{
			"model_concurrency_limit": limit, "model_throttles": throttles,
			"renderer": renderer.Stats(), "page_cache": transport.PageCacheStats(),
			"render_operations": renderer.Operations.Load(), "materialize_operations": pool.Operations.Load(),
			"response_buffer_bytes": transport.Responses.Used(), "prepared_artifact_bytes": transport.Artifacts.Used(),
			"model_in_flight": transport.InFlight.Load(), "uploading": transport.Uploading.Load(),
			"pid": os.Getpid(), "active": engine.Active.Load(), "completed": engine.Completed.Load(), "failed": engine.Failed.Load(),
			"pdf_operations": pool.Operations.Load() + renderer.Operations.Load(), "pdf_process_starts": pool.Starts.Load() + renderer.Starts.Load(),
		})
	})
	root, cancelRoot := context.WithCancel(context.Background())
	defer cancelRoot()
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case now := <-ticker.C:
				transport.PrunePages(now)
			case <-root.Done():
				return
			}
		}
	}()
	server := &http.Server{BaseContext: func(net.Listener) context.Context { return root }, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			http.Error(w, "Unauthorized", 401)
			return
		}
		mux.ServeHTTP(w, r)
	})}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	fmt.Printf("GO_PROCESSOR_READY %s bridge/%d\n", listener.Addr(), pipeline.BridgeVersion)
	go func() {
		if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
			log.Print(err)
		}
	}()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		select {
		case stop <- syscall.SIGTERM:
		default:
		}
	}()
	<-stop
	cancelRoot()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := server.Shutdown(ctx); err != nil {
		server.Close()
	}
	pool.Close()
	renderer.Close()
}

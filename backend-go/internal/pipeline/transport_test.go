package pipeline

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func TestStreamingModelBodyPreservesSourceAndLength(t *testing.T) {
	for _, size := range []int{1, 2, 3, 1023, 1024, 65535, 1 << 20} {
		t.Run(strconv.Itoa(size), func(t *testing.T) {
			data := bytes.Repeat([]byte{0, 255, 17, 42}, (size+3)/4)[:size]
			path := filepath.Join(t.TempDir(), "source.pdf")
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			parts, err := partsFor([]string{path}, "application/pdf")
			if err != nil {
				t.Fatal(err)
			}
			task := ModelTask{Prefix: `{"messages":[{"role":"user","content":[{"type":"text","text":"quoted \\\" field"},`, Suffix: `]}]}`}
			stream, length := streamBody(context.Background(), task, parts)
			defer stream.Close()
			body, err := io.ReadAll(stream)
			if err != nil {
				t.Fatal(err)
			}
			if int64(len(body)) != length {
				t.Fatalf("content length %d != %d", len(body), length)
			}
			if !json.Valid(body) {
				t.Fatalf("invalid JSON %s", body[:min(len(body), 200)])
			}
			expected := base64.StdEncoding.EncodeToString(data)
			if !bytes.Contains(body, []byte(expected)) {
				t.Fatal("source bytes changed")
			}
		})
	}
}

func TestModelGatewayAttachmentContract(t *testing.T) {
	var fixture struct {
		SourceBytes []byte `json:"source_bytes"`
		Cases       []struct {
			MimeType string         `json:"mime_type"`
			Part     map[string]any `json:"part"`
		} `json:"cases"`
	}
	data, err := os.ReadFile(filepath.Join("testdata", "model_gateway_attachments.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(source, fixture.SourceBytes, 0600); err != nil {
		t.Fatal(err)
	}
	for _, c := range fixture.Cases {
		t.Run(c.MimeType, func(t *testing.T) {
			parts, err := partsFor([]string{source}, c.MimeType)
			if err != nil {
				t.Fatal(err)
			}
			stream, length := streamBody(t.Context(), ModelTask{Prefix: "[", Suffix: "]"}, parts)
			defer stream.Close()
			body, err := io.ReadAll(stream)
			if err != nil {
				t.Fatal(err)
			}
			if int64(len(body)) != length {
				t.Fatalf("content length %d != %d", len(body), length)
			}
			var got []map[string]any
			if err := json.Unmarshal(body, &got); err != nil {
				t.Fatal(err)
			}
			want := []map[string]any{c.Part}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("content parts = %#v, want %#v", got, want)
			}
		})
	}
}

func TestClosingStreamingBodyUnblocksProducer(t *testing.T) {
	path := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(path, make([]byte, 1<<20), 0600); err != nil {
		t.Fatal(err)
	}
	parts, err := partsFor([]string{path}, "image/png")
	if err != nil {
		t.Fatal(err)
	}
	r, _ := streamBody(context.Background(), ModelTask{Prefix: "[", Suffix: "]"}, parts)
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	// Direct writer failure must propagate; no complete buffered document is needed.
	out := &failingWriter{}
	if err := writeBody(out, ModelTask{}, parts); err == nil {
		t.Fatal("expected canceled consumer error")
	}
}

type failingWriter struct{}

func (*failingWriter) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func TestRetryAfter(t *testing.T) {
	var fixture struct {
		Now   time.Time `json:"now"`
		Cases []struct {
			Header     string `json:"header"`
			ExpectedMS *int64 `json:"expected_ms"`
		} `json:"cases"`
	}
	data, err := os.ReadFile(filepath.Join("testdata", "retry_after.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, c := range fixture.Cases {
		want := int64(0)
		if c.ExpectedMS != nil {
			want = *c.ExpectedMS
		}
		if got := retryAfterAt(c.Header, fixture.Now); got != want {
			t.Errorf("retryAfterAt(%q) = %d, want %d", c.Header, got, want)
		}
	}
}

func TestUsageReceiptContract(t *testing.T) {
	var fixture struct {
		Cases []struct {
			Name      string            `json:"name"`
			Status    int               `json:"status"`
			Body      json.RawMessage   `json:"body"`
			Headers   map[string]string `json:"headers"`
			Projected map[string]any    `json:"projected"`
		} `json:"cases"`
	}
	data, err := os.ReadFile(filepath.Join("testdata", "usage_receipt.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}

	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) {
			source := filepath.Join(t.TempDir(), "source.png")
			if err := os.WriteFile(source, []byte("source"), 0600); err != nil {
				t.Fatal(err)
			}
			wantOperation := "/extract/complete-with-usage"
			if c.Status < 200 || c.Status >= 300 {
				wantOperation = "/call/finish"
			}
			var receiptCalls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/next":
					_ = json.NewEncoder(w).Encode(map[string]any{"stage": "extract", "task": ModelTask{
						URL: "http://" + r.Host + "/provider", Source: source, Mime: "image/png",
					}})
				case "/provider":
					_, _ = io.Copy(io.Discard, r.Body)
					for name, value := range c.Headers {
						w.Header().Set(name, value)
					}
					w.WriteHeader(c.Status)
					_, _ = w.Write(c.Body)
				case "/call/start":
					_, _ = io.WriteString(w, `{"id":"receipt"}`)
				case "/call/finish", "/extract/complete-with-usage":
					receiptCalls.Add(1)
					if r.URL.Path != wantOperation {
						t.Errorf("receipt operation = %s, want %s", r.URL.Path, wantOperation)
					}
					var payload map[string]any
					if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
						t.Error(err)
						return
					}
					var receipt any = payload
					if r.URL.Path == "/extract/complete-with-usage" {
						receipt = payload["receipt"]
					}
					if !reflect.DeepEqual(receipt, c.Projected) {
						t.Errorf("receipt = %#v, want %#v", receipt, c.Projected)
					}
				case "/failure":
					if wantOperation != "/call/finish" {
						t.Error("successful provider response reached the failure callback")
					}
				default:
					t.Errorf("unexpected operation %s", r.URL.Path)
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(server.Close)
			engine := &Engine{Transport: NewTransport(nil, nil, 1, 1<<20, 1<<20)}
			if err := engine.Run(t.Context(), RunRequest{Bridge: server.URL, Workspace: "workspace", Directory: t.TempDir()}); err != nil {
				t.Fatal(err)
			}
			if got := receiptCalls.Load(); got != 1 {
				t.Errorf("receipt calls = %d, want 1", got)
			}
		})
	}
}

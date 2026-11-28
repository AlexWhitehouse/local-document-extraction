package pipeline

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"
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

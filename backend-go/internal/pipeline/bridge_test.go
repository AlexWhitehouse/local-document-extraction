package pipeline

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

type bridgeFixture struct {
	Requests []struct {
		Name      string          `json:"name"`
		Operation string          `json:"operation"`
		Body      json.RawMessage `json:"body"`
		Outcome   string          `json:"outcome"`
	} `json:"requests"`
	Responses []struct {
		Name      string          `json:"name"`
		Operation string          `json:"operation"`
		Status    int             `json:"status"`
		Body      json.RawMessage `json:"body"`
		Outcome   string          `json:"outcome"`
	} `json:"responses"`
	NearLimit struct {
		Operation        string          `json:"operation"`
		ResultPrefix     string          `json:"resultPrefix"`
		Fill             string          `json:"fill"`
		ResultSuffix     string          `json:"resultSuffix"`
		ResultSlackBytes int             `json:"resultSlackBytes"`
		Receipt          json.RawMessage `json:"receipt"`
	} `json:"nearLimit"`
}

func readBridgeFixture(t *testing.T) bridgeFixture {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "bridge_messages.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fixture bridgeFixture
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

// acceptsRequest mirrors Bun's request check: a usage variant wraps the
// operation's own request as its result beside the receipt.
func acceptsRequest(declared bridgeOperation, body []byte) bool {
	if !declared.Usage {
		return bridgeContract.decodes(declared.Request, body)
	}
	var envelope map[string]any
	return bridgeContract.decodes(bridgeContract.Usage.Request, body) && json.Unmarshal(body, &envelope) == nil &&
		bridgeContract.conforms(declared.Request, envelope["result"])
}

func (f bridgeFixture) nearLimitResult() json.RawMessage {
	near := f.NearLimit
	size := int(bridgeContract.Limits.ResultBytes) - near.ResultSlackBytes - len(near.ResultPrefix) - len(near.ResultSuffix)
	fill := strings.Repeat(near.Fill, size/len(near.Fill)+1)[:size]
	return json.RawMessage(near.ResultPrefix + fill + near.ResultSuffix)
}

func TestBridgeClassifiesSharedRequests(t *testing.T) {
	for _, c := range readBridgeFixture(t).Requests {
		t.Run(c.Name, func(t *testing.T) {
			var received atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				received.Add(1)
				body, _ := io.ReadAll(r.Body)
				declared, _ := bridgeContract.operation(strings.TrimPrefix(r.URL.Path, "/"))
				if !acceptsRequest(declared, body) {
					t.Errorf("Go sent a nonconforming %s body: %s", r.URL.Path, body)
				}
				io.WriteString(w, `{}`)
			}))
			defer server.Close()
			bridge := &Bridge{URL: server.URL, HTTP: server.Client()}

			declared, known := bridgeContract.operation(c.Operation)
			outcome := "unknown"
			if known {
				outcome = "invalid"
				if acceptsRequest(declared, c.Body) {
					outcome = "accepted"
				}
			}
			if outcome != c.Outcome {
				t.Fatalf("outcome = %s, want %s", outcome, c.Outcome)
			}

			// Go builds requests from typed values; Bun rejects invalid bodies.
			if c.Outcome == "invalid" {
				return
			}
			var input any
			if err := json.Unmarshal(c.Body, &input); err != nil {
				t.Fatal(err)
			}
			err := bridge.Call(context.Background(), c.Operation, input, nil)
			switch c.Outcome {
			case "unknown":
				if err == nil || received.Load() != 0 {
					t.Fatalf("undeclared operation sent: err = %v, requests = %d", err, received.Load())
				}
			case "accepted":
				if err != nil || received.Load() != 1 {
					t.Fatalf("declared operation not delivered: err = %v, requests = %d", err, received.Load())
				}
			}
		})
	}
}

func TestBridgeClassifiesSharedResponses(t *testing.T) {
	for _, c := range readBridgeFixture(t).Responses {
		t.Run(c.Name, func(t *testing.T) {
			declared, known := bridgeContract.operation(c.Operation)
			if !known {
				t.Fatalf("response to undeclared operation %s", c.Operation)
			}
			schema := declared.Response
			if c.Status != 200 {
				if c.Status != bridgeContract.Rejection.Status {
					t.Fatalf("status %d is neither success nor the declared rejection", c.Status)
				}
				schema = bridgeContract.Rejection.Body
			}
			outcome := "invalid"
			if bridgeContract.decodes(schema, c.Body) {
				outcome = "accepted"
			}
			if outcome != c.Outcome {
				t.Fatalf("outcome = %s, want %s", outcome, c.Outcome)
			}

			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(c.Status)
				w.Write(c.Body)
			}))
			defer server.Close()
			bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
			var output any
			err := bridge.Call(context.Background(), c.Operation, nil, &output)
			var failure *GatewayFailure
			rejected := errors.As(err, &failure)
			switch {
			case c.Outcome == "accepted" && c.Status == 200 && err != nil:
				t.Fatalf("accepted response failed: %v", err)
			case c.Outcome == "accepted" && c.Status != 200 && !rejected:
				t.Fatalf("declared rejection was not surfaced: %v", err)
			case c.Outcome == "invalid" && (err == nil || rejected):
				t.Fatalf("invalid response was used: err = %v", err)
			}
		})
	}
}

func TestBridgeResponseLimit(t *testing.T) {
	limit := bridgeContract.Limits.ResponseBytes
	for _, padding := range []int64{0, 1} {
		// The whole response is one JSON object of exactly limit+padding bytes.
		id := strings.Repeat("r", int(limit+padding)-len(`{"id":""}`))
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			io.WriteString(w, `{"id":"`+id+`"}`)
		}))
		bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
		var receipt struct {
			ID string `json:"id"`
		}
		err := bridge.Call(context.Background(), "call/start", nil, &receipt)
		server.Close()
		if padding == 0 && (err != nil || receipt.ID != id) {
			t.Fatalf("response at the limit failed: %v", err)
		}
		if padding == 1 && (err == nil || !strings.Contains(err.Error(), "exceeds its size limit")) {
			t.Fatalf("response over the limit = %v", err)
		}
	}
}

// A provider result just under the result limit and full of characters that
// HTML escaping expands six-fold must still fit Bun's encoded request limit.
func TestBridgeSendsNearLimitMarkupResults(t *testing.T) {
	fixture := readBridgeFixture(t)
	result := fixture.nearLimitResult()
	if int64(len(result)) != bridgeContract.Limits.ResultBytes-int64(fixture.NearLimit.ResultSlackBytes) {
		t.Fatalf("near-limit result has %d bytes", len(result))
	}
	envelope := map[string]any{"result": result, "receipt": fixture.NearLimit.Receipt}
	if escaped, err := json.Marshal(envelope); err != nil || int64(len(escaped)) <= bridgeContract.Limits.RequestBytes {
		t.Fatalf("HTML-escaped encoding should exceed the request limit: %d bytes, %v", len(escaped), err)
	}

	var receivedBytes atomic.Int64
	var matched atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, bridgeContract.Limits.RequestBytes))
		if err != nil {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			return
		}
		receivedBytes.Store(int64(len(body)))
		declared, _ := bridgeContract.operation(strings.TrimPrefix(r.URL.Path, "/"))
		var decoded struct {
			Result json.RawMessage `json:"result"`
		}
		matched.Store(acceptsRequest(declared, body) && json.Unmarshal(body, &decoded) == nil && bytes.Equal(decoded.Result, result))
		io.WriteString(w, `{}`)
	}))
	defer server.Close()
	bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
	if err := bridge.Call(context.Background(), fixture.NearLimit.Operation, envelope, nil); err != nil {
		t.Fatal(err)
	}
	if !matched.Load() || receivedBytes.Load() > bridgeContract.Limits.RequestBytes {
		t.Fatalf("Bun received %d bytes; result preserved = %v", receivedBytes.Load(), matched.Load())
	}
}

func TestBridgeRefusesOversizedEnvelopesBeforeSending(t *testing.T) {
	fixture := readBridgeFixture(t)
	var received atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received.Add(1)
		io.WriteString(w, `{}`)
	}))
	defer server.Close()
	bridge := &Bridge{URL: server.URL, HTTP: server.Client()}
	// The receipt projection is bounded only by the provider body, so a valid
	// result with a large accounting field can still exceed the request limit.
	headroom := bridgeContract.Limits.RequestBytes - bridgeContract.Limits.ResultBytes
	receipt := map[string]any{"id": "receipt", "body": map[string]any{"usage": strings.Repeat("u", int(headroom)+fixture.NearLimit.ResultSlackBytes)}, "headers": map[string]any{}}
	err := bridge.Call(context.Background(), fixture.NearLimit.Operation, map[string]any{"result": fixture.nearLimitResult(), "receipt": receipt}, nil)
	var failure *GatewayFailure
	if !errors.As(err, &failure) || failure.Code != "processor_callback_too_large" || failure.Retryable {
		t.Fatalf("oversized envelope = %v", err)
	}
	if received.Load() != 0 {
		t.Fatal("oversized envelope reached the adapter")
	}
}

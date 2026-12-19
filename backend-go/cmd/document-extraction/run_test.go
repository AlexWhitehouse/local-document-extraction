package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"document-extraction.local/backend/internal/pipeline"
)

type finishedRun struct{}

func (finishedRun) Run(context.Context, pipeline.RunRequest) error { return nil }

// Bun keeps the /run request body open until the response arrives. A response
// that leaves the connection looking reusable lets Bun send its next run on a
// connection the server is closing, which fails with "socket hang up".
func TestRunAnnouncesThatItsConnectionCannotBeReused(t *testing.T) {
	server := httptest.NewServer(runHandler(finishedRun{}))
	defer server.Close()

	connection, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	if err := connection.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}

	task := "{}\n"
	if _, err := fmt.Fprintf(connection, "POST /run HTTP/1.1\r\nHost: processor\r\nTransfer-Encoding: chunked\r\nContent-Type: application/json\r\n\r\n%x\r\n%s\r\n", len(task), task); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(connection)
	response, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(io.Discard, response.Body); err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", response.StatusCode)
	}
	if !response.Close {
		t.Fatal("the /run response must tell the client not to reuse its connection")
	}

	// Bun ends the request body once the response arrives.
	if _, err := io.WriteString(connection, "0\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := reader.ReadByte(); !errors.Is(err, io.EOF) {
		t.Fatalf("connection after the run: %v, want it closed", err)
	}
}

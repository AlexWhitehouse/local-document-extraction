package pdf

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"document-extraction.local/backend/internal/pdfwire"
)

type wireResponse struct {
	Name         string
	FramesHex    string
	ArtifactsHex []string
	Status       int
	ExitCode     int
	Retirement   byte
	Metrics      struct {
		Load, Raster, Encode float64
		Pages, RSS           uint64
	}
}

func readWireFixture(t *testing.T) (fixture struct {
	Constants map[string]int
	Requests  struct {
		Path struct {
			Metadata   map[string]string
			SourcePath string
			FramesHex  string
		}
	}
	Responses        []wireResponse
	MetadataBoundary struct {
		Operation, SourcePath, PaddingCharacter, OverLimitSuffix string
		PaddingRepeats                                           int
		AtLimitHeaderHex, OverLimitHeaderHex                     string
	}
}) {
	t.Helper()
	data, err := os.ReadFile("testdata/worker_wire.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func TestPDFWireConstants(t *testing.T) {
	want := readWireFixture(t).Constants
	got := map[string]int{
		"headerBytes": pdfwire.HeaderBytes, "sourceBytes": pdfwire.MaxSourceBytes,
		"metadataBytes": pdfwire.MaxMetadataBytes, "artifactBytes": pdfwire.MaxArtifactBytes,
		"totalArtifactBytes": pdfwire.MaxTotalArtifactBytes, "artifactFrames": pdfwire.MaxArtifactFrames,
		"metricsBytes": pdfwire.MaxMetricsBytes, "invalidStatus": pdfwire.StatusInvalid,
		"limitStatus": pdfwire.StatusLimit, "selectionStatus": pdfwire.StatusSelection,
		"metricsMarker": pdfwire.MetricsMarker, "keepAlive": pdfwire.KeepAlive,
		"retire": pdfwire.Retire, "memoryCeilingExit": pdfwire.MemoryCeilingExit,
	}
	if !maps.Equal(got, want) {
		t.Fatalf("wire constants = %v, fixture = %v", got, want)
	}
}

func TestPDFPoolWireExchanges(t *testing.T) {
	fixture := readWireFixture(t)
	request := fixture.Requests.Path
	t.Chdir(t.TempDir())
	writeWireFile(t, request.SourcePath, []byte("source"))

	for _, response := range fixture.Responses {
		t.Run(response.Name, func(t *testing.T) {
			pool := wireTestPool(t, decodeWireHex(t, request.FramesHex), response)
			dir := t.TempDir()
			paths, err := runPDFTestOperation(t, context.Background(), pool, request.SourcePath, dir, request.Metadata)
			switch {
			case response.Status == pdfwire.StatusLimit:
				if !errors.Is(err, ErrArtifactLimit) {
					t.Fatalf("expected artifact limit, got %v", err)
				}
			case response.Status != 0:
				if err == nil || err.Error() != fmt.Sprintf("PDF operation rejected (-%d)", response.Status) {
					t.Fatalf("expected status %d, got %v", response.Status, err)
				}
			case response.ExitCode != 0:
				if !errors.Is(err, io.EOF) {
					t.Fatalf("expected EOF after worker exit %d, got %v", response.ExitCode, err)
				}
			case err != nil:
				t.Fatal(err)
			}

			files, err := os.ReadDir(dir)
			if err != nil || len(files) != len(response.ArtifactsHex) || len(paths) != len(response.ArtifactsHex) {
				t.Fatalf("expected %d artifacts, got %v, %v, %v", len(response.ArtifactsHex), files, paths, err)
			}
			for i, path := range paths {
				data, err := os.ReadFile(path)
				if err != nil || hex.EncodeToString(data) != response.ArtifactsHex[i] {
					t.Fatalf("artifact %d = %x, %v", i, data, err)
				}
			}
			wantRecycles := uint64(0)
			if response.Retirement != 0 {
				wantRecycles = 1
			}
			metrics := response.Metrics
			stats := pool.Stats()
			for key, want := range map[string]uint64{
				"recycles": wantRecycles, "pages": metrics.Pages, "peak_worker_rss": metrics.RSS,
				"load_micros": uint64(metrics.Load * 1000), "raster_micros": uint64(metrics.Raster * 1000),
				"encode_micros": uint64(metrics.Encode * 1000),
			} {
				if got := stats[key]; got != want {
					t.Errorf("%s = %d, want %d", key, got, want)
				}
			}
		})
	}
}

func TestPDFPoolMetadataLimitIncludesSourcePath(t *testing.T) {
	boundary := readWireFixture(t).MetadataBoundary
	t.Chdir(t.TempDir())
	writeWireFile(t, boundary.SourcePath, []byte("source"))
	padding := strings.Repeat(boundary.PaddingCharacter, boundary.PaddingRepeats)
	for _, tc := range []struct {
		name, suffix, headerHex, wantError string
	}{
		{"at limit", "", boundary.AtLimitHeaderHex, ""},
		{"over limit", boundary.OverLimitSuffix, boundary.OverLimitHeaderHex, "PDF operation metadata exceeds limit"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			encoded := fmt.Appendf(decodeWireHex(t, tc.headerHex),
				`{"operation":%q,"padding":%q,"source_path":%q}`, boundary.Operation, padding+tc.suffix, boundary.SourcePath)
			request := append(encoded, 0, 0, 0, 0)
			pool := wireTestPool(t, request, wireResponse{FramesHex: "0000000000"})
			metadata := map[string]string{"operation": boundary.Operation, "padding": padding + tc.suffix}
			_, err := runPDFTestOperation(t, context.Background(), pool, boundary.SourcePath, t.TempDir(), metadata)
			var message string
			if err != nil {
				message = err.Error()
			}
			if message != tc.wantError {
				t.Fatalf("error = %q, want %q", message, tc.wantError)
			}
		})
	}
}

func wireTestPool(t *testing.T, request []byte, response wireResponse) *Pool {
	t.Helper()
	dir := t.TempDir()
	requestFile := filepath.Join(dir, "request")
	responseFile := filepath.Join(dir, "response")
	writeWireFile(t, requestFile, request)
	writeWireFile(t, responseFile, decodeWireHex(t, response.FramesHex))
	// Emit a distinct rejection on request mismatch so an expected EOF still checks the request.
	command := []string{"sh", "-c", `
		if ! head -c "$1" | cmp -s "$2" -; then
			printf '\377\377\377\377'
			exit 1
		fi
		cat "$3"
		exit "$4"
	`, "pdf-worker", strconv.Itoa(len(request)), requestFile, responseFile, strconv.Itoa(response.ExitCode)}
	pool := New(command, nil, 1, true)
	t.Cleanup(pool.Close)
	return pool
}

func runPDFTestOperation(t *testing.T, ctx context.Context, pool *Pool, source, dir string, metadata map[string]string) ([]string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	release, err := pool.Admit(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	return pool.RunAdmitted(ctx, source, dir, metadata, nil)
}

func decodeWireHex(t *testing.T, value string) []byte {
	t.Helper()
	data, err := hex.DecodeString(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func writeWireFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
}

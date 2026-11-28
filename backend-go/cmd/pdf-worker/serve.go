package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strconv"

	"document-extraction.local/backend/internal/pdfium"
	"document-extraction.local/backend/internal/pdfwire"
)

type renderRequest struct {
	Operation   string  `json:"operation"`
	SourcePath  string  `json:"source_path"`
	Page        int     `json:"page"`
	Pages       []int   `json:"pages"`
	Groups      [][]int `json:"groups"`
	Compression string  `json:"compression"`
	// source holds inline bytes when the source frame is not empty.
	source []byte
}

func (r renderRequest) open(library *pdfium.Library) (*pdfium.Document, error) {
	if r.source != nil {
		return library.OpenBytes(r.source, pdfwire.Contract.MaxSourceBytes)
	}
	return library.OpenFile(r.SourcePath, pdfwire.Contract.MaxSourceBytes)
}

func serve(library *pdfium.Library, memory *memoryMonitor, in *bufio.Reader, out *bufio.Writer) {
	maxOperations := 128
	if value, err := strconv.Atoi(os.Getenv("GO_PDF_WORKER_DOCUMENTS")); err == nil && value > 0 {
		maxOperations = value
	}
	header := make([]byte, pdfwire.Contract.HeaderBytes)
	for operations := 1; ; operations++ {
		if _, err := io.ReadFull(in, header); err != nil {
			return
		}
		size := binary.BigEndian.Uint32(header)
		if size == 0 || int64(size) > int64(pdfwire.Contract.MaxMetadataBytes) {
			return
		}
		metadata := make([]byte, size)
		if _, err := io.ReadFull(in, metadata); err != nil {
			return
		}
		// An empty source frame means the metadata names a private source path.
		if _, err := io.ReadFull(in, header); err != nil {
			return
		}
		var source []byte
		if size := binary.BigEndian.Uint32(header); int64(size) > pdfwire.Contract.MaxSourceBytes {
			return
		} else if size > 0 {
			source = make([]byte, size)
			if _, err := io.ReadFull(in, source); err != nil {
				return
			}
		}
		var request renderRequest
		if err := json.Unmarshal(metadata, &request); err != nil {
			fail(out, pdfwire.Contract.StatusInvalid)
			return
		}
		request.source = source
		var err error
		switch request.Operation {
		case "inspect":
			err = inspect(library, request, out)
		case "render":
			err = render(library, memory, request, out)
		case "preview":
			err = preview(library, request, out)
		case "blank":
			err = blank(library, request, out)
		case "materialize":
			err = materialize(library, request, out)
		default:
			fail(out, pdfwire.Contract.StatusInvalid)
			return
		}
		if err != nil {
			code := pdfwire.Contract.StatusInvalid
			if errors.Is(err, pdfium.ErrLimit) {
				code = pdfwire.Contract.StatusLimit
			} else if errors.Is(err, errSelection) {
				code = pdfwire.Contract.StatusSelection
			}
			fail(out, code)
			return
		}
		retire := operations >= maxOperations || memory.peakRSS() >= memory.recycleRSS
		flag := pdfwire.Contract.KeepAlive
		if retire {
			flag = pdfwire.Contract.Retire
		}
		complete := binary.BigEndian.AppendUint32(out.AvailableBuffer(), 0)
		_, _ = out.Write(append(complete, byte(flag)))
		if out.Flush() != nil || retire {
			return
		}
	}
}

func fail(out *bufio.Writer, code int32) {
	_, _ = out.Write(binary.BigEndian.AppendUint32(out.AvailableBuffer(), uint32(-code)))
	_ = out.Flush()
}

func writeArtifact(out *bufio.Writer, data []byte) error {
	_, _ = out.Write(binary.BigEndian.AppendUint32(out.AvailableBuffer(), uint32(len(data))))
	_, err := out.Write(data)
	return err
}

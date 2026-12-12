package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strconv"
	"time"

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
		if err := runOperation(library, memory, request, out); err != nil {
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

func runOperation(library *pdfium.Library, memory *memoryMonitor, request renderRequest, out *bufio.Writer) error {
	var operation func(*pdfium.Document, renderRequest, *bufio.Writer) error
	switch request.Operation {
	case "inspect":
		operation = inspect
	case "render":
		started := time.Now()
		operation = func(document *pdfium.Document, request renderRequest, out *bufio.Writer) error {
			return render(document, memory, request, out, started)
		}
	case "preview":
		operation = preview
	case "blank":
		operation = blank
	case "materialize":
		operation = materialize
	default:
		return pdfium.ErrInvalid
	}
	var document *pdfium.Document
	var err error
	if request.source != nil {
		document, err = library.OpenBytes(request.source, pdfwire.Contract.MaxSourceBytes)
	} else {
		document, err = library.OpenFile(request.SourcePath, pdfwire.Contract.MaxSourceBytes)
	}
	if err != nil {
		return err
	}
	defer document.Close()
	return operation(document, request, out)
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

package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"document-extraction.local/backend/internal/pdfium"
	"document-extraction.local/backend/internal/pdfwire"
)

const (
	previewLimit = 16 << 20
	pageLimit    = 10_000
	groupLimit   = 100
	// Requests with more than 20 images reject edges above 2000 px at some
	// providers. 2× (144 DPI) is kept for ordinary page sizes.
	renderScale   = 2
	maxRenderEdge = 2000
)

var errSelection = errors.New("invalid page selection")

type encodedPage struct {
	png     []byte
	elapsed time.Duration
}

// Each page's encoding overlaps the next page's rasterization; at most one
// encoded page is outstanding, and artifacts are emitted in page order.
func render(document *pdfium.Document, memory *memoryMonitor, request renderRequest, out *bufio.Writer, started time.Time) error {
	count := document.PageCount()
	pages := request.Pages
	if pages == nil {
		if count < 1 || count > pageLimit {
			return errSelection
		}
		pages = make([]int, count)
		for i := range pages {
			pages[i] = i + 1
		}
	}
	if err := validatePages(pages, count, nil); err != nil {
		return err
	}
	timings := pdfwire.RenderMetrics{Load: milliseconds(time.Since(started))}
	best := request.Compression == "best"
	written := int64(0)
	emit := func(page encodedPage) error {
		timings.Encode += milliseconds(page.elapsed)
		written += int64(len(page.png))
		if int64(len(page.png)) > pdfwire.Contract.MaxArtifactBytes || written > pdfwire.Contract.MaxTotalArtifactBytes {
			return pdfium.ErrLimit
		}
		return writeArtifact(out, page.png)
	}
	pending := make(chan encodedPage, 1)
	for i, number := range pages {
		rasterStarted := time.Now()
		raster, err := document.Render(number, renderScale, maxRenderEdge)
		if err != nil {
			return err
		}
		timings.Raster += milliseconds(time.Since(rasterStarted))
		timings.Pages++
		if i > 0 {
			if err := emit(<-pending); err != nil {
				return err
			}
		}
		go func() {
			encodeStarted := time.Now()
			png := pdfium.EncodePNG(raster, best)
			pending <- encodedPage{png: png, elapsed: time.Since(encodeStarted)}
		}()
	}
	if err := emit(<-pending); err != nil {
		return err
	}
	timings.RSS = memory.peakRSS()
	metrics, _ := json.Marshal(timings)
	marker := binary.BigEndian.AppendUint32(out.AvailableBuffer(), uint32(pdfwire.Contract.MetricsMarker))
	_, _ = out.Write(binary.BigEndian.AppendUint32(marker, uint32(len(metrics))))
	_, err := out.Write(metrics)
	return err
}

func materialize(document *pdfium.Document, request renderRequest, out *bufio.Writer) error {
	count := document.PageCount()
	if len(request.Groups) == 0 || len(request.Groups) > groupLimit {
		return errSelection
	}
	used := make(map[int]bool)
	for _, group := range request.Groups {
		if err := validatePages(group, count, used); err != nil {
			return err
		}
	}
	written := int64(0)
	for _, group := range request.Groups {
		pages := slices.Sorted(slices.Values(group))
		data, err := document.Subset(pages, int(min(pdfwire.Contract.MaxArtifactBytes, pdfwire.Contract.MaxTotalArtifactBytes-written)))
		if err != nil {
			return err
		}
		written += int64(len(data))
		if err := writeArtifact(out, data); err != nil {
			return err
		}
	}
	return nil
}

// inspect admits an upload: PDFium must open it and read every page's size from
// its page dictionary. Content is not parsed, so streams the application never
// needs are never decoded; the process memory ceiling and the caller's deadline
// bound whatever PDFium does decode.
func inspect(document *pdfium.Document, _ renderRequest, out *bufio.Writer) error {
	count := document.PageCount()
	if count < 1 {
		return pdfium.ErrInvalid
	}
	if count > pageLimit {
		return pdfium.ErrLimit
	}
	for page := 1; page <= count; page++ {
		if _, _, err := document.PageSize(page); err != nil {
			return err
		}
	}
	return writeArtifact(out, []byte(fmt.Sprintf(`{"pages":%d}`, count)))
}

func preview(document *pdfium.Document, request renderRequest, out *bufio.Writer) error {
	if err := validatePages([]int{request.Page}, document.PageCount(), nil); err != nil {
		return err
	}
	raster, err := document.Render(request.Page, renderScale, maxRenderEdge)
	if err != nil {
		return err
	}
	png := pdfium.EncodePNG(raster, false)
	if len(png) > previewLimit {
		png = pdfium.EncodePNG(raster, true)
	}
	if len(png) > previewLimit {
		return pdfium.ErrLimit
	}
	return writeArtifact(out, png)
}

func blank(document *pdfium.Document, request renderRequest, out *bufio.Writer) error {
	if err := validatePages(request.Pages, document.PageCount(), nil); err != nil {
		return err
	}
	verified := []int{}
	for _, page := range request.Pages {
		empty, err := document.Blank(page, renderScale, maxRenderEdge)
		if err != nil {
			return err
		}
		if empty {
			verified = append(verified, page)
		}
	}
	data, _ := json.Marshal(verified)
	return writeArtifact(out, data)
}

func validatePages(pages []int, count int, seen map[int]bool) error {
	if count < 1 || count > pageLimit || len(pages) == 0 || len(pages) > count {
		return errSelection
	}
	if seen == nil {
		seen = make(map[int]bool, len(pages))
	}
	for _, page := range pages {
		if page < 1 || page > count || seen[page] {
			return errSelection
		}
		seen[page] = true
	}
	return nil
}

func milliseconds(duration time.Duration) float64 { return float64(duration.Microseconds()) / 1000 }

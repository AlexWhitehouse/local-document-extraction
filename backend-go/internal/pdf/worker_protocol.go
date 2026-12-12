package pdf

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"document-extraction.local/backend/internal/pdfwire"
)

// ArtifactPrefix identifies temporary artifacts in a private run directory.
const ArtifactPrefix = "artifact-"

var ErrArtifactLimit = errors.New("PDF artifacts exceed limit")

func (w *worker) writeRequest(source string, metadata any) error {
	meta, err := json.Marshal(metadata)
	if err != nil {
		return err
	}
	var descriptor map[string]any
	if err = json.Unmarshal(meta, &descriptor); err != nil {
		return err
	}
	descriptor["source_path"] = source
	meta, err = json.Marshal(descriptor)
	if err != nil {
		return err
	}
	if len(meta) > pdfwire.Contract.MaxMetadataBytes {
		return errors.New("PDF operation metadata exceeds limit")
	}
	header := make([]byte, pdfwire.Contract.HeaderBytes)
	binary.BigEndian.PutUint32(header, uint32(len(meta)))
	if _, err = w.in.Write(header); err != nil {
		return err
	}
	if _, err = w.in.Write(meta); err != nil {
		return err
	}
	binary.BigEndian.PutUint32(header, 0)
	_, err = w.in.Write(header)
	return err
}

func (p *Pool) readArtifacts(ctx context.Context, in io.Reader, dir string, allowance *Allowance) ([]string, bool, error) {
	var paths []string
	complete := false
	defer func() {
		if !complete {
			for _, path := range paths {
				_ = os.Remove(path)
			}
		}
	}()
	total := int64(0)
	header := make([]byte, pdfwire.Contract.HeaderBytes)
	for {
		if _, err := io.ReadFull(in, header); err != nil {
			return nil, false, err
		}
		size := int64(int32(binary.BigEndian.Uint32(header)))
		if size == int64(pdfwire.Contract.MetricsMarker) && p.renderer {
			if err := p.readRenderMetrics(in, header); err != nil {
				return nil, false, err
			}
			continue
		}
		if size == -int64(pdfwire.Contract.StatusLimit) {
			return nil, false, ErrArtifactLimit
		}
		if size < 0 {
			return nil, false, fmt.Errorf("PDF operation rejected (%d)", size)
		}
		if size == 0 {
			flag := make([]byte, 1)
			if _, err := io.ReadFull(in, flag); err != nil {
				return nil, false, err
			}
			if ctx.Err() != nil {
				return nil, false, ctx.Err()
			}
			complete = true
			return paths, int16(flag[0]) == pdfwire.Contract.KeepAlive, nil
		}
		total += size
		if size > pdfwire.Contract.MaxArtifactBytes || total > pdfwire.Contract.MaxTotalArtifactBytes || len(paths) >= pdfwire.Contract.MaxArtifactFrames || !allowance.take(size) {
			return nil, false, ErrArtifactLimit
		}
		out, err := os.CreateTemp(dir, ArtifactPrefix)
		if err != nil {
			return nil, false, err
		}
		paths = append(paths, out.Name())
		_, err = io.CopyN(out, in, size)
		closeErr := out.Close()
		if err != nil {
			return nil, false, err
		}
		if closeErr != nil {
			return nil, false, closeErr
		}
	}
}

func (p *Pool) readRenderMetrics(in io.Reader, header []byte) error {
	if _, err := io.ReadFull(in, header); err != nil {
		return err
	}
	n := binary.BigEndian.Uint32(header)
	if n > pdfwire.Contract.MaxMetricsBytes {
		return errors.New("invalid PDF metrics")
	}
	data := make([]byte, n)
	if _, err := io.ReadFull(in, data); err != nil {
		return err
	}
	var metrics pdfwire.RenderMetrics
	if err := json.Unmarshal(data, &metrics); err != nil {
		return err
	}
	p.LoadMicros.Add(uint64(metrics.Load * 1000))
	p.RasterMicros.Add(uint64(metrics.Raster * 1000))
	p.EncodeMicros.Add(uint64(metrics.Encode * 1000))
	p.Pages.Add(metrics.Pages)
	for old := p.PeakRSS.Load(); metrics.RSS > old; old = p.PeakRSS.Load() {
		if p.PeakRSS.CompareAndSwap(old, metrics.RSS) {
			break
		}
	}
	return nil
}

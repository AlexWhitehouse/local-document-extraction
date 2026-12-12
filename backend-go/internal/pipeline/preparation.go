package pipeline

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"document-extraction.local/backend/internal/pdf"
	"document-extraction.local/backend/internal/pdfwire"
)

type preparationCache struct {
	receipt    map[string]any
	sharedKeys []string
	published  map[int]string
	response   responseLease
	paths      map[string][]string
	bytes      int64
}

// Cache only the current representation. Before reserving a different one,
// discard the previous stage's artifacts so upgrades cannot deadlock the budget.
func (t *Transport) clearPreparation(dir string, cache *preparationCache) error {
	t.releaseSharedPages(cache)
	if cache.bytes == 0 {
		clear(cache.paths)
		return nil
	}
	files, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, file := range files {
		if strings.HasPrefix(file.Name(), pdf.ArtifactPrefix) {
			if err := os.Remove(filepath.Join(dir, file.Name())); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	t.refundArtifacts(cache, cache.bytes)
	clear(cache.paths)
	return nil
}

// PDF pools already own their CPU/RSS allowance. A document waiting for a pool
// slot releases its local permit; a document that gets one at once keeps it.
// Callers reserve artifact credit first: an operation holding a slot never
// waits for credit, so credit holders always reach a slot and finish.
func runPDF(ctx context.Context, b *Bridge, pool *pdf.Pool, source, dir string, metadata any, continuation bool, allowance *pdf.Allowance) ([]string, error) {
	var release func()
	err := b.Wait(ctx, func() bool {
		var ok bool
		release, ok = pool.TryAdmit()
		return ok
	}, func() error {
		var err error
		release, err = pool.Admit(ctx, continuation)
		return err
	})
	if err != nil {
		return nil, err
	}
	defer release()
	return pool.RunAdmitted(ctx, source, dir, metadata, allowance)
}

func (t *Transport) reserveArtifacts(ctx context.Context, b *Bridge, cache *preparationCache, bytes int64) error {
	err := b.Wait(ctx, func() bool { return t.Artifacts.tryAcquire(bytes) }, func() error { return t.Artifacts.acquire(ctx, bytes) })
	if err != nil {
		return err
	}
	cache.bytes += bytes
	return nil
}

func (t *Transport) refundArtifacts(cache *preparationCache, bytes int64) {
	t.Artifacts.release(bytes)
	cache.bytes -= bytes
}

// Pages beyond one chunk render in parallel processes, so a long document is
// not serialized on one worker. Each chunk reloads the source.
const renderChunkPages = 8

func (t *Transport) prepare(ctx context.Context, task ModelTask, dir string, cache *preparationCache, b *Bridge) (parts []sourcePart, err error) {
	key := task.Source + fmt.Sprint(task.Pages) + strconv.FormatBool(task.Render)
	paths := cache.paths[key]
	mime := task.Mime
	if task.Render {
		mime = "image/png"
	}
	if paths != nil {
		return partsFor(paths, mime)
	}
	if err = t.clearPreparation(dir, cache); err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = t.clearPreparation(dir, cache)
		}
	}()
	keys, err := pageKeys(task)
	if err != nil {
		return nil, err
	}
	// A subset can occupy 32 MiB and rendered pages at most 64 MiB, across all
	// chunks. The whole reservation precedes PDF admission and stays held
	// between chunks and through a compression retry.
	reservation := int64(0)
	if len(task.Pages) > 0 && !task.Render {
		reservation = pdfwire.Contract.MaxArtifactBytes
	}
	if task.Render {
		reservation = pdfwire.Contract.MaxTotalArtifactBytes
	}
	if reservation > 0 {
		if err = t.reserveArtifacts(ctx, b, cache, reservation); err != nil {
			return nil, err
		}
	}
	// Page keys exist only for rendering, so the reservation covers linked pages.
	if t.pages != nil && len(keys) > 0 && t.pages.contains(keys) {
		var reused []string
		var actual int64
		reused, actual, err = t.pages.lookup(keys, dir)
		if err != nil {
			return nil, err
		}
		if reused != nil {
			if actual > reservation {
				return nil, pdf.ErrArtifactLimit
			}
			t.refundArtifacts(cache, reservation-actual)
			cache.paths[key] = reused
			if task.Continuation {
				cache.sharedKeys = keys
			}
			return partsFor(reused, mime)
		}
	}
	generated := []string{}
	source := task.Source
	if len(task.Pages) > 0 && !task.Render {
		selected, err := runPDF(ctx, b, t.PDF, source, dir, map[string]any{"operation": "materialize", "groups": [][]int{task.Pages}}, task.Continuation, pdf.NewAllowance(reservation))
		if err != nil {
			return nil, err
		}
		if len(selected) != 1 {
			return nil, errors.New("PDF subset missing")
		}
		source = selected[0]
		generated = append(generated, selected...)
	}
	paths = []string{source}
	if task.Render {
		rendered, err := t.render(ctx, b, source, dir, task, false, reservation)
		if errors.Is(err, pdf.ErrArtifactLimit) && ctx.Err() == nil {
			// Maximum DEFLATE effort keeps pages within the payload limit when
			// fast compression alone does not, for one chunk or all together.
			rendered, err = t.render(ctx, b, source, dir, task, true, reservation)
		}
		if err != nil {
			return nil, err
		}
		paths = rendered
		generated = append(generated, rendered...)
	}
	var actual int64
	for _, path := range generated {
		info, err := os.Stat(path)
		if err != nil {
			return nil, err
		}
		actual += info.Size()
	}
	if actual > reservation {
		return nil, pdf.ErrArtifactLimit
	}
	t.refundArtifacts(cache, reservation-actual)
	cache.paths[key] = paths
	if t.pages != nil && len(keys) > 0 && !task.Continuation {
		t.pages.put(keys, paths)
		cache.published = make(map[int]string)
		for i, page := range task.Pages {
			cache.published[page] = keys[i]
		}
	}
	return partsFor(paths, mime)
}

// render writes every chunk within one allowance, so chunks that fit alone but
// overflow together fail with ErrArtifactLimit before exceeding the reservation.
func (t *Transport) render(ctx context.Context, b *Bridge, source, dir string, task ModelTask, best bool, reservation int64) ([]string, error) {
	pages := task.Pages
	if len(pages) == 0 && task.PageCount > renderChunkPages {
		pages = make([]int, task.PageCount)
		for i := range pages {
			pages[i] = i + 1
		}
	}
	chunks := [][]int{pages}
	if len(pages) > renderChunkPages {
		chunks = nil
		for start := 0; start < len(pages); start += renderChunkPages {
			chunks = append(chunks, pages[start:min(start+renderChunkPages, len(pages))])
		}
	}
	allowance := pdf.NewAllowance(reservation)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	results := make([][]string, len(chunks))
	errs := make([]error, len(chunks))
	var wg sync.WaitGroup
	for i, chunk := range chunks {
		wg.Add(1)
		go func() {
			defer wg.Done()
			metadata := map[string]any{"operation": "render"}
			if len(chunk) > 0 {
				metadata["pages"] = chunk
			}
			if best {
				metadata["compression"] = "best"
			}
			results[i], errs[i] = runPDF(ctx, b, t.Renderer, source, dir, metadata, task.Continuation, allowance)
			if errs[i] != nil {
				cancel()
			}
		}()
	}
	wg.Wait()
	var paths []string
	for _, result := range results {
		paths = append(paths, result...)
	}
	if err := errors.Join(errs...); err != nil {
		for _, path := range paths {
			_ = os.Remove(path)
		}
		// One chunk's limit cancels its siblings; report the cause, not the cancellation.
		for _, chunkErr := range errs {
			if errors.Is(chunkErr, pdf.ErrArtifactLimit) {
				return nil, pdf.ErrArtifactLimit
			}
		}
		for _, chunkErr := range errs {
			if chunkErr != nil && !errors.Is(chunkErr, context.Canceled) {
				return nil, chunkErr
			}
		}
		return nil, err
	}
	if len(paths) == 0 {
		return nil, errors.New("PDF rendered no pages")
	}
	return paths, nil
}

func (t *Transport) releaseSharedPages(cache *preparationCache) {
	if t.pages == nil {
		return
	}
	t.pages.remove(cache.sharedKeys)
	cache.sharedKeys = nil
	keys := make([]string, 0, len(cache.published))
	for _, key := range cache.published {
		keys = append(keys, key)
	}
	t.pages.remove(keys)
	cache.published = nil
}

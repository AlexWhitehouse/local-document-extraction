// Command document-extraction-pdf is the application's only PDF engine: an
// isolated PDFium process that inspects uploads, renders pages and previews,
// verifies blank pages and copies page subsets into new PDFs. The Go processor
// and the Bun API both run it. A crash, deadline or memory breach loses one
// process.
package main

import (
	"bufio"
	"os"
	"path/filepath"
	"runtime"

	"document-extraction.local/backend/internal/pdfium"
)

func main() {
	if len(os.Args) != 2 || os.Args[1] != "serve" {
		os.Stderr.WriteString("usage: document-extraction-pdf serve\n")
		os.Exit(2)
	}
	library, err := pdfium.Open(libraryPath())
	if err != nil {
		os.Stderr.WriteString(err.Error() + "\n")
		os.Exit(1)
	}
	// Upload inspectors and renderers can use different RSS ceilings.
	memory := &memoryMonitor{
		recycleRSS: megabytes("GO_PDF_WORKER_RECYCLE_RSS_MIB", 384),
		hardRSS:    megabytes("GO_PDF_WORKER_HARD_RSS_MIB", 1024),
	}
	go memory.watch()
	in := bufio.NewReader(os.Stdin)
	out := bufio.NewWriterSize(os.Stdout, 256<<10)
	serve(library, memory, in, out)
}

func libraryPath() string {
	if path := os.Getenv("PDFIUM_LIBRARY"); path != "" {
		return path
	}
	name := "libpdfium.so"
	if runtime.GOOS == "darwin" {
		name = "libpdfium.dylib"
	}
	executable, err := os.Executable()
	if err != nil {
		return name
	}
	return filepath.Join(filepath.Dir(executable), name)
}

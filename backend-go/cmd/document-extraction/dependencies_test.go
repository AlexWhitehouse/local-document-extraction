package main

import (
	"os/exec"
	"slices"
	"strings"
	"testing"
)

func TestProcessorKeepsPDFiumInWorkerProcess(t *testing.T) {
	output, err := exec.CommandContext(t.Context(), "go", "list", "-deps", ".").CombinedOutput()
	if err != nil {
		t.Fatalf("list processor dependencies: %v\n%s", err, output)
	}
	if slices.Contains(strings.Fields(string(output)), "document-extraction.local/backend/internal/pdfium") {
		t.Fatal("the processor imports PDFium, which must run inside the isolated PDF worker")
	}
}

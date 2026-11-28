package main

import (
	"os"
	"strconv"
	"sync/atomic"
	"time"

	"document-extraction.local/backend/internal/pdfwire"
)

type memoryMonitor struct {
	peak       atomic.Uint64
	recycleRSS uint64
	hardRSS    uint64
}

func megabytes(name string, fallback uint64) uint64 {
	if value, err := strconv.ParseUint(os.Getenv(name), 10, 32); err == nil && value > 0 {
		return value << 20
	}
	return fallback << 20
}

// A hostile document can exhaust memory inside one operation; recycling after
// the operation is too late for that case.
func (m *memoryMonitor) watch() {
	for range time.Tick(25 * time.Millisecond) {
		if m.peakRSS() > m.hardRSS {
			os.Exit(pdfwire.Contract.MemoryCeilingExit)
		}
	}
}

// peakRSS is the largest resident size sampled since this process started.
func (m *memoryMonitor) peakRSS() uint64 {
	current := currentRSS()
	for previous := m.peak.Load(); current > previous; previous = m.peak.Load() {
		if m.peak.CompareAndSwap(previous, current) {
			return current
		}
	}
	return m.peak.Load()
}

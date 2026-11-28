// Package pdfwire defines the binary contract between the PDF worker and its hosts.
package pdfwire

const (
	HeaderBytes           = 4
	MaxSourceBytes        = 32 << 20
	MaxMetadataBytes      = 128 << 10
	MaxArtifactBytes      = 32 << 20
	MaxTotalArtifactBytes = 64 << 20
	MaxArtifactFrames     = 10_000
	MaxMetricsBytes       = 4096

	// Status codes are negated in response headers.
	StatusInvalid   = 21
	StatusLimit     = 22
	StatusSelection = 24
	MetricsMarker   = -30

	// A zero response header is followed by one of these bytes.
	KeepAlive = 0
	Retire    = 1

	MemoryCeilingExit = 3
)

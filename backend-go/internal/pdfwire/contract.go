// Package pdfwire defines the binary contract between the PDF worker and its hosts.
package pdfwire

import (
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"math"
)

//go:embed contract.json
var contractJSON []byte

// Contract holds the frame limits and control codes shared with the Bun host.
var Contract = loadContract()

type wireContract struct {
	HeaderBytes           int    `json:"headerBytes"`
	MaxSourceBytes        int64  `json:"sourceBytes"`
	MaxMetadataBytes      int    `json:"metadataBytes"`
	MaxArtifactBytes      int64  `json:"artifactBytes"`
	MaxTotalArtifactBytes int64  `json:"totalArtifactBytes"`
	MaxArtifactFrames     int    `json:"artifactFrames"`
	MaxMetricsBytes       uint32 `json:"metricsBytes"`

	// Status codes are negated in response headers.
	StatusInvalid   int32 `json:"invalidStatus"`
	StatusLimit     int32 `json:"limitStatus"`
	StatusSelection int32 `json:"selectionStatus"`
	MetricsMarker   int32 `json:"metricsMarker"`

	// A zero response header is followed by one of these bytes.
	KeepAlive int16 `json:"keepAlive"`
	Retire    int16 `json:"retire"`

	MemoryCeilingExit int `json:"memoryCeilingExit"`
}

// RenderMetrics reports elapsed milliseconds, pages and peak resident bytes.
type RenderMetrics struct {
	Load   float64 `json:"Load"`
	Raster float64 `json:"Raster"`
	Encode float64 `json:"Encode"`
	Pages  uint64  `json:"Pages"`
	RSS    uint64  `json:"RSS"`
}

func loadContract() wireContract {
	// A missing or null retirement flag must be distinguishable from zero.
	wire := wireContract{KeepAlive: -1, Retire: -1}
	if err := json.Unmarshal(contractJSON, &wire); err != nil {
		panic("invalid PDF wire contract.json: " + err.Error())
	}
	if wire.HeaderBytes != binary.Size(int32(0)) {
		panic("invalid PDF wire contract.json: header must encode a 32-bit integer")
	}
	if wire.MaxSourceBytes <= 0 || wire.MaxSourceBytes > math.MaxUint32 ||
		wire.MaxMetadataBytes <= 0 || wire.MaxMetadataBytes > math.MaxUint32 ||
		wire.MaxArtifactBytes <= 0 || wire.MaxArtifactBytes > math.MaxInt32 ||
		wire.MaxTotalArtifactBytes < wire.MaxArtifactBytes || wire.MaxTotalArtifactBytes > math.MaxInt32 ||
		wire.MaxArtifactFrames <= 0 || wire.MaxMetricsBytes == 0 {
		panic("invalid PDF wire contract.json: invalid frame limits")
	}
	if wire.StatusInvalid <= 0 || wire.StatusLimit <= 0 || wire.StatusSelection <= 0 || wire.MetricsMarker >= 0 {
		panic("invalid PDF wire contract.json: invalid status codes or metrics marker")
	}
	markers := [...]int32{-wire.StatusInvalid, -wire.StatusLimit, -wire.StatusSelection, wire.MetricsMarker}
	for i, marker := range markers {
		for _, previous := range markers[:i] {
			if marker == previous {
				panic("invalid PDF wire contract.json: duplicate status or metrics marker")
			}
		}
	}
	if wire.KeepAlive < 0 || wire.KeepAlive > math.MaxUint8 || wire.Retire < 0 || wire.Retire > math.MaxUint8 || wire.KeepAlive == wire.Retire {
		panic("invalid PDF wire contract.json: expected two distinct retirement bytes")
	}
	if wire.MemoryCeilingExit <= 0 || wire.MemoryCeilingExit > math.MaxUint8 {
		panic("invalid PDF wire contract.json: invalid memory ceiling exit code")
	}
	return wire
}

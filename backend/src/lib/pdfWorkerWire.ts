/** Binary contract shared with the Go PDF worker and checked by both test suites. */
export const PDF_WORKER_WIRE = Object.freeze({
  headerBytes: 4,
  sourceBytes: 32 * 1024 * 1024,
  metadataBytes: 128 * 1024,
  artifactBytes: 32 * 1024 * 1024,
  totalArtifactBytes: 64 * 1024 * 1024,
  artifactFrames: 10_000,
  metricsBytes: 4096,
  invalidStatus: 21,
  limitStatus: 22,
  selectionStatus: 24,
  metricsMarker: -30,
  keepAlive: 0,
  retire: 1,
  memoryCeilingExit: 3,
});

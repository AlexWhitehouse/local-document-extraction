# Supported release platforms

Status: accepted. Updates the release targets in [ADR-0022](0022-go-as-the-standard-document-processor.md).

Current release CI qualifies macOS arm64 and glibc Linux x64 and arm64. Intel
macOS lacks current release CI qualification, and managed PostgreSQL and RustFS
([#112](https://github.com/AlexWhitehouse/local-document-extraction/issues/112),
[#113](https://github.com/AlexWhitehouse/local-document-extraction/issues/113))
would require building RustFS from source on slow Intel runners.

## Decision

Official support is limited to macOS arm64 and glibc Linux x64 and arm64. Release
packaging targets those three platforms. The installer rejects Intel macOS before
downloading release assets.

export const DEFAULT_MAX_SOURCE_FILE_BYTES = 10 * 1024 * 1024;

const fileExtensions = new Map([
  ["application/pdf", "pdf"],
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
]);

export const SOURCE_FILE_MIME_TYPES = Object.freeze([...fileExtensions.keys()]);

export function sourceFileExtension(mimeType: string): string | undefined {
  return fileExtensions.get(mimeType);
}

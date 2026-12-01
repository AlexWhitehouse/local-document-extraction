export class HttpError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function toHttpError(cause: unknown): HttpError {
  if (cause instanceof HttpError) {
    return cause;
  }

  return new HttpError(500, "internal_error", "Unexpected server error");
}

export function bearerApiKey(request: Request): string | null {
  const value = request.headers.get("authorization")?.trim() || "";

  if (!value.toLowerCase().startsWith("bearer ")) return null;

  return value.slice(7).trim() || null;
}

/** The product API error envelope. `details` adds documented fields after code and message. */
export function errorResponse(
  status: number,
  code: string,
  message: string,
  headers?: HeadersInit,
  details?: Record<string, string | number | null>,
): Response {
  return Response.json({ error: { code, message, ...details } }, { status, headers });
}

export function httpErrorResponse(error: HttpError, headers?: HeadersInit): Response {
  return errorResponse(error.status, error.code, error.message, headers);
}

export const routeNotFound = () => errorResponse(404, "not_found", "Route not found");

export function ifNoneMatchIncludes(value: string | null, currentEntityTag: string): boolean {
  if (!value) return false;
  const candidates = value.match(/(?:W\/)?"[^"\r\n]*"|\*/g) ?? [];
  const normalizedCurrent = currentEntityTag.replace(/^W\//, "");

  return candidates.some((candidate) => candidate === "*" || candidate.replace(/^W\//, "") === normalizedCurrent);
}

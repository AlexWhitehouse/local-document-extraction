# Errors

All API errors return the same JSON shape:

```json
{
  "error": {
    "code": "invalid_json",
    "message": "Request body must be valid JSON"
  }
}
```

Branch on the HTTP status and `error.code` in code — `error.message` is for humans and may change over time.

| Status | Usual cause |
| --- | --- |
| `400` | Invalid request body, multipart fields, filters, or unsupported file. |
| `401` | Missing Workspace API key. |
| `403` | Invalid key, wrong Workspace, or insufficient permission (e.g. searching by cost with an API key). |
| `404` | Route or resource not found (or source not retained). |
| `409` | State conflict — for example, no model configured for the Workspace, or tag name conflict. |
| `413` | Request body or export exceeds size limits. |
| `415` | Wrong `Content-Type` (file uploads must be `multipart/form-data`). |
| `503` | Server is busy, starting up, or draining. Back off and retry using `Retry-After`. |

Note: reading a failed extraction job still returns HTTP `200` — check `status: "failed"` along with `error_code` and `error_message` on the job itself.

Full list of codes: [Errors and limits](overview.md#errors-and-limits).

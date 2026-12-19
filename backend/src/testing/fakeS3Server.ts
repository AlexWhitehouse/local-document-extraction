import { SaxesParser } from "saxes";

/** A minimal in-memory S3 endpoint for tests, with outage, multipart, request and byte tracking. */
export function startFakeS3Server() {
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  const state = { down: false, multipartRequests: 0, puts: 0, gets: 0, heads: 0, deleteRequests: 0, bytesWritten: 0, bytesRead: 0 };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);

      if (url.searchParams.has("uploads") || url.searchParams.has("uploadId")) state.multipartRequests += 1;

      if (state.down) return new Response("<Error><Code>ServiceUnavailable</Code></Error>", { status: 503 });
      // Path-style: /<bucket>/<key>
      const key = decodeURIComponent(url.pathname.split("/").slice(2).join("/"));

      const missing = () =>
        request.method === "HEAD"
          ? new Response(null, { status: 404 })
          : new Response("<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>", {
              status: 404,
              headers: { "content-type": "application/xml" },
            });

      if (request.method === "GET" && url.searchParams.get("list-type") === "2") {
        return listObjects(objects, url.searchParams);
      }

      switch (request.method) {
        case "PUT": {
          state.puts += 1;
          const body = new Uint8Array(await request.arrayBuffer());
          state.bytesWritten += body.byteLength;
          objects.set(key, {
            bytes: body,
            type: request.headers.get("content-type") || "application/octet-stream",
          });

          return new Response(null, { headers: { etag: `"${state.puts}"` } });
        }

        case "HEAD":
        case "GET": {
          const object = objects.get(key);

          if (!object) return missing();

          if (request.method === "GET") {
            state.gets += 1;
            state.bytesRead += object.bytes.byteLength;
          } else state.heads += 1;

          const headers = {
            "content-type": object.type,
            "content-length": String(object.bytes.byteLength),
            etag: '"1"',
            "last-modified": new Date().toUTCString(),
          };

          return new Response(request.method === "HEAD" ? null : new Blob([new Uint8Array(object.bytes)]), { headers });
        }

        case "DELETE":
          state.deleteRequests += 1;
          objects.delete(key);

          return new Response(null, { status: 204 });
        case "POST": {
          if (!url.searchParams.has("delete")) return new Response(null, { status: 405 });
          state.deleteRequests += 1;
          const deleted: string[] = [];
          const parser = new SaxesParser();
          let currentKey: string | undefined;
          parser.on("opentag", ({ name }) => {
            if (name === "Key") currentKey = "";
          });
          parser.on("text", (value) => {
            if (currentKey !== undefined) currentKey += value;
          });
          parser.on("closetag", ({ name }) => {
            if (name !== "Key" || currentKey === undefined) return;
            objects.delete(currentKey);
            deleted.push(`<Deleted><Key>${escapeXml(currentKey)}</Key></Deleted>`);
            currentKey = undefined;
          });
          parser.write(await request.text()).close();

          return new Response(`<DeleteResult>${deleted.join("")}</DeleteResult>`, { headers: { "content-type": "application/xml" } });
        }

        default:
          return new Response(null, { status: 405 });
      }
    },
  });

  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    objects,
    state,
    stop: () => server.stop(true),
  };
}

function listObjects(objects: ReadonlyMap<string, { bytes: Uint8Array }>, query: URLSearchParams): Response {
  const prefix = query.get("prefix") ?? "";
  const delimiter = query.get("delimiter");
  const encoded = query.get("encoding-type") === "url";
  const encodeKey = encoded ? encodeURIComponent : escapeXml;
  const prefixes = new Set<string>();
  const contents: string[] = [];

  for (const [key, { bytes }] of objects) {
    if (!key.startsWith(prefix)) continue;
    const separator = delimiter ? key.indexOf(delimiter, prefix.length) : -1;

    if (delimiter && separator >= 0) {
      prefixes.add(key.slice(0, separator + delimiter.length));
      continue;
    }

    contents.push(`<Contents><Key>${encodeKey(key)}</Key><Size>${bytes.byteLength}</Size></Contents>`);
  }

  for (const commonPrefix of prefixes) {
    contents.push(`<CommonPrefixes><Prefix>${encodeKey(commonPrefix)}</Prefix></CommonPrefixes>`);
  }

  return new Response(`<ListBucketResult>${encoded ? "<EncodingType>url</EncodingType>" : ""}${contents.join("")}</ListBucketResult>`, {
    headers: { "content-type": "application/xml" },
  });
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// Byte ranges for the site's media (fix-video-range). Cloudflare Pages
// answers a `Range` request for a static file with the whole file and a 200,
// and Safari won't play a video served that way. The Pages Function in
// functions/media/ calls this to answer with a 206 and just the bytes asked for.

/** One satisfiable byte range, inclusive, or null if the header can't be met. */
export function parseRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null || size === 0) {
    return null;
  }
  const [, from, to] = match;
  if (from === "" && to === "") {
    return null;
  }
  if (from === "") {
    // A suffix range: the last N bytes.
    const length = Math.min(Number(to), size);
    return length === 0 ? null : { start: size - length, end: size - 1 };
  }
  const start = Number(from);
  const end = to === "" ? size - 1 : Math.min(Number(to), size - 1);
  return start > end || start >= size ? null : { start, end };
}

/** Headers every media response keeps, whatever the asset response carried. */
const MEDIA_HEADERS: Record<string, string> = {
  "Accept-Ranges": "bytes",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/**
 * Answers `request` from `asset`, the whole file as the host serves it: a 206
 * with the asked-for bytes, a 416 for a range past the end, or the file itself.
 */
export async function withRange(request: Request, asset: Response): Promise<Response> {
  const headers = new Headers(asset.headers);
  for (const [name, value] of Object.entries(MEDIA_HEADERS)) {
    headers.set(name, value);
  }
  const header = request.headers.get("Range");
  if (asset.status !== 200 || header === null) {
    return new Response(asset.body, { status: asset.status, headers });
  }
  // ponytail: reads the whole file to slice it; fine for one 14 MB video, stream it if media grows.
  const bytes = await asset.arrayBuffer();
  const range = parseRange(header, bytes.byteLength);
  if (range === null) {
    headers.set("Content-Range", `bytes */${bytes.byteLength}`);
    headers.delete("Content-Length");
    return new Response(null, { status: 416, headers });
  }
  headers.set("Content-Range", `bytes ${range.start}-${range.end}/${bytes.byteLength}`);
  headers.set("Content-Length", String(range.end - range.start + 1));
  return new Response(bytes.slice(range.start, range.end + 1), { status: 206, headers });
}

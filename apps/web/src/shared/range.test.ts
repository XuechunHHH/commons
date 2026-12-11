import { describe, expect, it } from "vitest";
import { parseRange, withRange } from "./range";

const FILE = new Uint8Array(Array.from({ length: 100 }, (_, i) => i));

function asset(): Response {
  return new Response(FILE, { status: 200, headers: { "Content-Type": "video/mp4" } });
}

function get(range?: string): Request {
  return new Request(
    "https://example.test/media/x.mp4",
    range ? { headers: { Range: range } } : {},
  );
}

describe("byte ranges for media", () => {
  it("parses open, closed, and suffix ranges, and refuses ones it can't meet", () => {
    expect(parseRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=10-19", 100)).toEqual({ start: 10, end: 19 });
    expect(parseRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBeNull();
    expect(parseRange("bytes=20-10", 100)).toBeNull();
    expect(parseRange("bytes=-", 100)).toBeNull();
    expect(parseRange("bytes=0-1,5-6", 100)).toBeNull();
    expect(parseRange("items=0-1", 100)).toBeNull();
  });

  it("answers a range with a 206 and just those bytes", async () => {
    const response = await withRange(get("bytes=10-19"), asset());
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 10-19/100");
    expect(response.headers.get("Content-Length")).toBe("10");
    expect(response.headers.get("Content-Type")).toBe("video/mp4");
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([...FILE.slice(10, 20)]);
  });

  it("answers a range past the end with a 416", async () => {
    const response = await withRange(get("bytes=200-"), asset());
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */100");
  });

  it("sends the whole file without a range, and passes other statuses through", async () => {
    const whole = await withRange(get(), asset());
    expect(whole.status).toBe(200);
    expect(whole.headers.get("Accept-Ranges")).toBe("bytes");
    expect(whole.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect((await whole.arrayBuffer()).byteLength).toBe(100);
    const missing = await withRange(get("bytes=0-1"), new Response("no", { status: 404 }));
    expect(missing.status).toBe(404);
  });
});

// The site's media, with byte ranges (fix-video-range): see src/shared/range.ts.
import { withRange } from "../../src/shared/range";

/** The part of the Pages Function context this uses. */
interface Context {
  request: Request;
  env: { ASSETS: { fetch(request: Request): Promise<Response> } };
}

export async function onRequestGet({ request, env }: Context): Promise<Response> {
  // Ask the host for the whole file, then cut the range here.
  const whole = new Request(request.url, { method: "GET" });
  return withRange(request, await env.ASSETS.fetch(whole));
}

// Sharing a template as a link. The template travels in the link's fragment,
// which browsers never send to a server, so whoever hosts the page never
// sees it.

import {
  MAX_TEMPLATE_LENGTH,
  parseTemplateJson,
  type Template,
  TemplateError,
} from "./template.js";

/** The fragment parameter that holds a shared template. */
export const TEMPLATE_LINK_PARAM = "template";

/**
 * A link to `base` (such as the web app's address) that carries `template`
 * in its fragment, as base64url of its JSON.
 */
export function templateLink(template: Template, base: string): string {
  const url = new URL(base);
  url.hash = `${TEMPLATE_LINK_PARAM}=${toBase64Url(new TextEncoder().encode(JSON.stringify(template)))}`;
  return url.toString();
}

/**
 * Reads the template a link carries.
 *
 * @throws TemplateError if the link holds no template, or an invalid one
 */
export function templateFromLink(link: string): Template {
  let hash: string;
  try {
    hash = new URL(link).hash;
  } catch {
    throw new TemplateError([{ path: "", message: "the link is not a valid URL" }]);
  }
  const encoded = new URLSearchParams(hash.slice(1)).get(TEMPLATE_LINK_PARAM);
  // One UTF-16 code unit is at most 3 bytes of UTF-8, and base64 takes 4
  // characters for every 3 bytes, so a template that fits is at most this long.
  if (encoded === null || encoded.length > 4 * MAX_TEMPLATE_LENGTH) {
    throw new TemplateError([{ path: "", message: "the link holds no template" }]);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(encoded));
  } catch {
    throw new TemplateError([{ path: "", message: "the link's template is not valid UTF-8" }]);
  }
  return parseTemplateJson(text);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

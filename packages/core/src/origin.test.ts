// Every way a value could read as one host and parse as another is refused;
// plain origins, as typed, are taken.

import { describe, expect, it } from "vitest";
import { newProject } from "./crypto/crypto.test-support.js";
import { createInvite } from "./crypto/invite.js";
import { relayOrigin, siteOrigin } from "./origin.js";

describe("a site's origin, read strictly", () => {
  it("takes plain origins, ports, loopback, and IPv6 literals", () => {
    for (const [value, origin] of [
      ["https://commons.example", "https://commons.example"],
      ["https://commons.example/", "https://commons.example"],
      ["HTTPS://Commons.Example", "https://commons.example"],
      ["https://commons.example:8443", "https://commons.example:8443"],
      ["http://localhost:5173", "http://localhost:5173"],
      ["http://127.0.0.1:4180/", "http://127.0.0.1:4180"],
      ["http://[::1]:5173", "http://[::1]:5173"],
      ["https://[2001:db8::1]", "https://[2001:db8::1]"],
      ["https://xn--bcher-kva.example", "https://xn--bcher-kva.example"],
    ] as const) {
      expect(siteOrigin(value), value).toBe(origin);
    }
  });

  it("refuses anything the URL parser would decode or change", () => {
    for (const value of [
      // An escaped dot makes the host a subdomain of evil.example.
      "https://commons.example%2eevil.example",
      // U+3002, the ideographic full stop, is read as a dot.
      "https://commons.example。evil.example",
      // IDN homograph: a Cyrillic а.
      "https://аpple.com",
      "https://bücher.example",
      // Backslashes and missing slashes.
      "https:\\\\evil.example",
      "https:evil.example",
      "https:/evil.example",
      // Whitespace the parser strips.
      "https://commons.exa\nmple",
      "https://commons.exa\tmple",
      "https://commons.example­",
      // Paths that collapse to "/".
      "https://commons.example/.",
      "https://commons.example/a/..",
      "https://commons.example/%2e",
      "https://commons.example/%2e%2e",
      // A user name, a password, a query, a fragment.
      "https://commons.example@evil.example",
      "https://user:pw@commons.example",
      "https://commons.example?x=1",
      "https://commons.example#x",
      // Port forms the parser rewrites.
      "https://commons.example:443",
      "https://commons.example:0443",
      "https://commons.example:",
      // Percent-escapes anywhere in the host.
      "https://%65vil.example",
      // IPv4 shorthand and IPv6 forms the parser rewrites.
      "http://127.1",
      "http://2130706433",
      "http://0x7f.0.0.1",
      "http://[0:0:0:0:0:0:0:1]",
      // A host that is no host.
      "https://*",
      "https://a_b.example",
      // Plain http elsewhere, other schemes, and null.
      "http://commons.example",
      "ftp://commons.example",
      "null",
      "",
    ]) {
      expect(siteOrigin(value), JSON.stringify(value)).toBeNull();
    }
  });

  it("is the rule invite links use, so a secret never goes to a rewritten host", async () => {
    const p = await newProject();
    const input = {
      project: p.project,
      epoch: 0,
      projectKey: p.keys.get(0) as Uint8Array,
      members: [],
      now: Date.now(),
    };
    await expect(
      createInvite({ ...input, site: "https://commons.example%2eevil.example" }),
    ).rejects.toThrow("site must be");
    const made = await createInvite({ ...input, site: "https://commons.example/" });
    expect(made.link.startsWith("https://commons.example/")).toBe(true);
  });
});

describe("a relay's origin, read strictly", () => {
  it("takes wss:// anywhere and ws:// on this machine, exactly as typed", () => {
    expect(relayOrigin("wss://relay.example")).toBe("wss://relay.example");
    expect(relayOrigin("ws://127.0.0.1:8791/")).toBe("ws://127.0.0.1:8791");
    for (const value of [
      "ws://relay.example",
      "wss://relay.example%2eevil.example",
      "wss://user@relay.example",
      "wss://relay.example/path",
      "wss://relay.example:443",
      "ws://127.0.0.1:8791#",
    ]) {
      expect(relayOrigin(value), value).toBeNull();
    }
  });
});

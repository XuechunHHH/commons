// A small secret scanner for text an agent asks Commons to store. HLD section
// 9 says secrets are blocked before they are written. This is a first pass on
// known key shapes only. It lives in core so the daemon's MCP tools and the
// web app's built-in assistant refuse the same secrets, and so imported
// source items (LLD-10) are scrubbed of the same shapes.

const SECRET_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: "a private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "an AWS access key id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "a GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: "an Anthropic API key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "an OpenAI API key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { name: "a Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: "an npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { name: "a GitHub token", pattern: /\bgithub_pat_[A-Za-z0-9_]{22,}/ },
  {
    name: "an AWS secret access key",
    pattern: /aws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}/i,
  },
  { name: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "a Notion token", pattern: /\b(?:ntn|secret)_[A-Za-z0-9]{40,}\b/ },
  { name: "a Stripe secret key", pattern: /\b[sr]k_live_[0-9A-Za-z]{16,}/ },
  { name: "a password in a URL", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i },
  {
    name: "a JSON Web Token",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  },
];

/** The kind of secret found in `text`, or undefined. Never returns the secret itself. */
export function findSecret(text: string): string | undefined {
  return SECRET_PATTERNS.find(({ pattern }) => pattern.test(text))?.name;
}

/** What `scrubSecrets` puts where a secret was. */
export const SECRET_PLACEHOLDER = "[removed: looks like a secret]";

// A private key's whole block, through its END line or the end of the text.
// `findSecret` needs only the BEGIN line to refuse; a scrub must remove the key.
const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

// The same patterns, each matching every occurrence, the private key's block first.
const GLOBAL_SECRET_PATTERNS = [
  PRIVATE_KEY_BLOCK,
  ...SECRET_PATTERNS.map(({ pattern }) => new RegExp(pattern.source, `${pattern.flags}g`)),
];

/**
 * `text` with every match of the patterns `findSecret` knows replaced by
 * SECRET_PLACEHOLDER, and how many it replaced. For text Commons copies in
 * from elsewhere, which it cannot refuse the way it refuses an agent's.
 */
export function scrubSecrets(text: string): { text: string; removed: number } {
  let removed = 0;
  let scrubbed = text;
  for (const pattern of GLOBAL_SECRET_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, () => {
      removed += 1;
      return SECRET_PLACEHOLDER;
    });
  }
  return { text: scrubbed, removed };
}

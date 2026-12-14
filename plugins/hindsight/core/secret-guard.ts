import type { SecretGuardMode } from "../shared/types.js";

/**
 * Deterministic local secret scanner run before turns are queued into SQLite or
 * sent to Hindsight servers. Zero network or LLM calls, sub-millisecond runtime.
 *
 * Modes:
 * - `redact`: replaces high-confidence matches with `[REDACTED:<kind>]`
 * - `block`: flags `blocked: true` when any secret matches so the turn is not sent
 * - `off`: bypasses scanning completely
 */

export interface SecretGuardResult {
  text: string;
  blocked: boolean;
  redactionCount: number;
  kinds: string[];
}

interface SecretRule {
  kind: string;
  pattern: RegExp;
  /** Optional custom replacer (defaults to full-match replacement). */
  replace?: (match: string, ...groups: string[]) => string;
}

const PLACEHOLDER_VALUE_RE =
  /^(?:your[_-]?|my[_-]?|example|placeholder|changeme|dummy|test|fake|sample|redacted|none|null|undefined|<[^>]+>|\[REDACTED[^\]]*\]|x{4,}|\*{4,}|\.{3,})/i;

function isObviousPlaceholder(value: string): boolean {
  const trimmed = value.trim().replace(/^["'`]|["'`]$/g, "");
  if (!trimmed || trimmed.length < 6) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  if (/^(.)\1{5,}$/.test(trimmed)) return true;
  return false;
}

const SECRET_RULES: readonly SecretRule[] = [
  // PEM private key blocks (RSA, EC, OPENSSH, PGP, generic)
  {
    kind: "private_key",
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]{16,}?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  },
  // Anthropic API keys
  {
    kind: "anthropic_key",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  },
  // OpenAI / OpenAI-compatible project & secret keys
  {
    kind: "openai_key",
    pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}\b/g,
  },
  // Hindsight API keys
  {
    kind: "hindsight_key",
    pattern: /\bhsk_[A-Za-z0-9_-]{16,}\b/g,
  },
  // GitHub classic & fine-grained PATs
  {
    kind: "github_token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  // GitLab PATs
  {
    kind: "gitlab_token",
    pattern: /\bglpat-[A-Za-z0-9_-]{18,}\b/g,
  },
  // Slack tokens
  {
    kind: "slack_token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  },
  // AWS access key IDs
  {
    kind: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  // Google API keys
  {
    kind: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  },
  // Stripe live secret / restricted keys
  {
    kind: "stripe_key",
    pattern: /\b(?:sk|rk)_live_[0-9a-zA-Z]{20,}\b/g,
  },
  // Hugging Face & npm tokens
  {
    kind: "hf_token",
    pattern: /\bhf_[A-Za-z0-9]{24,}\b/g,
  },
  {
    kind: "npm_token",
    pattern: /\bnpm_[A-Za-z0-9]{24,}\b/g,
  },
  // Groq / xAI keys
  {
    kind: "api_key",
    pattern: /\b(?:gsk|xai)-[A-Za-z0-9_-]{24,}\b/g,
  },
  // HTTP Authorization / Bearer tokens (JWTs or >=24-char opaque tokens)
  {
    kind: "bearer_token",
    pattern:
      /\b(Bearer\s+)(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}|[A-Za-z0-9._~+/-]{24,}=*)/g,
    replace: (full, prefix: string, token: string) =>
      isObviousPlaceholder(token) ? full : `${prefix}[REDACTED:bearer_token]`,
  },
  // Database / service connection URLs with embedded password (`scheme://user:pass@host`)
  {
    kind: "url_credentials",
    pattern:
      /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/[^/\s:@]{1,64}:)([^/\s@]{4,128})(@[^\s"'`<>]+)/gi,
    replace: (full, prefix: string, secret: string, suffix: string) =>
      isObviousPlaceholder(secret) ? full : `${prefix}[REDACTED:url_credentials]${suffix}`,
  },
  // Env-style assignments (`*_API_KEY=...`, `*_TOKEN=...`, `*_SECRET=...`, `PASSWORD=...`)
  {
    kind: "env_secret",
    pattern:
      /\b([A-Z][A-Z0-9_]{1,48}(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|SIGNING_SECRET|PASSWORD|PASSWD|TOKEN|SECRET))(\s*[:=]\s*)(["'`]?)([^\s"'`,;)}\]]{10,256})\3/g,
    replace: (full, key: string, sep: string, quote: string, val: string) =>
      isObviousPlaceholder(val) ? full : `${key}${sep}${quote}[REDACTED:env_secret]${quote}`,
  },
];

/**
 * Scan and optionally redact or block high-confidence secrets in extracted turn text.
 */
export function applySecretGuard(
  input: string,
  mode: SecretGuardMode,
): SecretGuardResult {
  if (mode === "off" || !input) {
    return { text: input, blocked: false, redactionCount: 0, kinds: [] };
  }

  let working = input;
  let redactionCount = 0;
  const kindSet = new Set<string>();

  for (const rule of SECRET_RULES) {
    // Reset stateful global RegExp before each pass.
    rule.pattern.lastIndex = 0;
    working = working.replace(rule.pattern, (...args) => {
      const fullMatch = args[0] as string;
      const groups = args.slice(1, -2) as string[];
      if (fullMatch.includes("[REDACTED:")) {
        return fullMatch;
      }
      const replacement = rule.replace
        ? rule.replace(fullMatch, ...groups)
        : `[REDACTED:${rule.kind}]`;
      if (replacement === fullMatch) {
        return fullMatch;
      }
      redactionCount += 1;
      kindSet.add(rule.kind);
      return replacement;
    });
  }

  const kinds = Array.from(kindSet);
  if (mode === "block" && redactionCount > 0) {
    return {
      text: working,
      blocked: true,
      redactionCount,
      kinds,
    };
  }

  return {
    text: working,
    blocked: false,
    redactionCount,
    kinds,
  };
}

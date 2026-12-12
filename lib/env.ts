// Environment configuration. Everything secret lives in env vars only.

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function imapConfig() {
  const host = process.env.IMAP_HOST ?? "imap.naver.com";
  // Plain-text IMAP is only allowed against a local test server.
  const local = host === "localhost" || host === "127.0.0.1";
  return {
    host,
    port: Number(process.env.IMAP_PORT ?? 993),
    secure: local ? process.env.IMAP_SECURE !== "false" : true,
    user: required("NAVER_ID"),
    pass: required("NAVER_APP_PASSWORD"),
  };
}

export function ownerPassword(): string {
  const value = required("OWNER_PASSWORD");
  if (value.length < 16) {
    throw new Error("OWNER_PASSWORD must be at least 16 characters (it guards the OAuth login page).");
  }
  return value;
}

export function signingKey(): Uint8Array {
  const value = required("JWT_SECRET");
  if (value.length < 32) throw new Error("JWT_SECRET must be at least 32 characters.");
  return new TextEncoder().encode(value);
}

/**
 * Redirect URIs a client may use. Each entry is a prefix match.
 * Defaults to Claude's hosted callbacks plus loopback (Claude Code, MCP Inspector).
 */
export function allowedRedirectPrefixes(): string[] {
  const raw = process.env.ALLOWED_REDIRECT_PREFIXES;
  if (raw) return raw.split(",").map((s) => s.trim()).filter(Boolean);
  return [
    "https://claude.ai/api/mcp/auth_callback",
    "https://claude.com/api/mcp/auth_callback",
    "http://localhost:",
    "http://127.0.0.1:",
  ];
}

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
export const AUTH_CODE_TTL_SECONDS = 5 * 60; // 5 minutes
export const SCOPE = "mail.read";

// Minimal, stateless, single-user OAuth 2.1 authorization server.
//
// There is no database: client registrations, authorization codes, access tokens and
// refresh tokens are all HS256-signed JWTs. Each kind carries its own `typ` so one kind
// can never be used as another. Rotating JWT_SECRET revokes everything at once.

import { createHash, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTH_CODE_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  SCOPE,
  allowedRedirectPrefixes,
  ownerPassword,
  signingKey,
} from "./env";

export class OAuthError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
  ) {
    super(message);
  }
  toResponse(): Response {
    return Response.json(
      { error: this.code, error_description: this.message },
      { status: this.status, headers: { "Cache-Control": "no-store" } },
    );
  }
}

type TokenKind = "client" | "code" | "access" | "refresh";

async function sign(kind: TokenKind, claims: JWTPayload, ttlSeconds?: number): Promise<string> {
  const jwt = new SignJWT({ ...claims, typ: kind })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setJti(crypto.randomUUID());
  if (ttlSeconds) jwt.setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds);
  return jwt.sign(signingKey());
}

async function verify(kind: TokenKind, token: string): Promise<JWTPayload> {
  try {
    const { payload } = await jwtVerify(token, signingKey(), { algorithms: ["HS256"] });
    if (payload.typ !== kind) throw new Error("wrong token type");
    return payload;
  } catch {
    throw new OAuthError(kind === "client" ? "invalid_client" : "invalid_grant", `Invalid or expired ${kind}.`);
  }
}

export function sha256url(input: string): string {
  return createHash("sha256").update(input).digest("base64url");
}

/** Short, stable identifier for a client id (client ids can be long JWTs or URLs). */
export function clientKey(clientId: string): string {
  return sha256url(clientId).slice(0, 22);
}

// ---------------------------------------------------------------- metadata

export function authorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    client_id_metadata_document_supported: true,
  };
}

// ---------------------------------------------------------------- clients

export interface Client {
  clientId: string;
  redirectUris: string[];
  clientName?: string;
}

function checkRedirectAllowed(uri: string) {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new OAuthError("invalid_redirect_uri", `Not a valid URL: ${uri}`);
  }
  if (parsed.hash) throw new OAuthError("invalid_redirect_uri", "redirect_uri must not contain a fragment.");
  if (!allowedRedirectPrefixes().some((prefix) => uri.startsWith(prefix))) {
    throw new OAuthError("invalid_redirect_uri", `redirect_uri is not on this server's allowlist: ${uri}`);
  }
}

/** RFC 7591 Dynamic Client Registration, stored statelessly inside the client_id. */
export async function registerClient(body: unknown) {
  const meta = (body ?? {}) as { redirect_uris?: unknown; client_name?: unknown };
  const redirectUris = meta.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || !redirectUris.every((u) => typeof u === "string")) {
    throw new OAuthError("invalid_client_metadata", "redirect_uris must be a non-empty array of strings.");
  }
  redirectUris.forEach(checkRedirectAllowed);
  const clientName = typeof meta.client_name === "string" ? meta.client_name.slice(0, 100) : undefined;
  const clientId = await sign("client", { redirect_uris: redirectUris, client_name: clientName });
  return {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: redirectUris,
    client_name: clientName,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/** Client ID Metadata Document: the client_id is an https URL serving the client's metadata. */
async function fetchClientMetadataDocument(clientId: string): Promise<Client> {
  const url = new URL(clientId);
  if (url.protocol !== "https:") throw new OAuthError("invalid_client", "client_id URL must use https.");
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  }).catch(() => {
    throw new OAuthError("invalid_client", "Could not fetch the client metadata document.");
  });
  const text = await res.text();
  if (!res.ok || text.length > 64 * 1024) {
    throw new OAuthError("invalid_client", "Client metadata document is unavailable or too large.");
  }
  let doc: { client_id?: unknown; redirect_uris?: unknown; client_name?: unknown };
  try {
    doc = JSON.parse(text);
  } catch {
    throw new OAuthError("invalid_client", "Client metadata document is not JSON.");
  }
  if (doc.client_id !== clientId) throw new OAuthError("invalid_client", "client_id in the document does not match.");
  if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.every((u) => typeof u === "string")) {
    throw new OAuthError("invalid_client", "Client metadata document has no redirect_uris.");
  }
  return {
    clientId,
    redirectUris: doc.redirect_uris as string[],
    clientName: typeof doc.client_name === "string" ? doc.client_name : undefined,
  };
}

export async function resolveClient(clientId: string | null): Promise<Client> {
  if (!clientId) throw new OAuthError("invalid_request", "client_id is required.");
  if (clientId.startsWith("https://")) return fetchClientMetadataDocument(clientId);
  const payload = await verify("client", clientId);
  return {
    clientId,
    redirectUris: payload.redirect_uris as string[],
    clientName: payload.client_name as string | undefined,
  };
}

export function assertRedirectUri(client: Client, redirectUri: string | null): string {
  if (!redirectUri) throw new OAuthError("invalid_request", "redirect_uri is required.");
  if (!client.redirectUris.includes(redirectUri)) {
    throw new OAuthError("invalid_request", "redirect_uri was not registered for this client.");
  }
  checkRedirectAllowed(redirectUri);
  return redirectUri;
}

// ---------------------------------------------------------------- owner login

export function checkOwnerPassword(candidate: string): boolean {
  const a = Buffer.from(sha256url(candidate));
  const b = Buffer.from(sha256url(ownerPassword()));
  return timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- codes and tokens

export interface AuthorizationRequest {
  client: Client;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource?: string;
}

export async function issueAuthorizationCode(req: AuthorizationRequest): Promise<string> {
  return sign(
    "code",
    {
      cid: clientKey(req.client.clientId),
      redirect_uri: req.redirectUri,
      code_challenge: req.codeChallenge,
      scope: req.scope,
      resource: req.resource,
    },
    AUTH_CODE_TTL_SECONDS,
  );
}

async function issueTokens(cid: string, scope: string, resource: string | undefined) {
  const accessToken = await sign("access", { cid, scope, aud: resource }, ACCESS_TOKEN_TTL_SECONDS);
  const refreshToken = await sign("refresh", { cid, scope, resource }, REFRESH_TOKEN_TTL_SECONDS);
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope,
  };
}

export async function exchangeToken(form: URLSearchParams) {
  const grantType = form.get("grant_type");
  const clientId = form.get("client_id");
  if (!clientId) throw new OAuthError("invalid_request", "client_id is required.");
  const cid = clientKey(clientId);

  if (grantType === "authorization_code") {
    const code = await verify("code", form.get("code") ?? "");
    if (code.cid !== cid) throw new OAuthError("invalid_grant", "Code was issued to a different client.");
    if (code.redirect_uri !== form.get("redirect_uri")) {
      throw new OAuthError("invalid_grant", "redirect_uri does not match the authorization request.");
    }
    const verifier = form.get("code_verifier") ?? "";
    if (verifier.length < 43 || sha256url(verifier) !== code.code_challenge) {
      throw new OAuthError("invalid_grant", "PKCE verification failed.");
    }
    return issueTokens(cid, String(code.scope), code.resource as string | undefined);
  }

  if (grantType === "refresh_token") {
    const refresh = await verify("refresh", form.get("refresh_token") ?? "");
    if (refresh.cid !== cid) throw new OAuthError("invalid_grant", "Refresh token was issued to a different client.");
    return issueTokens(cid, String(refresh.scope), refresh.resource as string | undefined);
  }

  throw new OAuthError("unsupported_grant_type", `Unsupported grant_type: ${grantType}`);
}

export async function verifyAccessToken(token: string, resource: string) {
  let payload: JWTPayload;
  try {
    payload = await verify("access", token);
  } catch {
    return undefined;
  }
  // Tokens minted for a specific resource only work there (RFC 8707 audience binding).
  if (payload.aud && payload.aud !== resource) return undefined;
  return {
    token,
    clientId: String(payload.cid),
    scopes: String(payload.scope ?? "").split(" ").filter(Boolean),
    expiresAt: payload.exp,
  };
}

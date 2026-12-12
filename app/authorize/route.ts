import { SCOPE } from "@/lib/env";
import { normalizeResource, resourceUrl } from "@/lib/http";
import {
  OAuthError,
  assertRedirectUri,
  checkOwnerPassword,
  issueAuthorizationCode,
  resolveClient,
  type Client,
} from "@/lib/oauth";

// Authorization endpoint. The "login" is a single owner passphrase (OWNER_PASSWORD):
// this server serves one mailbox for one person.

const PARAMS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"] as const;

const pageHeaders = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  // No form-action directive: browsers apply it to the post-login redirect back to the client too.
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
};

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function page(title: string, inner: string, status = 200): Response {
  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui,-apple-system,"Apple SD Gothic Neo",sans-serif;background:#f4f6f8;margin:0;display:grid;place-items:center;min-height:100vh;color:#1b1f24}
main{background:#fff;border-radius:14px;box-shadow:0 4px 24px rgba(0,0,0,.08);padding:28px 28px 24px;width:min(380px,90vw)}
h1{font-size:19px;margin:0 0 6px}p{font-size:14px;line-height:1.55;color:#4a525c;margin:6px 0}
.badge{display:inline-block;background:#03c75a;color:#fff;font-weight:700;font-size:12px;border-radius:6px;padding:2px 8px;margin-bottom:12px}
input[type=password]{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #cfd6de;border-radius:8px;font-size:15px;margin:12px 0}
button{width:100%;padding:11px;border:0;border-radius:8px;background:#03c75a;color:#fff;font-size:15px;font-weight:700;cursor:pointer}
.err{color:#c62828;font-weight:600}.muted{font-size:12px;color:#7a838d}
</style></head><body><main>${inner}</main></body></html>`;
  return new Response(html, { status, headers: pageHeaders });
}

function errorPage(message: string): Response {
  return page("연결할 수 없습니다", `<h1>연결할 수 없습니다</h1><p class="err">${escapeHtml(message)}</p>`, 400);
}

interface Validated {
  client: Client;
  redirectUri: string;
  params: Record<string, string>;
}

async function validate(params: Record<string, string>): Promise<Validated> {
  // These two must be checked before anything is redirected back to the client.
  const client = await resolveClient(params.client_id || null);
  const redirectUri = assertRedirectUri(client, params.redirect_uri || null);
  return { client, redirectUri, params };
}

function redirectWithError(redirectUri: string, state: string | undefined, code: string, description: string): Response {
  const url = new URL(redirectUri);
  url.searchParams.set("error", code);
  url.searchParams.set("error_description", description);
  if (state) url.searchParams.set("state", state);
  return Response.redirect(url.toString(), 302);
}

function checkRequest(v: Validated, req: Request): Response | null {
  const { params, redirectUri } = v;
  if (params.response_type !== "code") {
    return redirectWithError(redirectUri, params.state, "unsupported_response_type", "Only response_type=code is supported.");
  }
  if (!params.code_challenge || params.code_challenge_method !== "S256") {
    return redirectWithError(redirectUri, params.state, "invalid_request", "PKCE with code_challenge_method=S256 is required.");
  }
  const resource = normalizeResource(params.resource);
  if (resource && resource !== resourceUrl(req)) {
    return redirectWithError(redirectUri, params.state, "invalid_target", "Unknown resource.");
  }
  return null;
}

function loginForm(v: Validated, error?: string): Response {
  const hidden = PARAMS.filter((k) => v.params[k] !== undefined)
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(v.params[k])}">`)
    .join("");
  const who = v.client.clientName ?? new URL(v.redirectUri).host;
  return page(
    "네이버 메일 연결",
    `<span class="badge">읽기 전용</span>
<h1>네이버 메일 연결 승인</h1>
<p><b>${escapeHtml(who)}</b>이(가) 이 서버를 통해 메일 목록과 본문을 <b>읽으려고</b> 합니다. 보내기·삭제·읽음 처리는 할 수 없습니다.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/authorize">${hidden}
<input type="password" name="owner_password" placeholder="서버 관리자 비밀번호 (OWNER_PASSWORD)" autocomplete="current-password" required autofocus>
<button type="submit">승인</button></form>
<p class="muted">승인 후 ${escapeHtml(new URL(v.redirectUri).host)}(으)로 돌아갑니다.</p>`,
    error ? 401 : 200,
  );
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const params: Record<string, string> = {};
  for (const k of PARAMS) {
    const value = url.searchParams.get(k);
    if (value !== null) params[k] = value;
  }
  try {
    const v = await validate(params);
    return checkRequest(v, req) ?? loginForm(v);
  } catch (err) {
    if (err instanceof OAuthError) return errorPage(err.message);
    throw err;
  }
}

export async function POST(req: Request) {
  const form = await req.formData();
  const params: Record<string, string> = {};
  for (const k of PARAMS) {
    const value = form.get(k);
    if (typeof value === "string") params[k] = value;
  }
  let v: Validated;
  try {
    v = await validate(params);
  } catch (err) {
    if (err instanceof OAuthError) return errorPage(err.message);
    throw err;
  }
  const invalid = checkRequest(v, req);
  if (invalid) return invalid;

  const password = form.get("owner_password");
  if (typeof password !== "string" || !checkOwnerPassword(password)) {
    await new Promise((r) => setTimeout(r, 1500)); // slow down guessing
    return loginForm(v, "비밀번호가 올바르지 않습니다.");
  }

  const code = await issueAuthorizationCode({
    client: v.client,
    redirectUri: v.redirectUri,
    codeChallenge: params.code_challenge,
    scope: SCOPE,
    resource: normalizeResource(params.resource),
  });
  const back = new URL(v.redirectUri);
  back.searchParams.set("code", code);
  if (params.state) back.searchParams.set("state", params.state);
  return Response.redirect(back.toString(), 302);
}

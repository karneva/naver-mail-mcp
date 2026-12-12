// End-to-end check against a running server: OAuth (DCR + PKCE) then MCP tool calls.
// Usage: BASE=http://localhost:3100 OWNER_PASSWORD=... node scripts/e2e.mjs
import { createHash, randomBytes } from "node:crypto";
import assert from "node:assert/strict";

const BASE = process.env.BASE ?? "http://localhost:3100";
const REDIRECT = "http://localhost:9999/callback";
const b64url = (b) => Buffer.from(b).toString("base64url");
const ok = (msg) => console.log("  ✓", msg);

const reg = await (await fetch(`${BASE}/register`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "e2e", redirect_uris: [REDIRECT] }),
})).json();
assert.ok(reg.client_id); ok("dynamic client registration");

const evil = await fetch(`${BASE}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
assert.equal(evil.status, 400); ok("non-allowlisted redirect_uri rejected at registration");

const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash("sha256").update(verifier).digest());
const params = {
  response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge,
  code_challenge_method: "S256", state: "xyz", scope: "mail.read", resource: `${BASE}/mcp`,
};
const page = await fetch(`${BASE}/authorize?${new URLSearchParams(params)}`);
assert.equal(page.status, 200); assert.match(await page.text(), /owner_password/); ok("authorize page renders");

const mismatch = await fetch(`${BASE}/authorize?${new URLSearchParams({ ...params, redirect_uri: "http://localhost:9999/other" })}`, { redirect: "manual" });
assert.equal(mismatch.status, 400); ok("unregistered redirect_uri shows error page instead of redirecting");

const wrong = await fetch(`${BASE}/authorize`, { method: "POST", body: new URLSearchParams({ ...params, owner_password: "nope" }), redirect: "manual" });
assert.equal(wrong.status, 401); ok("wrong owner password refused");

const good = await fetch(`${BASE}/authorize`, { method: "POST", body: new URLSearchParams({ ...params, owner_password: process.env.OWNER_PASSWORD }), redirect: "manual" });
assert.equal(good.status, 302);
const back = new URL(good.headers.get("location"));
assert.equal(back.searchParams.get("state"), "xyz");
const code = back.searchParams.get("code"); assert.ok(code); ok("correct password redirects with code + state");

const tokenReq = (extra) => fetch(`${BASE}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(extra) });
const badPkce = await tokenReq({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: REDIRECT, code_verifier: b64url(randomBytes(32)) });
assert.equal(badPkce.status, 400); ok("wrong PKCE verifier rejected");

const tok = await (await tokenReq({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: REDIRECT, code_verifier: verifier })).json();
assert.ok(tok.access_token && tok.refresh_token); ok("code exchanged for tokens");

const refreshed = await (await tokenReq({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id })).json();
assert.ok(refreshed.access_token); ok("refresh token works");

const asAccess = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok.refresh_token}`, "content-type": "application/json" }, body: "{}" });
assert.equal(asAccess.status, 401); ok("refresh token cannot be used as an access token");

let id = 0;
async function rpc(method, params, token = tok.access_token) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const body = await res.text();
  const json = body.startsWith("{") ? JSON.parse(body) : JSON.parse(body.split("\n").find((l) => l.startsWith("data:")).slice(5));
  if (json.error) throw new Error(JSON.stringify(json.error));
  return json.result;
}
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
assert.equal(init.serverInfo.name, "naver-mail-mcp"); ok("MCP initialize");
const tools = await rpc("tools/list", {});
assert.deepEqual(tools.tools.map((t) => t.name).sort(), ["get_mail", "list_mailboxes", "search_mail"]);
assert.ok(tools.tools.every((t) => t.annotations?.readOnlyHint === true)); ok("3 tools, all readOnlyHint");

const call = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  assert.ok(!r.isError, r.content?.[0]?.text);
  return JSON.parse(r.content[0].text);
};
const boxes = await call("list_mailboxes", {});
console.log("    mailboxes:", boxes.map((b) => b.path).join(", "));
const all = await call("search_mail", {});
console.log("    all:", all.results.map((m) => `${m.date?.slice(0,16)} ${m.subject} [${m.seen ? "read" : "unread"}]`).join(" | "));
assert.equal(all.results.length, 3);
assert.deepEqual(all.results.map((m) => m.date), [...all.results.map((m) => m.date)].sort().reverse()); ok("search_mail returns every message newest first");
const kw = await call("search_mail", { keywords: ["서류", "면접"] });
assert.deepEqual(kw.results.map((m) => m.subject), ["[채널톡] 서류 전형 결과 안내"]); ok("Korean keyword filter");
const from = await call("search_mail", { from_contains: "saramin" });
assert.equal(from.results.length, 1); ok("from_contains filter");
const today = new Date(Date.now() - 2 * 86400e3 + 9 * 3600e3).toISOString().slice(0, 10);
const recent = await call("search_mail", { since: today });
assert.equal(recent.results.length, 2); ok("since date filter (KST)");
const unread = await call("search_mail", { unseen_only: true });
assert.equal(unread.results.length, 2); ok("unseen_only filter");

const target = kw.results[0];
const mail = await call("get_mail", { uid: target.uid });
assert.match(mail.text, /합격/); console.log("    body:", mail.text); ok("get_mail returns decoded body");
const after = await call("search_mail", { unseen_only: true });
assert.equal(after.results.length, 2); ok("reading a mail did NOT mark it as read");
console.log("\nall checks passed");

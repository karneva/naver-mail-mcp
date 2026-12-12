import { getPublicOrigin } from "mcp-handler";

/** Public origin of this deployment. PUBLIC_URL wins when set (custom domain, unusual proxies). */
export function originOf(req: Request): string {
  const fixed = process.env.PUBLIC_URL;
  return (fixed ? fixed : getPublicOrigin(req)).replace(/\/+$/, "");
}

export const MCP_PATH = "/mcp";

export function resourceUrl(req: Request): string {
  return `${originOf(req)}${MCP_PATH}`;
}

export function normalizeResource(value: string | null | undefined): string | undefined {
  return value ? value.replace(/\/+$/, "") : undefined;
}

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
};

export function preflight(): Response {
  return new Response(null, { status: 204, headers: corsHeaders });
}

export function json(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  for (const [k, v] of Object.entries(corsHeaders)) headers.set(k, v);
  headers.set("Cache-Control", "no-store");
  return Response.json(body, { ...init, headers });
}

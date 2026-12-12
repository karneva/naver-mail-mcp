import { OAuthError, exchangeToken } from "@/lib/oauth";
import { json, preflight } from "@/lib/http";

export async function POST(req: Request) {
  try {
    const form = new URLSearchParams(await req.text());
    return json(await exchangeToken(form));
  } catch (err) {
    if (err instanceof OAuthError) return json({ error: err.code, error_description: err.message }, { status: err.status });
    throw err;
  }
}

export const OPTIONS = preflight;

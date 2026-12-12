import { OAuthError, registerClient } from "@/lib/oauth";
import { json, preflight } from "@/lib/http";

// RFC 7591 Dynamic Client Registration (stateless: the registration lives in the client_id).
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => {
      throw new OAuthError("invalid_client_metadata", "Body must be JSON.");
    });
    return json(await registerClient(body), { status: 201 });
  } catch (err) {
    if (err instanceof OAuthError) return json({ error: err.code, error_description: err.message }, { status: err.status });
    throw err;
  }
}

export const OPTIONS = preflight;

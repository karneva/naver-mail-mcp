import { generateProtectedResourceMetadata } from "mcp-handler";
import { SCOPE } from "@/lib/env";
import { json, originOf, preflight, resourceUrl } from "@/lib/http";

// RFC 9728. Served at both /.well-known/oauth-protected-resource and
// /.well-known/oauth-protected-resource/mcp (path-inserted form).
export function GET(req: Request) {
  const metadata = generateProtectedResourceMetadata({
    authServerUrls: [originOf(req)],
    resourceUrl: resourceUrl(req),
    additionalMetadata: { scopes_supported: [SCOPE], resource_name: "Naver Mail (read-only)" },
  });
  return json(metadata);
}

export const OPTIONS = preflight;

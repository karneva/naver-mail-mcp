import { authorizationServerMetadata } from "@/lib/oauth";
import { json, originOf, preflight } from "@/lib/http";

// RFC 8414 authorization server metadata.
export function GET(req: Request) {
  return json(authorizationServerMetadata(originOf(req)));
}

export const OPTIONS = preflight;

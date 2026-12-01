import { handleDigestUnsubscribePost } from "@/lib/digest-unsubscribe-post";

/**
 * Plain form POSTs to the signed digest unsubscribe page, rewritten here by
 * proxy.ts: RFC 8058 one-click requests from mail providers and the
 * confirmation form submitted without JavaScript. GET stays on the page.
 */
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return handleDigestUnsubscribePost(request);
}

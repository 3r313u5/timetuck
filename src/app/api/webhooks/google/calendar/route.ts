import { googleWebhook } from "@/lib/server/api";
import { externalRoute } from "@/lib/server/route";

export const dynamic = "force-dynamic";
// Sin assertSameOrigin: lo llama Google. Se autentica con X-Goog-Channel-ID + X-Goog-Channel-Token.
export const POST = externalRoute(googleWebhook);

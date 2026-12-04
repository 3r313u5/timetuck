import { route } from "../../../../lib/server/route.ts";
import { getTrackingSuggestion } from "../../../../lib/server/tracking/handlers.ts";

export const runtime = "nodejs";
export const GET = route(getTrackingSuggestion);

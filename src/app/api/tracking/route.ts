import { route } from "../../../lib/server/route.ts";
import { getTracking } from "../../../lib/server/tracking/handlers.ts";

export const runtime = "nodejs";
export const GET = route(getTracking);

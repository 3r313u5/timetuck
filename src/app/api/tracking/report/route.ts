import { route } from "../../../../lib/server/route.ts";
import { getTrackingReport } from "../../../../lib/server/tracking/handlers.ts";

export const runtime = "nodejs";
export const GET = route(getTrackingReport);

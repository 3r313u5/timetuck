import { route } from "../../../../lib/server/route.ts";
import { postTrackingCommand } from "../../../../lib/server/tracking/handlers.ts";

export const runtime = "nodejs";
export const POST = route(postTrackingCommand);

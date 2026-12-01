import { googleCallback } from "@/lib/server/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
// Redirige siempre a la aplicación y limpia la cookie timetuck_oauth_state.
export const GET = route(googleCallback);

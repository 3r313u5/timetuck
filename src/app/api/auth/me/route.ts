import { me } from "@/lib/server/api";
import { route } from "@/lib/server/route";
import { json } from "@/lib/server/http";
export const dynamic = "force-dynamic";
// Sin backend la interfaz sigue en modo demo local.
export const GET = route(me, () => json({ backendConfigured: false, user: null }));

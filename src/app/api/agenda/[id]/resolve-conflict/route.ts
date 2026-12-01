import { agendaResolveConflict } from "@/lib/server/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const POST = route(agendaResolveConflict);

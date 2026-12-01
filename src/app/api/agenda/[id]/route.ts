import { agendaDelete, agendaGet, agendaUpdate } from "@/lib/server/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const GET = route(agendaGet);
export const PATCH = route(agendaUpdate);
export const DELETE = route(agendaDelete);

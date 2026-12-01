import { agendaCreate, agendaList } from "@/lib/server/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const GET = route(agendaList);
export const POST = route(agendaCreate);

import { planningReorganize } from "@/lib/server/planning/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const POST = route(planningReorganize);

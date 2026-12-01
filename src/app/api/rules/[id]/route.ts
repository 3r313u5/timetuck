import { ruleDelete, ruleGet, ruleUpdate } from "@/lib/server/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const GET = route(ruleGet);
export const PATCH = route(ruleUpdate);
export const DELETE = route(ruleDelete);

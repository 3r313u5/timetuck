import { ruleCreate, ruleList } from "@/lib/server/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const GET = route(ruleList);
export const POST = route(ruleCreate);

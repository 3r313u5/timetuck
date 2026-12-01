import { categoryDelete, categoryGet, categoryUpdate } from "@/lib/server/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const GET = route(categoryGet);
export const PATCH = route(categoryUpdate);
export const DELETE = route(categoryDelete);

import { devUserUpdate } from "@/lib/server/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const PATCH = route(devUserUpdate);

import { categoryCreate, categoryList } from "@/lib/server/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const GET = route(categoryList);
export const POST = route(categoryCreate);

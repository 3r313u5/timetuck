import { decidePublicationConflict } from "@/lib/server/google-publication-api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const POST = route(decidePublicationConflict);

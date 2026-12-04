import { createPublication, getPublications } from "@/lib/server/google-publication-api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const GET = route(getPublications);
export const POST = route(createPublication);

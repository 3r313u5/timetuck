import { deletePlanningReservation, editPlanningReservation } from "@/lib/server/planning/api";
import { route } from "@/lib/server/route";

export const dynamic = "force-dynamic";
export const PATCH = route(editPlanningReservation);
export const DELETE = route(deletePlanningReservation);

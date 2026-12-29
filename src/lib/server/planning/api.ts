import type { Handler } from "../api.ts";
import { requireUser } from "../auth.ts";
import { enqueueReservation, listGooglePublications } from "../google-publications.ts";
import { json, readJson } from "../http.ts";
import { confirmInput, deleteInput, editInput, preferencesInput, replanInput, searchInput } from "./input.ts";
import { reservationNotFound } from "./reservation-storage.ts";
import { createPlanningService } from "./service.ts";

const service = createPlanningService({
  enqueueReservation,
  readPublications: async (tx, userId) => (await listGooglePublications(tx, userId))
    .map(({ reservationId, sourceId, calendarName, state, writable, conflictIntervals }) =>
      ({ reservationId, sourceId, calendarName, state, writable, conflictIntervals })),
});

function reservationId(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 200) throw reservationNotFound();
  return value;
}

export const planningSnapshot: Handler = async (ctx, request) => {
  const { id } = await requireUser(ctx, request);
  return json(await service.snapshot(ctx, id));
};
export const planningPreferences: Handler = async (ctx, request) => {
  const { id } = await requireUser(ctx, request);
  return json(await service.preferences(ctx, id));
};
export const updatePlanningPreferences: Handler = async (ctx, request) => {
  const { id } = await requireUser(ctx, request);
  return json(await service.setPreferences(ctx, id, preferencesInput(await readJson(request))));
};
export const planningSearch: Handler = async (ctx, request) => {
  const { id } = await requireUser(ctx, request);
  return json(await service.search(ctx, id, searchInput(await readJson(request))));
};
export const planningReplan: Handler = async (ctx, request) => {
  const { id } = await requireUser(ctx, request);
  return json(await service.replan(ctx, id, replanInput(await readJson(request))));
};
export const planningConfirm: Handler = async (ctx, request) => {
  const { id } = await requireUser(ctx, request);
  return json(await service.confirm(ctx, id, confirmInput(await readJson(request))));
};
export const planningReorganize: Handler = async (ctx, request) => {
  const { id } = await requireUser(ctx, request);
  return json(await service.reorganize(ctx, id, await readJson(request)));
};
export const editPlanningReservation: Handler = async (ctx, request, params) => {
  const { id } = await requireUser(ctx, request);
  return json(await service.editReservation(ctx, id, reservationId(params.id), editInput(await readJson(request))));
};
export const deletePlanningReservation: Handler = async (ctx, request, params) => {
  const { id } = await requireUser(ctx, request);
  return json(await service.deleteReservation(ctx, id, reservationId(params.id), deleteInput(await readJson(request))));
};

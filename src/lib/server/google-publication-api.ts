import { requireUser } from "./auth.ts";
import type { Handler } from "./api.ts";
import { listGooglePublications, publishReservation } from "./google-publications.ts";
import { HttpError, json, readJson } from "./http.ts";
import { resolvePublication } from "./sync-service.ts";

function requiredId(input: Record<string, unknown>, key: string) {
  const value = input[key];
  if (typeof value !== "string" || !value.trim() || value.length > 200) {
    throw new HttpError(400, "Identificador de publicación no válido.", "invalid");
  }
  return value;
}

export const getPublications: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json({ publications: await listGooglePublications(ctx.db, user.id) });
};

export const createPublication: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  const data = await readJson(request);
  const revision = data.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision <= 0) {
    throw new HttpError(400, "Revisión de reserva no válida.", "invalid");
  }
  return json(await publishReservation(ctx, user.id, {
    commandId: requiredId(data, "commandId"),
    reservationId: requiredId(data, "reservationId"),
    sourceId: requiredId(data, "sourceId"),
    revision,
  }), 202);
};

export const decidePublicationConflict: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  const data = await readJson(request);
  const choice = data.choice;
  if (choice !== "google" && choice !== "timetuck") {
    throw new HttpError(400, "Elige la versión del conflicto.", "invalid");
  }
  return json(await resolvePublication(ctx, user.id, {
    commandId: requiredId(data, "commandId"),
    reservationId: requiredId(data, "reservationId"),
    conflictId: requiredId(data, "conflictId"),
    choice,
  }, request));
};

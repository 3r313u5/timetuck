import type { Handler } from "../api.ts";
import { requireUser } from "../auth.ts";
import { json, readJson } from "../http.ts";
import { trackingCommand, trackingList, trackingReport, trackingSuggestion } from "./service.ts";

export const getTracking: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json(await trackingList(ctx, user.id));
};

export const postTrackingCommand: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json(await trackingCommand(ctx, user.id, await readJson(request)));
};

export const getTrackingReport: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  const query = new URL(request.url).searchParams;
  const timeZone = query.get("timeZone") ?? user.defaultZone;
  return json(await trackingReport(ctx, user.id, query.get("day"), timeZone, query.get("wholeTrackedMinutes") === "true"));
};

export const getTrackingSuggestion: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  const query = new URL(request.url).searchParams;
  return json(await trackingSuggestion(ctx, user.id, query.get("title") ?? "", query.get("categoryId") || null));
};

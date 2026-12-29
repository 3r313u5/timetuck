"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { getDemoRepository } from "@/lib/demo";
import type { ReorganizeCommand, ReorganizationReceipt } from "@/lib/planning/reorganize-model";
import type { GooglePublicationView, PublishGoogleReservation, ResolveGooglePublication } from "@/lib/connectors";
import { planningRoutes, type ConfirmRequest, type ConfirmResult, type DurationSuggestion, type Measurement,
  type Interval, type PlanningPreferences, type PlanningSnapshot, type PlanProposal, type PublicationView, type ReplanRequest, type Reservation,
  type SearchRequest, type TrackingCommand, type WeeklyReport } from "@/lib/planning-model";
import { errorText } from "./use-agenda";
import { api, getSession } from "./use-session";

const publicationsPath = "/api/connectors/publications";
type ReservationRevision = { commandId: string; revision: number; publication: PublicationView | null };
export type ReservationEdit = ReservationRevision & Partial<Pick<Reservation, "timeZone" | "fixed" | "title">>
  & { interval?: Interval; acceptLate?: boolean; acceptIncompleteCoverage?: boolean };
export type PlanRequest = SearchRequest | ReplanRequest;

export function planningClient(generation: number, remote: boolean) {
  function checkSession() {
    const session = getSession();
    if (session.status !== "ready" || generation !== session.generation) throw new Error("La sesión activa cambió.");
  }
  async function call<T>(account: () => Promise<T>, demo: (repo: ReturnType<typeof getDemoRepository>) => Promise<T>) {
    checkSession();
    const result = await (remote ? account() : demo(getDemoRepository()));
    checkSession();
    return result;
  }
  async function google<T>(path: string, body?: PublishGoogleReservation | ResolveGooglePublication) {
    checkSession();
    if (!remote) throw new Error("Inicia sesión para publicar en Google Calendar.");
    const result = await api<T>(path, { body });
    checkSession();
    return result;
  }
  const reservationPath = (id: string) => planningRoutes.reservations + "/" + encodeURIComponent(id);
  return {
    snapshot: () => call(() => api<PlanningSnapshot>(planningRoutes.snapshot), repo => repo.snapshot()),
    preferences: (body: PlanningPreferences) => call(
      () => api(planningRoutes.preferences, { method: "PATCH", body }), repo => repo.setPreferences(body)),
    preview: (request: PlanRequest) => "taskIds" in request
      ? call(() => api<PlanProposal>(planningRoutes.replan, { body: request }), repo => repo.replan(request))
      : call(() => api<PlanProposal>(planningRoutes.search, { body: request }), repo => repo.search(request)),
    confirm: (body: ConfirmRequest) => call(
      () => api<ConfirmResult>(planningRoutes.confirm, { body }), repo => repo.confirm(body)),
    reorganize: (body: ReorganizeCommand) => call(
      () => api<ReorganizationReceipt>(planningRoutes.reorganize, { body }), repo => repo.reorganize(body)),
    update: (id: string, body: ReservationEdit) => call(
      () => api(reservationPath(id), { method: "PATCH", body }),
      repo => repo.updateReservation(id, { revision: body.revision, fixed: body.fixed, title: body.title,
        timeZone: body.timeZone, commandId: body.commandId, acceptLate: body.acceptLate, ...body.interval })),
    remove: (id: string, body: ReservationRevision) => call(
      () => api(reservationPath(id), { method: "DELETE", body }),
      repo => repo.deleteReservation(id, body.revision, body.commandId)),
    measurements: () => call(
      () => api<{ measurements: Measurement[] }>(planningRoutes.tracking), repo => repo.trackingList()),
    measure: (body: TrackingCommand) => call(
      () => api<Measurement>(planningRoutes.trackingCommand, { body }), repo => repo.trackingCommand(body)),
    report: (day: string, timeZone: string) => call(
      () => api<WeeklyReport>(planningRoutes.report + "?" + new URLSearchParams({ day, timeZone })), repo => repo.trackingReport(day, timeZone)),
    suggestion: (title: string, categoryId: string | null) => {
      const query = new URLSearchParams({ title });
      if (categoryId) query.set("categoryId", categoryId);
      return call(() => api<DurationSuggestion | null>(planningRoutes.suggestion + "?" + query), repo => repo.trackingSuggestion(title, categoryId));
    },
    publications: () => remote ? google<{ publications: GooglePublicationView[] }>(publicationsPath) : Promise.resolve({ publications: [] }),
    publish: (body: PublishGoogleReservation) => google<{ publication: GooglePublicationView }>(publicationsPath, body),
    resolve: (body: ResolveGooglePublication) => google<{ publication: GooglePublicationView }>(publicationsPath + "/resolve", body),
  };
}
export type PlanningClient = ReturnType<typeof planningClient>;

type Read<T> = { value: T | null; error: string };
export function usePlanning(client: PlanningClient, generation: number, remote: boolean, enabled: boolean, agendaChange: unknown, connectorChange: unknown) {
  const [agenda, setAgenda] = useState<Read<PlanningSnapshot>>({ value: null, error: "" });
  const [tracking, setTracking] = useState<Read<Measurement[]>>({ value: null, error: "" });
  const [publications, setPublications] = useState<Read<GooglePublicationView[]>>({ value: null, error: "" });
  const serial = useRef(0);
  const latest = useRef<Promise<PlanningSnapshot | null> | null>(null);

  const reload = useCallback(async () => {
    if (!enabled) return null;
    const token = ++serial.current;
    const current = () => token === serial.current && generation === getSession().generation;
    async function read<T>(request: Promise<T>, publish: (state: Read<T> | ((last: Read<T>) => Read<T>)) => void) {
      try {
        const value = await request;
        if (current()) {
          publish({ value, error: "" });
          return value;
        }
      } catch (reason) {
        if (current()) publish(last => ({ ...last, error: errorText(reason) }));
      }
      return null;
    }
    // El aviso de IndexedDB y el refresco de agenda pueden adelantar a la
    // lectura tras confirmar. En ese caso devolver la lectura que se publica.
    const reading: Promise<PlanningSnapshot | null> = Promise.all([
      read(client.snapshot(), setAgenda), read(client.measurements().then(r => r.measurements), setTracking),
      read(client.publications().then(r => r.publications), setPublications),
    ]).then(([state]) => {
      if (current()) return state;
      return generation === getSession().generation && latest.current !== reading ? latest.current : null;
    });
    latest.current = reading;
    return reading;
  }, [client, enabled, generation]);
  const refresh = useCallback(async () => { await reload(); }, [reload]);

  useEffect(() => {
    void refresh();
    return () => { serial.current += 1; };
  }, [refresh, agendaChange, connectorChange]);

  useEffect(() => {
    if (!enabled) return;
    function visible() { if (document.visibilityState === "visible") void refresh(); }
    if (!remote) {
      try {
        const unsubscribe = getDemoRepository().subscribe(() => { void refresh(); });
        window.addEventListener("focus", visible);
        return () => { unsubscribe(); window.removeEventListener("focus", visible); };
      }
      catch { return; } // La lectura ya publica el error de almacenamiento.
    }
    window.addEventListener("focus", visible);
    window.addEventListener("online", visible);
    window.addEventListener("pageshow", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("focus", visible);
      window.removeEventListener("online", visible);
      window.removeEventListener("pageshow", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [enabled, refresh, remote]);
  return { agenda, tracking, publications, refresh, reload };
}

// Una repetición con el mismo contenido recupera el recibo si la respuesta anterior se perdió.
export function useCommandId() {
  const previous = useRef<{ signature: string; id: string } | null>(null);
  function id(payload: unknown) {
    const signature = JSON.stringify(payload);
    if (previous.current?.signature !== signature) previous.current = { signature, id: crypto.randomUUID() };
    return previous.current.id;
  }
  return { id, complete: () => { previous.current = null; } };
}

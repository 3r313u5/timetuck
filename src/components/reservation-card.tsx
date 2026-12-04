"use client";
import { useState } from "react";
import { Pin, Timer, TriangleAlert } from "lucide-react";
import { wallTimeInstant, type CalendarItem } from "@/lib/calendar-model";
import type { LifeCategory } from "@/lib/categories";
import { canWriteToAccessRole, type ConnectorStateView, type GooglePublicationEvent, type GooglePublicationView } from "@/lib/connectors";
import { taskDeadline } from "@/lib/planning";
import type { Measurement, PlanningSnapshot, PublicationView, Reservation } from "@/lib/planning-model";
import { CategoryChip } from "./categories";
import { Modal } from "./dialogs";
import { incompleteCoverage } from "./planning-coverage";
import { dateText, intervalText, localDateTime, minutesText } from "./planning-format";
import { errorText, useClock } from "./use-agenda";
import { useCommandId, type PlanningClient } from "./use-planning";

const states = { synced: "Sincronizada", pending: "Envío pendiente", error: "Envío con error", conflict: "Conflicto en Google" };

export function ReservationCard({ reservation, publication, clash, zone, categories, open, track }: {
  reservation: Reservation; publication?: PublicationView; clash: boolean; zone: string; categories: LifeCategory[];
  open: () => void; track: () => void;
}) {
  return <article className={"item lavender reservation-card" + (clash || publication?.state === "conflict" ? " in-conflict" : "")}>
    <div className="reservation-heading"><div><strong>{reservation.title}</strong><p>{intervalText(reservation, zone)}</p></div>
      <CategoryChip category={categories.find(category => category.id === reservation.categoryId)} /></div>
    <div className="reservation-meta"><span>{reservation.fixed ? <><Pin size={14} />Fija</> : "Flexible"}</span>
      {publication && <span>{publication.calendarName} · {states[publication.state]}</span>}
      {clash && <span className="planning-warning"><TriangleAlert size={14} />Solapa con otro compromiso</span>}</div>
    <div className="planning-actions"><button className="secondary" onClick={open} aria-label={"Gestionar reserva: " + reservation.title}>Gestionar</button>
      <button className="secondary" onClick={track} aria-label={"Tiempo dedicado: " + reservation.title}><Timer />Tiempo</button></div>
  </article>;
}

function conflictText(version: GooglePublicationEvent | null, zone: string) {
  if (!version) return "Eliminada";
  const schedule = version.schedule;
  if (!schedule) return version.title + " · Sin horario";
  return version.title + " · " + (schedule.end ? intervalText({ start: schedule.start, end: schedule.end }, zone) : dateText(schedule.start, zone));
}
export function PublicationConflictDialog({ publication, client, zone, refresh, close }: {
  publication: GooglePublicationView; client: PlanningClient; zone: string; refresh: () => Promise<void>; close: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const command = useCommandId();
  const conflict = publication.conflict;
  async function resolve(choice: "google" | "timetuck") {
    if (!conflict || busy) return;
    const body = { reservationId: publication.reservationId, conflictId: conflict.id, choice };
    setBusy(true); setError("");
    try { await client.resolve({ ...body, commandId: command.id(body) }); await refresh(); close(); }
    catch (reason) { setError(errorText(reason)); await refresh(); }
    finally { setBusy(false); }
  }
  return <Modal title="Resolver conflicto de publicación" close={close} wide>
    <p>{publication.calendarName}</p>
    {conflict ? <><dl className="planning-times">
      <dt>Última versión común</dt><dd>{conflictText(conflict.base, zone)}</dd>
      <dt>TimeTuck</dt><dd>{conflictText(conflict.local, zone)}</dd>
      <dt>Google</dt><dd>{conflictText(conflict.remote, zone)}</dd>
    </dl>
      {!publication.writable && <p className="planning-warning">Revisa los permisos de escritura del calendario para recuperar la publicación.</p>}
      <div className="dialog-foot"><button className="secondary" disabled={busy} onClick={() => resolve("google")}>Usar Google</button>
        <button className="primary" disabled={busy || !publication.writable} onClick={() => resolve("timetuck")}>Usar TimeTuck</button></div>
    </> : <p role="status">El conflicto ya no está pendiente. Cierra para volver al lienzo.</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </Modal>;
}

type ReservationAction = "move" | "delete" | "publish" | null;
export function ReservationDialog({ reservation, publication, details, connectors, snapshot, client, refresh, resolve, close }: {
  reservation: Reservation; publication?: PublicationView; details?: GooglePublicationView; connectors: ConnectorStateView | null;
  snapshot: PlanningSnapshot; client: PlanningClient; refresh: () => Promise<void>; resolve: () => void; close: () => void;
}) {
  const [action, setAction] = useState<ReservationAction>(null);
  const [start, setStart] = useState(localDateTime(reservation.start, reservation.timeZone));
  const [sourceId, setSource] = useState("");
  const [acceptLate, setAcceptLate] = useState(false);
  const [acceptCoverage, setAcceptCoverage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const command = useCommandId();
  const [revision] = useState(reservation.revision);
  const now = useClock();
  const task = snapshot.items.find(item => item.id === reservation.taskId);
  const deadline = task && taskDeadline(task, snapshot.preferences.timeZone);
  const targets = (connectors?.sources ?? []).filter(source => source.provider === "google" && source.selected && source.active !== false
    && source.syncMode === "bidirectional" && canWriteToAccessRole(source.accessRole)
    && connectors?.connections.some(connection => connection.id === source.connectionId && connection.status === "active"));
  const body = { revision, publication: publication ?? null };
  const obsolete = revision !== reservation.revision;
  const locked = Boolean(publication && (!publication.writable || publication.state === "conflict"));
  const canMove = now !== null && Date.parse(reservation.start) > now;
  const length = Date.parse(reservation.end) - Date.parse(reservation.start);
  const { interval, invalid } = moveInterval();
  const tardy = Boolean(interval && deadline && Date.parse(interval.end) > Date.parse(deadline));
  const uncovered = interval ? incompleteCoverage(snapshot.sources, interval) : [];

  function moveInterval() {
    if (action !== "move" || !start || start === localDateTime(reservation.start, reservation.timeZone)) return {};
    try {
      const next = wallTimeInstant(start.slice(0, 10), start.slice(11, 16), reservation.timeZone);
      return { interval: { start: next, end: new Date(Date.parse(next) + length).toISOString() } };
    } catch (reason) { return { invalid: errorText(reason) }; }
  }
  async function apply(operation: () => Promise<unknown>) {
    if (busy || obsolete) return;
    setBusy(true); setError("");
    try { await operation(); command.complete(); await refresh(); close(); }
    catch (reason) { setError(errorText(reason)); await refresh(); }
    finally { setBusy(false); }
  }
  function edit(next: { interval?: typeof interval; fixed?: boolean; acceptLate?: boolean; acceptIncompleteCoverage?: boolean }) {
    const input = { ...body, ...next };
    return apply(() => client.update(reservation.id, { ...input, commandId: command.id(input) }));
  }

  return <Modal title={reservation.title} close={close} wide>
    <p>{intervalText(reservation, reservation.timeZone)} · {minutesText(length / 60_000)} · {reservation.fixed ? "Fija" : "Flexible"}</p>
    {publication && <p>{publication.calendarName} · {states[publication.state]}</p>}
    {details?.error && <p className="error" role="alert">{details.error}</p>}
    {obsolete && <p className="planning-warning">La reserva cambió. Cierra y vuelve a abrir para confirmar sobre la versión actual.</p>}
    {locked && <p className="planning-warning">{publication?.state === "conflict" ? "Resuelve el conflicto antes de mover o borrar." : "Recupera el acceso de escritura para mover o borrar este bloque."}</p>}
    {details?.conflict && <button className="secondary" onClick={resolve}>Revisar versiones</button>}
    {action === null && <div className="dialog-foot">
      <button className="secondary" disabled={busy || obsolete} onClick={() => void edit({ fixed: !reservation.fixed })}>{reservation.fixed ? "Desfijar" : "Fijar"}</button>
      <button className="secondary" disabled={busy || obsolete || locked || !canMove} onClick={() => setAction("move")}>Mover</button>
      <button className="secondary" disabled={busy || obsolete || locked} onClick={() => setAction("delete")}>Borrar reserva</button>
      {!publication && targets.length > 0 && <button className="primary" disabled={busy || obsolete} onClick={() => setAction("publish")}>Publicar en Google</button>}
    </div>}
    {action === "move" && <form className="form" onSubmit={event => {
      event.preventDefault();
      if (interval) void edit({ interval, acceptLate, acceptIncompleteCoverage: acceptCoverage });
    }}>
      <label>Nuevo inicio ({reservation.timeZone})<input type="datetime-local" value={start} required onChange={event => {
        setStart(event.target.value); setAcceptLate(false); setAcceptCoverage(false);
      }} /></label>
      {invalid && <p className="error" role="alert">{invalid}</p>}
      {interval && <p>Destino {intervalText(interval, reservation.timeZone)}</p>}
      {publication && <p className="hint">Este horario se enviará a Google Calendar · {publication.calendarName}.</p>}
      {tardy && <label className="planning-check"><input type="checkbox" checked={acceptLate} onChange={event => setAcceptLate(event.target.checked)} />
        Aceptar {minutesText(Math.ceil((Date.parse(interval!.end) - Date.parse(deadline!)) / 60_000))} de demora</label>}
      {uncovered.length > 0 && <label className="planning-check"><input type="checkbox" checked={acceptCoverage} onChange={event => setAcceptCoverage(event.target.checked)} />
        Mover con los datos disponibles de {uncovered.map(source => source.name).join(", ")}</label>}
      <div className="dialog-foot"><button className="secondary" type="button" disabled={busy} onClick={() => setAction(null)}>Volver</button>
        <button className="primary" disabled={busy || obsolete || !interval || locked || (tardy && !acceptLate) || (!!uncovered.length && !acceptCoverage)}>Confirmar movimiento</button></div>
    </form>}
    {action === "delete" && <div className="form"><p>Se quitará este bloque de TimeTuck.{task && " Sus minutos volverán al pendiente de la tarea."}
      {publication && " También se enviará el borrado a Google Calendar · " + publication.calendarName + "."}</p>
      <div className="dialog-foot"><button className="secondary" disabled={busy} onClick={() => setAction(null)}>Volver</button>
        <button className="primary" disabled={busy || obsolete || locked} onClick={() => void apply(() => client.remove(reservation.id, { ...body, commandId: command.id(body) }))}>Confirmar borrado</button></div></div>}
    {action === "publish" && <form className="form" onSubmit={event => {
      event.preventDefault();
      if (!targets.some(target => target.id === sourceId) || publication) return;
      const input = { reservationId: reservation.id, revision: reservation.revision, sourceId };
      void apply(() => client.publish({ ...input, commandId: command.id(input) }));
    }}><label>Calendario de Google<select required value={sourceId} onChange={event => setSource(event.target.value)}>
      <option value="">Elige un calendario</option>{targets.map(target => <option value={target.id} key={target.id}>{target.name}</option>)}
    </select></label><p>Se publicará «{reservation.title}» con el horario de esta reserva.</p>
      <div className="dialog-foot"><button className="secondary" type="button" disabled={busy} onClick={() => setAction(null)}>Volver</button>
        <button className="primary" disabled={busy || obsolete || !sourceId || Boolean(publication)}>Confirmar publicación</button></div></form>}
    {error && <p className="error" role="alert">{error}</p>}
  </Modal>;
}

export type TrackingTarget = Pick<Measurement, "taskId" | "reservationId" | "title" | "categoryId" | "timeZone">;
export function taskTrackingTarget(task: CalendarItem, zone: string): TrackingTarget {
  return { taskId: task.id, reservationId: null, title: task.title, categoryId: task.categoryId ?? null, timeZone: zone };
}

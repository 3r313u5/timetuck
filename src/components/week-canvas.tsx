"use client";
import { useEffect, useRef, type KeyboardEvent } from "react";
import { ArrowUpRight, X } from "lucide-react";
import { formatDay, type CalendarItem } from "@/lib/calendar-model";
import type { LifeCategory } from "@/lib/categories";
import { AgendaEntry, isTimed, type RowActions } from "./agenda-list";

export type WeekDayBucket = { day: string; items: CalendarItem[] };

export type WeekSelection = {
  todayInWeek: boolean;
  primaryDay: string;
  secondaryDay: string | null;
  expandedDays: string[];
};

export type ActivityMark = {
  id: string;
  kind: "timed" | "block" | "task" | "reservation";
  done: boolean;
  forecast: boolean;
  conflict: boolean;
};

export type DayActivitySummary = {
  marks: ActivityMark[];
  overflow: number;
  total: number;
  timed: number;
  blocks: number;
  tasks: number;
  reservations: number;
};

const MAX_COMPACT_MARKS = 8;

// Regiones exteriores cuyos controles actúan sobre la agenda sin cerrar el segundo detalle.
// Solo se protegen sus controles interactivos y las etiquetas que los activan (con sus iconos,
// como la zona horaria o «Ir a fecha»); huecos, rellenos y textos de esas regiones cuentan como «fuera».
const KEEP_OPEN_REGIONS = [".top nav", ".toolbar", ".day-nav", ".filter-bar", ".filters", ".month-panel", ".notice"];
const KEEP_OPEN_CONTROLS = ["a[href]", "button", "select", "input", "textarea", "label"];

const KEEP_OPEN_SELECTOR = [
  "[data-week-keep-open]",
  // Capa modal propia: lo que ocurre dentro de un diálogo no afecta al lienzo de detrás.
  "dialog",
  ...KEEP_OPEN_REGIONS.flatMap(region => KEEP_OPEN_CONTROLS.map(control => `${region} ${control}`)),
].join(",");

/**
 * Resuelve qué días quedan ampliados dentro de la semana visible.
 * - Si Hoy pertenece a la semana visible, Hoy queda anclado y abierto una sola vez;
 *   cualquier otro día seleccionado de esa misma semana se abre como segundo detalle.
 * - Si la semana visible no contiene Hoy, queda abierto un único día activo de esa semana.
 */
export function resolveWeekSelection(
  days: readonly { day: string }[],
  day: string,
  today: string,
): WeekSelection {
  if (!days.length) {
    return { todayInWeek: false, primaryDay: "", secondaryDay: null, expandedDays: [] };
  }
  const has = (date: string) => Boolean(date) && days.some(d => d.day === date);
  const todayInWeek = has(today);
  if (todayInWeek) {
    const secondaryDay = day && day !== today && has(day) ? day : null;
    return {
      todayInWeek: true,
      primaryDay: today,
      secondaryDay,
      expandedDays: secondaryDay ? [today, secondaryDay] : [today],
    };
  }
  const primaryDay = has(day) ? day : days[0].day;
  return {
    todayInWeek: false,
    primaryDay,
    secondaryDay: null,
    expandedDays: [primaryDay],
  };
}

/**
 * Resume la actividad de un día para las celdas compactas:
 * únicamente marcas visuales de actividad, sin títulos ni horas.
 */
export function activityMarksForDay(items: readonly CalendarItem[], isReservation?: (item: CalendarItem) => boolean): DayActivitySummary {
  let timed = 0;
  let blocks = 0;
  let tasks = 0;
  let reservations = 0;
  const all: ActivityMark[] = items.map(item => {
    const kind: ActivityMark["kind"] = isReservation?.(item) ? "reservation" : item.kind === "task" ? "task" : isTimed(item) ? "timed" : "block";
    if (kind === "reservation") reservations += 1;
    else if (kind === "task") tasks += 1;
    else if (kind === "timed") timed += 1;
    else blocks += 1;
    return {
      id: item.id,
      kind,
      done: item.status === "done",
      forecast: item.certainty === "forecast",
      conflict: item.syncStatus === "conflict",
    };
  });
  return {
    marks: all.slice(0, MAX_COMPACT_MARKS),
    overflow: Math.max(0, all.length - MAX_COMPACT_MARKS),
    total: all.length,
    timed,
    blocks,
    tasks,
    reservations,
  };
}

function plural(count: number, singular: string, pluralWord: string) {
  return count + " " + (count === 1 ? singular : pluralWord);
}

function compactSummaryText(summary: DayActivitySummary, hasFilters: boolean) {
  if (!summary.total) return hasFilters ? "sin coincidencias" : "sin elementos";
  const parts: string[] = [];
  if (summary.timed) parts.push(plural(summary.timed, "evento", "eventos"));
  if (summary.blocks) parts.push(plural(summary.blocks, "bloque", "bloques"));
  if (summary.tasks) parts.push(plural(summary.tasks, "tarea", "tareas"));
  if (summary.reservations) parts.push(plural(summary.reservations, "reserva", "reservas"));
  return parts.join(", ");
}

function shortWeekday(day: string) {
  return formatDay(day, { weekday: "short" }).replace(/\.$/, "");
}

function shortMonth(day: string) {
  return formatDay(day, { month: "short" }).replace(/\.$/, "");
}

function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export type WeekCanvasProps = RowActions & {
  days: WeekDayBucket[];
  day: string;
  today: string;
  zone: string;
  categories: LifeCategory[];
  remote: boolean;
  hasFilters: boolean;
  dialogOpen: boolean;
  onSelectDay: (date: string) => void;
  onCloseSecondary: () => void;
  onOpenDay: (date: string) => void;
  onResetFilters: () => void;
};

export function WeekCanvas({
  days,
  day,
  today,
  zone,
  categories,
  remote,
  hasFilters,
  dialogOpen,
  onSelectDay,
  onCloseSecondary,
  onOpenDay,
  onResetFilters,
  toggle,
  move,
  categorize,
  remove,
  resolve,
  readOnly,
  renderItem,
  extraActions,
  isReservation,
}: WeekCanvasProps) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const pointerStartedProtectedRef = useRef(false);
  // Fecha que debe recibir el foco cuando su celda termine de abrirse o cerrarse,
  // porque el botón activado se desmonta al cambiar entre celda compacta y ampliada.
  const pendingFocusRef = useRef<{ day: string; expanded: boolean } | null>(null);

  const { todayInWeek, primaryDay, secondaryDay } = resolveWeekSelection(days, day, today);
  const activeDay = secondaryDay ?? primaryDay;
  const spansTwoMonths = days.length === 7 && days[0].day.slice(0, 7) !== days[6].day.slice(0, 7);

  // Escape y clic fuera del conjunto de días cierran únicamente el segundo detalle abierto junto a Hoy.
  useEffect(() => {
    if (!secondaryDay || dialogOpen) return;

    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || !secondaryDay) return;
      pendingFocusRef.current = { day: secondaryDay, expanded: false };
      onCloseSecondary();
    }

    function onPointerDown(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Element)) {
        pointerStartedProtectedRef.current = false;
        return;
      }
      pointerStartedProtectedRef.current = Boolean(
        canvasRef.current?.contains(target) || target.closest(KEEP_OPEN_SELECTOR),
      );
    }

    function onClick(event: MouseEvent) {
      if (pointerStartedProtectedRef.current) {
        pointerStartedProtectedRef.current = false;
        return;
      }
      const target = event.target;
      if (!(target instanceof Element) || !target.isConnected) return;
      if (canvasRef.current?.contains(target)) return;
      if (target.closest(KEEP_OPEN_SELECTOR)) return;
      onCloseSecondary();
    }

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("click", onClick);
    };
  }, [secondaryDay, dialogOpen, onCloseSecondary]);

  // Tras abrir una fecha compacta (Intro, Espacio o clic) el foco pasa a la fecha de su cabecera;
  // tras cerrar el segundo detalle (Escape o botón) vuelve a su celda compacta.
  useEffect(() => {
    const pending = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (!pending) return;
    const isExpanded = pending.day === primaryDay || pending.day === secondaryDay;
    if (isExpanded !== pending.expanded) return;
    const trigger = canvasRef.current?.querySelector<HTMLElement>(
      `[data-week-day="${pending.day}"] .week-day-trigger`,
    );
    trigger?.focus();
  }, [primaryDay, secondaryDay]);

  // En pantallas estrechas mantiene visible el día recién ampliado con desplazamiento horizontal local.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !activeDay) return;
    const target = viewport.querySelector<HTMLElement>(`[data-week-day="${activeDay}"]`);
    if (!target || viewport.scrollWidth <= viewport.clientWidth) return;
    // Posición relativa al propio viewport: offsetLeft se mide contra el offsetParent (aquí body).
    const left = target.getBoundingClientRect().left - viewport.getBoundingClientRect().left + viewport.scrollLeft;
    const right = left + target.offsetWidth;
    let nextLeft: number | null = null;
    if (left < viewport.scrollLeft) nextLeft = Math.max(0, left - 8);
    else if (right > viewport.scrollLeft + viewport.clientWidth) {
      nextLeft = Math.max(0, right - viewport.clientWidth + 8);
    }
    if (nextLeft !== null) {
      viewport.scrollTo({ left: nextLeft, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    }
  }, [activeDay]);

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = Math.min(days.length - 1, index + 1);
    else if (event.key === "ArrowLeft") nextIndex = Math.max(0, index - 1);
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = days.length - 1;
    if (nextIndex === null || nextIndex === index) return;
    event.preventDefault();
    const targetDay = days[nextIndex]?.day;
    if (!targetDay) return;
    const nextTrigger = canvasRef.current?.querySelector<HTMLElement>(
      `[data-week-day="${targetDay}"] .week-day-trigger`,
    );
    nextTrigger?.focus();
  }

  function openWithFocusRestore(dayToOpen: string) {
    pendingFocusRef.current = { day: dayToOpen, expanded: true };
    onSelectDay(dayToOpen);
  }

  function closeWithFocusRestore(dayToRestore: string) {
    pendingFocusRef.current = { day: dayToRestore, expanded: false };
    onCloseSecondary();
  }

  const rowActions = { categories, remote, today, zone, toggle, move, categorize, remove, resolve, readOnly, renderItem, extraActions };

  return (
    <div className="week-canvas" ref={canvasRef}>
      <div className="week-canvas-bar">
        <div className="week-legend" aria-hidden="true">
          <span><i className="week-mark timed" />Eventos</span>
          <span><i className="week-mark block" />Todo el día</span>
          <span><i className="week-mark task" />Tareas</span>
          <span><i className="week-mark reservation" />Reservas</span>
        </div>
        <p className="week-hint">
          {secondaryDay
            ? `Hoy + ${formatDay(secondaryDay, { weekday: "short", day: "numeric", month: "short" })} · Pulsa la fecha, Esc o fuera para cerrar`
            : todayInWeek
              ? "Hoy queda abierto · Elige otro día para compararlo"
              : "Elige cualquier día de la semana para ver su detalle"}
        </p>
      </div>

      <div className="week-viewport" ref={viewportRef} role="region" aria-label="Lienzo semanal de lunes a domingo">
        <div className={"week-track" + (secondaryDay ? " dual" : "")}>
          {days.map((bucket, dayIndex) => {
            const isToday = bucket.day === today;
            const isPrimary = bucket.day === primaryDay;
            const isSecondary = bucket.day === secondaryDay;
            const isExpanded = isPrimary || isSecondary;
            const fullDate = formatDay(bucket.day, { weekday: "long", day: "numeric", month: "long" });
            const weekday = shortWeekday(bucket.day);
            const dayNum = Number(bucket.day.slice(8));
            const month = shortMonth(bucket.day);
            const showCompactMonth = spansTwoMonths && (dayIndex === 0 || dayNum === 1);

            if (isExpanded) {
              return (
                <section
                  key={bucket.day}
                  data-week-day={bucket.day}
                  className={
                    "week-day expanded"
                    + (isToday ? " is-today" : "")
                    + (isSecondary ? " is-secondary" : "")
                  }
                  aria-label={(isToday ? "Hoy, " : "") + fullDate}
                >
                  <header className="week-day-head">
                    {isSecondary ? (
                      <button
                        type="button"
                        className="week-day-trigger week-day-date-btn"
                        aria-expanded="true"
                        aria-label={"Cerrar detalle de " + fullDate}
                        title="Volver a pulsar para cerrar este detalle"
                        onClick={() => closeWithFocusRestore(bucket.day)}
                        onKeyDown={e => handleTriggerKeyDown(e, dayIndex)}
                      >
                        <span className="week-day-weekday">{weekday}</span>
                        <strong className="week-day-num">{dayNum}</strong>
                        <span className="week-day-month">{month}</span>
                        <span className="week-day-close" aria-hidden="true"><X /></span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="week-day-trigger week-day-date-btn is-pinned"
                        aria-expanded="true"
                        aria-current={isToday ? "date" : undefined}
                        aria-label={(isToday ? "Hoy, " : "") + fullDate + ", detalle abierto"}
                        title={isToday ? "Hoy permanece abierto en esta semana" : "Día activo de la semana"}
                        onKeyDown={e => handleTriggerKeyDown(e, dayIndex)}
                      >
                        <span className="week-day-weekday">{weekday}</span>
                        <strong className="week-day-num">{dayNum}</strong>
                        <span className="week-day-month">{month}</span>
                      </button>
                    )}

                    <div className="week-day-actions">
                      {isToday && <span className="week-today-pill">Hoy</span>}
                      <span className="count" title={plural(bucket.items.length, "elemento", "elementos")}>
                        {bucket.items.length}
                      </span>
                      <button
                        type="button"
                        className="week-open-day"
                        onClick={() => onOpenDay(bucket.day)}
                        aria-label={"Abrir vista diaria de " + fullDate}
                        title="Abrir detalle diario"
                      >
                        <span>Día</span>
                        <ArrowUpRight />
                      </button>
                    </div>
                  </header>

                  <div className="week-day-body">
                    {bucket.items.length > 0 ? (
                      <div className="rows week-day-items">
                        {bucket.items.map((item, index) => (
                          <AgendaEntry key={item.id} {...{ item, index, day: bucket.day, ...rowActions }} />
                        ))}
                      </div>
                    ) : (
                      <div className="week-day-empty">
                        <p>{hasFilters ? "Sin coincidencias con los filtros." : "Sin elementos para este día."}</p>
                        {hasFilters && (
                          <button type="button" className="text-btn" onClick={onResetFilters}>
                            Restablecer filtros
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </section>
              );
            }

            const summary = activityMarksForDay(bucket.items, isReservation);
            const compactLabel = `${fullDate}: ${compactSummaryText(summary, hasFilters)}. ${todayInWeek ? "Abrir detalle junto a Hoy" : "Mostrar detalle del día"}`;

            return (
              <div
                key={bucket.day}
                data-week-day={bucket.day}
                className={"week-day compact" + (summary.total ? " has-activity" : "")}
              >
                <button
                  type="button"
                  className="week-day-trigger week-day-compact-btn"
                  aria-expanded="false"
                  aria-label={compactLabel}
                  onClick={() => openWithFocusRestore(bucket.day)}
                  onKeyDown={e => handleTriggerKeyDown(e, dayIndex)}
                >
                  <span className="week-day-weekday">{weekday}</span>
                  <strong className="week-day-num">{dayNum}</strong>
                  {showCompactMonth && <span className="week-day-month-mini">{month}</span>}
                  <span className="week-marks" aria-hidden="true">
                    {summary.marks.map(mark => (
                      <i
                        key={mark.id}
                        className={
                          "week-mark " + mark.kind
                          + (mark.done ? " done" : "")
                          + (mark.forecast ? " forecast" : "")
                          + (mark.conflict ? " conflict" : "")
                        }
                      />
                    ))}
                    {summary.overflow > 0 && <span className="week-mark-more">+{summary.overflow}</span>}
                    {summary.total === 0 && <span className="week-mark-empty" />}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

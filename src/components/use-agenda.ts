"use client";
import { useSyncExternalStore } from "react";
import type { CalendarItem } from "@/lib/calendar-model";
import { BrowserCalendarRepository, STORAGE_KEY, type CalendarRepository } from "@/lib/storage";

type Snapshot = { items: CalendarItem[]; error: string; ready: boolean };
const initial: Snapshot = { items: [], error: "", ready: false };
let snapshot = initial;
const listeners = new Set<() => void>();
export function errorText(error: unknown) {
  return error instanceof Error ? error.message : "No se pudo completar la operación.";
}
function repository(): CalendarRepository {
  try { return new BrowserCalendarRepository(window.localStorage); }
  catch { throw new Error("Habilita el almacenamiento local para usar tu agenda."); }
}
function publish(next: Snapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}
// La carga inicial también puede escribir la demo. Comparte el bloqueo con las ediciones.
async function transaction(operation: (repo: CalendarRepository) => ReturnType<CalendarRepository["load"]>) {
  const run = async () => {
    const items = await operation(repository());
    publish({ items, ready: true, error: "" });
  };
  if (navigator.locks) await navigator.locks.request(STORAGE_KEY, run);
  else await run();
}
async function refresh() {
  try { await transaction(repo => repo.load()); }
  catch (error) { publish({ ...initial, ready: true, error: errorText(error) }); }
}
function storageChange(event: StorageEvent) {
  if (event.key === STORAGE_KEY || event.key === null) refresh();
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    window.addEventListener("storage", storageChange);
    refresh();
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) window.removeEventListener("storage", storageChange);
  };
}
export function useAgenda() { return useSyncExternalStore(subscribe, () => snapshot, () => initial); }
export function saveAgenda(change: CalendarItem[] | ((items: CalendarItem[]) => CalendarItem[])) {
  return transaction(repo => typeof change === "function" ? repo.update(change) : repo.replace(change));
}
function clockSubscribe(notify: () => void) {
  let timer: number;
  const tick = () => {
    notify();
    timer = window.setTimeout(tick, 60_000 - Date.now() % 60_000);
  };
  timer = window.setTimeout(tick, 60_000 - Date.now() % 60_000);
  document.addEventListener("visibilitychange", notify);
  return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", notify); };
}
const currentMinute = () => Math.floor(Date.now() / 60_000) * 60_000;
export function useClock() { return useSyncExternalStore(clockSubscribe, currentMinute, () => null); }

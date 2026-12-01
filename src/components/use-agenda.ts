"use client";
import { useSyncExternalStore } from "react";
import { diffCalendarItemPatch, type CalendarItem } from "@/lib/calendar-model";
import { DEFAULT_CATEGORIES } from "@/lib/categories";
import type { CategoryRule, LifeCategory } from "@/lib/categories";
import { BrowserCalendarRepository, STORAGE_KEY, type CalendarRepository } from "@/lib/storage";
import { api, getSession, onSessionChange, startSession } from "./use-session";

// Modo dual. Sin sesión la agenda vive en localStorage. Con sesión, en la API (PostgreSQL y Redis).
type Snapshot = { items: CalendarItem[]; categories: LifeCategory[]; rules: CategoryRule[]; error: string; ready: boolean; remote: boolean };
const LOCAL_CATEGORIES: LifeCategory[] = [...DEFAULT_CATEGORIES];
const initial: Snapshot = { items: [], categories: LOCAL_CATEGORIES, rules: [], error: "", ready: false, remote: false };
let snapshot = initial;
let generation = 0;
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
const remote = () => getSession().user !== null;
// Cuenta a la que pertenece lo que hay en pantalla. null es la agenda local de este navegador.
const activeAccount = () => getSession().user?.id ?? null;
let account: string | null = null;
// Llamada de escritura a la API. Si la cuenta activa cambió mientras viajaba (otra pestaña inició o cerró
// sesión), la respuesta se descarta para no mezclar datos de dos cuentas en pantalla.
async function remoteCall<T>(path: string, init: { method?: string; body?: unknown }, apply: (data: T) => void) {
  const owner = activeAccount();
  const data = await api<T>(path, init);
  if (owner === activeAccount() && owner === account) apply(data);
  return data;
}
// La carga inicial también puede escribir la demo. Comparte el bloqueo con las ediciones.
async function localTransaction(operation: (repo: CalendarRepository) => ReturnType<CalendarRepository["load"]>) {
  const run = async () => {
    const items = await operation(repository());
    if (!remote()) publish({ items, categories: LOCAL_CATEGORIES, rules: [], ready: true, error: "", remote: false });
  };
  if (navigator.locks) await navigator.locks.request(STORAGE_KEY, run);
  else await run();
}
async function refresh() {
  if (getSession().status !== "ready") return;
  const current = ++generation;
  const isRemote = remote();
  const owner = activeAccount();
  // Al entrar, salir o cambiar de cuenta no se muestran datos de la anterior mientras carga.
  if (account !== owner) { account = owner; publish({ ...initial, remote: isRemote }); }
  try {
    if (!isRemote) { await localTransaction(repo => repo.load()); return; }
    const [agenda, categories, rules] = await Promise.all([
      api<{ items: CalendarItem[] }>("/api/agenda"), api<{ categories: LifeCategory[] }>("/api/categories"), api<{ rules: CategoryRule[] }>("/api/rules")]);
    // Si la sesión cambió durante la carga, manda la petición más reciente.
    if (current === generation) publish({ items: agenda.items, categories: categories.categories, rules: rules.rules, error: "", ready: true, remote: true });
  } catch (error) {
    if (current === generation && owner === activeAccount()) publish({ ...initial, ready: true, remote: isRemote, error: errorText(error) });
  }
}
function storageChange(event: StorageEvent) {
  if (!remote() && (event.key === STORAGE_KEY || event.key === null)) refresh();
}
let stopSession: (() => void) | undefined;
function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    window.addEventListener("storage", storageChange);
    stopSession = onSessionChange(refresh);
    startSession();
    refresh();
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) { window.removeEventListener("storage", storageChange); stopSession?.(); }
  };
}
export function useAgenda() { return useSyncExternalStore(subscribe, () => snapshot, () => initial); }

const missing = () => new Error("Este elemento ya no está en la agenda.");
export async function addItem(item: CalendarItem) {
  if (!remote()) return localTransaction(repo => repo.update(items => [...items, item]));
  await remoteCall<{ item: CalendarItem }>("/api/agenda", { body: item }, data => publish({ ...snapshot, items: [...snapshot.items, data.item] }));
}
export async function changeItem(id: string, transform: (item: CalendarItem) => CalendarItem) {
  if (!remote()) {
    return localTransaction(repo => repo.update(items => {
      if (!items.some(i => i.id === id)) throw missing();
      return items.map(i => i.id === id ? transform(i) : i);
    }));
  }
  const current = snapshot.items.find(i => i.id === id);
  if (!current) throw missing();
  const next = transform(current);
  const body = diffCalendarItemPatch(current, next);
  if (!Object.keys(body).length) return;
  await remoteCall<{ item: CalendarItem }>("/api/agenda/" + encodeURIComponent(id), { method: "PATCH", body },
    data => publish({ ...snapshot, items: snapshot.items.map(i => i.id === id ? data.item : i) }));
}
export async function replaceAgenda(items: CalendarItem[]) {
  if (!remote()) return localTransaction(repo => repo.replace(items));
  // La demo nombra las categorías por slug. Aquí se traducen a las del usuario.
  const bySlug = new Map(snapshot.categories.map(c => [c.slug, c.id]));
  const translated = items.map(i => ({ ...i, categoryId: i.categoryId ? bySlug.get(i.categoryId) ?? null : null }));
  await remoteCall<{ items: CalendarItem[] }>("/api/agenda/replace", { body: { items: translated } }, data => publish({ ...snapshot, items: data.items }));
}

export type CategoryFields = Pick<LifeCategory, "label" | "colorToken" | "icon">;
export type RuleFields = Pick<CategoryRule, "categoryId" | "matchField" | "matchType" | "pattern" | "priority">;
export async function saveCategory(id: string | null, fields: CategoryFields) {
  await api(id ? "/api/categories/" + encodeURIComponent(id) : "/api/categories", { method: id ? "PATCH" : "POST", body: fields });
  await refresh();
}
export async function removeCategory(id: string) {
  await api("/api/categories/" + encodeURIComponent(id), { method: "DELETE" });
  await refresh();
}
export async function createRule(fields: RuleFields) {
  await api("/api/rules", { body: fields });
  await refresh();
}
export async function setRuleEnabled(id: string, enabled: boolean) {
  await api("/api/rules/" + encodeURIComponent(id), { method: "PATCH", body: { enabled } });
  await refresh();
}
export async function removeRule(id: string) {
  await api("/api/rules/" + encodeURIComponent(id), { method: "DELETE" });
  await refresh();
}
export async function applyRules() {
  const data = await remoteCall<{ updated: number; items: CalendarItem[] }>("/api/rules/apply", { method: "POST" }, reply => publish({ ...snapshot, items: reply.items }));
  return data.updated;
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

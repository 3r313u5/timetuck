"use client";
import { useSyncExternalStore } from "react";
import { diffCalendarItemPatch, type CalendarItem } from "@/lib/calendar-model";
import { DEFAULT_CATEGORIES } from "@/lib/categories";
import type { CategoryRule, LifeCategory } from "@/lib/categories";
import type { CalendarSourceView, ConnectorStateView } from "@/lib/connectors";
import { BrowserCalendarRepository, STORAGE_KEY, type CalendarRepository } from "@/lib/storage";
import { ApiError, api, getSession, onSessionChange, startSession } from "./use-session";

// Modo dual. Sin sesión la agenda vive en localStorage. Con sesión, en la API (PostgreSQL y Redis).
// connectors es null sin sesión, o si el estado de los conectores no se pudo leer: la agenda funciona igual.
type Snapshot = { items: CalendarItem[]; categories: LifeCategory[]; rules: CategoryRule[]; connectors: ConnectorStateView | null; error: string; ready: boolean; remote: boolean };
const LOCAL_CATEGORIES: LifeCategory[] = [...DEFAULT_CATEGORIES];
const initial: Snapshot = { items: [], categories: LOCAL_CATEGORIES, rules: [], connectors: null, error: "", ready: false, remote: false };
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
    if (!remote()) publish({ items, categories: LOCAL_CATEGORIES, rules: [], connectors: null, ready: true, error: "", remote: false });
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
    const [agenda, categories, rules, connectors] = await Promise.all([
      api<{ items: CalendarItem[] }>("/api/agenda"), api<{ categories: LifeCategory[] }>("/api/categories"), api<{ rules: CategoryRule[] }>("/api/rules"),
      api<ConnectorStateView>("/api/connectors").catch(() => null)]);
    // Si la sesión cambió durante la carga, manda la petición más reciente.
    if (current === generation) publish({ items: agenda.items, categories: categories.categories, rules: rules.rules, connectors, error: "", ready: true, remote: true });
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
const replaceOne = (item: CalendarItem) => publish({ ...snapshot, items: snapshot.items.map(i => i.id === item.id ? item : i) });
// Un 409 sync_conflict trae el elemento ya marcado en conflicto: se pinta antes de avisar del error,
// para que la tarjeta con «Usar Google» / «Mantener el mío» aparezca en su fila.
async function showingConflict<T>(owner: string | null, operation: () => Promise<T>) {
  try { return await operation(); }
  catch (reason) {
    // sync_stale trae la versión que el servidor ya había recibido de Google: se repinta para repetir el cambio sobre ella.
    const item = reason instanceof ApiError && (reason.code === "sync_conflict" || reason.code === "sync_stale") ? reason.data.item as CalendarItem | undefined : undefined;
    if (item && owner === activeAccount() && owner === account) replaceOne(item);
    throw reason;
  }
}
// Un evento enlazado tarda lo que tarde Google. Un segundo clic mientras tanto repetiría el mismo envío sobre la
// misma versión y acabaría en un conflicto falso, o en un evento duplicado al recrearlo. La repetición idéntica
// espera el resultado del envío en curso; una acción distinta sobre el mismo evento avisa de que hay que esperar.
const inFlight = new Map<string, { signature: string; result: Promise<unknown> }>();
function once(id: string, signature: string, operation: () => Promise<unknown>): Promise<unknown> {
  const running = inFlight.get(id);
  if (running) {
    return running.signature === signature ? running.result
      : Promise.reject(new Error("Hay un cambio de este evento en curso. Espera a que termine y repítelo."));
  }
  const result = operation().finally(() => { inFlight.delete(id); });
  inFlight.set(id, { signature, result });
  return result;
}
// Versión de Google sobre la que se hizo el cambio. El servidor la compara con la suya para no pisar en silencio
// un cambio remoto que esta pestaña todavía no había visto.
const baseEtag = (item: CalendarItem) => item.sourceId && item.externalEtag ? item.externalEtag : null;
// sourceId crea además el evento en ese calendario conectado. Sin él, el elemento vive solo en TimeTuck.
export async function addItem(item: CalendarItem, sourceId?: string | null) {
  if (!remote()) return localTransaction(repo => repo.update(items => [...items, item]));
  await remoteCall<{ item: CalendarItem }>("/api/agenda", { body: sourceId ? { ...item, sourceId } : item }, data => publish({ ...snapshot, items: [...snapshot.items, data.item] }));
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
  const patch = diffCalendarItemPatch(current, next);
  if (!Object.keys(patch).length) return;
  const etag = baseEtag(current);
  const body = etag ? { ...patch, baseEtag: etag } : patch;
  const send = () => showingConflict(activeAccount(), () => remoteCall<{ item: CalendarItem }>("/api/agenda/" + encodeURIComponent(id), { method: "PATCH", body }, data => replaceOne(data.item)));
  // Solo lo que viaja a Google (título, certeza, fecha) pasa por la guarda: estado y categoría son locales.
  const reachesGoogle = !!current.sourceId && ("title" in patch || "certainty" in patch || "schedule" in patch);
  await (reachesGoogle ? once(id, "PATCH " + JSON.stringify(patch), send) : send());
}
export async function removeItem(id: string) {
  if (!remote()) {
    return localTransaction(repo => repo.update(items => {
      if (!items.some(i => i.id === id)) throw missing();
      return items.filter(i => i.id !== id);
    }));
  }
  const current = snapshot.items.find(i => i.id === id);
  const etag = current ? baseEtag(current) : null;
  const send = () => showingConflict(activeAccount(), () => remoteCall("/api/agenda/" + encodeURIComponent(id) + (etag ? "?baseEtag=" + encodeURIComponent(etag) : ""), { method: "DELETE" },
    () => publish({ ...snapshot, items: snapshot.items.filter(i => i.id !== id) })));
  await (current?.sourceId ? once(id, "DELETE", send) : send());
}
export type ConflictResolution = "keep_remote" | "keep_local";
export async function resolveConflict(id: string, resolution: ConflictResolution) {
  await once(id, "RESOLVE " + resolution, () => remoteCall<{ deleted: boolean; item: CalendarItem | null }>("/api/agenda/" + encodeURIComponent(id) + "/resolve-conflict", { body: { resolution } },
    data => data.item ? replaceOne(data.item) : publish({ ...snapshot, items: snapshot.items.filter(i => i.id !== id) })));
}
export async function replaceAgenda(items: CalendarItem[]) {
  if (!remote()) return localTransaction(repo => repo.replace(items));
  // La demo nombra las categorías por slug. Aquí se traducen a las del usuario.
  const bySlug = new Map(snapshot.categories.map(c => [c.slug, c.id]));
  const translated = items.map(i => ({ ...i, categoryId: i.categoryId ? bySlug.get(i.categoryId) ?? null : null }));
  await remoteCall<{ items: CalendarItem[] }>("/api/agenda/replace", { body: { items: translated } }, data => publish({ ...snapshot, items: data.items }));
}

// ---------- Conectores de calendario ----------
export async function refreshConnectors() {
  await remoteCall<ConnectorStateView>("/api/connectors", {}, connectors => publish({ ...snapshot, connectors }));
}
// Lleva el navegador a la pantalla de consentimiento de Google. La vuelta entra por /api/connectors/google/callback.
export async function connectGoogle() {
  const { authUrl } = await api<{ authUrl: string }>("/api/connectors/google/start", { method: "POST", body: {} });
  window.location.assign(authUrl);
}
export async function disconnectConnector(id: string, removeItems: boolean) {
  await api("/api/connectors/" + encodeURIComponent(id) + (removeItems ? "?removeItems=1" : ""), { method: "DELETE" });
  await refresh();
}
export type SourceSettings = Partial<Pick<CalendarSourceView, "selected" | "syncMode" | "defaultCategoryId">>;
// Activar un calendario lo importa en el momento, así que también se recarga la agenda.
export async function updateSource(id: string, settings: SourceSettings) {
  await api("/api/connectors/sources/" + encodeURIComponent(id), { method: "PATCH", body: settings });
  await refresh();
}
export async function syncNow() {
  type Reply = { synced: number; errors: { sourceId: string; message: string }[]; items: CalendarItem[] };
  try {
    return await remoteCall<Reply>("/api/connectors/sync", { body: {} }, data => publish({ ...snapshot, items: data.items }));
  } finally { await refreshConnectors().catch(() => { /* El estado se recarga en la siguiente visita. */ }); }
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

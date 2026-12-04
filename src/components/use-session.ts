"use client";
import { useSyncExternalStore } from "react";
import type { QuotaTier, Role, VoiceProvider } from "@/lib/quotas";

export interface SessionUser {
  id: string; email: string; displayName: string; role: Role; defaultZone: string; theme: string;
  aiQuotaTier: QuotaTier; dailyAiLimit: number; dailyVoiceLimit: number; voiceProviderPref: VoiceProvider;
}
export type Session = {
  status: "loading" | "ready" | "error"; backendConfigured: boolean; user: SessionUser | null;
  generation: number; message?: string;
};
const initial: Session = { status: "loading", backendConfigured: false, user: null, generation: 0 };
let session = initial;
let started = false;
const listeners = new Set<() => void>();
function publish(next: Session) {
  session = next;
  for (const listener of [...listeners]) listener();
}
export function getSession() { return session; }
export function onSessionChange(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export class ApiError extends Error {
  status: number;
  code: string;
  data: Record<string, unknown>;
  constructor(status: number, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = typeof data.code === "string" ? data.code : "error";
    this.data = data;
  }
}
// ---------- Sincronización entre pestañas ----------
// La cookie de sesión es común a todas las pestañas, pero cada una guarda su propia copia del usuario.
// Tres avisos mantienen esa copia al día: BroadcastChannel, una clave de localStorage para los navegadores
// sin canal y una comprobación al recuperar el foco o la visibilidad.
const AUTH_CHANNEL = "timetuck.auth";
export const SESSION_SYNC_KEY = "timetuck.session.sync";
export const SESSION_USER_HEADER = "X-TimeTuck-User";
let channel: BroadcastChannel | null = null;
// Cambia con cada inicio o cierre de sesión hecho en esta pestaña. Una consulta a /api/auth/me
// que empezó antes no puede pisar el resultado.
let epoch = 0;
function announce() {
  try { channel?.postMessage("changed"); } catch { /* Queda el aviso por localStorage. */ }
  // El valor solo sirve para disparar el evento storage en las demás pestañas. No lleva datos de la cuenta.
  try { window.localStorage.setItem(SESSION_SYNC_KEY, Date.now() + ":" + Math.random().toString(36).slice(2)); }
  catch { /* Sin almacenamiento local queda la comprobación al recuperar el foco. */ }
}
// Cambio de sesión originado en esta pestaña: se aplica y se avisa al resto.
function changeHere(next: Omit<Session, "generation">) {
  epoch += 1;
  publish({ ...next, generation: session.generation + 1 });
  announce();
}

// Llamada JSON a la API propia. La cookie de sesión viaja sola por ser del mismo origen.
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  // También protegemos las lecturas si la cookie cambió antes de recibir el aviso de otra pestaña.
  const sentAs = session.user?.id;
  const generation = session.generation;
  if (sentAs) headers[SESSION_USER_HEADER] = sentAs;
  let response: Response;
  try {
    response = await fetch(path, {
      method, credentials: "same-origin", cache: "no-store", headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch { throw new ApiError(0, "No hay conexión con el servidor. Inténtalo de nuevo."); }
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (generation !== session.generation) throw new ApiError(409, "La sesión activa cambió.");
  if (!response.ok) {
    if (response.status === 401 && sentAs && !path.startsWith("/api/auth/")) {
      changeHere({ ...session, user: null, message: "La sesión ha caducado. Estás en la demo local." });
    }
    if (response.status === 409 && data.code === "session_mismatch") {
      epoch += 1;
      publish({ ...session, status: "loading", user: null, generation: generation + 1,
        message: "La sesión cambió en otra pestaña. Comprobando la cuenta activa." });
      void refreshSession();
    }
    throw new ApiError(response.status, typeof data.error === "string" ? data.error : "No se pudo completar la operación.", data);
  }
  return data as T;
}

type SessionReply = { backendConfigured?: boolean; user: SessionUser | null };
async function loadSession() {
  const startedAt = epoch;
  try {
    const data = await api<SessionReply>("/api/auth/me");
    if (startedAt !== epoch) return;
    if (typeof data.backendConfigured !== "boolean" || !Object.hasOwn(data, "user")) throw new Error("Respuesta de sesión no válida.");
    const user = data.user ?? null;
    const changed = (user?.id ?? null) !== (session.user?.id ?? null) || session.status !== "ready";
    const enteredDemo = !user && (session.user || (session.status === "loading" && session.backendConfigured));
    const message = enteredDemo ? "La sesión ya no está activa. Estás en la demo local." : changed ? undefined : session.message;
    const next: Session = { status: "ready", backendConfigured: data.backendConfigured === true, user,
      generation: session.generation + Number(changed), message };
    // Sin cambios no se publica, para no recargar la agenda en cada vuelta a la pestaña.
    if (JSON.stringify(next) !== JSON.stringify(session)) publish(next);
  } catch {
    if (startedAt === epoch && session.status !== "ready") {
      publish({ ...session, status: "error", message: "No se pudo comprobar la sesión. Reintenta la conexión." });
    }
  }
}
let pending: Promise<void> | null = null;
let rerun = false;
// Vuelve a preguntar al servidor quién es el usuario. Las llamadas simultáneas se agrupan y un aviso
// recibido durante una consulta en curso provoca otra al terminar.
export function refreshSession(): Promise<void> {
  if (pending) { rerun = true; return pending; }
  pending = (async () => {
    do { rerun = false; await loadSession(); } while (rerun);
  })().finally(() => { pending = null; });
  return pending;
}
function recheck() {
  if (document.visibilityState === "visible") void refreshSession();
}
export function startSession() {
  if (started || typeof window === "undefined") return;
  started = true;
  if (typeof BroadcastChannel === "function") {
    try {
      channel = new BroadcastChannel(AUTH_CHANNEL);
      channel.onmessage = () => { void refreshSession(); };
    } catch { /* El evento storage cubre este caso. */ }
  }
  window.addEventListener("storage", event => { if (event.key === SESSION_SYNC_KEY) void refreshSession(); });
  window.addEventListener("focus", recheck);
  document.addEventListener("visibilitychange", recheck);
  void refreshSession();
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  startSession();
  return () => { listeners.delete(notify); };
}
export function useSession() { return useSyncExternalStore(subscribe, () => session, () => initial); }

export async function signIn(email: string, password: string) {
  const data = await api<SessionReply>("/api/auth/login", { body: { email, password } });
  changeHere({ status: "ready", backendConfigured: true, user: data.user });
}
// ownerSecret es el código de activación del propietario. Solo viaja si se escribió.
export async function signUp(email: string, password: string, displayName: string, ownerSecret = "") {
  const body: Record<string, string> = { email, password, displayName };
  if (ownerSecret) body.ownerSecret = ownerSecret;
  const data = await api<SessionReply>("/api/auth/register", { body });
  changeHere({ status: "ready", backendConfigured: true, user: data.user });
}
export async function signOut() {
  await api("/api/auth/logout", { method: "POST" });
  changeHere({ ...session, user: null, message: "Sesión cerrada. Estás en la demo local." });
}

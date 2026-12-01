"use client";
import { useSyncExternalStore } from "react";
import { CalendarSync, CircleUser, LogIn, LogOut, Moon, SquareTerminal, Sun, UserPlus } from "lucide-react";
import type { AuthMode } from "./account";
import type { Session } from "./use-session";

function subscribeTheme(notify: () => void) {
  const sync = (e: StorageEvent) => {
    if (e.key === "timetuck.theme" || e.key === null) {
      document.documentElement.dataset.theme = e.newValue === "light" ? "light" : "dark";
      notify();
    }
  };
  window.addEventListener("storage", sync);
  window.addEventListener("timetuck-theme", notify);
  return () => { window.removeEventListener("storage", sync); window.removeEventListener("timetuck-theme", notify); };
}
export function Header({ session, auth, logout, dev, connectors, attention = 0 }: {
  session: Session; auth: (mode: AuthMode) => void; logout: () => void; dev: () => void;
  // Abre la gestión de calendarios conectados. attention cuenta lo que pide intervención (conflictos, errores).
  connectors: () => void; attention?: number;
}) {
  const theme = useSyncExternalStore(subscribeTheme, () => document.documentElement.dataset.theme ?? "dark", () => "dark");
  function toggle() {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("timetuck.theme", next); } catch { /* El tema funciona durante esta sesión. */ }
    window.dispatchEvent(new Event("timetuck-theme"));
  }
  const user = session.user;
  return <header className="top"><div className="top-inner">
    <a className="brand" href="#agenda"><span className="brand-mark" aria-hidden="true" />TimeTuck<span className="brand-dot">.</span></a>
    <nav aria-label="Cuenta y apariencia">
      {session.status === "ready" && session.backendConfigured && (user ? <>
        {user.role === "developer" && <button className="chip-btn dev" onClick={dev}><SquareTerminal /><span className="keep">Panel Dev</span></button>}
        <button className={"chip-btn" + (attention ? " warn" : "")} onClick={connectors} aria-label={"Calendarios conectados" + (attention ? ": " + attention + " por revisar" : "")} title="Calendarios conectados">
          <CalendarSync /><span>Calendarios</span>{attention > 0 && <b>{attention}</b>}</button>
        <span className="user-chip" title={user.email}><CircleUser /><span>{user.displayName}</span></span>
        <button className="chip-btn" onClick={logout} aria-label="Cerrar sesión" title="Cerrar sesión"><LogOut /><span>Cerrar sesión</span></button>
      </> : <>
        <button className="chip-btn" onClick={() => auth("login")} aria-label="Iniciar sesión" title="Iniciar sesión"><LogIn /><span>Iniciar sesión</span></button>
        <button className="chip-btn accent" onClick={() => auth("register")}><UserPlus /><span className="keep">Crear cuenta</span></button>
      </>)}
      <button className="theme" onClick={toggle} aria-label={"Activar tema " + (theme === "dark" ? "claro" : "oscuro")}>
        {theme === "dark" ? <Moon /> : <Sun />}<span>{theme === "dark" ? "Oscuro" : "Claro"}</span>
      </button>
    </nav>
  </div></header>;
}

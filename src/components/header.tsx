"use client";
import { useSyncExternalStore } from "react";
import { ArrowLeft, Code2, Moon, Sun } from "lucide-react";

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
export function Header() {
  const theme = useSyncExternalStore(subscribeTheme, () => document.documentElement.dataset.theme ?? "dark", () => "dark");
  function toggle() {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("timetuck.theme", next); } catch { /* El tema funciona durante esta sesión. */ }
    window.dispatchEvent(new Event("timetuck-theme"));
  }
  return <header className="top"><div className="top-inner">
    <a className="brand" href="#agenda"><span className="brand-mark" aria-hidden="true" />TimeTuck<span className="brand-dot">.</span></a>
    <nav aria-label="Enlaces y apariencia">
      <a href="https://portfolio.51.170.62.89.sslip.io"><ArrowLeft />Portfolio</a>
      <a href="https://github.com/3r313u5/timetuck"><Code2 /><span>GitHub</span></a>
      <span className="nav-divider" />
      <button className="theme" onClick={toggle} aria-label={"Activar tema " + (theme === "dark" ? "claro" : "oscuro")}>
        {theme === "dark" ? <Moon /> : <Sun />}<span>{theme === "dark" ? "Oscuro" : "Claro"}</span>
      </button>
    </nav>
  </div></header>;
}

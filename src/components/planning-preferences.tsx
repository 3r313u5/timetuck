"use client";
import { useState } from "react";
import { ZONES } from "@/lib/calendar-model";
import type { PlanningPreferences, WeeklyWindow } from "@/lib/planning-model";
import { Modal } from "./dialogs";
import { errorText } from "./use-agenda";

const weekdays = ["Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado", "Domingo"];
export function ZoneSelect({ zone, setZone }: { zone: string; setZone: (zone: string) => void }) {
  return <label>Zona horaria<select value={zone} onChange={event => setZone(event.target.value)}>
    {[...new Set([...ZONES, zone])].map(value => <option key={value}>{value}</option>)}
  </select></label>;
}
export function WindowFields({ windows, setWindows }: { windows: WeeklyWindow[]; setWindows: (value: WeeklyWindow[]) => void }) {
  function edit(index: number, patch: Partial<WeeklyWindow>) {
    setWindows(windows.map((row, i) => i === index ? { ...row, ...patch } : row));
  }
  return <fieldset className="planning-fieldset"><legend>Franjas semanales</legend>
    {windows.length === 0 && <p className="hint">Sin franjas disponibles.</p>}
    {windows.map((row, index) => <div className="window-row" key={index}>
      <label>Día<select value={row.weekday} onChange={event => edit(index, { weekday: Number(event.target.value) })}>
        {weekdays.map((name, i) => <option value={i + 1} key={name}>{name}</option>)}
      </select></label>
      <label>Desde<input required type="time" value={row.start} onChange={event => edit(index, { start: event.target.value })} /></label>
      <label>Hasta<input required value={row.end} pattern="(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)" placeholder="18:00" onChange={event => edit(index, { end: event.target.value })} /></label>
      <button type="button" className="text-btn" aria-label={"Quitar franja " + (index + 1)} onClick={() => setWindows(windows.filter((_, i) => i !== index))}>Quitar</button>
    </div>)}
    <button className="secondary" type="button" onClick={() => setWindows([...windows, { weekday: 1, start: "09:00", end: "18:00" }])}>Añadir franja</button>
  </fieldset>;
}

export function PreferencesDialog({ preferences, save, close }: {
  preferences: PlanningPreferences; save: (value: PlanningPreferences) => Promise<void>; close: () => void;
}) {
  const [zone, setZone] = useState(preferences.timeZone);
  const [windows, setWindows] = useState(preferences.windows);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <Modal title="Franja habitual" close={close} wide><form className="form" onSubmit={async event => {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try { await save({ timeZone: zone, windows }); close(); }
    catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }}>
    <ZoneSelect {...{ zone, setZone }} />
    <WindowFields {...{ windows, setWindows }} />
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-foot"><button className="primary" disabled={busy}>Guardar franja habitual</button></div>
  </form></Modal>;
}

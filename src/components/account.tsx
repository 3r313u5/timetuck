"use client";
import { useState, type FormEvent } from "react";
import { LogIn, UserPlus } from "lucide-react";
import { Modal } from "./dialogs";
import { errorText } from "./use-agenda";
import { signIn, signUp } from "./use-session";

export type AuthMode = "login" | "register";
export function AuthDialog({ initialMode, close, done }: { initialMode: AuthMode; close: () => void; done: (message: string) => void }) {
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const register = mode === "register";
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    const email = String(form.get("email") ?? "").trim(), password = String(form.get("password") ?? "");
    setBusy(true);
    try {
      if (register) await signUp(email, password, String(form.get("name") ?? "").trim(), String(form.get("ownerSecret") ?? "").trim());
      else await signIn(email, password);
      done(register ? "Cuenta creada. Tu espacio empieza vacío." : "Sesión iniciada.");
    } catch (reason) { setError(errorText(reason)); setBusy(false); }
  }
  return <Modal title={register ? "Crear cuenta" : "Iniciar sesión"} close={close}><form className="form" onSubmit={submit} onChange={() => setError("")}>
    <div className="seg wide" role="group" aria-label="Tipo de acceso">
      <button type="button" aria-pressed={!register} onClick={() => { setMode("login"); setError(""); }}><LogIn />Tengo cuenta</button>
      <button type="button" aria-pressed={register} onClick={() => { setMode("register"); setError(""); }}><UserPlus />Cuenta nueva</button>
    </div>
    {register && <label>Nombre (opcional)<input name="name" maxLength={60} autoComplete="name" placeholder="Cómo quieres que te llamemos" /></label>}
    <label>Correo electrónico<input name="email" type="email" required autoFocus maxLength={254} autoComplete="email" /></label>
    <label>Contraseña<input name="password" type="password" required minLength={8} maxLength={200} autoComplete={register ? "new-password" : "current-password"}
      aria-describedby="password-help" /></label>
    <p className="hint" id="password-help">{register ? "Mínimo 8 caracteres. Tu espacio se crea vacío y aislado. La agenda demo de este navegador no se sube."
      : "Tu agenda se guarda en tu cuenta y no se mezcla con la demo de este navegador."}</p>
    {register && <details className="owner-activation"><summary>Activación de propietario (opcional)</summary>
      <label>Código de activación<input name="ownerSecret" type="password" maxLength={200} autoComplete="off" aria-describedby="owner-help" /></label>
      <p className="hint" id="owner-help">Solo hace falta para la cuenta que administra este despliegue. Déjalo vacío en cualquier otro caso.</p>
    </details>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-foot"><button type="button" onClick={close} className="secondary">Cancelar</button>
      <button className="primary" type="submit" disabled={busy}>{register ? <><UserPlus />Crear cuenta</> : <><LogIn />Entrar</>}</button></div>
  </form></Modal>;
}

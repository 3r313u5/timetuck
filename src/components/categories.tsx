"use client";
import { useState, type FormEvent } from "react";
import { BookOpen, Briefcase, ChartPie, Dumbbell, Heart, House, Music, Pencil, Plane, Plus, Sparkles, Star, Tags, Trash2, User, Users, WandSparkles, type LucideIcon } from "lucide-react";
import { CATEGORY_ICONS, COLOR_TOKENS, DEFAULT_RULE_PRIORITY, MATCH_FIELDS, MATCH_TYPES, categoryBreakdown, colorLabels, matchFieldLabels, matchTypeLabels, parseRulePriority } from "@/lib/categories";
import type { CategoryRule, ColorToken, LifeCategory, MatchField, MatchType } from "@/lib/categories";
import { Modal } from "./dialogs";
import { applyRules, createRule, errorText, removeCategory, removeRule, saveCategory, setRuleEnabled } from "./use-agenda";

const icons: Record<string, LucideIcon> = { briefcase: Briefcase, user: User, sparkles: Sparkles, heart: Heart, home: House, star: Star,
  book: BookOpen, dumbbell: Dumbbell, music: Music, plane: Plane, users: Users };
const iconLabels: Record<string, string> = { briefcase: "Maletín", user: "Persona", sparkles: "Destellos", heart: "Corazón", home: "Casa",
  star: "Estrella", book: "Libro", dumbbell: "Pesa", music: "Música", plane: "Avión", users: "Grupo" };

export function CategoryChip({ category }: { category: LifeCategory | undefined }) {
  if (!category) return <span className="cat-chip none">Sin clasificar</span>;
  const Icon = icons[category.icon] ?? Star;
  return <span className={"cat-chip cat-" + category.colorToken}><Icon />{category.label}</span>;
}

export function CategoryBalance({ items, categories, weekly, manage }: {
  items: { categoryId?: string | null }[]; categories: LifeCategory[]; weekly: boolean; manage: () => void;
}) {
  const breakdown = categoryBreakdown(items, categories);
  const rows = [...breakdown.categories.map(e => ({ key: e.category.id, label: e.category.label, tone: "cat-" + e.category.colorToken, count: e.count, percent: e.percent })),
    { key: "none", label: "Sin clasificar", tone: "cat-none", count: breakdown.unclassified.count, percent: breakdown.unclassified.percent }];
  return <section className="panel balance-panel" aria-label="Distribución por categorías"><div className="panel-cap"><ChartPie />Equilibrio {weekly ? "semanal" : "del día"}</div>
    <div className="balance-bar" aria-hidden="true">{rows.filter(r => r.count).map(r => <i key={r.key} className={r.tone} style={{ width: r.percent + "%" }} />)}</div>
    <ul className="balance-list">{rows.filter(r => r.count || r.key !== "none").map(r => <li key={r.key}>
      <i className={r.tone} aria-hidden="true" /><span>{r.label}</span><b>{r.count}</b><small>{r.percent}%</small></li>)}</ul>
    <button className="secondary" onClick={manage}><Tags />Categorías y reglas</button>
  </section>;
}

function CategoryForm({ category, done }: { category: LifeCategory | null; done: (message: string) => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget), target = e.currentTarget;
    setBusy(true);
    try {
      await saveCategory(category?.id ?? null, { label: String(form.get("label") ?? "").trim(), colorToken: String(form.get("color")) as ColorToken, icon: String(form.get("icon")) });
      if (!category) target.reset();
      done(category ? "Categoría actualizada." : "Categoría creada.");
    } catch (reason) { setError(errorText(reason)); }
    setBusy(false);
  }
  const prefix = category ? "Editar " + category.label + ": " : "Nueva categoría: ";
  return <form className="inline-form" onSubmit={submit} onChange={() => setError("")}>
    <input name="label" aria-label={prefix + "nombre"} required maxLength={40} defaultValue={category?.label} placeholder="Nombre de la categoría" />
    <select name="color" aria-label={prefix + "color"} defaultValue={category?.colorToken ?? "peach"}>{COLOR_TOKENS.map(c => <option key={c} value={c}>{colorLabels[c]}</option>)}</select>
    <select name="icon" aria-label={prefix + "icono"} defaultValue={category?.icon ?? "star"}>{CATEGORY_ICONS.map(i => <option key={i} value={i}>{iconLabels[i]}</option>)}</select>
    <button className="secondary" type="submit" disabled={busy}>{category ? "Guardar" : <><Plus />Añadir</>}</button>
    {error && <p className="error" role="alert">{error}</p>}
  </form>;
}

export function CategoriesDialog({ categories, rules, remote, canSignUp, signUp, close }: {
  categories: LifeCategory[]; rules: CategoryRule[]; remote: boolean; canSignUp: boolean; signUp: () => void; close: () => void;
}) {
  const [editing, setEditing] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const byId = new Map(categories.map(c => [c.id, c]));
  async function run(operation: () => Promise<string>) {
    try { setMessage(await operation()); setError(""); }
    catch (reason) { setError(errorText(reason)); setMessage(""); }
  }
  async function addRule(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget), target = e.currentTarget;
    await run(async () => {
      await createRule({ categoryId: String(form.get("category")), matchField: String(form.get("field")) as MatchField, matchType: String(form.get("type")) as MatchType,
        pattern: String(form.get("pattern") ?? "").trim(), priority: parseRulePriority(form.get("priority")) });
      target.reset();
      return "Regla creada. Se aplicará a los elementos nuevos.";
    });
  }
  return <Modal title="Categorías y reglas" close={close} wide>
    {!remote && <p className="hint">Estás en modo demo local con las tres categorías base.{canSignUp && <> <button className="text-btn" onClick={signUp}>Crea una cuenta</button> para añadir categorías propias y reglas automáticas.</>}</p>}
    <section className="manage"><h3>Categorías</h3>
      <ul className="manage-list">{categories.map(category => <li key={category.id}>
        <div className="manage-row"><CategoryChip category={category} />{category.isDefault && <small>Base</small>}
          {remote && <span className="row-tools"><button aria-label={"Editar " + category.label} aria-expanded={editing === category.id} onClick={() => setEditing(editing === category.id ? "" : category.id)}><Pencil /></button>
            {!category.isDefault && <button aria-label={"Eliminar " + category.label} onClick={() => run(async () => { await removeCategory(category.id); return "Categoría eliminada. Sus elementos quedan sin clasificar."; })}><Trash2 /></button>}</span>}</div>
        {editing === category.id && <CategoryForm category={category} done={text => { setEditing(""); setMessage(text); setError(""); }} />}
      </li>)}</ul>
      {remote && <CategoryForm category={null} done={text => { setMessage(text); setError(""); }} />}
    </section>
    {remote && <section className="manage"><h3>Reglas automáticas</h3>
      <p className="hint">Clasifican los elementos nuevos sin categoría. Gana la regla de mayor prioridad. Las categorías elegidas a mano nunca se sobrescriben.</p>
      {!rules.length && <p className="empty-row">Todavía no hay reglas. Ejemplo: si el título contiene «gym», Tiempo libre.</p>}
      <ul className="manage-list">{rules.map(rule => <li key={rule.id}><div className="manage-row">
        <span className="rule-text">Si {matchFieldLabels[rule.matchField] ?? "campo no disponible"} {matchTypeLabels[rule.matchType]} <q>{rule.pattern}</q></span>
        <CategoryChip category={byId.get(rule.categoryId)} /><small>Prioridad {rule.priority}</small>
        <span className="row-tools"><button role="switch" className="switch" aria-checked={rule.enabled} aria-label={"Regla activa: " + rule.pattern}
          onClick={() => run(async () => { await setRuleEnabled(rule.id, !rule.enabled); return rule.enabled ? "Regla desactivada." : "Regla activada."; })}><i /></button>
          <button aria-label={"Eliminar regla " + rule.pattern} onClick={() => run(async () => { await removeRule(rule.id); return "Regla eliminada."; })}><Trash2 /></button></span>
      </div></li>)}</ul>
      <form className="inline-form rule-form" onSubmit={addRule}>
        <label>Si<select name="field" aria-label="Campo de la regla">{MATCH_FIELDS.map(f => <option key={f} value={f}>{matchFieldLabels[f]}</option>)}</select></label>
        <label>Condición<select name="type" aria-label="Tipo de coincidencia">{MATCH_TYPES.map(t => <option key={t} value={t}>{matchTypeLabels[t]}</option>)}</select></label>
        <label>Texto<input name="pattern" required maxLength={120} placeholder="gym" /></label>
        <label>Categoría<select name="category" aria-label="Categoría de la regla">{categories.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
        <label>Prioridad<input name="priority" type="number" step={1} min={-10000} max={10000} defaultValue={DEFAULT_RULE_PRIORITY} /></label>
        <button className="secondary" type="submit"><Plus />Añadir regla</button>
      </form>
    </section>}
    <div className="notice" role="status">{message}</div>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-foot">
      {remote && <button className="secondary" onClick={() => run(async () => { const updated = await applyRules(); return updated === 1 ? "1 elemento clasificado." : updated + " elementos clasificados."; })}><WandSparkles />Aplicar reglas</button>}
      <button className="primary" onClick={close}>Hecho</button></div>
  </Modal>;
}

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isCalendarItem } from "./calendar-model.ts";
import type { CalendarItem } from "./calendar-model.ts";
import { CATEGORY_PALETTE, COLOR_TOKENS, DEFAULT_CATEGORIES, DEFAULT_RULE_PRIORITY, MATCH_FIELDS, categoryBreakdown, contrastRatio, evaluateCategoryRules, matchFieldLabels, normalizeText, parseRulePriority, ruleMatches, slugify, sortRules } from "./categories.ts";
import type { CategoryRule, MatchField } from "./categories.ts";

const rule = (id: string, patch: Partial<CategoryRule> = {}): CategoryRule => ({
  id, categoryId: "tiempo_libre", matchField: "title", matchType: "contains", pattern: "gym", priority: 100, enabled: true, ...patch,
});

test("catálogo base: tres categorías por defecto en orden estable", () => {
  assert.deepEqual(DEFAULT_CATEGORIES.map(c => [c.slug, c.label, c.colorToken, c.icon, c.isDefault, c.sortOrder]), [
    ["profesional", "Profesional", "sky", "briefcase", true, 0],
    ["personal", "Personal", "violet", "user", true, 1],
    ["tiempo_libre", "Tiempo libre", "mint", "sparkles", true, 2],
  ]);
  assert.deepEqual([...COLOR_TOKENS], ["sky", "violet", "mint", "peach", "lime", "rose"]);
  assert.equal(slugify("  Tiempo  Líbre! "), "tiempo_libre");
});

test("la paleta cumple AA en ambos temas y coincide con las variables CSS", () => {
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  const light = css.slice(css.indexOf(":root[data-theme=light]"));
  const dark = css.slice(0, css.indexOf(":root[data-theme=light]"));
  const variable = (block: string, name: string) => new RegExp("--" + name + ":\\s*(#[0-9a-fA-F]{6})").exec(block)?.[1].toLowerCase();
  const surfaces = { dark: variable(dark, "surface")!, light: variable(light, "surface")! };
  for (const token of COLOR_TOKENS) {
    for (const [theme, block] of [["dark", dark], ["light", light]] as const) {
      const swatch = CATEGORY_PALETTE[token][theme];
      assert.equal(variable(block, token), swatch.fg, token + " fg " + theme);
      assert.equal(variable(block, token + "-bg"), swatch.bg, token + " bg " + theme);
      assert.ok(contrastRatio(swatch.fg, swatch.bg) >= 4.5, token + " sobre su fondo en " + theme);
      assert.ok(contrastRatio(swatch.fg, surfaces[theme]) >= 4.5, token + " sobre la superficie en " + theme);
    }
  }
  assert.equal(Math.round(contrastRatio("#000000", "#ffffff")), 21);
});

test("las reglas ignoran mayúsculas y tildes y respetan el tipo de coincidencia", () => {
  assert.equal(normalizeText("  Sesión   de GÝM "), "sesion de gym");
  assert.equal(evaluateCategoryRules({ title: "Sesión de GÝM" }, [rule("a")]), "tiempo_libre");
  assert.equal(evaluateCategoryRules({ title: "Reunión" }, [rule("a", { pattern: "REUNION", categoryId: "profesional" })]), "profesional");
  assert.equal(ruleMatches(rule("p", { matchType: "prefix", pattern: "revisión" }), { title: "Revision semanal" }), true);
  assert.equal(ruleMatches(rule("p", { matchType: "prefix", pattern: "semanal" }), { title: "Revision semanal" }), false);
  assert.equal(ruleMatches(rule("e", { matchType: "exact", pattern: "médico" }), { title: " MEDICO " }), true);
  assert.equal(ruleMatches(rule("e", { matchType: "exact", pattern: "médico" }), { title: "Médico de familia" }), false);
  assert.equal(ruleMatches(rule("s", { matchField: "source", pattern: "trabajo" }), { title: "x", sourceName: "Calendario Trabajo" }), true);
  assert.equal(ruleMatches(rule("s", { matchField: "source", matchType: "exact", pattern: "google" }), { title: "x", sourceProvider: "google" }), true);
  assert.equal(evaluateCategoryRules({ title: "Nada que ver" }, [rule("a")]), null);
});

test("reglas por origen: nombre del calendario o proveedor, y solo los campos reales de la Fase 1", () => {
  assert.deepEqual([...MATCH_FIELDS], ["title", "source"]);
  assert.deepEqual(Object.keys(matchFieldLabels), ["title", "source"]);
  const bySource = rule("s", { matchField: "source", pattern: "Trabajo", categoryId: "profesional" });
  // El nombre del calendario decide aunque el título no diga nada, sin distinguir tildes ni mayúsculas.
  assert.equal(evaluateCategoryRules({ title: "Comida", sourceProvider: "google", sourceName: "Calendario TRABAJÓ" }, [bySource]), "profesional");
  assert.equal(evaluateCategoryRules({ title: "Trabajo pendiente", sourceProvider: "local", sourceName: null }, [bySource]), null);
  assert.equal(evaluateCategoryRules({ title: "Trabajo pendiente" }, [bySource]), null);
  // A falta de nombre, el proveedor también cuenta como origen.
  const byProvider = rule("p", { matchField: "source", matchType: "exact", pattern: "local", categoryId: "personal" });
  assert.equal(evaluateCategoryRules({ title: "x", sourceProvider: "local", sourceName: null }, [byProvider]), "personal");
  assert.equal(evaluateCategoryRules({ title: "x", sourceProvider: "notion", sourceName: "Local de ensayo" }, [byProvider]), null);
  // Una regla por título y otra por origen compiten solo por prioridad.
  const byTitle = rule("t", { pattern: "comida", categoryId: "tiempo_libre", priority: 10 });
  assert.equal(evaluateCategoryRules({ title: "Comida", sourceName: "Trabajo" }, [byTitle, bySource]), "profesional");
  assert.equal(evaluateCategoryRules({ title: "Comida", sourceName: "Trabajo" }, [{ ...byTitle, priority: 500 }, bySource]), "tiempo_libre");
  // "attendee" no existe todavía: una regla antigua con ese campo no coincide con nada ni rompe la evaluación.
  const legacy = rule("l", { matchField: "attendee" as MatchField, pattern: "x" });
  assert.equal(ruleMatches(legacy, { title: "x", sourceName: "x", sourceProvider: "x" }), false);
  assert.equal(evaluateCategoryRules({ title: "gym" }, [legacy, rule("a")]), "tiempo_libre");
});

test("la prioridad 0 es un valor válido y no se confunde con el campo vacío", () => {
  assert.equal(DEFAULT_RULE_PRIORITY, 100);
  assert.equal(parseRulePriority("0"), 0);
  assert.equal(parseRulePriority(" 0 "), 0);
  assert.equal(parseRulePriority(0), 0);
  assert.equal(parseRulePriority("-25"), -25);
  assert.equal(parseRulePriority("750"), 750);
  for (const empty of ["", "   ", null, undefined]) assert.equal(parseRulePriority(empty), 100, JSON.stringify(empty));
  // Lo que no es un número se deja pasar tal cual para que el servidor lo rechace con su mensaje.
  assert.ok(Number.isNaN(parseRulePriority("alta")));
  // Con prioridad 0 la regla pierde frente a la de 100 y gana a una negativa.
  const zero = rule("cero", { priority: parseRulePriority("0"), categoryId: "personal" });
  assert.equal(evaluateCategoryRules({ title: "gym" }, [zero, rule("normal", { categoryId: "profesional" })]), "profesional");
  assert.equal(evaluateCategoryRules({ title: "gym" }, [zero, rule("negativa", { priority: -1, categoryId: "profesional" })]), "personal");
  assert.deepEqual(sortRules([rule("negativa", { priority: -1 }), zero, rule("normal")]).map(r => r.id), ["normal", "cero", "negativa"]);
});

test("prioridad descendente con desempate determinista e ignorando reglas apagadas o vacías", () => {
  const rules = [
    rule("baja", { priority: 10, categoryId: "personal" }),
    rule("alta", { priority: 200, categoryId: "profesional" }),
    rule("apagada", { priority: 900, categoryId: "personal", enabled: false }),
    rule("vacia", { priority: 800, categoryId: "personal", pattern: "   " }),
  ];
  assert.equal(evaluateCategoryRules({ title: "gym" }, rules), "profesional");
  assert.equal(evaluateCategoryRules({ title: "gym" }, [...rules].reverse()), "profesional");
  const tie = [rule("b", { createdAt: "2026-01-02T00:00:00.000Z", categoryId: "personal" }), rule("z", { createdAt: "2026-01-01T00:00:00.000Z", categoryId: "profesional" })];
  assert.equal(evaluateCategoryRules({ title: "gym" }, tie), "profesional");
  assert.deepEqual(sortRules([rule("b"), rule("a")]).map(r => r.id), ["a", "b"]);
});

test("categoryLocked impide sobrescribir una categoría fijada a mano", () => {
  const rules = [rule("a")];
  assert.equal(evaluateCategoryRules({ title: "gym", categoryId: "profesional", categoryLocked: true }, rules), "profesional");
  assert.equal(evaluateCategoryRules({ title: "gym", categoryId: "profesional", categoryLocked: false }, rules), "tiempo_libre");
  // Bloqueado pero sin categoría: las reglas todavía pueden clasificarlo.
  assert.equal(evaluateCategoryRules({ title: "gym", categoryId: null, categoryLocked: true }, rules), "tiempo_libre");
});

test("categoryBreakdown suma totales, porcentajes exactos y sin clasificar", () => {
  const items = [{ categoryId: "profesional" }, { categoryId: "profesional" }, { categoryId: "personal" }, { categoryId: null }, {}, { categoryId: "borrada" }];
  const result = categoryBreakdown(items, DEFAULT_CATEGORIES);
  assert.equal(result.total, 6);
  assert.deepEqual(result.categories.map(e => [e.category.slug, e.count]), [["profesional", 2], ["personal", 1], ["tiempo_libre", 0]]);
  assert.equal(result.unclassified.count, 3);
  assert.equal(result.categories.reduce((sum, e) => sum + e.percent, 0) + result.unclassified.percent, 100);
  const thirds = categoryBreakdown([{ categoryId: "profesional" }, { categoryId: "personal" }, { categoryId: "tiempo_libre" }], DEFAULT_CATEGORIES);
  assert.deepEqual(thirds.categories.map(e => e.percent), [34, 33, 33]);
  const empty = categoryBreakdown([], DEFAULT_CATEGORIES);
  assert.deepEqual([empty.total, empty.unclassified.percent, ...empty.categories.map(e => e.percent)], [0, 0, 0, 0, 0]);
});

test("isCalendarItem acepta los campos opcionales de categoría y origen y rechaza tipos incorrectos", () => {
  const base: CalendarItem = { id: "a", title: "Tarea", kind: "task", status: "open", certainty: "confirmed" };
  assert.ok(isCalendarItem(base));
  assert.ok(isCalendarItem({ ...base, categoryId: null, sourceName: null }));
  assert.ok(isCalendarItem({ ...base, categoryId: "personal", categoryLocked: true, sourceProvider: "google", sourceName: "Trabajo" }));
  assert.equal(isCalendarItem({ ...base, categoryId: 7 }), false);
  assert.equal(isCalendarItem({ ...base, categoryId: "  " }), false);
  assert.equal(isCalendarItem({ ...base, categoryLocked: "sí" }), false);
  assert.equal(isCalendarItem({ ...base, sourceProvider: "outlook" }), false);
  assert.equal(isCalendarItem({ ...base, sourceName: 3 }), false);
});

// Dominio puro de categorías de vida y reglas deterministas. Sin E/S ni dependencias de servidor.
export const COLOR_TOKENS = ["sky", "violet", "mint", "peach", "lime", "rose"] as const;
export type ColorToken = (typeof COLOR_TOKENS)[number];
export const CATEGORY_ICONS = ["briefcase", "user", "sparkles", "heart", "home", "star", "book", "dumbbell", "music", "plane", "users"] as const;
export type CategoryIcon = (typeof CATEGORY_ICONS)[number];
// Solo los campos que agenda_items guarda hoy. Los asistentes llegarán con los conectores de calendario.
export const MATCH_FIELDS = ["title", "source"] as const;
export type MatchField = (typeof MATCH_FIELDS)[number];
export const DEFAULT_RULE_PRIORITY = 100;
export const MATCH_TYPES = ["contains", "prefix", "exact"] as const;
export type MatchType = (typeof MATCH_TYPES)[number];

export interface LifeCategory {
  id: string;
  slug: string;
  label: string;
  colorToken: ColorToken;
  icon: string;
  isDefault: boolean;
  sortOrder: number;
}
export interface CategoryRule {
  id: string;
  categoryId: string;
  matchField: MatchField;
  matchType: MatchType;
  pattern: string;
  priority: number;
  enabled: boolean;
  createdAt?: string;
}
// Lo mínimo que necesita el motor para clasificar un elemento.
export interface RuleSubject {
  title: string;
  categoryId?: string | null;
  categoryLocked?: boolean | null;
  sourceProvider?: string | null;
  sourceName?: string | null;
}

// En el catálogo base local el id coincide con el slug. El servidor genera ids propios por usuario.
export const DEFAULT_CATEGORIES: readonly LifeCategory[] = [
  { id: "profesional", slug: "profesional", label: "Profesional", colorToken: "sky", icon: "briefcase", isDefault: true, sortOrder: 0 },
  { id: "personal", slug: "personal", label: "Personal", colorToken: "violet", icon: "user", isDefault: true, sortOrder: 1 },
  { id: "tiempo_libre", slug: "tiempo_libre", label: "Tiempo libre", colorToken: "mint", icon: "sparkles", isDefault: true, sortOrder: 2 },
];

export const matchFieldLabels: Record<MatchField, string> = { title: "título", source: "origen" };
export const matchTypeLabels: Record<MatchType, string> = { contains: "contiene", prefix: "empieza por", exact: "es exactamente" };
export const colorLabels: Record<ColorToken, string> = {
  sky: "Azul cielo", violet: "Violeta", mint: "Menta", peach: "Melocotón", lime: "Lima", rose: "Rosa",
};

// Espejo de las variables de globals.css. categories.test.ts comprueba que ambos coinciden y cumplen AA.
type Swatch = { fg: string; bg: string };
export const CATEGORY_PALETTE: Record<ColorToken, { dark: Swatch; light: Swatch }> = {
  sky: { dark: { fg: "#a4cdf9", bg: "#1d2b3c" }, light: { fg: "#305a85", bg: "#e4eff9" } },
  violet: { dark: { fg: "#c3b1fa", bg: "#292338" }, light: { fg: "#604293", bg: "#eee9f6" } },
  mint: { dark: { fg: "#a6d9ba", bg: "#213028" }, light: { fg: "#325e43", bg: "#e3f0e5" } },
  peach: { dark: { fg: "#f1b58f", bg: "#332720" }, light: { fg: "#814521", bg: "#f8eadd" } },
  lime: { dark: { fg: "#c4f18a", bg: "#242d22" }, light: { fg: "#405f1b", bg: "#e5efda" } },
  rose: { dark: { fg: "#f7a8c1", bg: "#38202a" }, light: { fg: "#8c2a4c", bg: "#fbe9ef" } },
};

function luminance(hex: string) {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) throw new Error("Color hexadecimal no válido.");
  const channels = [0, 2, 4].map(offset => parseInt(match[1].slice(offset, offset + 2), 16) / 255)
    .map(value => (value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4)));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
export function contrastRatio(first: string, second: string) {
  const a = luminance(first), b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function isColorToken(value: unknown): value is ColorToken {
  return typeof value === "string" && (COLOR_TOKENS as readonly string[]).includes(value);
}
// Comparación insensible a mayúsculas, tildes y espacios repetidos.
export function normalizeText(value: string) {
  return value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}
export function slugify(label: string) {
  return normalizeText(label).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
}

function ruleOrder(a: CategoryRule, b: CategoryRule) {
  if (a.priority !== b.priority) return b.priority - a.priority;
  const createdA = a.createdAt ?? "", createdB = b.createdAt ?? "";
  if (createdA !== createdB) return createdA < createdB ? -1 : 1;
  return a.id < b.id ? -1 : Number(a.id > b.id);
}
export function sortRules(rules: readonly CategoryRule[]) { return [...rules].sort(ruleOrder); }

// Prioridad escrita en el formulario. Vacío significa la prioridad por defecto y "0" es un cero válido.
export function parseRulePriority(raw: unknown): number {
  const text = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
  return text === "" ? DEFAULT_RULE_PRIORITY : Number(text);
}

function candidates(subject: RuleSubject, field: MatchField): string[] {
  if (field === "title") return [subject.title];
  // El origen es el nombre del calendario o, a falta de nombre, su proveedor (local, google, notion).
  if (field === "source") return [subject.sourceName, subject.sourceProvider].filter((v): v is string => typeof v === "string");
  // Un campo desconocido, por ejemplo una regla antigua, no coincide con nada.
  return [];
}
export function ruleMatches(rule: CategoryRule, subject: RuleSubject) {
  const pattern = normalizeText(rule.pattern);
  if (!rule.enabled || !pattern) return false;
  return candidates(subject, rule.matchField).map(normalizeText).some(text =>
    rule.matchType === "exact" ? text === pattern
      : rule.matchType === "prefix" ? text.startsWith(pattern) : text.includes(pattern));
}

// Devuelve la categoría que corresponde al elemento. null significa que ninguna regla opina.
export function evaluateCategoryRules(item: RuleSubject, rules: readonly CategoryRule[]): string | null {
  if (item.categoryLocked === true && item.categoryId) return item.categoryId;
  for (const rule of sortRules(rules)) if (ruleMatches(rule, item)) return rule.categoryId;
  return null;
}

export interface BreakdownEntry { category: LifeCategory; count: number; percent: number }
export interface CategoryBreakdown {
  total: number;
  categories: BreakdownEntry[];
  unclassified: { count: number; percent: number };
}
// Reparte porcentajes enteros que suman exactamente 100 (método del resto mayor).
function wholePercents(counts: number[], total: number) {
  if (!total) return counts.map(() => 0);
  const exact = counts.map(count => (100 * count) / total);
  const result = exact.map(Math.floor);
  const pending = 100 - result.reduce((sum, value) => sum + value, 0);
  exact.map((value, index) => ({ index, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index)
    .slice(0, pending).forEach(entry => { result[entry.index] += 1; });
  return result;
}
export function categoryBreakdown(items: readonly { categoryId?: string | null }[], categories: readonly LifeCategory[]): CategoryBreakdown {
  const ordered = [...categories].sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : Number(a.id > b.id)));
  const counts = new Map(ordered.map(category => [category.id, 0]));
  let unclassified = 0;
  for (const item of items) {
    const id = item.categoryId;
    if (id && counts.has(id)) counts.set(id, counts.get(id)! + 1);
    else unclassified += 1;
  }
  const values = [...ordered.map(category => counts.get(category.id)!), unclassified];
  const percents = wholePercents(values, items.length);
  return {
    total: items.length,
    categories: ordered.map((category, index) => ({ category, count: values[index], percent: percents[index] })),
    unclassified: { count: unclassified, percent: percents[ordered.length] },
  };
}

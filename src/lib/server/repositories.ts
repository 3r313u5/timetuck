// Repositorios SQL. Toda función recibe el userId autenticado y toda consulta filtra por user_id.
import { randomUUID } from "node:crypto";
import { DEFAULT_ZONE, addDays, diffCalendarItemPatch, isCalendarItem, validZone } from "../calendar-model.ts";
import { withAccountTransaction } from "./account-transaction.ts";
import type { CalendarItem, RemoteConflictSnapshot, Schedule, SyncStatus } from "../calendar-model.ts";
import { CATEGORY_ICONS, DEFAULT_RULE_PRIORITY, MATCH_FIELDS, MATCH_TYPES, evaluateCategoryRules, isColorToken, slugify } from "../categories.ts";
import type { CategoryRule, ColorToken, LifeCategory, MatchField, MatchType, RuleSubject } from "../categories.ts";
import { defaultLimitsForTier, evaluateQuota, isQuotaTier, isRole, isVoiceProvider, limitFor, validDailyLimit } from "../quotas.ts";
import type { QuotaDecision, QuotaKind } from "../quotas.ts";
import { USER_COLUMNS, agendaCacheKey, isOwnerEmail, isoTime, mapUser, revokeUserSessions } from "./auth.ts";
import type { AppUser } from "./auth.ts";
import type { AppContext } from "./context.ts";
import type { SqlExecutor } from "./db.ts";
import { HttpError } from "./http.ts";
import type { SyncLogView } from "../connectors.ts";
import { mapSyncLog, prepareExternalCreate, pushExternalDelete, pushExternalUpdate } from "./sync-service.ts";

type Row = Record<string, unknown>;
type Input = Record<string, unknown>;
const AGENDA_CACHE_TTL_SECONDS = 60;
const MAX_ITEMS = 500, MAX_CATEGORIES = 24, MAX_RULES = 100;
const notFound = (what: string) => new HttpError(404, what + " no existe o no pertenece a tu cuenta.", "not_found");
const invalid = (message: string) => new HttpError(400, message, "invalid");
const has = (input: Input, key: string) => Object.hasOwn(input, key);

// ---------- Agenda ----------
export const ITEM_COLUMNS = `id, title, kind, status, certainty, category_id, category_locked, source_provider, source_name,
  source_id, external_id, external_etag, external_updated_at, sync_status, sync_error, conflict_remote_json,
  schedule_precision, schedule_start, schedule_end, schedule_zone, schedule_end_exclusive, deadline,
  deadline_zone, estimate_minutes, busy, revision`;
export type AgendaRow = Record<string, unknown>;
function parseConflict(raw: unknown): RemoteConflictSnapshot | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as RemoteConflictSnapshot | null;
    return parsed && typeof parsed === "object" && typeof parsed.title === "string" ? parsed : null;
  } catch { return null; }
}
// Las lecturas antiguas y las de planificación comparten la representación de agenda.
export function mapAgendaItemRow(row: AgendaRow): CalendarItem {
  const item: CalendarItem = {
    id: String(row.id), title: String(row.title), kind: row.kind as CalendarItem["kind"], status: row.status as CalendarItem["status"],
    certainty: row.certainty as CalendarItem["certainty"], categoryId: (row.category_id as string | null) ?? null,
    categoryLocked: row.category_locked === true, sourceProvider: row.source_provider as CalendarItem["sourceProvider"],
    sourceName: (row.source_name as string | null) ?? null,
  };
  if (row.source_id) {
    item.sourceId = String(row.source_id);
    item.externalId = (row.external_id as string | null) ?? null;
    item.externalEtag = (row.external_etag as string | null) ?? null;
    item.externalUpdatedAt = row.external_updated_at ? isoTime(row.external_updated_at) : null;
    item.syncStatus = ((row.sync_status as SyncStatus | null) ?? "synced");
    item.syncError = (row.sync_error as string | null) ?? null;
    item.conflictRemote = parseConflict(row.conflict_remote_json);
  }
  if (row.schedule_precision) {
    item.schedule = {
      precision: row.schedule_precision as Schedule["precision"], start: String(row.schedule_start),
      end: (row.schedule_end as string | null) ?? null, timeZone: String(row.schedule_zone), endExclusive: row.schedule_end_exclusive === true,
    };
  }
  if (row.deadline) item.deadline = String(row.deadline);
  if (row.deadline_zone && item.deadline) item.deadlineZone = String(row.deadline_zone);
  if (item.kind === "task" && row.estimate_minutes != null) item.estimateMinutes = Number(row.estimate_minutes);
  if (item.kind === "event" && row.busy != null) item.busy = row.busy === true;
  if (row.revision != null) item.revision = Number(row.revision);
  return item;
}
const mapItem = mapAgendaItemRow;
const isSynced = (item: CalendarItem) => !!item.sourceId && !!item.externalId && item.sourceProvider !== "local";

// Construye un elemento válido a partir de la entrada del cliente y, al editar, del elemento actual.
// El id y el origen los decide siempre el servidor.
function draftItem(input: Input, base?: CalendarItem): CalendarItem {
  const pick = <K extends keyof CalendarItem>(key: K) => (has(input, key) ? input[key] : base?.[key]) as CalendarItem[K];
  const draft: CalendarItem = {
    id: base?.id ?? "nuevo", title: typeof pick("title") === "string" ? pick("title").trim() : "",
    kind: pick("kind"), status: pick("status") ?? "open", certainty: pick("certainty") ?? "confirmed",
    schedule: pick("schedule") ?? null, deadline: pick("deadline") ?? null,
    sourceProvider: base?.sourceProvider ?? "local", sourceName: base?.sourceName ?? null,
  };
  if (draft.deadline) draft.deadlineZone = pick("deadlineZone") ?? null;
  if (draft.kind === "task" || has(input, "estimateMinutes")) draft.estimateMinutes = pick("estimateMinutes") ?? null;
  if (draft.kind === "event") draft.busy = pick("busy") ?? true;
  if (!isCalendarItem(draft) || draft.title.length > 180) throw invalid("Revisa los datos del elemento: título, tipo, fechas y zona horaria.");
  const s = draft.schedule;
  // Solo se conservan los campos conocidos de la planificación.
  if (s) draft.schedule = { precision: s.precision, start: s.start, end: s.end ?? null, timeZone: s.timeZone, endExclusive: s.endExclusive };
  return draft;
}
function categoryInput(input: Input): string | null | undefined {
  if (!has(input, "categoryId")) return undefined;
  const value = input.categoryId;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 80) throw invalid("Categoría no válida.");
  return value;
}

function sourceInput(input: Input): string | null {
  if (!has(input, "sourceId") || input.sourceId === null || input.sourceId === "") return null;
  if (typeof input.sourceId !== "string" || input.sourceId.length > 80) throw invalid("Calendario de destino no válido.");
  return input.sourceId;
}

async function ownedCategoryIds(db: SqlExecutor, userId: string) {
  return new Set((await db.query<{ id: string }>(`SELECT id FROM life_categories WHERE user_id = $1`, [userId])).map(row => row.id));
}
async function assertOwnCategory(db: SqlExecutor, userId: string, categoryId: string) {
  if (!(await db.query(`SELECT 1 FROM life_categories WHERE id = $1 AND user_id = $2`, [categoryId, userId])).length) throw notFound("La categoría");
}
async function deadlineZone(db: SqlExecutor, userId: string, item: CalendarItem) {
  if (!item.deadline) return null;
  if (item.deadlineZone) return item.deadlineZone;
  const [user] = await db.query<{ default_zone: string }>("SELECT default_zone FROM users WHERE id=$1", [userId]);
  return validZone(user.default_zone) ? user.default_zone : DEFAULT_ZONE;
}

async function insertItem(db: SqlExecutor, userId: string, item: CalendarItem, now: Date) {
  const s = item.schedule;
  const rows = await db.query<Row>(
    `INSERT INTO agenda_items (id, user_id, title, kind, status, certainty, category_id, category_locked, source_provider, source_name,
       schedule_precision, schedule_start, schedule_end, schedule_zone, schedule_end_exclusive, deadline, created_at, updated_at,
       source_id, external_id, external_etag, external_updated_at, deadline_zone, estimate_minutes, busy)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $17, $18, $19, $20, $21, $22, $23, $24) RETURNING ${ITEM_COLUMNS}`,
    [item.id, userId, item.title, item.kind, item.status, item.certainty, item.categoryId ?? null, item.categoryLocked === true,
      item.sourceProvider ?? "local", item.sourceName ?? null, s?.precision ?? null, s?.start ?? null, s?.end ?? null,
      s?.timeZone ?? null, s ? s.endExclusive : null, item.deadline ?? null, now.toISOString(),
      item.sourceId ?? null, item.externalId ?? null, item.externalEtag ?? null, item.externalUpdatedAt ?? null,
      await deadlineZone(db, userId, item), item.estimateMinutes ?? null, item.busy ?? true]);
  return mapItem(rows[0]);
}
const invalidateAgenda = (ctx: AppContext, userId: string) => ctx.cache.del(agendaCacheKey(userId));
// Lo que ven las reglas de un elemento. El origen viaja siempre, también el nombre del calendario.
const ruleSubject = (item: CalendarItem): RuleSubject => ({
  title: item.title, categoryId: item.categoryId ?? null, categoryLocked: item.categoryLocked === true,
  sourceProvider: item.sourceProvider ?? "local", sourceName: item.sourceName ?? null,
});
const classify = (item: CalendarItem, rules: readonly CategoryRule[]) => evaluateCategoryRules(ruleSubject(item), rules);

// Lectura directa de un elemento. Uno ajeno responde igual que uno inexistente.
export async function getItem(ctx: AppContext, userId: string, id: string): Promise<CalendarItem> {
  const rows = await ctx.db.query<Row>(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE id = $1 AND user_id = $2`, [id, userId]);
  if (!rows[0]) throw notFound("El elemento");
  return mapItem(rows[0]);
}

export async function readAgendaItems(db: SqlExecutor, userId: string): Promise<CalendarItem[]> {
  const rows = await db.query<Row>(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE user_id = $1 ORDER BY created_at, id`, [userId]);
  return rows.map(mapItem);
}

export async function listItems(ctx: AppContext, userId: string): Promise<CalendarItem[]> {
  const key = agendaCacheKey(userId);
  const cached = await ctx.cache.get(key);
  if (cached) {
    try { return JSON.parse(cached) as CalendarItem[]; } catch { /* Entrada ilegible: se consulta la base de datos. */ }
  }
  const items = await readAgendaItems(ctx.db, userId);
  await ctx.cache.set(key, JSON.stringify(items), AGENDA_CACHE_TTL_SECONDS);
  return items;
}

// El tope de la agenda cuenta solo lo creado en TimeTuck: lo que llega de un calendario conectado no lo consume,
// tampoco las copias que se conservan al desconectarlo (sin origen, pero con su id externo).
async function assertItemRoom(db: SqlExecutor, userId: string) {
  const count = await db.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM agenda_items WHERE user_id = $1 AND source_id IS NULL AND external_id IS NULL`, [userId]);
  if (count[0].total >= MAX_ITEMS) throw new HttpError(409, "Has alcanzado el máximo de elementos de la agenda.", "limit");
}
const needsRequest = () => new HttpError(500, "Falta el contexto de la petición para sincronizar.", "internal");

// Con sourceId el evento se crea primero en el calendario externo y después se guarda enlazado a él.
export async function createItem(ctx: AppContext, userId: string, input: Input, request?: Request): Promise<CalendarItem> {
  const draft = { ...draftItem(input), id: randomUUID() };
  const chosen = categoryInput(input) ?? null;
  const sourceId = sourceInput(input);
  let sourceDefaultCategory: string | null = null;
  if (sourceId) {
    if (!request) throw needsRequest();
    if (draft.kind !== "event" || !draft.schedule) throw invalid("Solo los eventos con fecha se pueden crear en un calendario conectado.");
    // Todo lo que puede fallar en local se comprueba antes de escribir fuera.
    await assertItemRoom(ctx.db, userId);
    if (chosen) await assertOwnCategory(ctx.db, userId, chosen);
    const external = await prepareExternalCreate(ctx, userId, sourceId, draft, request);
    draft.sourceProvider = external.sourceProvider; draft.sourceName = external.sourceName; draft.sourceId = external.sourceId;
    draft.externalId = external.externalId; draft.externalEtag = external.externalEtag; draft.externalUpdatedAt = external.externalUpdatedAt;
    const source = await ctx.db.query<Row>(`SELECT default_category_id FROM calendar_sources WHERE id = $1 AND user_id = $2`, [sourceId, userId]);
    sourceDefaultCategory = (source[0]?.default_category_id as string | null) ?? null;
  }
  return withAccountTransaction(ctx, userId, async tx => {
    if (!sourceId) await assertItemRoom(tx, userId);
    if (chosen) {
      // Elegida a mano: queda bloqueada frente a las reglas.
      await assertOwnCategory(tx, userId, chosen);
      draft.categoryId = chosen; draft.categoryLocked = true;
    } else {
      draft.categoryLocked = false;
      draft.categoryId = classify(draft, await rulesOf(tx, userId)) ?? sourceDefaultCategory;
    }
    return insertItem(tx, userId, draft, ctx.now());
  });
}

// Aplica la entrada del cliente sobre el elemento actual, con la misma política de categorías que al crear.
async function nextItem(db: SqlExecutor, userId: string, base: CalendarItem, input: Input): Promise<CalendarItem> {
  const next = draftItem(input, base);
  const chosen = categoryInput(input);
  next.categoryId = base.categoryId ?? null; next.categoryLocked = base.categoryLocked === true;
  if (chosen !== undefined) {
    if (chosen) await assertOwnCategory(db, userId, chosen);
    // Asignar a mano bloquea. Volver a "automática" libera el elemento para las reglas.
    next.categoryId = chosen; next.categoryLocked = chosen !== null;
  }
  return next;
}

export async function updateItem(ctx: AppContext, userId: string, id: string, input: Input, request?: Request): Promise<CalendarItem> {
  // Un elemento enlazado se escribe antes en el calendario externo, fuera de la transacción: la llamada de red
  // no retiene bloqueos y un conflicto (412) deja el elemento marcado y corta aquí con 409.
  const peek = await ctx.db.query<Row>(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE id = $1 AND user_id = $2`, [id, userId]);
  if (!peek[0]) throw notFound("El elemento");
  const before = mapItem(peek[0]);
  let pushed: Awaited<ReturnType<typeof pushExternalUpdate>> = null;
  if (isSynced(before)) {
    if (!request) throw needsRequest();
    pushed = await pushExternalUpdate(ctx, userId, before, await nextItem(ctx.db, userId, before, input), request,
      typeof input.baseEtag === "string" ? input.baseEtag : null);
  }
  return withAccountTransaction(ctx, userId, async tx => {
    const current = await tx.query<Row>(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE id = $1 AND user_id = $2 FOR UPDATE`, [id, userId]);
    if (!current[0]) throw notFound("El elemento");
    const base = mapItem(current[0]);
    if ((isSynced(before) || isSynced(base)) && before.revision !== base.revision) {
      throw new HttpError(409, "El elemento cambió durante la sincronización. Actualiza la agenda.", "sync_stale");
    }
    const next = await nextItem(tx, userId, base, input);
    if (!pushed && next.categoryLocked === base.categoryLocked && !Object.keys(diffCalendarItemPatch(base, next)).length) {
      return base;
    }
    if (base.kind === "task" && next.kind !== "task") {
      await tx.query("UPDATE reservations SET task_id=NULL WHERE user_id=$1 AND task_id=$2", [userId,id]);
      await tx.query("UPDATE measurements SET task_id=NULL WHERE user_id=$1 AND task_id=$2", [userId,id]);
    }
    const s = next.schedule;
    const rows = await tx.query<Row>(
      `UPDATE agenda_items SET title = $3, kind = $4, status = $5, certainty = $6, category_id = $7, category_locked = $8,
         schedule_precision = $9, schedule_start = $10, schedule_end = $11, schedule_zone = $12, schedule_end_exclusive = $13,
         deadline = $14, updated_at = $15, deadline_zone = $19, estimate_minutes = $20, busy = $21,
         external_etag = CASE WHEN $16 THEN $17 ELSE external_etag END,
         external_updated_at = CASE WHEN $16 THEN $18::timestamptz ELSE external_updated_at END,
         sync_status = CASE WHEN $16 THEN 'synced' ELSE sync_status END,
         sync_error = CASE WHEN $16 THEN NULL ELSE sync_error END,
         conflict_remote_json = CASE WHEN $16 THEN NULL ELSE conflict_remote_json END
       WHERE id = $1 AND user_id = $2 RETURNING ${ITEM_COLUMNS}`,
      [id, userId, next.title, next.kind, next.status, next.certainty, next.categoryId, next.categoryLocked, s?.precision ?? null,
        s?.start ?? null, s?.end ?? null, s?.timeZone ?? null, s ? s.endExclusive : null, next.deadline ?? null, ctx.now().toISOString(),
        pushed !== null, pushed?.externalEtag ?? null, pushed?.externalUpdatedAt ?? null,
        await deadlineZone(tx, userId, next), next.estimateMinutes ?? null, next.busy ?? true]);
    return mapItem(rows[0]);
  });
}

export async function deleteItem(ctx: AppContext, userId: string, id: string, request?: Request, baseEtag?: string | null): Promise<void> {
  const current = await ctx.db.query<Row>(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE id = $1 AND user_id = $2`, [id, userId]);
  if (!current[0]) throw notFound("El elemento");
  const base = mapItem(current[0]);
  if (isSynced(base)) {
    if (!request) throw needsRequest();
    // Solo lectura responde 409 source_readonly; un cambio concurrente en Google, 409 sync_conflict.
    // Y si el cliente borra sobre una versión que ya no es la última recibida de Google, 409 sync_stale.
    await pushExternalDelete(ctx, userId, base, request, baseEtag);
  }
  await withAccountTransaction(ctx, userId, async tx => {
    const [row] = await tx.query<Row>(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE id=$1 AND user_id=$2 FOR UPDATE`, [id, userId]);
    if (!row) throw notFound("El elemento");
    const locked = mapItem(row);
    if ((isSynced(base) || isSynced(locked)) && base.revision !== locked.revision) {
      throw new HttpError(409, "El elemento cambió durante la sincronización. Actualiza la agenda.", "sync_stale");
    }
    await tx.query("DELETE FROM agenda_items WHERE id=$1 AND user_id=$2", [id, userId]);
  });
}

// Sustituye la agenda local del usuario. Los ids recibidos se descartan y se generan nuevos.
// Los elementos sincronizados desde un calendario externo no se tocan: «Cargar demo» y «Vaciar agenda»
// nunca borran eventos de Google. Devuelve la agenda completa resultante.
export async function replaceItems(ctx: AppContext, userId: string, rawItems: unknown): Promise<CalendarItem[]> {
  if (!Array.isArray(rawItems) || rawItems.length > MAX_ITEMS) throw invalid("La agenda enviada no es válida.");
  const drafts = rawItems.map(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("La agenda enviada no es válida.");
    const input = raw as Input;
    return { draft: draftItem(input), category: categoryInput(input) ?? null, locked: input.categoryLocked === true };
  });
  return withAccountTransaction(ctx, userId, async tx => {
    const owned = await ownedCategoryIds(tx, userId);
    const rules = await rulesOf(tx, userId);
    await tx.query(`DELETE FROM agenda_items WHERE user_id = $1 AND source_provider = 'local' AND external_id IS NULL`, [userId]);
    for (const { draft, category, locked } of drafts) {
      const known = category && owned.has(category) ? category : null;
      const item = { ...draft, id: randomUUID(), categoryId: known ?? classify(draft, rules), categoryLocked: known !== null && locked };
      await insertItem(tx, userId, item, ctx.now());
    }
    return readAgendaItems(tx, userId);
  });
}

// ---------- Categorías ----------
const CATEGORY_COLUMNS = `id, slug, label, color_token, icon, is_default, sort_order`;
function mapCategory(row: Row): LifeCategory {
  return { id: String(row.id), slug: String(row.slug), label: String(row.label), colorToken: row.color_token as ColorToken,
    icon: String(row.icon), isDefault: row.is_default === true, sortOrder: Number(row.sort_order) };
}
function categoryFields(input: Input, partial: boolean) {
  const fields: { label?: string; colorToken?: ColorToken; icon?: string; sortOrder?: number } = {};
  if (!partial || has(input, "label")) {
    const label = typeof input.label === "string" ? input.label.replace(/\s+/g, " ").trim() : "";
    if (!label || label.length > 40 || !slugify(label)) throw invalid("Escribe un nombre de categoría de hasta 40 caracteres.");
    fields.label = label;
  }
  if (!partial || has(input, "colorToken")) {
    if (!isColorToken(input.colorToken)) throw invalid("Elige un color de la paleta.");
    fields.colorToken = input.colorToken;
  }
  if (has(input, "icon")) {
    if (typeof input.icon !== "string" || !(CATEGORY_ICONS as readonly string[]).includes(input.icon)) throw invalid("Icono no válido.");
    fields.icon = input.icon;
  }
  if (has(input, "sortOrder")) {
    if (typeof input.sortOrder !== "number" || !Number.isInteger(input.sortOrder) || Math.abs(input.sortOrder) > 10_000) throw invalid("Orden no válido.");
    fields.sortOrder = input.sortOrder;
  }
  return fields;
}

export async function listCategories(ctx: AppContext, userId: string): Promise<LifeCategory[]> {
  const rows = await ctx.db.query<Row>(`SELECT ${CATEGORY_COLUMNS} FROM life_categories WHERE user_id = $1 ORDER BY sort_order, created_at, id`, [userId]);
  return rows.map(mapCategory);
}

export async function getCategory(ctx: AppContext, userId: string, id: string): Promise<LifeCategory> {
  const rows = await ctx.db.query<Row>(`SELECT ${CATEGORY_COLUMNS} FROM life_categories WHERE id = $1 AND user_id = $2`, [id, userId]);
  if (!rows[0]) throw notFound("La categoría");
  return mapCategory(rows[0]);
}

export async function createCategory(ctx: AppContext, userId: string, input: Input): Promise<LifeCategory> {
  const fields = categoryFields(input, false);
  const slug = slugify(fields.label!);
  const category = await ctx.db.transaction(async tx => {
    const existing = await tx.query<{ slug: string; sort_order: number }>(`SELECT slug, sort_order FROM life_categories WHERE user_id = $1`, [userId]);
    if (existing.length >= MAX_CATEGORIES) throw new HttpError(409, "Has alcanzado el máximo de categorías.", "limit");
    if (existing.some(row => row.slug === slug)) throw new HttpError(409, "Ya tienes una categoría con ese nombre.", "duplicate");
    const sortOrder = fields.sortOrder ?? existing.reduce((max, row) => Math.max(max, Number(row.sort_order)), -1) + 1;
    const rows = await tx.query<Row>(
      `INSERT INTO life_categories (id, user_id, slug, label, color_token, icon, is_default, sort_order, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7, $8) RETURNING ${CATEGORY_COLUMNS}`,
      [randomUUID(), userId, slug, fields.label, fields.colorToken, fields.icon ?? "star", sortOrder, ctx.now().toISOString()]);
    return mapCategory(rows[0]);
  });
  await invalidateAgenda(ctx, userId);
  return category;
}

export async function updateCategory(ctx: AppContext, userId: string, id: string, input: Input): Promise<LifeCategory> {
  const fields = categoryFields(input, true);
  // El slug es el identificador estable de la categoría y no cambia al renombrarla.
  const rows = await ctx.db.query<Row>(
    `UPDATE life_categories SET label = COALESCE($3, label), color_token = COALESCE($4, color_token), icon = COALESCE($5, icon),
       sort_order = COALESCE($6, sort_order)
     WHERE id = $1 AND user_id = $2 RETURNING ${CATEGORY_COLUMNS}`,
    [id, userId, fields.label ?? null, fields.colorToken ?? null, fields.icon ?? null, fields.sortOrder ?? null]);
  if (!rows[0]) throw notFound("La categoría");
  await invalidateAgenda(ctx, userId);
  return mapCategory(rows[0]);
}

export async function deleteCategory(ctx: AppContext, userId: string, id: string): Promise<void> {
  await withAccountTransaction(ctx, userId, async tx => {
    const rows = await tx.query<Row>(`SELECT is_default FROM life_categories WHERE id = $1 AND user_id = $2 FOR UPDATE`, [id, userId]);
    if (!rows[0]) throw notFound("La categoría");
    if (rows[0].is_default === true) throw new HttpError(409, "Las categorías base no se pueden eliminar.", "default_category");
    // Sus elementos pasan a "sin clasificar" y vuelven a quedar disponibles para las reglas.
    await tx.query(`UPDATE agenda_items SET category_id = NULL, category_locked = FALSE WHERE user_id = $1 AND category_id = $2`, [userId, id]);
    await tx.query(`DELETE FROM life_categories WHERE id = $1 AND user_id = $2`, [id, userId]);
  });
}

// ---------- Reglas ----------
const RULE_COLUMNS = `id, category_id, match_field, match_type, pattern, priority, enabled, created_at`;
function mapRule(row: Row): CategoryRule {
  return { id: String(row.id), categoryId: String(row.category_id), matchField: row.match_field as MatchField,
    matchType: row.match_type as MatchType, pattern: String(row.pattern), priority: Number(row.priority),
    enabled: row.enabled === true, createdAt: isoTime(row.created_at) };
}
async function rulesOf(db: SqlExecutor, userId: string): Promise<CategoryRule[]> {
  const rows = await db.query<Row>(`SELECT ${RULE_COLUMNS} FROM category_rules WHERE user_id = $1 ORDER BY priority DESC, created_at, id`, [userId]);
  return rows.map(mapRule);
}
// Reglas del usuario para clasificar lo que entra por sincronización, dentro de la transacción de quien llama.
export function listRulesForSync(db: SqlExecutor, userId: string): Promise<CategoryRule[]> { return rulesOf(db, userId); }
function ruleFields(input: Input, partial: boolean) {
  const fields: Partial<Omit<CategoryRule, "id" | "createdAt">> = {};
  if (!partial || has(input, "categoryId")) {
    if (typeof input.categoryId !== "string" || !input.categoryId || input.categoryId.length > 80) throw invalid("Elige la categoría de la regla.");
    fields.categoryId = input.categoryId;
  }
  if (!partial || has(input, "matchField")) {
    // Solo los campos que existen en agenda_items. "attendee" llegará con los conectores y hoy se rechaza.
    if (!(MATCH_FIELDS as readonly unknown[]).includes(input.matchField)) throw invalid("Campo de la regla no válido. Usa título u origen.");
    fields.matchField = input.matchField as MatchField;
  }
  if (!partial || has(input, "matchType")) {
    if (!(MATCH_TYPES as readonly unknown[]).includes(input.matchType)) throw invalid("Tipo de coincidencia no válido.");
    fields.matchType = input.matchType as MatchType;
  }
  if (!partial || has(input, "pattern")) {
    const pattern = typeof input.pattern === "string" ? input.pattern.replace(/\s+/g, " ").trim() : "";
    if (!pattern || pattern.length > 120) throw invalid("Escribe el texto que debe buscar la regla (hasta 120 caracteres).");
    fields.pattern = pattern;
  }
  if (has(input, "priority")) {
    if (typeof input.priority !== "number" || !Number.isInteger(input.priority) || Math.abs(input.priority) > 10_000) throw invalid("Prioridad no válida.");
    fields.priority = input.priority;
  }
  if (has(input, "enabled")) {
    if (typeof input.enabled !== "boolean") throw invalid("Estado de la regla no válido.");
    fields.enabled = input.enabled;
  }
  return fields;
}

export function listRules(ctx: AppContext, userId: string) { return rulesOf(ctx.db, userId); }

export async function getRule(ctx: AppContext, userId: string, id: string): Promise<CategoryRule> {
  const rows = await ctx.db.query<Row>(`SELECT ${RULE_COLUMNS} FROM category_rules WHERE id = $1 AND user_id = $2`, [id, userId]);
  if (!rows[0]) throw notFound("La regla");
  return mapRule(rows[0]);
}

export async function createRule(ctx: AppContext, userId: string, input: Input): Promise<CategoryRule> {
  const fields = ruleFields(input, false);
  return ctx.db.transaction(async tx => {
    await assertOwnCategory(tx, userId, fields.categoryId!);
    const count = await tx.query<{ total: number }>(`SELECT COUNT(*)::int AS total FROM category_rules WHERE user_id = $1`, [userId]);
    if (count[0].total >= MAX_RULES) throw new HttpError(409, "Has alcanzado el máximo de reglas.", "limit");
    const rows = await tx.query<Row>(
      `INSERT INTO category_rules (id, user_id, category_id, match_field, match_type, pattern, priority, enabled, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${RULE_COLUMNS}`,
      [randomUUID(), userId, fields.categoryId, fields.matchField, fields.matchType, fields.pattern, fields.priority ?? DEFAULT_RULE_PRIORITY,
        fields.enabled ?? true, ctx.now().toISOString()]);
    return mapRule(rows[0]);
  });
}

export async function updateRule(ctx: AppContext, userId: string, id: string, input: Input): Promise<CategoryRule> {
  const fields = ruleFields(input, true);
  return ctx.db.transaction(async tx => {
    if (fields.categoryId) await assertOwnCategory(tx, userId, fields.categoryId);
    const rows = await tx.query<Row>(
      `UPDATE category_rules SET category_id = COALESCE($3, category_id), match_field = COALESCE($4, match_field),
         match_type = COALESCE($5, match_type), pattern = COALESCE($6, pattern), priority = COALESCE($7, priority), enabled = COALESCE($8, enabled)
       WHERE id = $1 AND user_id = $2 RETURNING ${RULE_COLUMNS}`,
      [id, userId, fields.categoryId ?? null, fields.matchField ?? null, fields.matchType ?? null, fields.pattern ?? null,
        fields.priority ?? null, fields.enabled ?? null]);
    if (!rows[0]) throw notFound("La regla");
    return mapRule(rows[0]);
  });
}

export async function deleteRule(ctx: AppContext, userId: string, id: string): Promise<void> {
  const rows = await ctx.db.query(`DELETE FROM category_rules WHERE id = $1 AND user_id = $2 RETURNING id`, [id, userId]);
  if (!rows.length) throw notFound("La regla");
}

// Reaplica las reglas activas a los elementos sin bloqueo manual. Si ninguna regla coincide, el elemento no cambia.
export async function applyRulesToItems(ctx: AppContext, userId: string): Promise<{ examined: number; updated: number }> {
  return withAccountTransaction(ctx, userId, async tx => {
    const rules = await rulesOf(tx, userId);
    const rows = await tx.query<Row>(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE user_id = $1 AND category_locked = FALSE ORDER BY created_at, id FOR UPDATE`, [userId]);
    let updated = 0;
    for (const item of rows.map(mapItem)) {
      const categoryId = classify(item, rules);
      if (!categoryId || categoryId === item.categoryId) continue;
      await tx.query(`UPDATE agenda_items SET category_id = $3, updated_at = $4 WHERE id = $1 AND user_id = $2 AND category_locked = FALSE`,
        [item.id, userId, categoryId, ctx.now().toISOString()]);
      updated += 1;
    }
    return { examined: rows.length, updated };
  });
}

// ---------- Cuotas ----------
export const usageDayOf = (date: Date) => date.toISOString().slice(0, 10);
const quotaCacheKey = (userId: string, day: string, kind: QuotaKind) => "timetuck:quota:" + userId + ":" + day + ":" + kind;

// Consume una unidad de cuota del día (UTC). El incremento y la comprobación del límite son una sola sentencia SQL.
export async function consumeQuota(ctx: AppContext, userId: string, kind: QuotaKind): Promise<QuotaDecision> {
  const users = await ctx.db.query<Row>(`SELECT ${USER_COLUMNS.join(", ")} FROM users WHERE id = $1 AND is_active = TRUE`, [userId]);
  if (!users[0]) throw new HttpError(404, "El usuario no existe o está desactivado.", "not_found");
  const user = mapUser(users[0]);
  const now = ctx.now(), usageDay = usageDayOf(now);
  const limit = limitFor(user, kind);
  const ai = kind === "ai" ? 1 : 0, voice = kind === "voice" ? 1 : 0;
  let rows: Row[] = [];
  if (limit === null || limit > 0) {
    rows = await ctx.db.query<Row>(
      `INSERT INTO quota_usage_daily (user_id, usage_day, ai_requests, voice_requests, updated_at) VALUES ($1, $2, $3, $4, $6)
       ON CONFLICT (user_id, usage_day) DO UPDATE
         SET ai_requests = quota_usage_daily.ai_requests + $3, voice_requests = quota_usage_daily.voice_requests + $4, updated_at = $6
         WHERE $5::int IS NULL OR quota_usage_daily.ai_requests * $3 + quota_usage_daily.voice_requests * $4 < $5::int
       RETURNING ai_requests, voice_requests`,
      [userId, usageDay, ai, voice, limit, now.toISOString()]);
  }
  const consumed = rows.length > 0;
  const current = consumed ? rows : await ctx.db.query<Row>(
    `SELECT ai_requests, voice_requests FROM quota_usage_daily WHERE user_id = $1 AND usage_day = $2`, [userId, usageDay]);
  const usage = { usageDay, aiRequests: Number(current[0]?.ai_requests ?? 0), voiceRequests: Number(current[0]?.voice_requests ?? 0) };
  const state = evaluateQuota(user, usage, kind);
  // Redis refleja el contador hasta el cambio de día para las lecturas rápidas del asistente.
  const secondsLeft = Math.ceil((Date.parse(addDays(usageDay, 1) + "T00:00:00Z") - now.getTime()) / 1000);
  await ctx.cache.set(quotaCacheKey(userId, usageDay, kind), String(state.used), Math.max(1, secondsLeft));
  return { ...state, allowed: consumed };
}

// ---------- Panel de desarrollador ----------
export interface FeatureFlag { key: string; description: string; enabledGlobal: boolean; enabledForDevelopers: boolean; updatedAt: string }
function mapFlag(row: Row): FeatureFlag {
  return { key: String(row.key), description: String(row.description), enabledGlobal: row.enabled_global === true,
    enabledForDevelopers: row.enabled_for_developers === true, updatedAt: isoTime(row.updated_at) };
}
export async function listFlags(ctx: AppContext): Promise<FeatureFlag[]> {
  return (await ctx.db.query<Row>(`SELECT key, description, enabled_global, enabled_for_developers, updated_at FROM feature_flags ORDER BY key`)).map(mapFlag);
}
export async function updateFlag(ctx: AppContext, key: string, input: Input): Promise<FeatureFlag> {
  for (const field of ["enabledGlobal", "enabledForDevelopers"]) {
    if (has(input, field) && typeof input[field] !== "boolean") throw invalid("Valor del flag no válido.");
  }
  const rows = await ctx.db.query<Row>(
    `UPDATE feature_flags SET enabled_global = COALESCE($2, enabled_global), enabled_for_developers = COALESCE($3, enabled_for_developers), updated_at = $4
     WHERE key = $1 RETURNING key, description, enabled_global, enabled_for_developers, updated_at`,
    [key, input.enabledGlobal ?? null, input.enabledForDevelopers ?? null, ctx.now().toISOString()]);
  if (!rows[0]) throw new HttpError(404, "El flag no existe.", "not_found");
  return mapFlag(rows[0]);
}

export interface AdminUser extends AppUser { usage: { aiRequests: number; voiceRequests: number }; itemCount: number; sessionCount: number }
export async function listUsersWithUsage(ctx: AppContext): Promise<{ usageDay: string; users: AdminUser[] }> {
  const now = ctx.now(), usageDay = usageDayOf(now);
  const rows = await ctx.db.query<Row>(
    `SELECT ${USER_COLUMNS.map(column => "u." + column).join(", ")},
       COALESCE(q.ai_requests, 0) AS ai_requests, COALESCE(q.voice_requests, 0) AS voice_requests,
       (SELECT COUNT(*)::int FROM agenda_items a WHERE a.user_id = u.id) AS item_count,
       (SELECT COUNT(*)::int FROM user_sessions s WHERE s.user_id = u.id AND s.expires_at > $2) AS session_count
     FROM users u LEFT JOIN quota_usage_daily q ON q.user_id = u.id AND q.usage_day = $1
     ORDER BY u.created_at, u.id LIMIT 500`,
    [usageDay, now.toISOString()]);
  return { usageDay, users: rows.map(row => ({ ...mapUser(row), usage: { aiRequests: Number(row.ai_requests), voiceRequests: Number(row.voice_requests) },
    itemCount: Number(row.item_count), sessionCount: Number(row.session_count) })) };
}

export async function updateUserAsDeveloper(ctx: AppContext, actor: AppUser, targetId: string, input: Input): Promise<AppUser> {
  const changes: [column: string, value: unknown][] = [];
  if (has(input, "isActive")) {
    if (typeof input.isActive !== "boolean") throw invalid("Estado de la cuenta no válido.");
    changes.push(["is_active", input.isActive]);
  }
  // El rol no se asciende desde el panel: developer pertenece solo a la cuenta propietaria.
  // Lo único que se acepta es degradar a "user" a quien lo conserve sin serlo.
  if (has(input, "role")) {
    if (!isRole(input.role)) throw invalid("Rol no válido.");
    if (input.role === "user") changes.push(["role", "user"]);
  }
  if (has(input, "aiQuotaTier")) {
    if (!isQuotaTier(input.aiQuotaTier)) throw invalid("Nivel de cuota no válido.");
    changes.push(["ai_quota_tier", input.aiQuotaTier]);
    // Cambiar de nivel aplica sus límites por defecto, salvo que se indiquen otros.
    const limits = defaultLimitsForTier(input.aiQuotaTier);
    if (!has(input, "dailyAiLimit")) changes.push(["daily_ai_limit", limits.dailyAiLimit]);
    if (!has(input, "dailyVoiceLimit")) changes.push(["daily_voice_limit", limits.dailyVoiceLimit]);
  }
  for (const [field, column] of [["dailyAiLimit", "daily_ai_limit"], ["dailyVoiceLimit", "daily_voice_limit"]]) {
    if (!has(input, field)) continue;
    if (!validDailyLimit(input[field])) throw invalid("Los límites diarios deben ser enteros entre 0 y 100000.");
    changes.push([column, input[field]]);
  }
  if (has(input, "voiceProviderPref")) {
    if (!isVoiceProvider(input.voiceProviderPref)) throw invalid("Proveedor de voz no válido.");
    changes.push(["voice_provider_pref", input.voiceProviderPref]);
  }
  const promotes = input.role === "developer";
  if (!changes.length && !promotes) throw invalid("No hay cambios que aplicar.");
  const restricts = input.isActive === false || input.role === "user";
  if (restricts && targetId === actor.id) throw new HttpError(400, "No puedes desactivar ni degradar tu propia cuenta.", "self_protect");
  const user = await ctx.db.transaction(async tx => {
    const target = await tx.query<Row>(`SELECT ${USER_COLUMNS.join(", ")} FROM users WHERE id = $1 FOR UPDATE`, [targetId]);
    if (!target[0]) throw new HttpError(404, "El usuario no existe.", "not_found");
    const owner = isOwnerEmail(String(target[0].email));
    if (promotes && (!owner || target[0].role !== "developer")) {
      throw new HttpError(403, "El rol developer es exclusivo de la cuenta propietaria y no se asigna desde el panel.", "owner_exclusive");
    }
    if (restricts && owner) {
      throw new HttpError(409, "La cuenta propietaria no se puede desactivar ni degradar.", "owner_protect");
    }
    // Pedir "developer" para quien ya lo es por ser propietario no cambia nada.
    if (!changes.length) return mapUser(target[0]);
    // Los nombres de columna salen de la lista fija anterior. Los valores viajan como parámetros.
    const sets = changes.map(([column], index) => column + " = $" + (index + 3));
    const rows = await tx.query<Row>(
      `UPDATE users SET ${sets.join(", ")}, updated_at = $2 WHERE id = $1 RETURNING ${USER_COLUMNS.join(", ")}`,
      [targetId, ctx.now().toISOString(), ...changes.map(([, value]) => value)]);
    const updated = mapUser(rows[0]);
    // Desactivar y cerrar sesiones van en la misma transacción. El resto de cambios (límites, tier, voz)
    // no necesita invalidar nada: cada petición lee al usuario de PostgreSQL.
    if (!updated.isActive) await revokeUserSessions(tx, targetId);
    return updated;
  });
  if (!user.isActive) await invalidateAgenda(ctx, targetId);
  return user;
}

export async function systemCounters(ctx: AppContext) {
  const rows = await ctx.db.query<Row>(
    `SELECT (SELECT COUNT(*)::int FROM users) AS users, (SELECT COUNT(*)::int FROM users WHERE is_active) AS active_users,
       (SELECT COUNT(*)::int FROM agenda_items) AS items, (SELECT COUNT(*)::int FROM user_sessions WHERE expires_at > $1) AS sessions,
       (SELECT COUNT(*)::int FROM category_rules) AS rules,
       (SELECT COUNT(*)::int FROM calendar_connections) AS connections,
       (SELECT COUNT(*)::int FROM calendar_sources WHERE selected) AS sources,
       (SELECT COUNT(*)::int FROM agenda_items WHERE source_id IS NOT NULL) AS synced_items,
       (SELECT COUNT(*)::int FROM agenda_items WHERE sync_status = 'conflict') AS conflicts,
       (SELECT COUNT(*)::int FROM sync_logs WHERE status = 'error' AND created_at > $2) AS sync_errors_24h`,
    [ctx.now().toISOString(), new Date(ctx.now().getTime() - 86_400_000).toISOString()]);
  const n = (key: string) => Number(rows[0][key]);
  return { users: n("users"), activeUsers: n("active_users"), items: n("items"), sessions: n("sessions"), rules: n("rules"),
    connections: n("connections"), sources: n("sources"), syncedItems: n("synced_items"), conflicts: n("conflicts"), syncErrors24h: n("sync_errors_24h") };
}

// Últimas sincronizaciones de todo el despliegue para el panel de desarrollador. Los resúmenes de error ya llegan saneados.
export interface DevSyncLog extends SyncLogView { userEmail: string }
export async function recentSyncLogs(ctx: AppContext, limit = 25): Promise<DevSyncLog[]> {
  const rows = await ctx.db.query<Row>(
    `SELECT l.id, l.user_id, l.source_id, l.source_name, l.direction, l.status, l.items_created, l.items_updated, l.items_deleted,
       l.conflicts, l.duration_ms, l.error_summary, l.created_at, u.email AS user_email
     FROM sync_logs l JOIN users u ON u.id = l.user_id ORDER BY l.created_at DESC, l.id LIMIT $1`,
    [Math.max(1, Math.min(100, Math.floor(limit)))]);
  return rows.map(row => ({ ...mapSyncLog(row, true), userEmail: String(row.user_email) }));
}

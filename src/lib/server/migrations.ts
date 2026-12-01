// Esquema SQL versionado. ensureSchema es idempotente y seguro con varias réplicas arrancando a la vez.
import type { SqlExecutor } from "./db.ts";

interface Migration { id: string; statements: string[] }
const MIGRATIONS: Migration[] = [{
  id: "001_phase1_foundation",
  statements: [
    `CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user','developer')),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      default_zone TEXT NOT NULL DEFAULT 'Europe/Madrid',
      theme TEXT NOT NULL DEFAULT 'dark',
      confirm_external_writes BOOLEAN NOT NULL DEFAULT TRUE,
      ai_quota_tier TEXT NOT NULL CHECK (ai_quota_tier IN ('demo','standard','developer','unlimited')),
      daily_ai_limit INTEGER NOT NULL,
      daily_voice_limit INTEGER NOT NULL,
      voice_provider_pref TEXT NOT NULL CHECK (voice_provider_pref IN ('gemini','cloned')) DEFAULT 'gemini',
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    )`,
    `CREATE TABLE user_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      last_seen_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    )`,
    `CREATE INDEX user_sessions_user_idx ON user_sessions (user_id)`,
    `CREATE TABLE life_categories (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      slug TEXT NOT NULL,
      label TEXT NOT NULL,
      color_token TEXT NOT NULL CHECK (color_token IN ('sky','violet','mint','peach','lime','rose')),
      icon TEXT NOT NULL,
      is_default BOOLEAN NOT NULL DEFAULT FALSE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL,
      UNIQUE (user_id, slug)
    )`,
    `CREATE INDEX life_categories_user_idx ON life_categories (user_id, sort_order)`,
    `CREATE TABLE category_rules (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      category_id TEXT NOT NULL REFERENCES life_categories(id) ON DELETE CASCADE,
      match_field TEXT NOT NULL CHECK (match_field IN ('title','source','attendee')),
      match_type TEXT NOT NULL CHECK (match_type IN ('contains','prefix','exact')),
      pattern TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 100,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL
    )`,
    `CREATE INDEX category_rules_user_idx ON category_rules (user_id, priority DESC)`,
    `CREATE TABLE agenda_items (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('task','event')),
      status TEXT NOT NULL CHECK (status IN ('open','done')),
      certainty TEXT NOT NULL CHECK (certainty IN ('confirmed','forecast','unknown')),
      category_id TEXT REFERENCES life_categories(id) ON DELETE SET NULL,
      category_locked BOOLEAN NOT NULL DEFAULT FALSE,
      source_provider TEXT NOT NULL DEFAULT 'local' CHECK (source_provider IN ('local','google','notion')),
      source_name TEXT,
      external_id TEXT,
      external_etag TEXT,
      schedule_precision TEXT CHECK (schedule_precision IN ('day','instant','range')),
      schedule_start TEXT,
      schedule_end TEXT,
      schedule_zone TEXT,
      schedule_end_exclusive BOOLEAN,
      deadline TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    )`,
    `CREATE INDEX agenda_items_user_idx ON agenda_items (user_id, created_at)`,
    `CREATE INDEX agenda_items_user_category_idx ON agenda_items (user_id, category_id)`,
    `CREATE INDEX agenda_items_user_external_idx ON agenda_items (user_id, source_provider, external_id)`,
    `CREATE TABLE quota_usage_daily (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      usage_day TEXT NOT NULL,
      ai_requests INTEGER NOT NULL DEFAULT 0,
      voice_requests INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (user_id, usage_day)
    )`,
    `CREATE TABLE feature_flags (
      key TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      enabled_global BOOLEAN NOT NULL DEFAULT FALSE,
      enabled_for_developers BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ NOT NULL
    )`,
  ],
}, {
  id: "002_phase2a_google_calendar",
  statements: [
    `CREATE TABLE calendar_connections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('google','notion')),
      external_account_id TEXT NOT NULL,
      account_email TEXT NOT NULL,
      encrypted_tokens TEXT NOT NULL,
      scopes TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','error')),
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL,
      UNIQUE (user_id, provider, external_account_id)
    )`,
    `CREATE INDEX calendar_connections_user_idx ON calendar_connections (user_id, provider)`,
    `CREATE TABLE calendar_sources (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      connection_id TEXT NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
      external_id TEXT NOT NULL,
      name TEXT NOT NULL,
      is_primary BOOLEAN NOT NULL DEFAULT FALSE,
      access_role TEXT NOT NULL,
      selected BOOLEAN NOT NULL DEFAULT FALSE,
      sync_mode TEXT NOT NULL DEFAULT 'bidirectional' CHECK (sync_mode IN ('readonly','bidirectional')),
      default_category_id TEXT REFERENCES life_categories(id) ON DELETE SET NULL,
      sync_cursor TEXT,
      watch_channel_id TEXT UNIQUE,
      watch_resource_id TEXT,
      watch_token_hash TEXT,
      watch_expiry TIMESTAMPTZ,
      last_synced_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL,
      UNIQUE (connection_id, external_id)
    )`,
    `CREATE INDEX calendar_sources_user_idx ON calendar_sources (user_id, selected)`,
    `ALTER TABLE agenda_items ADD COLUMN source_id TEXT REFERENCES calendar_sources(id) ON DELETE SET NULL`,
    `ALTER TABLE agenda_items ADD COLUMN external_updated_at TIMESTAMPTZ`,
    `ALTER TABLE agenda_items ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'synced' CHECK (sync_status IN ('synced','pending','conflict','error'))`,
    `ALTER TABLE agenda_items ADD COLUMN sync_error TEXT`,
    `ALTER TABLE agenda_items ADD COLUMN conflict_remote_json TEXT`,
    `ALTER TABLE agenda_items ADD COLUMN attendees_json TEXT`,
    `CREATE UNIQUE INDEX agenda_items_source_external_uniq ON agenda_items (user_id, source_id, external_id) WHERE source_id IS NOT NULL AND external_id IS NOT NULL`,
    `CREATE TABLE sync_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      source_id TEXT REFERENCES calendar_sources(id) ON DELETE SET NULL,
      source_name TEXT,
      direction TEXT NOT NULL CHECK (direction IN ('pull','push','webhook','watch')),
      status TEXT NOT NULL CHECK (status IN ('ok','conflict','error')),
      items_created INTEGER NOT NULL DEFAULT 0,
      items_updated INTEGER NOT NULL DEFAULT 0,
      items_deleted INTEGER NOT NULL DEFAULT 0,
      conflicts INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error_summary TEXT,
      created_at TIMESTAMPTZ NOT NULL
    )`,
    `CREATE INDEX sync_logs_user_idx ON sync_logs (user_id, created_at DESC)`,
    `CREATE INDEX sync_logs_created_idx ON sync_logs (created_at DESC)`,
  ],
}];

export const INITIAL_FLAGS = [
  { key: "voice_cloned_tts", description: "Voz clonada para las respuestas habladas del asistente.", enabledGlobal: false, enabledForDevelopers: true },
  { key: "gemini_live_voice", description: "Conversación de voz en tiempo real con Gemini Live.", enabledGlobal: false, enabledForDevelopers: true },
  { key: "notion_connector_beta", description: "Conector beta de bases de datos de Notion.", enabledGlobal: false, enabledForDevelopers: true },
  { key: "assistant_auto_apply_internal", description: "El asistente aplica cambios internos sin vista previa.", enabledGlobal: false, enabledForDevelopers: false },
  { key: "google_watch_webhooks", description: "Canales push de Google Calendar cuando hay URL pública HTTPS.", enabledGlobal: true, enabledForDevelopers: true },
] as const;

// Clave fija del bloqueo consultivo de migraciones de TimeTuck.
const MIGRATION_LOCK = 748_210_337;

async function migrate(db: SqlExecutor) {
  await db.transaction(async tx => {
    // Variante transaccional de pg_advisory_lock: se libera sola al terminar la transacción,
    // así que no puede quedar retenida en una conexión devuelta al pool.
    await tx.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
    await tx.query(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)`);
    const applied = new Set((await tx.query<{ id: string }>(`SELECT id FROM schema_migrations`)).map(row => row.id));
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.id)) continue;
      for (const statement of migration.statements) await tx.query(statement);
      await tx.query(`INSERT INTO schema_migrations (id, applied_at) VALUES ($1, now())`, [migration.id]);
    }
    for (const flag of INITIAL_FLAGS) {
      await tx.query(
        `INSERT INTO feature_flags (key, description, enabled_global, enabled_for_developers, updated_at)
         VALUES ($1, $2, $3, $4, now()) ON CONFLICT (key) DO NOTHING`,
        [flag.key, flag.description, flag.enabledGlobal, flag.enabledForDevelopers]);
    }
  });
}

// Las llamadas concurrentes de una misma instancia esperan a la ejecución en curso.
const running = new WeakMap<SqlExecutor, Promise<void>>();
export function ensureSchema(db: SqlExecutor): Promise<void> {
  const previous = running.get(db) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => migrate(db));
  running.set(db, next);
  return next;
}

// Esquema SQL versionado. ensureSchema es idempotente y seguro con varias réplicas arrancando a la vez.
import type { SqlExecutor } from "./db.ts";
import { defaultPlanningPreferences } from "../planning-model.ts";
import { DEFAULT_ZONE, validZone } from "../calendar-model.ts";

interface Migration { id: string; statements: string[]; backfill?: (tx: SqlExecutor) => Promise<void> }
export const MIGRATIONS: readonly Migration[] = [{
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
}, {
  id: "003_planning_tracking",
  statements: [
    `ALTER TABLE agenda_items
       ADD UNIQUE (user_id,id,kind),
       ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
       ADD COLUMN estimate_minutes INTEGER CHECK (estimate_minutes IS NULL OR (estimate_minutes > 0 AND kind = 'task')),
       ADD COLUMN deadline_zone TEXT,
       ADD COLUMN busy BOOLEAN NOT NULL DEFAULT TRUE`,
    `ALTER TABLE calendar_sources ADD UNIQUE (user_id,id),
       ADD COLUMN counts_for_availability BOOLEAN NOT NULL DEFAULT TRUE,
       ADD COLUMN time_zone TEXT, ADD COLUMN coverage_start TIMESTAMPTZ, ADD COLUMN coverage_end TIMESTAMPTZ,
       ADD COLUMN refresh_pending BOOLEAN NOT NULL DEFAULT FALSE`,
    `UPDATE calendar_sources s SET refresh_pending = TRUE WHERE EXISTS
       (SELECT 1 FROM agenda_items a WHERE a.user_id=s.user_id AND a.source_id=s.id AND a.source_provider='google')`,
    `ALTER TABLE life_categories ADD UNIQUE (user_id,id)`,
    `ALTER TABLE calendar_connections ADD UNIQUE (user_id,id)`,
    `ALTER TABLE calendar_sources ADD FOREIGN KEY(user_id,connection_id) REFERENCES calendar_connections(user_id,id) ON DELETE CASCADE,
       ADD FOREIGN KEY(user_id,default_category_id) REFERENCES life_categories(user_id,id) ON DELETE SET NULL (default_category_id)`,
    `ALTER TABLE agenda_items ADD FOREIGN KEY(user_id,category_id) REFERENCES life_categories(user_id,id) ON DELETE SET NULL (category_id),
       ADD FOREIGN KEY(user_id,source_id) REFERENCES calendar_sources(user_id,id) ON DELETE SET NULL (source_id)`,
    `ALTER TABLE category_rules ADD FOREIGN KEY(user_id,category_id) REFERENCES life_categories(user_id,id) ON DELETE CASCADE`,
    `ALTER TABLE sync_logs ADD FOREIGN KEY(user_id,source_id) REFERENCES calendar_sources(user_id,id) ON DELETE SET NULL (source_id)`,
    `CREATE TABLE planning_preferences (
       user_id TEXT PRIMARY KEY REFERENCES users ON DELETE CASCADE,
       time_zone TEXT NOT NULL, windows JSONB NOT NULL DEFAULT '${JSON.stringify(defaultPlanningPreferences("UTC").windows)}'
       CHECK (jsonb_typeof(windows)='array')
     )`,
    `CREATE FUNCTION init_planning_preferences() RETURNS TRIGGER LANGUAGE plpgsql AS $$
       BEGIN INSERT INTO planning_preferences(user_id,time_zone) VALUES (NEW.id,NEW.default_zone); RETURN NEW; END $$`,
    `CREATE TRIGGER init_planning_preferences AFTER INSERT ON users
       FOR EACH ROW EXECUTE FUNCTION init_planning_preferences()`,
    `CREATE TABLE reservations (
       user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE, id TEXT NOT NULL, PRIMARY KEY(user_id,id),
       task_id TEXT, task_kind TEXT NOT NULL DEFAULT 'task' CHECK (task_kind='task'),
       FOREIGN KEY(user_id,task_id,task_kind) REFERENCES agenda_items(user_id,id,kind) ON DELETE SET NULL (task_id),
       title TEXT NOT NULL CHECK (btrim(title)<>''), category_id TEXT,
       FOREIGN KEY(user_id,category_id) REFERENCES life_categories(user_id,id) ON DELETE SET NULL (category_id),
       starts_at TIMESTAMPTZ NOT NULL, ends_at TIMESTAMPTZ NOT NULL CHECK (ends_at>starts_at),
       time_zone TEXT NOT NULL, fixed BOOLEAN NOT NULL DEFAULT FALSE,
       revision INTEGER NOT NULL DEFAULT 1 CHECK (revision>0), deleted_at TIMESTAMPTZ
     )`,
    `CREATE INDEX reservations_live_idx ON reservations(user_id,starts_at) WHERE deleted_at IS NULL`,
    `CREATE TABLE publication_links (
       user_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(user_id,id), reservation_id TEXT NOT NULL,
       FOREIGN KEY(user_id,reservation_id) REFERENCES reservations ON DELETE CASCADE, source_id TEXT,
       FOREIGN KEY(user_id,source_id) REFERENCES calendar_sources(user_id,id) ON DELETE SET NULL (source_id),
       provider TEXT NOT NULL DEFAULT 'google', external_account_id TEXT NOT NULL,
       calendar_id TEXT NOT NULL, event_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1 CHECK (generation>0),
       marker TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE, etag TEXT, common_body JSONB,
       UNIQUE(user_id,provider,external_account_id,calendar_id,event_id)
     )`,
    `CREATE UNIQUE INDEX publication_active_idx ON publication_links(user_id,reservation_id) WHERE active`,
    `CREATE TABLE publication_intents (
       user_id TEXT NOT NULL, link_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK (generation>0),
       revision INTEGER NOT NULL CHECK (revision>0), PRIMARY KEY(user_id,link_id,generation,revision),
       FOREIGN KEY(user_id,link_id) REFERENCES publication_links ON DELETE CASCADE,
       operation TEXT NOT NULL CHECK (operation IN ('create','update','delete')),
       desired_body JSONB, base_body JSONB, base_etag TEXT, state TEXT NOT NULL DEFAULT 'pending'
         CHECK (state IN ('pending','claimed','synced','conflict','error','superseded')),
       attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts>=0), next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       lease_owner TEXT, lease_until TIMESTAMPTZ, conflict_local JSONB, conflict_remote JSONB, last_error TEXT
     )`,
    `CREATE UNIQUE INDEX publication_claimed_idx ON publication_intents(user_id,link_id) WHERE state='claimed'`,
    `CREATE INDEX publication_due_idx ON publication_intents(next_attempt_at,user_id) WHERE state='pending'`,
    `CREATE INDEX publication_expired_idx ON publication_intents(lease_until,user_id) WHERE state='claimed'`,
    `CREATE TABLE measurements (
       user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE, id TEXT NOT NULL, PRIMARY KEY(user_id,id),
       task_id TEXT, task_kind TEXT NOT NULL DEFAULT 'task' CHECK (task_kind='task'), reservation_id TEXT,
       FOREIGN KEY(user_id,task_id,task_kind) REFERENCES agenda_items(user_id,id,kind) ON DELETE SET NULL (task_id),
       FOREIGN KEY(user_id,reservation_id) REFERENCES reservations ON DELETE SET NULL (reservation_id),
       title TEXT NOT NULL, category_id TEXT,
       FOREIGN KEY(user_id,category_id) REFERENCES life_categories(user_id,id) ON DELETE SET NULL (category_id),
       time_zone TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1 CHECK (revision>0),
       state TEXT NOT NULL CHECK (state IN ('running','paused','finalized')), needs_review BOOLEAN NOT NULL DEFAULT FALSE,
       accepted_minutes INTEGER CHECK (accepted_minutes>=0), attribution_day DATE,
       CHECK (state<>'finalized' OR accepted_minutes IS NOT NULL)
     )`,
    `CREATE TABLE time_segments (
       user_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(user_id,id), measurement_id TEXT NOT NULL,
       FOREIGN KEY(user_id,measurement_id) REFERENCES measurements ON DELETE CASCADE,
       starts_at TIMESTAMPTZ NOT NULL, ends_at TIMESTAMPTZ CHECK (ends_at>=starts_at)
     )`,
    `CREATE UNIQUE INDEX time_segments_open_idx ON time_segments(user_id) WHERE ends_at IS NULL`,
    `CREATE INDEX measurement_segments_idx ON time_segments(user_id,measurement_id,starts_at)`,
    `CREATE TABLE command_receipts (
       user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE, kind TEXT NOT NULL, command_id TEXT NOT NULL,
       PRIMARY KEY(user_id,kind,command_id), signature TEXT NOT NULL, result JSONB NOT NULL
     )`,
    `CREATE FUNCTION bump_local_revision() RETURNS TRIGGER LANGUAGE plpgsql AS $$
       BEGIN NEW.revision := OLD.revision + 1; RETURN NEW; END $$`,
  ],
  async backfill(tx) {
    // Intl acepta alias y variantes de mayúsculas que no coinciden literalmente con pg_timezone_names.
    const zones = await tx.query<{ default_zone: string }>("SELECT DISTINCT default_zone FROM users");
    for (const { default_zone: zone } of zones) {
      await tx.query(`INSERT INTO planning_preferences(user_id,time_zone)
        SELECT id,$2 FROM users WHERE default_zone=$1`, [zone, validZone(zone) ? zone : DEFAULT_ZONE]);
    }
    await tx.query(`UPDATE agenda_items a SET deadline_zone=p.time_zone FROM planning_preferences p
      WHERE p.user_id=a.user_id AND a.deadline IS NOT NULL`);
    for (const table of ["agenda_items", "reservations", "measurements"]) {
      await tx.query(`CREATE TRIGGER bump_local_revision BEFORE UPDATE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION bump_local_revision()`);
    }
  },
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
      await migration.backfill?.(tx);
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

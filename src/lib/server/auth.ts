// Identidad, sesiones y roles. Cada sesión es un token opaco del que solo se guarda la huella.
import { randomUUID } from "node:crypto";
import { DEFAULT_CATEGORIES } from "../categories.ts";
import { defaultLimitsForTier, defaultTierForRole } from "../quotas.ts";
import type { QuotaTier, Role, VoiceProvider } from "../quotas.ts";
import type { AppContext } from "./context.ts";
import { MAX_PASSWORD_LENGTH, hashPassword, hashToken, isStrongSecret, newSessionToken, safeEqual, verifyPassword } from "./crypto.ts";
import type { SqlExecutor } from "./db.ts";
import { HttpError, isHttps } from "./http.ts";

export interface AppUser {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  isActive: boolean;
  defaultZone: string;
  theme: string;
  confirmExternalWrites: boolean;
  aiQuotaTier: QuotaTier;
  dailyAiLimit: number;
  dailyVoiceLimit: number;
  voiceProviderPref: VoiceProvider;
  createdAt: string;
  updatedAt: string;
}
export interface SessionGrant { token: string; expiresAt: Date }

export const SESSION_COOKIE = "timetuck_session";
export const SESSION_TTL_SECONDS = 30 * 24 * 3600;
// Cabecera con la que el cliente declara para qué cuenta cree estar operando.
export const SESSION_USER_HEADER = "x-timetuck-user";
// Las sesiones no se guardan en caché: cada petición se resuelve contra PostgreSQL.
export const agendaCacheKey = (userId: string) => "timetuck:agenda:" + userId;

// Nunca incluye password_hash.
export const USER_COLUMNS = ["id", "email", "display_name", "role", "is_active", "default_zone", "theme", "confirm_external_writes",
  "ai_quota_tier", "daily_ai_limit", "daily_voice_limit", "voice_provider_pref", "created_at", "updated_at"];
type UserRow = Record<string, unknown>;
export const isoTime = (value: unknown) => (value instanceof Date ? value : new Date(String(value))).toISOString();
export function mapUser(row: UserRow): AppUser {
  return {
    id: String(row.id), email: String(row.email), displayName: String(row.display_name), role: row.role as Role,
    isActive: row.is_active === true, defaultZone: String(row.default_zone), theme: String(row.theme),
    confirmExternalWrites: row.confirm_external_writes === true, aiQuotaTier: row.ai_quota_tier as QuotaTier,
    dailyAiLimit: Number(row.daily_ai_limit), dailyVoiceLimit: Number(row.daily_voice_limit),
    voiceProviderPref: row.voice_provider_pref as VoiceProvider,
    createdAt: isoTime(row.created_at), updatedAt: isoTime(row.updated_at),
  };
}

export function normalizeEmail(value: unknown) { return typeof value === "string" ? value.trim().toLowerCase() : ""; }
export function validEmail(email: string) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}
export function validPassword(password: unknown): password is string {
  return typeof password === "string" && password.length >= 8 && password.length <= MAX_PASSWORD_LENGTH;
}
export function cleanDisplayName(value: unknown, email: string) {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (name.length > 60) throw new HttpError(400, "El nombre no puede superar los 60 caracteres.", "invalid_name");
  return name || email.split("@")[0].slice(0, 60);
}
// El correo y el código de activación del propietario viven únicamente en el entorno.
export function ownerEmail() { return normalizeEmail(process.env.TIMETUCK_OWNER_EMAIL) || null; }
export function isOwnerEmail(email: string) { const owner = ownerEmail(); return owner !== null && email === owner; }
// Un código débil o ausente equivale a no tener código: nadie puede activar la cuenta propietaria.
function ownerSecret() {
  const secret = process.env.TIMETUCK_OWNER_SECRET;
  return isStrongSecret(secret) ? secret.trim() : null;
}
// El correo no se verifica, así que coincidir con TIMETUCK_OWNER_EMAIL no basta: hace falta el código.
function assertOwnerSecret(provided: unknown) {
  const expected = ownerSecret();
  // Se compara siempre, también sin código configurado, para que el tiempo de respuesta no lo delate.
  const matches = safeEqual(typeof provided === "string" ? provided.trim() : "", expected ?? "");
  if (expected === null || !matches) {
    throw new HttpError(403, "Esta dirección requiere el código de activación del propietario.", "owner_secret_required");
  }
}

// El rol developer es exclusivo del propietario. Esta función nunca asciende: solo degrada a quien
// conserva el rol sin coincidir ya con TIMETUCK_OWNER_EMAIL, por ejemplo tras cambiar la variable.
export async function syncOwnerRole(db: SqlExecutor, user: AppUser, now: Date): Promise<AppUser> {
  if (user.role !== "developer" || isOwnerEmail(user.email)) return user;
  const limits = defaultLimitsForTier("standard");
  const rows = await db.query<UserRow>(
    `UPDATE users SET role = 'user', ai_quota_tier = 'standard', daily_ai_limit = $2, daily_voice_limit = $3, updated_at = $4
     WHERE id = $1 AND role = 'developer' RETURNING ${USER_COLUMNS.join(", ")}`,
    [user.id, limits.dailyAiLimit, limits.dailyVoiceLimit, now.toISOString()]);
  if (rows[0]) return mapUser(rows[0]);
  // Otra petición lo degradó a la vez: se devuelve el estado guardado.
  const current = await db.query<UserRow>(`SELECT ${USER_COLUMNS.join(", ")} FROM users WHERE id = $1`, [user.id]);
  return current[0] ? mapUser(current[0]) : { ...user, role: "user" };
}

async function createSession(db: SqlExecutor, userId: string, now: Date): Promise<SessionGrant> {
  const token = newSessionToken();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);
  await db.query(
    `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, last_seen_at, created_at) VALUES ($1, $2, $3, $4, $5, $5)`,
    [randomUUID(), userId, hashToken(token), expiresAt.toISOString(), now.toISOString()]);
  return { token, expiresAt };
}

const isUniqueViolation = (error: unknown) => (error as { code?: string } | null)?.code === "23505";

export async function registerUser(ctx: AppContext, input: { email?: unknown; password?: unknown; displayName?: unknown; ownerSecret?: unknown }) {
  const email = normalizeEmail(input.email);
  if (!validEmail(email)) throw new HttpError(400, "Escribe un correo electrónico válido.", "invalid_email");
  if (!validPassword(input.password)) throw new HttpError(400, "La contraseña debe tener entre 8 y 200 caracteres.", "invalid_password");
  const displayName = cleanDisplayName(input.displayName, email);
  // La cuenta propietaria solo se crea con el código de activación. El resto de correos lo ignoran.
  const owner = isOwnerEmail(email);
  if (owner) assertOwnerSecret(input.ownerSecret);
  const passwordHash = await hashPassword(input.password);
  const role: Role = owner ? "developer" : "user";
  const tier = defaultTierForRole(role);
  const limits = defaultLimitsForTier(tier);
  const now = ctx.now();
  const duplicate = new HttpError(409, "Ya existe una cuenta con este correo. Inicia sesión.", "email_taken");
  try {
    // Usuario, categorías base y sesión se crean juntos o no se crea nada.
    return await ctx.db.transaction(async tx => {
      if ((await tx.query(`SELECT 1 FROM users WHERE email = $1`, [email])).length) throw duplicate;
      const id = randomUUID();
      const rows = await tx.query<UserRow>(
        `INSERT INTO users (id, email, password_hash, display_name, role, ai_quota_tier, daily_ai_limit, daily_voice_limit, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING ${USER_COLUMNS.join(", ")}`,
        [id, email, passwordHash, displayName, role, tier, limits.dailyAiLimit, limits.dailyVoiceLimit, now.toISOString()]);
      for (const category of DEFAULT_CATEGORIES) {
        await tx.query(
          `INSERT INTO life_categories (id, user_id, slug, label, color_token, icon, is_default, sort_order, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, $8)`,
          [randomUUID(), id, category.slug, category.label, category.colorToken, category.icon, category.sortOrder, now.toISOString()]);
      }
      return { user: mapUser(rows[0]), session: await createSession(tx, id, now) };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicate;
    throw error;
  }
}

// Hash de relleno para que un correo inexistente tarde lo mismo que una contraseña incorrecta.
let decoyHash: Promise<string> | undefined;
export async function loginUser(ctx: AppContext, input: { email?: unknown; password?: unknown }) {
  const email = normalizeEmail(input.email);
  const password = typeof input.password === "string" ? input.password : "";
  const rejected = new HttpError(401, "Correo o contraseña incorrectos.", "invalid_credentials");
  const rows = await ctx.db.query<UserRow>(`SELECT ${USER_COLUMNS.join(", ")}, password_hash FROM users WHERE email = $1`, [email]);
  const row = rows[0];
  if (!row) {
    decoyHash ??= hashPassword(newSessionToken());
    await verifyPassword(password, await decoyHash);
    throw rejected;
  }
  if (!(await verifyPassword(password, String(row.password_hash)))) throw rejected;
  if (row.is_active !== true) throw new HttpError(403, "Esta cuenta está desactivada.", "inactive");
  const now = ctx.now();
  const user = await syncOwnerRole(ctx.db, mapUser(row), now);
  await ctx.db.query(`DELETE FROM user_sessions WHERE user_id = $1 AND expires_at <= $2`, [user.id, now.toISOString()]);
  return { user, session: await createSession(ctx.db, user.id, now) };
}

export function readSessionToken(request: Request) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === SESSION_COOKIE) {
      const value = part.slice(index + 1).trim();
      return /^[A-Za-z0-9_-]{20,200}$/.test(value) ? value : null;
    }
  }
  return null;
}

function cookie(value: string, maxAge: number, request: Request) {
  return SESSION_COOKIE + "=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAge + (isHttps(request) ? "; Secure" : "");
}
export function sessionCookie(grant: SessionGrant, request: Request, now: Date) {
  return cookie(grant.token, Math.max(0, Math.floor((grant.expiresAt.getTime() - now.getTime()) / 1000)), request);
}
export function clearSessionCookie(request: Request) { return cookie("", 0, request); }

// Si el cliente declara una cuenta y la cookie pertenece a otra, la sesión cambió en otra pestaña.
// Se corta antes de tocar datos para que una pestaña desfasada no escriba en la cuenta equivocada.
export function assertSessionUser(request: Request, user: AppUser) {
  const declared = request.headers.get(SESSION_USER_HEADER)?.trim();
  if (declared && declared !== user.id) {
    throw new HttpError(409, "La sesión activa cambió en otra pestaña. Recargando tu cuenta.", "session_mismatch");
  }
}

export async function logoutSession(ctx: AppContext, request: Request) {
  const token = readSessionToken(request);
  if (!token) return;
  // Una pestaña desfasada tampoco cierra la sesión de otra cuenta.
  const user = await authenticate(ctx, request);
  if (user) assertSessionUser(request, user);
  await ctx.db.query(`DELETE FROM user_sessions WHERE token_hash = $1`, [hashToken(token)]);
}

const LAST_SEEN_STEP_MS = 5 * 60_000;
// Resuelve el usuario de la petición siempre contra PostgreSQL. Sin caché de sesión, desactivar una
// cuenta o revocar una sesión surte efecto en la petición siguiente, con cualquier número de réplicas
// y aunque Redis esté caído.
export async function authenticate(ctx: AppContext, request: Request): Promise<AppUser | null> {
  const token = readSessionToken(request);
  if (!token) return null;
  const tokenHash = hashToken(token);
  const now = ctx.now();
  const rows = await ctx.db.query<UserRow>(
    `SELECT s.last_seen_at AS session_last_seen_at, ${USER_COLUMNS.map(column => "u." + column).join(", ")}
     FROM user_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > $2 AND u.is_active = TRUE`,
    [tokenHash, now.toISOString()]);
  if (!rows[0]) return null;
  // last_seen_at es informativo: se refresca como mucho cada cinco minutos para no escribir en cada petición.
  if (now.getTime() - Date.parse(isoTime(rows[0].session_last_seen_at)) >= LAST_SEEN_STEP_MS) {
    await ctx.db.query(`UPDATE user_sessions SET last_seen_at = $2 WHERE token_hash = $1`, [tokenHash, now.toISOString()]);
  }
  return syncOwnerRole(ctx.db, mapUser(rows[0]), now);
}

export async function requireUser(ctx: AppContext, request: Request): Promise<AppUser> {
  const user = await authenticate(ctx, request);
  if (!user) throw new HttpError(401, "Inicia sesión para continuar.", "unauthenticated");
  assertSessionUser(request, user);
  return user;
}
export async function requireDeveloper(ctx: AppContext, request: Request): Promise<AppUser> {
  const user = await requireUser(ctx, request);
  // authenticate ya degradó a quien no es propietario. La segunda condición es defensa en profundidad.
  if (user.role !== "developer" || !isOwnerEmail(user.email)) throw new HttpError(403, "Esta sección es solo para desarrolladores.", "forbidden");
  return user;
}

// Cierra todas las sesiones de un usuario. Las cookies antiguas no reviven aunque la cuenta se reactive.
export async function revokeUserSessions(db: SqlExecutor, userId: string) {
  await db.query(`DELETE FROM user_sessions WHERE user_id = $1`, [userId]);
}

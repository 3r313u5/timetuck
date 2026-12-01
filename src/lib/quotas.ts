// Dominio puro de roles y cuotas diarias de IA y voz.
import { addDays, validDay } from "./calendar-model.ts";

export const ROLES = ["user", "developer"] as const;
export type Role = (typeof ROLES)[number];
export const QUOTA_TIERS = ["demo", "standard", "developer", "unlimited"] as const;
export type QuotaTier = (typeof QUOTA_TIERS)[number];
export const QUOTA_KINDS = ["ai", "voice"] as const;
export type QuotaKind = (typeof QUOTA_KINDS)[number];
export const VOICE_PROVIDERS = ["gemini", "cloned"] as const;
export type VoiceProvider = (typeof VOICE_PROVIDERS)[number];

export interface QuotaLimits { dailyAiLimit: number; dailyVoiceLimit: number }
export interface QuotaUser extends QuotaLimits { aiQuotaTier: QuotaTier }
export interface QuotaUsage { usageDay: string; aiRequests: number; voiceRequests: number }
export interface QuotaDecision {
  allowed: boolean;
  // null significa sin límite.
  remaining: number | null;
  limit: number | null;
  used: number;
  resetDay: string;
}

// Techo de los límites personalizados. También es el valor almacenado para el tier ilimitado.
export const MAX_DAILY_LIMIT = 100_000;
const TIER_LIMITS: Record<QuotaTier, QuotaLimits> = {
  demo: { dailyAiLimit: 10, dailyVoiceLimit: 5 },
  standard: { dailyAiLimit: 40, dailyVoiceLimit: 20 },
  developer: { dailyAiLimit: 500, dailyVoiceLimit: 250 },
  unlimited: { dailyAiLimit: MAX_DAILY_LIMIT, dailyVoiceLimit: MAX_DAILY_LIMIT },
};
export const tierLabels: Record<QuotaTier, string> = {
  demo: "Demo", standard: "Estándar", developer: "Desarrollador", unlimited: "Ilimitado",
};

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}
export function isQuotaTier(value: unknown): value is QuotaTier {
  return typeof value === "string" && (QUOTA_TIERS as readonly string[]).includes(value);
}
export function isQuotaKind(value: unknown): value is QuotaKind {
  return typeof value === "string" && (QUOTA_KINDS as readonly string[]).includes(value);
}
export function isVoiceProvider(value: unknown): value is VoiceProvider {
  return typeof value === "string" && (VOICE_PROVIDERS as readonly string[]).includes(value);
}
export function validDailyLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_DAILY_LIMIT;
}

export function defaultLimitsForTier(tier: QuotaTier): QuotaLimits { return { ...TIER_LIMITS[tier] }; }
export function defaultTierForRole(role: Role): QuotaTier { return role === "developer" ? "developer" : "demo"; }
// Límite efectivo de un usuario. null cuando su tier es ilimitado.
export function limitFor(user: QuotaUser, kind: QuotaKind): number | null {
  if (user.aiQuotaTier === "unlimited") return null;
  return Math.max(0, kind === "ai" ? user.dailyAiLimit : user.dailyVoiceLimit);
}

// Evalúa si cabe una petición más con el consumo indicado. No modifica nada.
export function evaluateQuota(user: QuotaUser, usage: QuotaUsage, kind: QuotaKind): QuotaDecision {
  if (!validDay(usage.usageDay)) throw new Error("Día de consumo no válido.");
  const used = Math.max(0, kind === "ai" ? usage.aiRequests : usage.voiceRequests);
  const limit = limitFor(user, kind);
  const resetDay = addDays(usage.usageDay, 1);
  if (limit === null) return { allowed: true, remaining: null, limit: null, used, resetDay };
  return { allowed: used < limit, remaining: Math.max(0, limit - used), limit, used, resetDay };
}

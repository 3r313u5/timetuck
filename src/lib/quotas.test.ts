import test from "node:test";
import assert from "node:assert/strict";
import { QUOTA_TIERS, defaultLimitsForTier, defaultTierForRole, evaluateQuota, isQuotaKind, isQuotaTier, isRole, limitFor, validDailyLimit } from "./quotas.ts";
import type { QuotaUser } from "./quotas.ts";

const user = (tier: QuotaUser["aiQuotaTier"], patch: Partial<QuotaUser> = {}): QuotaUser => ({ aiQuotaTier: tier, ...defaultLimitsForTier(tier), ...patch });
const usage = (aiRequests: number, voiceRequests = 0) => ({ usageDay: "2026-03-28", aiRequests, voiceRequests });

test("límites por defecto de cada tier y tier inicial por rol", () => {
  assert.deepEqual(defaultLimitsForTier("demo"), { dailyAiLimit: 10, dailyVoiceLimit: 5 });
  assert.deepEqual(defaultLimitsForTier("standard"), { dailyAiLimit: 40, dailyVoiceLimit: 20 });
  assert.ok(defaultLimitsForTier("developer").dailyAiLimit > defaultLimitsForTier("standard").dailyAiLimit);
  assert.ok(defaultLimitsForTier("unlimited").dailyVoiceLimit >= defaultLimitsForTier("developer").dailyVoiceLimit);
  assert.equal(defaultTierForRole("user"), "demo");
  assert.equal(defaultTierForRole("developer"), "developer");
  // Cada llamada devuelve una copia: modificarla no altera el catálogo.
  defaultLimitsForTier("demo").dailyAiLimit = 999;
  assert.equal(defaultLimitsForTier("demo").dailyAiLimit, 10);
  assert.deepEqual([...QUOTA_TIERS], ["demo", "standard", "developer", "unlimited"]);
});

test("evaluateQuota informa de consumo, restante y día de reinicio", () => {
  assert.deepEqual(evaluateQuota(user("demo"), usage(3, 1), "ai"), { allowed: true, remaining: 7, limit: 10, used: 3, resetDay: "2026-03-29" });
  assert.deepEqual(evaluateQuota(user("demo"), usage(3, 1), "voice"), { allowed: true, remaining: 4, limit: 5, used: 1, resetDay: "2026-03-29" });
  assert.equal(evaluateQuota(user("standard"), { usageDay: "2026-12-31", aiRequests: 0, voiceRequests: 0 }, "ai").resetDay, "2027-01-01");
  assert.throws(() => evaluateQuota(user("demo"), { usageDay: "ayer", aiRequests: 0, voiceRequests: 0 }, "ai"));
});

test("se deniega al llegar al tope y cada tipo se cuenta por separado", () => {
  assert.equal(evaluateQuota(user("demo"), usage(9), "ai").allowed, true);
  const full = evaluateQuota(user("demo"), usage(10), "ai");
  assert.deepEqual([full.allowed, full.remaining, full.used], [false, 0, 10]);
  assert.equal(evaluateQuota(user("demo"), usage(25), "ai").remaining, 0);
  assert.equal(evaluateQuota(user("demo"), usage(10, 4), "voice").allowed, true);
  assert.equal(evaluateQuota(user("demo"), usage(0, 5), "voice").allowed, false);
  // Los límites personalizados mandan sobre los del tier.
  assert.equal(evaluateQuota(user("standard", { dailyAiLimit: 2 }), usage(2), "ai").allowed, false);
  assert.equal(evaluateQuota(user("standard", { dailyAiLimit: 0 }), usage(0), "ai").allowed, false);
});

test("el tier unlimited nunca bloquea", () => {
  const decision = evaluateQuota(user("unlimited", { dailyAiLimit: 0 }), usage(1_000_000), "ai");
  assert.deepEqual([decision.allowed, decision.limit, decision.remaining, decision.used], [true, null, null, 1_000_000]);
  assert.equal(limitFor(user("unlimited"), "voice"), null);
  assert.equal(limitFor(user("demo"), "voice"), 5);
});

test("validadores de rol, tier, tipo y límite", () => {
  assert.ok(isRole("developer") && !isRole("admin"));
  assert.ok(isQuotaTier("unlimited") && !isQuotaTier("premium"));
  assert.ok(isQuotaKind("voice") && !isQuotaKind("video"));
  assert.ok(validDailyLimit(0) && validDailyLimit(100_000));
  assert.ok(!validDailyLimit(-1) && !validDailyLimit(1.5) && !validDailyLimit("3") && !validDailyLimit(100_001));
});

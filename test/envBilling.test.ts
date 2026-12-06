/**
 * F19 settings: Paddle billing (2026-12-06), the legacy Stripe key with BEAF's
 * names, Slack, placeholders skipped, and an inline comment allowed.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const KEYS = [
  "PLATFORM_STRIPE_SECRET_KEY", "STRIPE_SECRET_KEY", "PLATFORM_STRIPE_WEBHOOK_SECRET", "STRIPE_WEBHOOK_SECRET",
  "CREATOR_GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_ID", "CREATOR_GOOGLE_CLIENT_SECRET", "GOOGLE_CLIENT_SECRET",
  "LIFETIME_MAX", "LIFETIME_DEAL_MAX_USERS", "TRIAL_DURATION_MINUTES",
  "PADDLE_ENVIRONMENT", "PADDLE_API_KEY", "PADDLE_CLIENT_TOKEN", "PADDLE_WEBHOOK_SECRET_KEY", "PADDLE_WEBHOOK_SECRET_KEYS",
  "PADDLE_PRICE_MONTHLY", "PADDLE_PRICE_YEARLY", "PADDLE_PRICE_LIFETIME", "LIFETIME_DISCOUNT_CODE",
  "SLACK_WEBHOOK_URL", "SLACK_NOTIFICATIONS_ENABLED", "TEAM_MAIL_ENABLED", "BYPASS_TEAM_MAIL",
];

async function loadWith(lines: string[]) {
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  const dir = mkdtempSync(join(tmpdir(), "mf-env-"));
  writeFileSync(join(dir, ".env"), lines.join("\n"));
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.resetModules();
  try {
    return await import("../src/config/env.js");
  } finally {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

afterEach(() => vi.restoreAllMocks());

describe("billing settings in .env", () => {
  it("reads BEAF's names for legacy Stripe, skips placeholders, and strips an inline comment", async () => {
    const { env } = await loadWith([
      "GOOGLE_CLIENT_ID=your-google-client-id.apps.googleusercontent.com",
      "GOOGLE_CLIENT_SECRET=your-google-client-secret",
      "STRIPE_SECRET_KEY='sk_test_abc'",
      "STRIPE_WEBHOOK_SECRET=whsec_your_webhook_signing_secret",
      "TRIAL_DURATION_MINUTES=10 # Optional: short trial for testing",
      "LIFETIME_DEAL_MAX_USERS=20",
    ]);
    expect(env.legacyStripe.secretKey).toBe("sk_test_abc");
    expect(env.legacyStripe.webhookSecret).toBe("");
    expect(env.billing.googleClientId).toBe("");
    expect(env.billing.trialMinutes).toBe(10);
    expect(env.billing.lifetimeMax).toBe(20);
  });

  it("prefers MemberFrame's own names when both are set", async () => {
    const { env } = await loadWith(["PLATFORM_STRIPE_SECRET_KEY=sk_test_ours", "STRIPE_SECRET_KEY=sk_test_beaf", "LIFETIME_MAX=5", "LIFETIME_DEAL_MAX_USERS=20"]);
    expect(env.legacyStripe.secretKey).toBe("sk_test_ours");
    expect(env.billing.lifetimeMax).toBe(5);
  });

  it("reads Paddle, cleans a pasted API key, and lists every webhook key once", async () => {
    const { env, paddleProblems } = await loadWith([
      "PADDLE_ENVIRONMENT=sandbox",
      'PADDLE_API_KEY="Bearer pdl_sdbx_apikey_01abc_secret"',
      "PADDLE_CLIENT_TOKEN=test_abc",
      "PADDLE_WEBHOOK_SECRET_KEY=gateway-secret-0123456789abcdef0123456789",
      "PADDLE_WEBHOOK_SECRET_KEYS=pdl_ntfset_old, gateway-secret-0123456789abcdef0123456789",
      "PADDLE_PRICE_MONTHLY=pri_01monthly",
      "PADDLE_PRICE_YEARLY=price_yearly_id_here",
      "LIFETIME_DISCOUNT_CODE=bfcm50",
    ]);
    expect(env.paddle.environment).toBe("sandbox");
    expect(env.paddle.apiKey).toBe("pdl_sdbx_apikey_01abc_secret");
    expect(env.paddle.webhookSecrets).toEqual(["gateway-secret-0123456789abcdef0123456789", "pdl_ntfset_old"]);
    expect(env.paddle.prices).toEqual({ monthly: "pri_01monthly", yearly: "", lifetime: "" });
    expect(env.billing.discounts.lifetime).toBe("BFCM50");
    expect(paddleProblems()).toEqual([]);
  });

  it("names a key or token from the other Paddle environment", async () => {
    const { paddleProblems } = await loadWith([
      "PADDLE_ENVIRONMENT=production",
      "PADDLE_API_KEY=pdl_sdbx_apikey_01abc_secret",
      "PADDLE_CLIENT_TOKEN=test_abc",
      "PADDLE_WEBHOOK_SECRET_KEY=gateway-secret-0123456789abcdef0123456789",
    ]);
    const problems = paddleProblems().join(" ");
    expect(problems).toContain("live_ client token");
    expect(problems).toContain("pdl_live_apikey_");
  });

  it("reads the Slack webhook (never live under test), and keeps team mail off unless asked", async () => {
    const { env } = await loadWith(["SLACK_WEBHOOK_URL=https://hooks.slack.invalid/services/T/B/x"]);
    expect(env.slack).toEqual({ webhookUrl: "https://hooks.slack.invalid/services/T/B/x", enabled: false });
    expect(env.billing.teamMailEnabled).toBe(false);
    const on = await loadWith(["TEAM_MAIL_ENABLED=true"]);
    expect(on.env.billing.teamMailEnabled).toBe(true);
  });
});

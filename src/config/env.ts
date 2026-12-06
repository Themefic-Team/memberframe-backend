/**
 * Typed configuration, validated once at boot.
 *
 * Every value is read here and nowhere else, so `process.env` appears exactly
 * once in this codebase. A module that reaches for an environment variable
 * directly is reading something nothing validated.
 *
 * The validation is strict and fatal on purpose. A server that starts with a
 * broken mail configuration and discovers it at the first password reset is
 * worse than one that refuses to start: the first loses a member's reset, the
 * second loses nothing because it never served a request.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

// ============================================================================
// .env LOADING
// ============================================================================
// Hand-rolled rather than `dotenv`, because the parsing needed is ten lines and
// this file is the one place a dependency would read a secret.

function loadDotEnv(): void {
  const file = path.join(process.cwd(), ".env");

  let contents: string;
  try {
    contents = readFileSync(file, "utf-8");
  } catch {
    // No .env is legitimate: a container passes real environment variables.
    return;
  }

  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;

    const separator = line.indexOf("=");
    if (separator === -1) continue;

    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();

    // Strip one layer of matching quotes. A URL with a # in it needs them.
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1);
    } else {
      // An unquoted value ends at " #", as dotenv reads it, so
      // `TRIAL_DURATION_MINUTES=10 # testing` is 10, not a refused integer.
      const comment = value.search(/\s#/);
      if (comment !== -1) value = value.slice(0, comment).trimEnd();
    }

    // A real environment variable wins over the file, so a container override
    // works without editing anything.
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

// ============================================================================
// READERS
// ============================================================================

const missing: string[] = [];
const invalid: string[] = [];

function str(key: string, fallback?: string): string {
  const value = process.env[key];
  if (value !== undefined && value !== "") return value;
  if (fallback !== undefined) return fallback;
  missing.push(key);
  return "";
}

function int(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return fallback;

  // Not parseInt: it accepts "5abc" and returns 5, so a typo becomes a silent
  // wrong value rather than an error anyone sees.
  if (!/^-?\d+$/.test(raw.trim())) {
    invalid.push(`${key} must be an integer, got "${raw}"`);
    return fallback;
  }

  return Number(raw.trim());
}

function bool(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return fallback;

  const value = raw.trim().toLowerCase();
  if (value === "true" || value === "1" || value === "yes") return true;
  if (value === "false" || value === "0" || value === "no") return false;

  invalid.push(`${key} must be true or false, got "${raw}"`);
  return fallback;
}

function oneOf<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return fallback;

  const value = raw.trim() as T;
  if (allowed.includes(value)) return value;

  invalid.push(`${key} must be one of ${allowed.join(", ")}, got "${raw}"`);
  return fallback;
}

/**
 * A value copied from an example file and never filled in: "your-google-client-id...",
 * "whsec_your_webhook_signing_secret", "price_monthly_id_here". Read as unset, so a
 * half-filled .env turns a feature off instead of calling Stripe or Google with junk.
 */
function isPlaceholder(value: string): boolean {
  return /your[-_]/i.test(value) || /_here$/i.test(value);
}

/**
 * The first of several names that holds a real value. F19 billing reads
 * MemberFrame's own names first and the BEAF backend's after them, so one .env
 * layout works for every Framefic plugin (the company billing standard).
 */
function firstOf(...keys: string[]): string {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value && !isPlaceholder(value)) return value;
  }
  return "";
}

/** `int` over the first of several names that is set. */
function intOf(keys: string[], fallback: number): number {
  const key = keys.find((name) => (process.env[name] ?? "").trim() !== "");
  return key ? int(key, fallback) : fallback;
}

/**
 * Whether a plan is sold (as Hydra Booking and Social Share): ENABLE_<PLAN>_PLAN,
 * or <PLAN>_PLAN_ENABLE, <PLAN>_PLAN_ENABLED, PLAN_<PLAN>_ENABLED. Unset: sold.
 * yes, true, 1, on, enabled: sold; anything else: not.
 */
export function planEnabledEnv(plan: "MONTHLY" | "YEARLY" | "LIFETIME", source: NodeJS.ProcessEnv = process.env): boolean {
  const raw = source[`ENABLE_${plan}_PLAN`] ?? source[`${plan}_PLAN_ENABLE`] ?? source[`${plan}_PLAN_ENABLED`] ?? source[`PLAN_${plan}_ENABLED`];
  if (raw === undefined || raw.trim() === "") return true;
  return ["yes", "true", "1", "on", "enabled"].includes(raw.trim().toLowerCase());
}

/**
 * A plan's own discount: a Paddle discount code (2026-12-06, was a Stripe
 * promotion code), or null when unset or switched off (empty, null, undefined,
 * none, false, 0). Upper-cased, as Paddle stores codes.
 */
export function discountCodeEnv(key: string, source: NodeJS.ProcessEnv = process.env): string | null {
  const value = source[key]?.trim() ?? "";
  return value === "" || ["null", "undefined", "none", "false", "0"].includes(value.toLowerCase()) ? null : value.toUpperCase();
}

/**
 * A Paddle API key as pasted: trimmed, without surrounding quotes or a leading
 * "Bearer " (paddle-skill gotcha 3). A full key is pdl_sdbx_apikey_<id>_<secret>.
 */
export function cleanPaddleKey(raw: string | undefined): string {
  let value = (raw ?? "").trim();
  value = value.replace(/^["']+|["']+$/g, "").trim();
  value = value.replace(/^bearer\s+/i, "").trim();
  return isPlaceholder(value) ? "" : value;
}

/** A yes/no value with a default, never fatal (Slack and team mail toggles). */
function flag(key: string, fallback: boolean): boolean {
  const raw = process.env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (["true", "1", "yes", "on"].includes(raw)) return true;
  if (["false", "0", "no", "off"].includes(raw)) return false;
  return fallback;
}

// ============================================================================
// THE CONFIGURATION
// ============================================================================

const nodeEnv = oneOf("NODE_ENV", ["development", "test", "production"] as const, "development");
const mailDriver = oneOf("MAIL_DRIVER", ["log", "smtp"] as const, "log");

export const env = {
  nodeEnv,
  isProduction: nodeEnv === "production",
  isTest: nodeEnv === "test",

  port: int("PORT", 4001),
  apiBaseUrl: str("API_BASE_URL", "http://127.0.0.1:4001"),

  database: {
    // Under test there is no .env and no MySQL, and a unit test that imports
    // this module for a rate-limit constant should not need either. The
    // placeholder is deliberately unreachable rather than a plausible local
    // URL, so a test that genuinely tries to connect fails loudly instead of
    // quietly talking to a real development database.
    url:
      nodeEnv === "test"
        ? (process.env["DATABASE_URL"] ?? "mysql://test:test@127.0.0.1:1/memberframe_test_unused")
        : str("DATABASE_URL"),
    connectionLimit: int("DATABASE_CONNECTION_LIMIT", 0),
    /**
     * How the app signs in to MySQL. `prisma` is Prisma's own engine. `mariadb`
     * goes through the MariaDB JavaScript driver (`@prisma/adapter-mariadb`),
     * which also supports MySQL users on `sha256_password`, a login method
     * Prisma's engine refuses ("Unknown authentication plugin"). Migrations
     * follow the same choice: `node dist/migrate.js`.
     */
    driver: oneOf("DATABASE_DRIVER", ["prisma", "mariadb"] as const, "prisma"),
  },

  session: {
    cookieName: str("SESSION_COOKIE_NAME", "mf_session"),
    ttlSeconds: int("SESSION_TTL_SECONDS", 86_400),
    rememberTtlSeconds: int("SESSION_REMEMBER_TTL_SECONDS", 2_592_000),
    crossSite: bool("SESSION_COOKIE_CROSS_SITE", false),
  },

  mail: {
    driver: mailDriver,
    fromAddress: str("MAIL_FROM_ADDRESS", "no-reply@memberframe.test"),
    fromName: str("MAIL_FROM_NAME", "MemberFrame"),
    host: process.env["MAIL_HOST"] ?? "",
    port: int("MAIL_PORT", 587),
    secure: bool("MAIL_SECURE", false),
    user: process.env["MAIL_USER"] ?? "",
    password: process.env["MAIL_PASSWORD"] ?? "",
    /**
     * Whether a site's own SMTP host may be a private address or use any port
     * (25-custom-smtp.md section 3.1). On outside production, so a developer
     * can point a site at Mailpit; off in production, where it would let a
     * creator probe the platform's own network.
     */
    siteSmtpAllowPrivate: bool("SITE_SMTP_ALLOW_PRIVATE_HOSTS", nodeEnv !== "production"),
  },

  passwordReset: {
    urlTemplate: str(
      "PASSWORD_RESET_URL_TEMPLATE",
      "https://example.framer.website/reset-password?token={token}"
    ),
    ttlSeconds: int("PASSWORD_RESET_TTL_SECONDS", 900),
  },

  otp: {
    ttlSeconds: int("OTP_TTL_SECONDS", 600),
    resendLockSeconds: int("OTP_RESEND_LOCK_SECONDS", 60),
    maxAttempts: int("OTP_MAX_ATTEMPTS", 3),
  },

  login: {
    maxFailures: int("LOGIN_MAX_FAILURES", 5),
    lockoutSeconds: int("LOGIN_LOCKOUT_SECONDS", 900),
  },

  payments: {
    /**
     * 32 bytes, base64. Encrypts every gateway secret at rest (`lib/secretBox.ts`).
     * Empty means payments are off: the payment routes answer 503 with
     * `payments_not_configured` rather than store a key in the clear.
     */
    encryptionKey: process.env["PAYMENTS_ENCRYPTION_KEY"] ?? "",
    /**
     * Development only. The `whsec_` secret `stripe listen` prints, accepted
     * for Stripe webhooks in addition to the stored one, so a forwarded test
     * event verifies without registering an endpoint. Ignored in production.
     */
    stripeCliWebhookSecret: process.env["STRIPE_CLI_WEBHOOK_SECRET"] ?? "",
    /** How often the expiry sweep runs, in seconds. F18 and period-end cancels. */
    sweepSeconds: int("PAYMENTS_SWEEP_SECONDS", 300),
  },

  /**
   * FP-12 protected files. `local` keeps uploads on this machine's disk, which
   * is right for one server with a persistent volume. `s3` keeps them in any
   * S3 compatible bucket (AWS S3, Cloudflare R2, Backblaze B2, MinIO): set it
   * for more than one server, or a host whose disk is wiped on deploy.
   */
  assets: {
    driver: oneOf("ASSET_STORAGE", ["local", "s3"] as const, "local"),
    localDir: str("ASSET_STORAGE_DIR", "storage/assets"),
    maxBytes: int("ASSET_MAX_BYTES", 250 * 1024 * 1024),
    /** Seconds a download link works. PRD F10 and S5: 60. */
    linkSeconds: int("ASSET_LINK_SECONDS", 60),
    /**
     * Signs download links. Leave empty on one server: a random secret is made
     * at startup, which only ends links younger than a minute on a restart.
     * Set the same value on every server behind a load balancer.
     */
    signingSecret: process.env["ASSET_SIGNING_SECRET"] ?? "",
    s3: {
      /** e.g. https://<account>.r2.cloudflarestorage.com or https://s3.eu-west-1.amazonaws.com */
      endpoint: process.env["ASSET_S3_ENDPOINT"] ?? "",
      bucket: process.env["ASSET_S3_BUCKET"] ?? "",
      /** `auto` for R2. */
      region: process.env["ASSET_S3_REGION"] ?? "auto",
      accessKeyId: process.env["ASSET_S3_ACCESS_KEY_ID"] ?? "",
      secretAccessKey: process.env["ASSET_S3_SECRET_ACCESS_KEY"] ?? "",
    },
  },

  /**
   * F19: what creators pay MemberFrame (19-pro-lock-and-trial.md). MemberFrame's
   * own Stripe account, entirely separate from the creators' gateway keys in
   * `payments` above, which take their members' money.
   */
  /**
   * The promo campaign card on the panel's Home (37-promo-campaign-card.md),
   * the same env names as Hydra Booking. Read by GET /api/plugin/announcement.
   * Kept as raw strings on purpose: services/license/announcement.ts parses and
   * validates them, and a bad value hides the card instead of stopping the server.
   */
  announcement: {
    enabled: process.env["ANNOUNCEMENT_ENABLED"]?.trim() ?? "",
    campaignId: process.env["ANNOUNCEMENT_CAMPAIGN_ID"]?.trim() ?? "",
    couponCode: process.env["ANNOUNCEMENT_COUPON_CODE"]?.trim() ?? "",
    countdownEnabled: process.env["ANNOUNCEMENT_COUNTDOWN_ENABLED"]?.trim() ?? "",
    durationMinutes: process.env["ANNOUNCEMENT_DURATION_MINUTES"]?.trim() ?? "",
    countdownVisibleMinutes: process.env["ANNOUNCEMENT_COUNTDOWN_VISIBLE_MINUTES"]?.trim() ?? "",
    title: process.env["ANNOUNCEMENT_TITLE"]?.trim() ?? "",
    subtitle: process.env["ANNOUNCEMENT_SUBTITLE"]?.trim() ?? "",
    buttonText: process.env["ANNOUNCEMENT_BUTTON_TEXT"]?.trim() ?? "",
    showTo: process.env["ANNOUNCEMENT_SHOW_TO"]?.trim() ?? "",
  },
  /**
   * MemberFrame's own plans on Paddle Billing (2026-12-06, replaces the platform
   * Stripe account; docs/stripe-to-paddle-changes-requirement.md). Every value
   * belongs to ONE Paddle environment. Webhooks arrive through the Framefic
   * payment gateway (sandbox: app.framefic.com/sandbox-payments, live:
   * app.framefic.com/payments), which re-signs them with ROUTE_MEMBERFRAME_SECRET.
   */
  paddle: {
    environment: (process.env["PADDLE_ENVIRONMENT"]?.trim().toLowerCase() === "production" ? "production" : "sandbox") as "sandbox" | "production",
    /** Server API key (pdl_sdbx_apikey_... / pdl_live_apikey_...). Never sent to a browser. */
    apiKey: cleanPaddleKey(process.env["PADDLE_API_KEY"]),
    /** Client-side token (test_... / live_...): the only value the checkout page shows. */
    clientToken: firstOf("PADDLE_CLIENT_TOKEN"),
    /** The gateway's ROUTE_MEMBERFRAME_SECRET (or a direct destination's pdl_ntfset_ key). */
    webhookSecret: firstOf("PADDLE_WEBHOOK_SECRET_KEY", "PADDLE_WEBHOOK_SECRET"),
    /** Every accepted key: the one above plus PADDLE_WEBHOOK_SECRET_KEYS (comma separated), for a switch-over. */
    webhookSecrets: [firstOf("PADDLE_WEBHOOK_SECRET_KEY", "PADDLE_WEBHOOK_SECRET"), ...(process.env["PADDLE_WEBHOOK_SECRET_KEYS"] ?? "").split(",")]
      .map((value) => value.trim())
      .filter((value, index, all) => value !== "" && !isPlaceholder(value) && all.indexOf(value) === index),
    /** pri_... ids. The amounts shown in the panel are read from Paddle. `npm run paddle:prices`. */
    prices: {
      monthly: firstOf("PADDLE_PRICE_MONTHLY"),
      yearly: firstOf("PADDLE_PRICE_YEARLY"),
      lifetime: firstOf("PADDLE_PRICE_LIFETIME"),
    },
  },
  /**
   * Older subscriptions bought on the platform Stripe account before 2026-12-06.
   * Kept only while such a subscription still renews (requirement doc, section 7):
   * their webhook, cancel, resume and portal. New checkouts never use Stripe.
   * Empty: no legacy Stripe handling.
   */
  legacyStripe: {
    secretKey: firstOf("PLATFORM_STRIPE_SECRET_KEY", "STRIPE_SECRET_KEY"),
    webhookSecret: firstOf("PLATFORM_STRIPE_WEBHOOK_SECRET", "STRIPE_WEBHOOK_SECRET"),
    returnUrl: str("BILLING_RETURN_URL", "https://framer.com/projects"),
  },
  /**
   * Team alerts go to a Slack channel (2026-12-06): sign ups, sign ins, trials,
   * purchases, renewals, cancellations, failed payments. paddle-skill section 7.
   */
  slack: {
    webhookUrl: firstOf("SLACK_WEBHOOK_URL"),
    /**
     * On by default once a webhook URL is set. Never under test: .env is read
     * there too, and a test must not post to the team's real channel.
     */
    enabled: nodeEnv !== "test" && flag("SLACK_NOTIFICATIONS_ENABLED", true),
  },
  billing: {
    /**
     * A Paddle discount code each plan gets on its own (as Hydra's *_DISCOUNT_CODE):
     * shown struck through on the plan cards and applied at checkout unless the
     * creator types another code. Unset: none.
     */
    discounts: {
      monthly: discountCodeEnv("MONTHLY_DISCOUNT_CODE"),
      yearly: discountCodeEnv("YEARLY_DISCOUNT_CODE"),
      lifetime: discountCodeEnv("LIFETIME_DISCOUNT_CODE"),
    },
    /** Which plans are sold. A plan switched off is hidden in the panel, refused at checkout, and needs no price. */
    enabled: {
      monthly: planEnabledEnv("MONTHLY"),
      yearly: planEnabledEnv("YEARLY"),
      lifetime: planEnabledEnv("LIFETIME"),
    },
    /** How many lifetime plans are sold before the offer closes. BEAF: 20. */
    lifetimeMax: intOf(["LIFETIME_MAX", "LIFETIME_DEAL_MAX_USERS"], 20),
    trialDays: int("TRIAL_DURATION_DAYS", 7),
    /** Testing only: a trial this many minutes long instead. 0 means use days. */
    trialMinutes: int("TRIAL_DURATION_MINUTES", 0),
    /** BEAF's team notice emails. Empty sends none. Off unless TEAM_MAIL_ENABLED=true: Slack replaces them. */
    teamEmail: process.env["TEAM_NOTIFICATION_EMAIL"] ?? "",
    /** paddle-skill section 7: team mail is off by default (TEAM_MAIL_ENABLED=true, or BYPASS_TEAM_MAIL=false, turns it on). */
    teamMailEnabled: flag("TEAM_MAIL_ENABLED", false) || !flag("BYPASS_TEAM_MAIL", true),
    /**
     * Whether an unlicensed site is refused on the member API (402
     * license_inactive). On everywhere but unit tests, whose member route tests
     * predate F19 and mock no license.
     */
    enforce: bool("LICENSE_ENFORCEMENT", nodeEnv !== "test"),
    /** How often the trial and renewal job runs, in seconds. */
    jobSeconds: int("LICENSE_JOB_SECONDS", 3600),
    /**
     * Google sign in on the hosted account page (F19). MemberFrame's own OAuth
     * client, not a site's. Empty hides the Google button.
     */
    /**
     * Signs the seal the Builder puts on every component it inserts, so a
     * copied and pasted component can be told apart (27-instance-seal.md).
     * Also signs OAuth state and avatar links. Required in production. No
     * secret is written in source (paddle-skill 5 and 9.1, 2026-12-06): without
     * the env value, development and tests get a random one per process, so
     * seals do not survive a restart there. Set it in .env to keep them.
     */
    instanceSealSecret:
      process.env["INSTANCE_SEAL_SECRET"]?.trim() || (nodeEnv === "production" ? "" : randomBytes(32).toString("base64url")),
    googleClientId: firstOf("CREATOR_GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_ID"),
    googleClientSecret: firstOf("CREATOR_GOOGLE_CLIENT_SECRET", "GOOGLE_CLIENT_SECRET"),
  },

  rateLimit: {
    windowSeconds: int("RATE_LIMIT_WINDOW_SECONDS", 900),
    maxPerEmail: int("RATE_LIMIT_MAX_PER_EMAIL", 5),
    maxPerIp: int("RATE_LIMIT_MAX_PER_IP", 20),
  },
} as const;

// ============================================================================
// FATAL CHECKS
// ============================================================================

/** Rules that are not about presence but about coherence. */
function crossChecks(): void {
  if (env.mail.driver === "smtp" && env.mail.host === "") {
    invalid.push("MAIL_DRIVER=smtp needs MAIL_HOST. Use MAIL_DRIVER=log to skip sending.");
  }

  if (env.assets.driver === "s3") {
    const s3 = env.assets.s3;
    if (!s3.endpoint.startsWith("https://") || !s3.bucket || !s3.accessKeyId || !s3.secretAccessKey) {
      invalid.push(
        "ASSET_STORAGE=s3 needs ASSET_S3_ENDPOINT (https), ASSET_S3_BUCKET, ASSET_S3_ACCESS_KEY_ID and ASSET_S3_SECRET_ACCESS_KEY."
      );
    }
  }

  if (env.assets.linkSeconds < 10 || env.assets.linkSeconds > 600) {
    invalid.push("ASSET_LINK_SECONDS must be between 10 and 600. PRD F10 asks for 60.");
  }

  if (!env.passwordReset.urlTemplate.includes("{token}")) {
    invalid.push("PASSWORD_RESET_URL_TEMPLATE must contain {token} or the link cannot work.");
  }

  // Production-only, because these two are exactly the settings a developer
  // leaves at their local value and then deploys.
  if (env.isProduction) {
    if (!env.apiBaseUrl.startsWith("https://")) {
      invalid.push("API_BASE_URL must be https in production. A session cookie needs Secure.");
    }

    if (env.mail.driver === "log") {
      invalid.push("MAIL_DRIVER=log in production means no member ever receives an email.");
    }

    if (env.payments.encryptionKey === "") {
      invalid.push("PAYMENTS_ENCRYPTION_KEY is required in production. Generate one with: openssl rand -base64 32");
    }

    const billing = env.billing;
    const paddle = env.paddle;
    if (!paddle.apiKey || !paddle.clientToken || !paddle.webhookSecret) {
      invalid.push(
        "PADDLE_API_KEY, PADDLE_CLIENT_TOKEN and PADDLE_WEBHOOK_SECRET_KEY are required in production: without them no creator can subscribe. The webhook key is the Framefic gateway's ROUTE_MEMBERFRAME_SECRET."
      );
    }
    // Only a plan that is sold needs a price (ENABLE_<PLAN>_PLAN).
    const unpriced = (["monthly", "yearly", "lifetime"] as const).filter((plan) => billing.enabled[plan] && !paddle.prices[plan]);
    if (unpriced.length > 0) {
      invalid.push(`${unpriced.map((plan) => `PADDLE_PRICE_${plan.toUpperCase()}`).join(", ")} required in production for every plan that is sold. Create them with: npm run paddle:prices, or switch the plan off with ENABLE_<PLAN>_PLAN=no`);
    }
    if (!billing.enabled.monthly && !billing.enabled.yearly && !billing.enabled.lifetime) {
      invalid.push("ENABLE_MONTHLY_PLAN, ENABLE_YEARLY_PLAN and ENABLE_LIFETIME_PLAN are all off: at least one plan must be sold");
    }
    if (!billing.instanceSealSecret) {
      invalid.push("INSTANCE_SEAL_SECRET is required in production. Generate one with: openssl rand -base64 32");
    }
    if (billing.trialMinutes > 0) {
      invalid.push("TRIAL_DURATION_MINUTES is for testing. Remove it in production.");
    }

    if (env.session.crossSite && !env.apiBaseUrl.startsWith("https://")) {
      invalid.push("SESSION_COOKIE_CROSS_SITE needs https. SameSite=None requires Secure.");
    }
  }
}

crossChecks();

if (missing.length > 0 || invalid.length > 0) {
  /**
   * Fatal everywhere except under test.
   *
   * Refusing to start is right for a server: one that boots with a broken mail
   * configuration and finds out at the first password reset has already lost
   * that member's reset. But `process.exit` at import time also makes every
   * module that imports this file untestable, and a unit test for rate-limit
   * arithmetic should not need a database URL to run.
   *
   * Under test the problems are printed and execution continues. Anything that
   * actually needs the missing value still fails, at the point of use, with an
   * error naming it.
   */
  const lines = [
    "",
    nodeEnv === "test"
      ? "Configuration problems (not fatal under test):"
      : "MemberFrame API cannot start: the configuration is incomplete.",
    "",
  ];

  if (missing.length > 0) {
    lines.push("Missing, with no safe default:");
    for (const key of missing) lines.push(`  ${key}`);
    lines.push("");
  }

  if (invalid.length > 0) {
    lines.push("Invalid:");
    for (const problem of invalid) lines.push(`  ${problem}`);
    lines.push("");
  }

  lines.push("Copy .env.example to .env and fill it in. Every value is documented there.");
  lines.push("");

  // Written to stderr rather than thrown: a stack trace above a configuration
  // problem buries the one line that says what to fix.
  process.stderr.write(lines.join("\n"));

  if (nodeEnv !== "test") process.exit(1);
}

/** What keeps Paddle billing from working: missing values, or a key or token from the other environment. */
export function paddleProblems(paddle: typeof env.paddle = env.paddle): string[] {
  const problems: string[] = [];
  const absent = (
    [
      ["PADDLE_API_KEY", paddle.apiKey],
      ["PADDLE_CLIENT_TOKEN", paddle.clientToken],
      ["PADDLE_WEBHOOK_SECRET_KEY", paddle.webhookSecret],
    ] as const
  )
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (absent.length > 0) problems.push(`not set: ${absent.join(", ")}. The plan routes answer 503 billing_not_configured.`);
  if (paddle.clientToken) {
    const wanted = paddle.environment === "production" ? "live_" : "test_";
    if (!paddle.clientToken.startsWith(wanted)) problems.push(`PADDLE_ENVIRONMENT=${paddle.environment} needs a ${wanted} client token; the checkout page stays closed.`);
  }
  if (paddle.apiKey) {
    const wanted = paddle.environment === "production" ? "pdl_live_" : "pdl_sdbx_";
    if (!paddle.apiKey.startsWith(wanted)) problems.push(`PADDLE_ENVIRONMENT=${paddle.environment} needs a ${wanted}apikey_ key; Paddle will refuse this one.`);
  }
  return problems;
}

// Told, never fatal outside production: an unfinished billing setup must not stop sign in.
if (nodeEnv !== "test") {
  for (const problem of paddleProblems()) process.stderr.write(`[config] Paddle billing: ${problem}\n`);
}

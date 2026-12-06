/**
 * MemberFrame's plans on Paddle (2026-12-06; replaces the Stripe tests
 * planSwitches, couponReplace and stripeCustomer). Hermetic: Paddle's REST API
 * is a stubbed `fetch`, the database an in-memory stand-in, no Slack, no SMTP.
 *
 *   - which plans are sold (ENABLE_<PLAN>_PLAN) and each plan's own discount
 *   - discount arithmetic and Paddle's `restrict_to`
 *   - checkout: one customer per creator, a transaction tagged for the gateway
 *   - a coupon after checkout replaces the open transaction
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown> & { id: string };
const db = vi.hoisted(() => {
  const state = { user: { paddleCustomerId: null as string | null }, rows: [] as Array<Record<string, unknown> & { id: string }>, userUpdates: [] as unknown[] };
  let next = 0;
  const matches = (row: Record<string, unknown>, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(([key, value]) => {
      if (value && typeof value === "object" && "not" in (value as object)) return row[key] !== (value as { not: unknown }).not;
      return row[key] === value;
    });
  return {
    state,
    prisma: {
      user: {
        findUnique: vi.fn(async () => ({ paddleCustomerId: state.user.paddleCustomerId })),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          state.userUpdates.push(data);
          if ("paddleCustomerId" in data) state.user.paddleCustomerId = data["paddleCustomerId"] as string | null;
          return {};
        }),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      pluginSubscription: {
        count: vi.fn(async () => 0),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `row_${++next}`, createdAt: new Date(), ...data };
          state.rows.push(row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = state.rows.find((entry) => entry.id === where.id)!;
          Object.assign(row, data);
          return row;
        }),
        updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const hits = state.rows.filter((row) => matches(row, where));
          for (const row of hits) Object.assign(row, data);
          return { count: hits.length };
        }),
        findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => state.rows.filter((row) => matches(row, where))),
        findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => [...state.rows].reverse().find((row) => matches(row, where)) ?? null),
      },
    },
  };
});
vi.mock("../src/config/db.js", () => ({ prisma: db.prisma }));
vi.mock("../src/services/license/licenseService.js", () => ({
  resolveLicense: vi.fn(async () => ({ state: "none", subscriptionId: null })),
  invalidateLicense: vi.fn(),
}));
vi.mock("../src/services/license/trialService.js", () => ({ markTrialConverted: vi.fn(async () => undefined) }));
vi.mock("../src/services/license/licenseMail.js", () => ({ teamAlert: vi.fn() }));

const { env, planEnabledEnv, discountCodeEnv } = await import("../src/config/env.js");
const billingService = await import("../src/services/license/billingService.js");
const { plansView, assertSold, discountFits, discountedMinor, resetBillingCaches, startCheckout, applyCoupon, OWNER_TAG, isOurs } = billingService;

const paddle = env.paddle as unknown as { apiKey: string; environment: string; prices: Record<string, string> };
const billing = env.billing as unknown as { enabled: Record<string, boolean>; discounts: Record<string, string | null> };

const PRICES: Record<string, Record<string, unknown>> = {
  pri_m: { id: "pri_m", status: "active", product_id: "pro_mf", unit_price: { amount: "499", currency_code: "USD" }, billing_cycle: { interval: "month", frequency: 1 } },
  pri_y: { id: "pri_y", status: "active", product_id: "pro_mf", unit_price: { amount: "4999", currency_code: "USD" }, billing_cycle: { interval: "year", frequency: 1 } },
  pri_l: { id: "pri_l", status: "active", product_id: "pro_mf", unit_price: { amount: "9999", currency_code: "USD" }, billing_cycle: null },
};
const DISCOUNTS: Record<string, Record<string, unknown>> = {
  LTD50: { id: "dsc_ltd50", code: "LTD50", status: "active", type: "percentage", amount: "50", restrict_to: ["pri_l"] },
  ANY10: { id: "dsc_any10", code: "ANY10", status: "active", type: "percentage", amount: "10", restrict_to: null },
};

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

/** Paddle's API, as a stub: prices, discounts, customers, transactions. */
function stubPaddle(options: { customerKnown?: boolean; existingByEmail?: boolean } = {}) {
  const calls: Call[] = [];
  let txn = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    expect(u.origin).toBe("https://sandbox-api.paddle.com");
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ method, path: u.pathname + u.search, body });
    const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
    const price = u.pathname.match(/^\/prices\/(.+)$/);
    if (price) {
      const found = PRICES[decodeURIComponent(price[1]!)];
      return found ? ok(found) : new Response(JSON.stringify({ error: { code: "not_found", detail: "No such price" } }), { status: 404 });
    }
    if (u.pathname === "/discounts") {
      const code = u.searchParams.get("code") ?? "";
      return ok(DISCOUNTS[code] ? [DISCOUNTS[code]] : []);
    }
    const customer = u.pathname.match(/^\/customers\/(ctm_[a-z0-9_]+)$/);
    if (customer) return options.customerKnown ? ok({ id: customer[1] }) : new Response(JSON.stringify({ error: { code: "not_found", detail: "Customer not found" } }), { status: 404 });
    if (u.pathname === "/customers" && method === "GET") return ok(options.existingByEmail ? [{ id: "ctm_by_email", email: "ada@example.com" }] : []);
    if (u.pathname === "/customers" && method === "POST") return ok({ id: "ctm_new", email: "ada@example.com" });
    if (u.pathname === "/transactions" && method === "POST") {
      txn += 1;
      const id = `txn_${String(txn).padStart(26, "0")}`;
      const items = (body?.["items"] as Array<Record<string, unknown>>) ?? [];
      const priceId = items[0]?.["price_id"] as string | undefined;
      const list = Number((PRICES[priceId ?? ""]?.["unit_price"] as { amount: string } | undefined)?.amount ?? 0);
      const discount = body?.["discount_id"] ? Object.values(DISCOUNTS).find((entry) => entry["id"] === body["discount_id"]) : null;
      const due = discount ? Math.round(list * (1 - Number(discount["amount"]) / 100)) : list;
      return ok({ id, status: "ready", currency_code: "USD", details: { totals: { grand_total: String(due) } } });
    }
    const transaction = u.pathname.match(/^\/transactions\/(txn_[a-z0-9]+)$/);
    if (transaction && method === "GET") return ok({ id: transaction[1], status: "ready" });
    if (transaction && method === "PATCH") return ok({ id: transaction[1], status: "canceled" });
    return new Response(JSON.stringify({ error: { code: "not_found", detail: "unexpected" } }), { status: 404 });
  });
  return calls;
}

const OWNER = { id: "user_1", email: "ada@example.com", name: "Ada" };
const PROJECT = { siteId: "site_1", siteName: "Tabfolio" };

beforeEach(() => {
  paddle.apiKey = "pdl_sdbx_apikey_01test_secret";
  paddle.environment = "sandbox";
  paddle.prices = { monthly: "pri_m", yearly: "pri_y", lifetime: "pri_l" };
  billing.enabled = { monthly: true, yearly: true, lifetime: true };
  billing.discounts = { monthly: null, yearly: null, lifetime: null };
  db.state.user.paddleCustomerId = null;
  db.state.rows = [];
  db.state.userUpdates = [];
  resetBillingCaches();
});
afterEach(() => vi.unstubAllGlobals());

describe("the env switches", () => {
  it("sells a plan unless it is switched off, under any of the shared names", () => {
    expect(planEnabledEnv("YEARLY", {})).toBe(true);
    for (const on of ["yes", "TRUE", "1", "on", "enabled"]) expect(planEnabledEnv("YEARLY", { ENABLE_YEARLY_PLAN: on })).toBe(true);
    for (const off of ["no", "false", "0", "off", "maybe"]) expect(planEnabledEnv("YEARLY", { ENABLE_YEARLY_PLAN: off })).toBe(false);
    expect(planEnabledEnv("LIFETIME", { LIFETIME_PLAN_ENABLED: "no" })).toBe(false);
  });

  it("reads a discount code upper-cased, and treats empty, none, or false as none", () => {
    expect(discountCodeEnv("LIFETIME_DISCOUNT_CODE", { LIFETIME_DISCOUNT_CODE: " ltd50 " })).toBe("LTD50");
    for (const off of ["", "null", "none", "FALSE", "0", "undefined"]) expect(discountCodeEnv("LIFETIME_DISCOUNT_CODE", { LIFETIME_DISCOUNT_CODE: off })).toBeNull();
  });
});

describe("discount arithmetic", () => {
  it("takes a percent or an amount off, never below zero", () => {
    expect(discountedMinor(9999, { percentOff: 50, amountOffMinor: null })).toBe(5000);
    expect(discountedMinor(499, { percentOff: null, amountOffMinor: 100 })).toBe(399);
    expect(discountedMinor(499, { percentOff: null, amountOffMinor: 1000 })).toBe(0);
    expect(discountedMinor(499, null)).toBe(499);
  });

  it("fits a plan when restrict_to names its price or product, or nothing", () => {
    const lifetime = { priceId: "pri_l", productId: "pro_mf" };
    expect(discountFits({ restrictTo: null }, lifetime)).toBe(true);
    expect(discountFits({ restrictTo: ["pri_l"] }, lifetime)).toBe(true);
    expect(discountFits({ restrictTo: ["pri_m"] }, lifetime)).toBe(false);
    // An upgrade to lifetime is a custom price: only a product wide code fits it.
    expect(discountFits({ restrictTo: ["pri_l"] }, lifetime, true)).toBe(false);
    expect(discountFits({ restrictTo: ["pro_mf"] }, lifetime, true)).toBe(true);
  });
});

describe("the plans the panel is sent", () => {
  it("reads the prices from Paddle and says which provider and environment", async () => {
    stubPaddle();
    const view = await plansView();
    expect(view.plans.map((plan) => [plan.id, plan.amountMinor, plan.interval])).toEqual([
      ["monthly", 499, "month"],
      ["yearly", 4999, "year"],
      ["lifetime", 9999, null],
    ]);
    expect(view).toMatchObject({ provider: "paddle", environment: "sandbox" });
    expect(view).not.toHaveProperty("publishableKey");
  });

  it("marks a switched off plan, which needs no price, and refuses to sell it", async () => {
    stubPaddle();
    billing.enabled.yearly = false;
    paddle.prices.yearly = "";
    const view = await plansView();
    expect(view.plans.find((plan) => plan.id === "yearly")).toMatchObject({ enabled: false, amountMinor: 0 });
    expect(() => assertSold("yearly")).toThrow(/not currently available/);
  });

  it("shows a plan's own discount with the price it leaves, only on the price it is for", async () => {
    stubPaddle();
    billing.discounts = { monthly: "LTD50", yearly: null, lifetime: "LTD50" };
    const view = await plansView();
    expect(view.plans.find((plan) => plan.id === "lifetime")!.discount).toMatchObject({ code: "LTD50", percentOff: 50, amountMinor: 5000 });
    expect(view.plans.find((plan) => plan.id === "monthly")!.discount).toBeNull();
  });

  it("leaves out a discount code Paddle does not know, instead of failing", async () => {
    stubPaddle();
    billing.discounts = { monthly: null, yearly: null, lifetime: "GONE" };
    const view = await plansView();
    expect(view.plans.find((plan) => plan.id === "lifetime")!.discount).toBeNull();
  });
});

describe("checkout", () => {
  it("tags the transaction for the Framefic gateway and links this server's checkout page", async () => {
    const calls = stubPaddle();
    const result = await startCheckout(OWNER, PROJECT, "monthly");
    const created = calls.find((call) => call.method === "POST" && call.path === "/transactions")!;
    expect(created.body).toMatchObject({
      items: [{ price_id: "pri_m", quantity: 1 }],
      customer_id: "ctm_new",
      collection_mode: "automatic",
      custom_data: { product: "memberframe", app: "memberframe", site_id: "site_1", user_id: "user_1", plan: "monthly", checkout_id: "row_1" },
    });
    expect(result.checkoutUrl).toBe(`${env.apiBaseUrl.replace(/\/+$/, "")}/checkout/paddle?_ptxn=${result.transactionId}`);
    expect(result).toMatchObject({ mode: "subscription", amountDueMinor: 499, currency: "usd", complete: false, couponCode: null });
    expect(db.state.rows[0]).toMatchObject({ status: "incomplete", paddleTransactionId: result.transactionId, paddlePriceId: "pri_m" });
    expect(OWNER_TAG).toEqual({ app: "memberframe", product: "memberframe" });
    expect(isOurs({ product: "memberframe" })).toBe(true);
    expect(isOurs({ product: "calfic" })).toBe(false);
  });

  it("keeps a stored customer Paddle still knows", async () => {
    db.state.user.paddleCustomerId = "ctm_known";
    const calls = stubPaddle({ customerKnown: true });
    await startCheckout(OWNER, PROJECT, "monthly");
    expect(calls.some((call) => call.method === "POST" && call.path === "/customers")).toBe(false);
    expect(calls.find((call) => call.path === "/transactions")!.body).toMatchObject({ customer_id: "ctm_known" });
  });

  it("replaces a stored customer from another environment, finding the one with this email", async () => {
    db.state.user.paddleCustomerId = "ctm_sandbox_old";
    const calls = stubPaddle({ customerKnown: false, existingByEmail: true });
    await startCheckout(OWNER, PROJECT, "monthly");
    expect(db.state.userUpdates).toEqual([{ paddleCustomerId: null }, { paddleCustomerId: "ctm_by_email" }]);
    expect(calls.find((call) => call.path === "/transactions")!.body).toMatchObject({ customer_id: "ctm_by_email" });
  });

  it("applies the plan's own discount unless the creator removed it", async () => {
    billing.discounts.lifetime = "LTD50";
    const calls = stubPaddle();
    const withOwn = await startCheckout(OWNER, PROJECT, "lifetime");
    expect(withOwn).toMatchObject({ couponCode: "LTD50", amountDueMinor: 5000, mode: "payment" });
    const without = await startCheckout(OWNER, PROJECT, "lifetime", undefined, true);
    expect(without).toMatchObject({ couponCode: null, amountDueMinor: 9999 });
    // The first, unpaid, was closed in Paddle before the second was made.
    expect(calls.some((call) => call.method === "PATCH" && call.path === `/transactions/${withOwn.transactionId}`)).toBe(true);
  });

  it("refuses a typed code restricted to another plan, plainly", async () => {
    stubPaddle();
    await expect(startCheckout(OWNER, PROJECT, "monthly", "LTD50")).rejects.toMatchObject({ status: 400, reason: "coupon_not_eligible" });
  });
});

describe("a coupon after checkout started", () => {
  it("closes the open transaction and makes a new one with the discount", async () => {
    const calls = stubPaddle();
    const first = await startCheckout(OWNER, PROJECT, "lifetime");
    const next = await applyCoupon(OWNER, PROJECT, "LTD50");
    expect(next).toMatchObject({ couponCode: "LTD50", amountDueMinor: 5000 });
    expect(next.transactionId).not.toBe(first.transactionId);
    expect((db.state.rows as Row[]).find((row) => row["paddleTransactionId"] === first.transactionId)).toMatchObject({ status: "expired" });
    expect(calls.filter((call) => call.method === "POST" && call.path === "/transactions").at(-1)!.body).toMatchObject({ discount_id: "dsc_ltd50" });
  });

  it("leaves the open checkout alone when the code is for another plan", async () => {
    stubPaddle();
    await startCheckout(OWNER, PROJECT, "monthly");
    await expect(applyCoupon(OWNER, PROJECT, "LTD50")).rejects.toMatchObject({ reason: "coupon_not_eligible" });
    expect(db.state.rows[0]).toMatchObject({ status: "incomplete" });
  });
});

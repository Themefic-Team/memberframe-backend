/**
 * Plans, checkout, upgrades, cancel and resume, with Paddle Billing.
 * F19, 19-pro-lock-and-trial.md sections 2.1, 2.3 and 5.
 *
 * 2026-12-06: moved from the platform Stripe account to Paddle, ported from
 * calfic-backend (services/license/billing.ts), the Framefic standard
 * (docs/stripe-to-paddle-changes-requirement.md):
 *
 *   1. The panel asks for a plan. This service stages a `plugin_subscriptions`
 *      row (status incomplete) and creates a Paddle transaction for the plan's
 *      price, with `custom_data` naming the product (`memberframe`, the Framefic
 *      payment gateway's route key), the row, the site and the user.
 *   2. The panel links to <API_BASE_URL>/checkout/paddle?_ptxn=txn_...
 *      (routes/paddle.ts), where Paddle.js takes the card. Nothing about the
 *      card ever reaches the panel or this server.
 *   3. The webhook (paddleWebhook.ts, through the gateway), or the panel's
 *      confirm, reads the transaction back from Paddle and writes the rows.
 *      Paddle is the source of truth: a browser coming back alone never
 *      activates a plan.
 *
 * Plans bought on Stripe before the switch keep renewing there; cancel, resume
 * and the portal reach them through legacyStripe.ts. Every entry point is
 * reached through a route that has checked the creator owns the project.
 *
 * Emails: none to the creator from here (Paddle sends receipts as Merchant of
 * Record). The team hears in Slack (`teamAlert`), once per paid transaction.
 */

import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { ApiError } from "../../middleware/errors.js";
import { asList, asRecord, asString, isoDate, minor, paddleList, paddleRequest, PaddleRestError, type PaddleObject } from "../../lib/paddleRest.js";
import { invalidateLicense, resolveLicense, type PlanId } from "./licenseService.js";
import { markTrialConverted } from "./trialService.js";
import { upgradeQuote, yearlySavingPercent } from "./proration.js";
import { recordPayment, type PaymentKind } from "./pluginPayments.js";
import { cancelStripeAtPeriodEnd, endStripeNow, resumeStripe, stripePortalUrl } from "./legacyStripe.js";
import { teamAlert } from "./licenseMail.js";

export const APP = "memberframe";

/**
 * Who a Paddle transaction or subscription belongs to, in its `custom_data`.
 * `product` is what the Framefic payment gateway routes on (ROUTES=memberframe,
 * ROUTE_MEMBERFRAME_PRODUCT_KEYS=memberframe). Paddle copies a transaction's
 * custom_data onto its subscription, so renewals and cancels route too.
 */
export const OWNER_TAG = { app: APP, product: APP } as const;

/** Whether custom_data names MemberFrame (either marker). */
export function isOurs(data: PaddleObject): boolean {
  return data["app"] === APP || data["product"] === APP;
}

const PLAN_IDS: ReadonlyArray<PlanId> = ["monthly", "yearly", "lifetime"];

const refuse = (status: number, code: string, message: string) => new ApiError(status, code, message, { message });
const lower = (currency: string | null | undefined): string => (currency ?? "usd").toLowerCase();

export interface PlanPrice {
  id: PlanId;
  priceId: string;
  productId: string;
  amountMinor: number;
  currency: string;
  interval: "month" | "year" | null;
}

// ============================================================================
// PRICES
// ============================================================================

let priceCache: { at: number; prices: Record<PlanId, PlanPrice> } | null = null;
const PRICE_CACHE_MS = 10 * 60_000;

/** Test only. */
export function resetBillingCaches(): void {
  priceCache = null;
  discountCache.clear();
}

/** The three plans, read from Paddle so the panel shows what Paddle charges. */
export async function planPrices(): Promise<Record<PlanId, PlanPrice>> {
  if (priceCache && Date.now() - priceCache.at < PRICE_CACHE_MS) return priceCache.prices;
  const read = async (id: PlanId): Promise<PlanPrice> => {
    const priceId = env.paddle.prices[id];
    if (!priceId) throw refuse(503, "billing_not_configured", `No Paddle price is set for the ${id} plan.`);
    const price = await paddleRequest("GET", `/prices/${encodeURIComponent(priceId)}`);
    const interval = asString(asRecord(price["billing_cycle"])["interval"]);
    const amount = minor(asRecord(price["unit_price"])["amount"]);
    // Monthly renews every month (every day is allowed in the sandbox, to test renewals fast); lifetime never.
    const fits =
      id === "lifetime" ? !price["billing_cycle"] : id === "yearly" ? interval === "year" : interval === "month" || (env.paddle.environment === "sandbox" && interval === "day");
    if (asString(price["status"]) !== "active" || amount === null || !fits || price["trial_period"]) {
      throw refuse(503, "billing_not_configured", `The Paddle ${id} price must be active, fixed, without a Paddle trial${id === "lifetime" ? ", and one time" : `, and billed every ${id === "yearly" ? "year" : "month"}`}.`);
    }
    return {
      id,
      priceId,
      productId: asString(price["product_id"]) ?? "",
      amountMinor: amount,
      currency: lower(asString(asRecord(price["unit_price"])["currency_code"])),
      interval: id === "monthly" ? "month" : id === "yearly" ? "year" : null,
    };
  };
  // A plan switched off (ENABLE_<PLAN>_PLAN=no) may have no price: it stands at 0 and is never sold (assertSold).
  const readOrOff = async (id: PlanId): Promise<PlanPrice> => {
    if (env.billing.enabled[id]) return read(id);
    return read(id).catch(() => ({ id, priceId: "", productId: "", amountMinor: 0, currency: "usd", interval: id === "monthly" ? "month" : id === "yearly" ? "year" : null }));
  };
  const [monthly, yearly, lifetime] = await Promise.all(PLAN_IDS.map(readOrOff));
  const prices = { monthly: monthly!, yearly: yearly!, lifetime: lifetime! };
  priceCache = { at: Date.now(), prices };
  return prices;
}

/** A plan switched off in env is not sold: not bought, not upgraded to. */
export function assertSold(plan: PlanId): void {
  if (!env.billing.enabled[plan]) throw refuse(400, "plan_unavailable", "This plan is not currently available.");
}

/** Lifetime is sold `LIFETIME_MAX` times, then closes (BEAF's "spots left"). */
export async function lifetimeAvailability(): Promise<{ total: number; remaining: number }> {
  const taken = await prisma.pluginSubscription.count({ where: { plan: "lifetime", status: "paid" } });
  return { total: env.billing.lifetimeMax, remaining: Math.max(env.billing.lifetimeMax - taken, 0) };
}

export async function plansView() {
  const prices = await planPrices();
  const plans = [];
  for (const price of [prices.monthly, prices.yearly, prices.lifetime]) {
    const { id, amountMinor, currency, interval } = price;
    // The plan's own discount (env), with the price it leaves, so the cards show both: only when Paddle takes it on this price.
    const own = env.billing.enabled[id] ? await defaultDiscount(id) : null;
    const discount = own && discountFits(own, price) ? own : null;
    plans.push({
      id,
      enabled: env.billing.enabled[id],
      amountMinor,
      currency,
      interval,
      discount: discount ? { code: discount.code, percentOff: discount.percentOff, amountOffMinor: discount.amountOffMinor, amountMinor: discountedMinor(amountMinor, discount) } : null,
    });
  }
  return {
    plans,
    yearlySavingPercent: yearlySavingPercent(prices.monthly.amountMinor, prices.yearly.amountMinor),
    lifetime: await lifetimeAvailability(),
    provider: "paddle" as const,
    environment: env.paddle.environment,
  };
}

// ============================================================================
// CUSTOMERS AND DISCOUNTS
// ============================================================================

export interface Owner {
  id: string;
  email: string;
  name: string;
}

export interface Project {
  siteId: string;
  siteName: string;
}

/** One Paddle customer per creator: kept, found by email, or made on their first checkout. */
async function ensureCustomer(owner: Owner): Promise<string> {
  const user = await prisma.user.findUnique({ where: { id: owner.id }, select: { paddleCustomerId: true } });
  if (user?.paddleCustomerId) {
    // An id saved under another Paddle account or environment (sandbox to live) is unknown here: resolve again.
    try {
      await paddleRequest("GET", `/customers/${encodeURIComponent(user.paddleCustomerId)}`);
      return user.paddleCustomerId;
    } catch (error) {
      if (!(error instanceof PaddleRestError) || error.status !== 404) throw error;
      await prisma.user.update({ where: { id: owner.id }, data: { paddleCustomerId: null } });
    }
  }
  const email = owner.email.trim().toLowerCase();
  const find = async () => (await paddleList(`/customers?email=${encodeURIComponent(email)}`)).find((customer) => asString(customer["email"])?.toLowerCase() === email);
  let found = await find();
  if (!found) {
    try {
      found = await paddleRequest("POST", "/customers", { email, name: owner.name || email.split("@")[0], custom_data: { app: APP, user_id: owner.id } });
    } catch (error) {
      // Made a moment ago by a second click, or by another Framefic plugin on the same Paddle account.
      found = await find();
      if (!found) throw error;
    }
  }
  const id = asString(found["id"]);
  if (!id) throw refuse(502, "billing_failed", "Paddle could not prepare your customer account. Try again.");
  // Another MemberFrame account may hold this Paddle customer (same email, renamed account): release it first.
  await prisma.user.updateMany({ where: { paddleCustomerId: id, NOT: { id: owner.id } }, data: { paddleCustomerId: null } });
  await prisma.user.update({ where: { id: owner.id }, data: { paddleCustomerId: id } });
  return id;
}

export interface Discount {
  id: string;
  code: string;
  percentOff: number | null;
  amountOffMinor: number | null;
  /** Paddle's `restrict_to`: the price and product ids it applies to; null, every item. */
  restrictTo?: string[] | null;
}

/**
 * Whether Paddle takes the discount on this plan. Paddle refuses a restricted
 * code on any other item. Lifetime bought from a recurring plan is a custom
 * price (the price less the credit) with a price id of its own: there only a
 * product restriction, or none, matches.
 */
export function discountFits(discount: Pick<Discount, "restrictTo">, price: Pick<PlanPrice, "priceId" | "productId">, customPrice = false): boolean {
  const only = discount.restrictTo ?? [];
  if (only.length === 0) return true;
  return only.includes(price.productId) || (!customPrice && only.includes(price.priceId));
}

/** A discount code, active and not expired, or a clear refusal. */
export async function discountCode(code: string): Promise<Discount> {
  const wanted = code.trim().toUpperCase();
  const match = (await paddleList(`/discounts?code=${encodeURIComponent(wanted)}&status=active`)).find((entry) => asString(entry["code"])?.toUpperCase() === wanted && entry["status"] === "active");
  const expires = isoDate(match?.["expires_at"]);
  if (!match || (expires && expires.getTime() < Date.now())) throw refuse(400, "invalid_coupon", "That coupon code is not valid.");
  const type = asString(match["type"]);
  const amount = Number(asString(match["amount"]) ?? "0");
  return {
    id: asString(match["id"])!,
    code: asString(match["code"]) ?? wanted,
    percentOff: type === "percentage" ? amount : null,
    amountOffMinor: type === "percentage" ? null : Math.round(amount),
    restrictTo: Array.isArray(match["restrict_to"]) ? (match["restrict_to"] as unknown[]).filter((id): id is string => typeof id === "string") : null,
  };
}

/** What a price comes to with a discount, never below zero. */
export function discountedMinor(amountMinor: number, discount: Pick<Discount, "percentOff" | "amountOffMinor"> | null): number {
  if (!discount) return amountMinor;
  if (discount.percentOff !== null) return Math.max(Math.round(amountMinor * (1 - discount.percentOff / 100)), 0);
  return Math.max(amountMinor - (discount.amountOffMinor ?? 0), 0);
}

const discountCache = new Map<PlanId, { at: number; discount: Discount | null }>();

/** The plan's own discount (<PLAN>_DISCOUNT_CODE), when Paddle has it active. A refused code is left out, never an error. */
export async function defaultDiscount(plan: PlanId): Promise<Discount | null> {
  const code = env.billing.discounts[plan];
  if (!code) return null;
  const cached = discountCache.get(plan);
  if (cached && Date.now() - cached.at < PRICE_CACHE_MS) return cached.discount;
  const discount = await discountCode(code).catch(() => null);
  discountCache.set(plan, { at: Date.now(), discount });
  return discount;
}

/** A typed code Paddle would refuse on this plan: said plainly, before Paddle is asked. */
function assertFits(discount: Discount, price: PlanPrice, customPrice = false): Discount {
  if (!discountFits(discount, price, customPrice)) {
    throw refuse(400, "coupon_not_eligible", customPrice ? "That code does not apply to an upgrade to this plan." : "That code does not apply to this plan.");
  }
  return discount;
}

/** The code the creator typed (checked for this plan), else the plan's own when it fits. */
async function chosenDiscount(plan: PlanId, coupon: string | undefined, price: PlanPrice, customPrice = false): Promise<Discount | null> {
  if (coupon) return assertFits(await discountCode(coupon), price, customPrice);
  const own = await defaultDiscount(plan);
  return own && discountFits(own, price, customPrice) ? own : null;
}

/** The coupon check before paying. */
export async function checkCoupon(code: string): Promise<{ valid: true; percentOff: number | null; amountOffMinor: number | null }> {
  const found = await discountCode(code);
  return { valid: true, percentOff: found.percentOff, amountOffMinor: found.amountOffMinor };
}

// ============================================================================
// CHECKOUT
// ============================================================================

export interface CheckoutResult {
  /** Paddle's hosted checkout for this transaction, on this server. Null when nothing is left to pay. */
  checkoutUrl: string | null;
  transactionId: string | null;
  mode: "subscription" | "payment";
  amountDueMinor: number;
  creditMinor: number;
  currency: string;
  /** True when nothing is left to pay: the plan is already active. */
  complete: boolean;
  /** The discount code on this checkout (typed, or the plan's own), or null. */
  couponCode: string | null;
}

/** The page that opens Paddle's checkout for one transaction (routes/paddle.ts). */
export function checkoutPageUrl(transactionId: string): string {
  return `${env.apiBaseUrl.replace(/\/+$/, "")}/checkout/paddle?_ptxn=${encodeURIComponent(transactionId)}`;
}

const dueOf = (transaction: PaddleObject, fallback: number): number => {
  const totals = asRecord(asRecord(transaction["details"])["totals"]);
  return minor(totals["grand_total"]) ?? minor(totals["total"]) ?? fallback;
};

/** Close what a site left unpaid, so only one checkout can ever be paid. One Paddle already took is reconciled instead. */
async function closeStale(siteId: string): Promise<void> {
  const stale = await prisma.pluginSubscription.findMany({ where: { siteId, status: "incomplete" }, select: { id: true, paddleTransactionId: true } });
  for (const row of stale) {
    if (row.paddleTransactionId) {
      const transaction = await paddleRequest("GET", `/transactions/${row.paddleTransactionId}`).catch(() => null);
      const status = asString(transaction?.["status"]);
      if (status === "completed" || status === "paid") {
        await reconcileTransaction(row.paddleTransactionId);
        continue;
      }
      if (status === "draft" || status === "ready") await paddleRequest("PATCH", `/transactions/${row.paddleTransactionId}`, { status: "canceled" }).catch(() => undefined);
    }
    await prisma.pluginSubscription.updateMany({ where: { id: row.id, status: "incomplete" }, data: { status: "expired" } });
  }
}

/** Stage the row, then create the Paddle transaction it is paid with. */
async function createTransaction(input: {
  owner: Owner;
  project: Project;
  plan: PlanId;
  price: PlanPrice;
  discount: Discount | null;
  /** Lifetime bought from a recurring plan: the price less the unused time, and the plan it ends. */
  creditMinor?: number;
  replaces?: { id: string; provider: "paddle" | "stripe" } | null;
}): Promise<CheckoutResult> {
  const { owner, project, plan, price, discount } = input;
  const credit = input.creditMinor ?? 0;
  const customer = await ensureCustomer(owner);
  const charge = Math.max(price.amountMinor - credit, 0);
  const row = await prisma.pluginSubscription.create({
    data: { siteId: project.siteId, userId: owner.id, plan, status: "incomplete", paddlePriceId: price.priceId, amountMinor: charge, currency: price.currency },
  });
  const mode = plan === "lifetime" ? "payment" : "subscription";

  if (plan === "lifetime" && charge === 0) {
    // The unused time covers it all: nothing to collect.
    await recordLifetime({ rowId: row.id, siteId: project.siteId, userId: owner.id, amountMinor: 0, creditMinor: credit, currency: price.currency, transactionId: null, replaces: input.replaces ?? null });
    return { checkoutUrl: null, transactionId: null, mode, amountDueMinor: 0, creditMinor: credit, currency: price.currency, complete: true, couponCode: null };
  }

  const customData = {
    ...OWNER_TAG,
    checkout_id: row.id,
    site_id: project.siteId,
    user_id: owner.id,
    plan,
    project_name: project.siteName.slice(0, 200),
    ...(credit > 0 ? { credit_minor: String(credit) } : {}),
    ...(input.replaces ? { replaces_subscription: input.replaces.id, replaces_provider: input.replaces.provider } : {}),
  };
  // The catalog price, or (an upgrade to lifetime) the same product at the price less the credit.
  const item =
    credit > 0
      ? {
          quantity: 1,
          price: {
            description: "MemberFrame Lifetime, less the unused time of the current plan",
            name: "Lifetime",
            product_id: price.productId,
            unit_price: { amount: String(charge), currency_code: price.currency.toUpperCase() },
            tax_mode: "account_setting",
            quantity: { minimum: 1, maximum: 1 },
          },
        }
      : { price_id: price.priceId, quantity: 1 };

  let transaction: PaddleObject;
  try {
    transaction = await paddleRequest("POST", "/transactions", {
      items: [item],
      customer_id: customer,
      collection_mode: "automatic",
      custom_data: customData,
      ...(discount ? { discount_id: discount.id } : {}),
    });
  } catch (error) {
    await prisma.pluginSubscription.update({ where: { id: row.id }, data: { status: "expired" } });
    throw error;
  }
  const transactionId = asString(transaction["id"]);
  if (!transactionId) throw refuse(502, "billing_failed", "Paddle did not return a checkout. Try again.");
  await prisma.pluginSubscription.update({ where: { id: row.id }, data: { paddleTransactionId: transactionId } });
  return {
    checkoutUrl: checkoutPageUrl(transactionId),
    transactionId,
    mode,
    amountDueMinor: dueOf(transaction, charge),
    creditMinor: credit,
    currency: lower(asString(transaction["currency_code"]) ?? price.currency),
    complete: false,
    couponCode: discount?.code ?? null,
  };
}

/**
 * A first plan for a project with none. A project already on a plan upgrades instead.
 * `noDiscount`: the creator removed the code, so not even the plan's own discount applies.
 */
export async function startCheckout(owner: Owner, project: Project, plan: PlanId, coupon?: string, noDiscount = false): Promise<CheckoutResult> {
  await closeStale(project.siteId);
  const license = await resolveLicense(project.siteId);
  if (license.state === "active") throw refuse(400, "already_subscribed", "This project already has a plan. Upgrade it instead.");
  assertSold(plan);
  const prices = await planPrices();
  if (plan === "lifetime" && (await lifetimeAvailability()).remaining <= 0) throw refuse(400, "lifetime_sold_out", "Lifetime access is sold out.");
  const discount = noDiscount && !coupon ? null : await chosenDiscount(plan, coupon, prices[plan]);
  return createTransaction({ owner, project, plan, price: prices[plan], discount });
}

/** A coupon typed in the panel after checkout started: the open checkout is closed and a new one made with the discount. */
export async function applyCoupon(owner: Owner, project: Project, code: string): Promise<CheckoutResult> {
  const row = await prisma.pluginSubscription.findFirst({ where: { siteId: project.siteId, status: "incomplete" }, orderBy: { createdAt: "desc" } });
  if (!row) throw refuse(400, "no_checkout", "Start the payment again, then apply the coupon.");
  const prices = await planPrices();
  // Checked before the open checkout is closed: a code for another plan leaves it as it was.
  const discount = assertFits(await discountCode(code), prices[row.plan as PlanId]);
  await closeStale(project.siteId);
  const license = await resolveLicense(project.siteId);
  if (license.state === "active") throw refuse(400, "already_subscribed", "This project already has a plan.");
  return createTransaction({ owner, project, plan: row.plan as PlanId, price: prices[row.plan as PlanId], discount });
}

// ============================================================================
// FROM PADDLE TO OUR ROWS
// ============================================================================

/** Paddle's subscription status, in this table's words. */
export function ourStatus(paddleStatus: string, cancelScheduled: boolean): string {
  switch (paddleStatus) {
    case "active":
    case "trialing":
      return cancelScheduled ? "canceling" : "active";
    case "past_due":
      return "past_due";
    case "canceled":
      return "canceled";
    default:
      // paused: no access until resumed.
      return "expired";
  }
}

function planOfPrice(priceId: string | null): PlanId | null {
  if (!priceId) return null;
  if (priceId === env.paddle.prices.monthly) return "monthly";
  if (priceId === env.paddle.prices.yearly) return "yearly";
  if (priceId === env.paddle.prices.lifetime) return "lifetime";
  return null;
}

export interface Synced {
  id: string;
  siteId: string;
  userId: string;
  plan: string;
  previousStatus: string;
  previousCancelAtPeriodEnd: boolean;
  status: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: Date | null;
}

/**
 * Copy one subscription from Paddle into its row, found by the subscription id,
 * else by the checkout that made it (`custom_data.checkout_id`). Null when it is not ours.
 */
export async function syncSubscription(subscriptionId: string, given?: PaddleObject): Promise<Synced | null> {
  const subscription = given ?? (await paddleRequest("GET", `/subscriptions/${encodeURIComponent(subscriptionId)}`));
  const data = asRecord(subscription["custom_data"]);
  let existing = await prisma.pluginSubscription.findUnique({ where: { paddleSubscriptionId: subscriptionId } });
  const checkoutId = asString(data["checkout_id"]);
  if (!existing && checkoutId) {
    const staged = await prisma.pluginSubscription.findUnique({ where: { id: checkoutId } });
    if (staged && !staged.paddleSubscriptionId && staged.siteId === asString(data["site_id"])) existing = staged;
  }
  if (!existing && !isOurs(data)) return null;
  if (!existing && (!asString(data["site_id"]) || !asString(data["user_id"]))) return null;

  const item = asList(subscription["items"])[0] ?? {};
  const price = asRecord(item["price"]);
  const priceId = asString(price["id"]) ?? asString(item["price_id"]);
  const plan = planOfPrice(priceId) ?? (asString(data["plan"]) as PlanId | null) ?? (existing?.plan as PlanId | undefined) ?? "monthly";
  const scheduled = asRecord(subscription["scheduled_change"]);
  const cancelAtPeriodEnd = asString(scheduled["action"]) === "cancel";
  const status = ourStatus(asString(subscription["status"]) ?? "active", cancelAtPeriodEnd);
  const period = asRecord(subscription["current_billing_period"]);
  const end = (cancelAtPeriodEnd ? isoDate(scheduled["effective_at"]) : null) ?? isoDate(period["ends_at"]);

  const row = {
    plan,
    status,
    paddleSubscriptionId: subscriptionId,
    paddlePriceId: priceId,
    amountMinor: minor(asRecord(price["unit_price"])["amount"]) ?? existing?.amountMinor ?? 0,
    currency: lower(asString(subscription["currency_code"]) ?? existing?.currency),
    currentPeriodStart: isoDate(period["starts_at"]),
    currentPeriodEnd: end,
    cancelAtPeriodEnd,
    canceledAt: isoDate(subscription["canceled_at"]),
    ...(!existing?.startedAt ? { startedAt: isoDate(subscription["started_at"]) ?? new Date() } : {}),
  };
  const saved = existing
    ? await prisma.pluginSubscription.update({ where: { id: existing.id }, data: row })
    : await prisma.pluginSubscription.create({ data: { ...row, siteId: asString(data["site_id"])!, userId: asString(data["user_id"])! } });

  if (status === "active" || status === "past_due" || status === "canceling") await markTrialConverted(saved.siteId);
  invalidateLicense(saved.siteId);
  return {
    id: saved.id,
    siteId: saved.siteId,
    userId: saved.userId,
    plan: saved.plan,
    previousStatus: existing?.status ?? "incomplete",
    previousCancelAtPeriodEnd: existing?.cancelAtPeriodEnd ?? false,
    status,
    cancelAtPeriodEnd,
    currentPeriodEnd: end,
  };
}

/** A paid lifetime plan. Idempotent: `created` is true once, for the call that moved it to paid. */
export async function recordLifetime(input: {
  rowId: string | null;
  siteId: string;
  userId: string;
  amountMinor: number;
  creditMinor: number;
  currency: string;
  transactionId: string | null;
  replaces: { id: string; provider: "paddle" | "stripe" } | null;
}): Promise<{ id: string; created: boolean }> {
  const now = new Date();
  const existing = input.transactionId
    ? await prisma.pluginSubscription.findUnique({ where: { paddleTransactionId: input.transactionId } })
    : input.rowId
      ? await prisma.pluginSubscription.findUnique({ where: { id: input.rowId } })
      : null;
  if (existing?.status === "paid") return { id: existing.id, created: false };

  let id: string;
  if (existing) {
    // Only the call that moves it to paid reports `created`, so a webhook and a confirm racing alert once.
    const moved = await prisma.pluginSubscription.updateMany({ where: { id: existing.id, status: { not: "paid" } }, data: { status: "paid", plan: "lifetime", startedAt: now, amountMinor: input.amountMinor } });
    if (moved.count === 0) return { id: existing.id, created: false };
    id = existing.id;
  } else {
    id = (
      await prisma.pluginSubscription.create({
        data: { siteId: input.siteId, userId: input.userId, plan: "lifetime", status: "paid", paddleTransactionId: input.transactionId, amountMinor: input.amountMinor, currency: input.currency, startedAt: now },
      })
    ).id;
  }
  await recordPayment({ subscriptionId: id, kind: "lifetime", amountMinor: input.amountMinor, creditMinor: input.creditMinor, currency: input.currency, paddleTransactionId: input.transactionId, paidAt: now });

  // The recurring plan it replaces stops now: its unused time was the credit. Never refunded.
  if (input.replaces?.provider === "stripe") {
    await endStripeNow(input.replaces.id, "upgraded_to_lifetime");
  } else if (input.replaces) {
    await paddleRequest("POST", `/subscriptions/${encodeURIComponent(input.replaces.id)}/cancel`, { effective_from: "immediately" }).catch(() => undefined);
    await prisma.pluginSubscription.updateMany({
      where: { paddleSubscriptionId: input.replaces.id },
      data: { status: "canceled", canceledAt: now, cancelReason: "upgraded_to_lifetime", expiredNotifiedAt: now },
    });
  }
  await markTrialConverted(input.siteId);
  invalidateLicense(input.siteId);
  return { id, created: true };
}

export interface Reconciled {
  siteId: string;
  /** Paddle's transaction status: draft, ready, billed, paid, completed, canceled, past_due. */
  transactionStatus: string;
  lifetime: { created: boolean; amountMinor: number; currency: string; creditMinor: number } | null;
  synced: Synced | null;
  transaction: PaddleObject;
}

/** Why Paddle billed: the first checkout, a renewal, or a plan change. */
function paymentKind(origin: string | null): Exclude<PaymentKind, "lifetime"> {
  if (origin === "subscription_recurring") return "renewal";
  if (origin === "subscription_update" || origin === "subscription_charge") return "upgrade";
  return "initial";
}

/** Tell the team about a payment written for the first time. */
async function alertPaid(siteId: string, kind: "purchase" | "recurring" | "upgrade", details: { plan: string; amountMinor: number; currency: string; transactionId: string | null; coupon?: string | null; nextBillingDate?: Date | null }): Promise<void> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { siteName: true, user: { select: { email: true, name: true } } } });
  if (!site) return;
  teamAlert(kind, { name: site.user.name, email: site.user.email, projectName: site.siteName, siteId }, details);
}

/** The discount code on a transaction, for the team alert. */
function couponOf(transaction: PaddleObject): string | null {
  return asString(asRecord(transaction["discount"])["code"]) ?? null;
}

/**
 * Read one transaction from Paddle and write what it says: a lifetime plan
 * paid, or the subscription it made or renewed, and its `plugin_payments`
 * row. Null when it is not a MemberFrame plan. The webhook and the panel's
 * confirm both come here; whichever writes the payment first alerts Slack.
 */
export async function reconcileTransaction(transactionId: string, given?: PaddleObject): Promise<Reconciled | null> {
  const transaction = given ?? (await paddleRequest("GET", `/transactions/${encodeURIComponent(transactionId)}`));
  // A card change for a subscription is neither a purchase nor a renewal.
  if (asString(transaction["origin"]) === "subscription_payment_method_change") return null;
  const data = asRecord(transaction["custom_data"]);
  const subscriptionId = asString(transaction["subscription_id"]);
  const staged = await prisma.pluginSubscription.findFirst({
    where: { OR: [{ paddleTransactionId: transactionId }, ...(subscriptionId ? [{ paddleSubscriptionId: subscriptionId }] : [])] },
  });
  if (!staged && !isOurs(data)) return null;
  const status = asString(transaction["status"]) ?? "draft";
  const paid = status === "completed" || status === "paid";
  const totals = asRecord(asRecord(transaction["details"])["totals"]);
  const currency = lower(asString(transaction["currency_code"]) ?? staged?.currency);

  if (subscriptionId) {
    const synced = paid ? await syncSubscription(subscriptionId) : null;
    if (synced && staged && staged.id !== synced.id && staged.status === "incomplete") {
      // The checkout row became the subscription's row through custom_data; a duplicate stage is closed.
      await prisma.pluginSubscription.update({ where: { id: staged.id }, data: { status: "expired" } });
    }
    if (synced && paid) {
      const kind = paymentKind(asString(transaction["origin"]));
      const amountMinor = dueOf(transaction, 0);
      const fresh = await recordPayment({
        subscriptionId: synced.id,
        kind,
        amountMinor,
        creditMinor: Math.abs(minor(totals["credit"]) ?? 0),
        currency,
        paddleTransactionId: transactionId,
        paidAt: isoDate(transaction["billed_at"]) ?? new Date(),
      });
      if (fresh) {
        await alertPaid(synced.siteId, kind === "renewal" ? "recurring" : kind === "upgrade" ? "upgrade" : "purchase", {
          plan: synced.plan,
          amountMinor,
          currency,
          transactionId,
          coupon: couponOf(transaction),
          nextBillingDate: synced.currentPeriodEnd,
        });
      }
    }
    const siteId = synced?.siteId ?? staged?.siteId ?? asString(data["site_id"]);
    return siteId ? { siteId, transactionStatus: status, lifetime: null, synced, transaction } : null;
  }

  const siteId = staged?.siteId ?? asString(data["site_id"]);
  const userId = staged?.userId ?? asString(data["user_id"]);
  if (!siteId || !userId) return null;
  const plan = staged?.plan ?? asString(data["plan"]);
  if (plan !== "lifetime" || !paid) {
    // A subscription checkout that has not made its subscription yet, or an unpaid lifetime one: nothing to write.
    if (status === "canceled" && staged?.status === "incomplete") await prisma.pluginSubscription.update({ where: { id: staged.id }, data: { status: "expired" } });
    return { siteId, transactionStatus: status, lifetime: null, synced: null, transaction };
  }
  const amountMinor = dueOf(transaction, staged?.amountMinor ?? 0);
  const creditMinor = Number(asString(data["credit_minor"]) ?? 0) || 0;
  const replacesId = asString(data["replaces_subscription"]);
  const result = await recordLifetime({
    rowId: staged?.id ?? null,
    siteId,
    userId,
    amountMinor,
    creditMinor,
    currency,
    transactionId,
    replaces: replacesId ? { id: replacesId, provider: data["replaces_provider"] === "stripe" ? "stripe" : "paddle" } : null,
  });
  if (result.created) {
    await alertPaid(siteId, creditMinor > 0 ? "upgrade" : "purchase", { plan: "lifetime", amountMinor, currency, transactionId, coupon: couponOf(transaction) });
  }
  return { siteId, transactionStatus: status, lifetime: { created: result.created, amountMinor, currency, creditMinor }, synced: null, transaction };
}

/**
 * The panel's "I paid": read the transaction from Paddle and write the rows
 * now, rather than wait for the webhook. Safe in either order with it.
 */
export async function confirmCheckout(siteId: string, transactionId: string): Promise<void> {
  const result = await reconcileTransaction(transactionId);
  if (!result) throw refuse(400, "unknown_payment", "That payment is not for a MemberFrame plan.");
  if (result.siteId !== siteId) throw refuse(400, "wrong_project", "That payment is for another project.");
  if (result.transactionStatus !== "completed" && result.transactionStatus !== "paid") {
    throw refuse(400, "payment_incomplete", "The payment has not gone through yet. Finish it on Paddle's page, then check again.");
  }
  // Paid, but Paddle makes the subscription a moment later: success only once the plan is on.
  invalidateLicense(siteId);
  if ((await resolveLicense(siteId)).state !== "active") {
    throw refuse(409, "payment_processing", "Paddle has the payment and is finishing it. This takes a few seconds.");
  }
}

// ============================================================================
// UPGRADES
// ============================================================================

interface CurrentPlan {
  plan: PlanId;
  paddleSubscriptionId: string | null;
  /** A plan bought on Stripe before 2026-12-06 (legacyStripe.ts). */
  stripeSubscriptionId: string | null;
  amountMinor: number;
  currency: string;
  periodStart: Date | null;
  periodEnd: Date | null;
}

async function currentPlan(siteId: string): Promise<CurrentPlan> {
  const license = await resolveLicense(siteId);
  if (license.state !== "active" || !license.subscriptionId) throw refuse(400, "no_plan", "This project has no plan to upgrade. Choose one instead.");
  const row = await prisma.pluginSubscription.findUnique({ where: { id: license.subscriptionId } });
  if (!row) throw refuse(400, "no_plan", "This project has no plan to upgrade.");
  return {
    plan: row.plan as PlanId,
    paddleSubscriptionId: row.paddleSubscriptionId,
    stripeSubscriptionId: row.paddleSubscriptionId ? null : row.stripeSubscriptionId,
    amountMinor: row.amountMinor,
    currency: row.currency,
    periodStart: row.currentPeriodStart,
    periodEnd: row.currentPeriodEnd,
  };
}

export interface UpgradePreview {
  from: PlanId;
  to: PlanId;
  creditMinor: number;
  amountDueMinor: number;
  currency: string;
  /** When the new plan next renews; null for lifetime. */
  nextRenewal: string | null;
  /** The discount code on the upgrade (typed, or the target plan's own), or null. */
  couponCode: string | null;
  /** What the code took off, when known here; null when Paddle's figure already carries it. */
  discountMinor: number | null;
}

const magnitude = (value: unknown): number => Math.abs(minor(value) ?? 0);

const LEGACY_YEARLY = "This plan is billed through our previous payment provider, so it cannot move to Yearly here. Upgrade to Lifetime, or cancel it and choose Yearly when it ends.";

/** What an upgrade costs today, before the creator confirms it. No downgrades (BEAF). */
export async function upgradePreview(siteId: string, target: PlanId, now: Date = new Date(), coupon?: string): Promise<UpgradePreview> {
  assertSold(target);
  const current = await currentPlan(siteId);
  const prices = await planPrices();
  const quote = upgradeQuote({ from: current.plan, to: target, paidMinor: current.amountMinor, periodStart: current.periodStart, periodEnd: current.periodEnd, targetPriceMinor: prices[target].amountMinor, now });
  if (!quote.allowed) throw refuse(400, quote.reason ?? "downgrade_not_allowed", quote.reason === "same_plan" ? "This project is already on that plan." : "Moving to a smaller plan is not available.");
  if (target === "yearly" && current.stripeSubscriptionId) throw refuse(409, "legacy_plan", LEGACY_YEARLY);
  // To lifetime with a credit is a custom price (createTransaction): only a product wide code fits it.
  const discount = await chosenDiscount(target, coupon, prices[target], target === "lifetime" && quote.creditMinor > 0);

  if (target === "yearly" && current.paddleSubscriptionId) {
    // Paddle's own figure, so the preview is what the saved card is charged.
    const preview = await paddleRequest("PATCH", `/subscriptions/${current.paddleSubscriptionId}/preview`, {
      items: [{ price_id: prices.yearly.priceId, quantity: 1 }],
      proration_billing_mode: "prorated_immediately",
      ...(discount ? { discount: { id: discount.id, effective_from: "immediately" } } : {}),
    }).catch(() => null);
    const summary = asRecord(preview?.["update_summary"]);
    const result = asRecord(summary["result"]);
    if (preview && asString(result["action"])) {
      const next = isoDate(preview["next_billed_at"]) ?? isoDate(asRecord(preview["current_billing_period"])["ends_at"]);
      return {
        from: current.plan,
        to: target,
        creditMinor: magnitude(asRecord(summary["credit"])["amount"]),
        amountDueMinor: result["action"] === "charge" ? magnitude(result["amount"]) : 0,
        currency: lower(asString(result["currency_code"]) ?? current.currency),
        nextRenewal: (next ?? new Date(now.getTime() + 365 * 86_400_000)).toISOString(),
        couponCode: discount?.code ?? null,
        discountMinor: null,
      };
    }
  }
  // Paddle applies the discount to what is left after the credit: the same here.
  const due = discountedMinor(quote.amountDueMinor, discount);
  return {
    from: current.plan,
    to: target,
    creditMinor: quote.creditMinor,
    amountDueMinor: due,
    currency: prices[target].currency,
    nextRenewal: target === "lifetime" ? null : new Date(now.getTime() + 365 * 86_400_000).toISOString(),
    couponCode: discount?.code ?? null,
    discountMinor: discount ? quote.amountDueMinor - due : null,
  };
}

/**
 * Move up a plan. Monthly to yearly changes the Paddle subscription, prorated
 * and charged to the saved card at once (refused, plan unchanged, when the
 * card fails). To lifetime is a one time checkout for the price less the
 * credit, after which the recurring plan stops (on Paddle, or legacy Stripe).
 */
export async function upgrade(owner: Owner, project: Project, target: PlanId, coupon?: string): Promise<CheckoutResult> {
  const preview = await upgradePreview(project.siteId, target, new Date(), coupon);
  const current = await currentPlan(project.siteId);
  const prices = await planPrices();
  const discount = await chosenDiscount(target, coupon, prices[target], target === "lifetime" && preview.creditMinor > 0);

  if (target === "lifetime") {
    if ((await lifetimeAvailability()).remaining <= 0) throw refuse(400, "lifetime_sold_out", "Lifetime access is sold out.");
    await closeStale(project.siteId);
    const replaces = current.paddleSubscriptionId
      ? { id: current.paddleSubscriptionId, provider: "paddle" as const }
      : current.stripeSubscriptionId
        ? { id: current.stripeSubscriptionId, provider: "stripe" as const }
        : null;
    return createTransaction({ owner, project, plan: "lifetime", price: prices.lifetime, discount, creditMinor: preview.creditMinor, replaces });
  }

  if (!current.paddleSubscriptionId) throw refuse(400, "no_subscription", "This plan cannot be changed here.");
  const before = await paddleRequest("GET", `/subscriptions/${current.paddleSubscriptionId}`);
  if (asRecord(before["scheduled_change"])["action"]) throw refuse(409, "change_scheduled", "Resume the plan before changing it.");
  const updated = await paddleRequest("PATCH", `/subscriptions/${current.paddleSubscriptionId}`, {
    items: [{ price_id: prices.yearly.priceId, quantity: 1 }],
    proration_billing_mode: "prorated_immediately",
    ...(discount ? { discount: { id: discount.id, effective_from: "immediately" } } : {}),
    // A declined card leaves the plan as it was.
    on_payment_failure: "prevent_change",
    custom_data: { ...asRecord(before["custom_data"]), ...OWNER_TAG, plan: "yearly" },
  });
  await syncSubscription(current.paddleSubscriptionId, updated);
  return { checkoutUrl: null, transactionId: null, mode: "subscription", amountDueMinor: preview.amountDueMinor, creditMinor: preview.creditMinor, currency: preview.currency, complete: true, couponCode: preview.couponCode };
}

// ============================================================================
// CANCEL, RESUME, PORTAL
// ============================================================================

async function recurringOf(siteId: string): Promise<CurrentPlan> {
  const current = await currentPlan(siteId);
  if (!current.paddleSubscriptionId && !current.stripeSubscriptionId) throw refuse(400, "not_recurring", "Lifetime access does not renew, so there is nothing to cancel.");
  return current;
}

/** Stop renewing; paid time runs to the period end. Nothing is refunded. */
export async function cancelAtPeriodEnd(siteId: string, reason: string): Promise<{ endsAt: string | null; newlyCanceled: boolean; plan: string | null }> {
  const current = await recurringOf(siteId);
  if (!current.paddleSubscriptionId) {
    const synced = await cancelStripeAtPeriodEnd(current.stripeSubscriptionId!, reason);
    return { endsAt: synced?.currentPeriodEnd?.toISOString() ?? null, newlyCanceled: Boolean(synced?.cancelAtPeriodEnd && !synced.previousCancelAtPeriodEnd), plan: synced?.plan ?? null };
  }
  const id = current.paddleSubscriptionId;
  const before = await paddleRequest("GET", `/subscriptions/${id}`);
  const subscription =
    asRecord(before["scheduled_change"])["action"] === "cancel" || before["status"] === "canceled"
      ? before
      : await paddleRequest("POST", `/subscriptions/${id}/cancel`, { effective_from: "next_billing_period" });
  await prisma.pluginSubscription.updateMany({ where: { paddleSubscriptionId: id }, data: { cancelReason: reason.slice(0, 500) } });
  const synced = await syncSubscription(id, subscription);
  // This call saw the change, so the webhook after it will not: the route tells the team once.
  const newlyCanceled = Boolean(synced?.cancelAtPeriodEnd && !synced.previousCancelAtPeriodEnd);
  return { endsAt: synced?.currentPeriodEnd?.toISOString() ?? null, newlyCanceled, plan: synced?.plan ?? null };
}

/** Undo a scheduled cancel before the period ends. */
export async function resume(siteId: string): Promise<void> {
  const current = await recurringOf(siteId);
  if (!current.paddleSubscriptionId) {
    await resumeStripe(current.stripeSubscriptionId!);
    return;
  }
  const id = current.paddleSubscriptionId;
  const subscription = await paddleRequest("PATCH", `/subscriptions/${id}`, { scheduled_change: null });
  await prisma.pluginSubscription.updateMany({ where: { paddleSubscriptionId: id }, data: { cancelReason: null } });
  await syncSubscription(id, subscription);
}

/** Paddle's customer portal (invoices, the saved card, cancel), or Stripe's for a legacy plan. A fresh link each time. */
export async function billingPortalUrl(owner: Owner, siteId: string): Promise<string> {
  const legacy = await prisma.pluginSubscription.findFirst({
    where: { siteId, paddleSubscriptionId: null, stripeSubscriptionId: { not: null }, status: { in: ["active", "canceling", "past_due"] } },
    select: { id: true },
  });
  if (legacy) return stripePortalUrl(owner.id);
  const customer = await ensureCustomer(owner);
  const rows = await prisma.pluginSubscription.findMany({
    where: { siteId, paddleSubscriptionId: { not: null }, status: { in: ["active", "canceling", "past_due"] } },
    select: { paddleSubscriptionId: true },
  });
  const session = await paddleRequest("POST", `/customers/${customer}/portal-sessions`, { subscription_ids: rows.map((row) => row.paddleSubscriptionId!) });
  const url = asString(asRecord(asRecord(session["urls"])["general"])["overview"]);
  if (!url) throw refuse(502, "billing_failed", "Paddle did not return a billing link. Try again.");
  return url;
}

export { PaddleRestError };

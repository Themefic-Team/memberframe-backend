/**
 * Plans bought on the platform Stripe account before 2026-12-06, when new
 * checkouts moved to Paddle (docs/stripe-to-paddle-changes-requirement.md,
 * section 7). Stripe cannot hand a subscription to Paddle, so a creator still
 * renewing on Stripe keeps working here until that subscription ends:
 *
 *   - its webhook events (platformWebhook.ts) keep the row in step,
 *   - cancel, resume and the billing portal go to Stripe for that row,
 *   - an upgrade to Lifetime is paid on Paddle and stops the Stripe plan.
 *
 * Nothing here starts a checkout. Once no row with a `stripe_subscription_id`
 * is active, past_due or canceling, delete this file, platformWebhook.ts,
 * lib/stripeRest.ts and the PLATFORM_STRIPE_* env.
 */

import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { PlatformBillingError, asNumber, asRecord, asString, fromUnix, platformStripe, type StripeObject } from "../../lib/stripeRest.js";
import { invalidateLicense, type PlanId } from "./licenseService.js";
import { markTrialConverted } from "./trialService.js";
import { recordPayment } from "./pluginPayments.js";

const APP = "memberframe";

/** Whether legacy Stripe calls can be made at all. */
export function legacyStripeReady(): boolean {
  return env.legacyStripe.secretKey !== "";
}

/** Stripe's subscription status, in this table's words. */
export function ourStripeStatus(stripeStatus: string, cancelAtPeriodEnd: boolean): string {
  switch (stripeStatus) {
    case "active":
    case "trialing":
      return cancelAtPeriodEnd ? "canceling" : "active";
    case "past_due":
      return "past_due";
    case "canceled":
      return "canceled";
    case "incomplete":
      return "incomplete";
    default:
      return "expired";
  }
}

function periodOf(subscription: StripeObject): { start: Date | null; end: Date | null } {
  const items = asRecord(subscription["items"]);
  const first = asRecord(Array.isArray(items["data"]) ? items["data"][0] : null);
  return {
    start: fromUnix(subscription["current_period_start"]) ?? fromUnix(first["current_period_start"]),
    end: fromUnix(subscription["current_period_end"]) ?? fromUnix(first["current_period_end"]),
  };
}

export interface StripeSynced {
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

/** Copy one legacy Stripe subscription into its row. Null when it is not one of ours. */
export async function syncStripeSubscription(stripeSubscriptionId: string, given?: StripeObject): Promise<StripeSynced | null> {
  const subscription = given ?? (await platformStripe("GET", `/subscriptions/${stripeSubscriptionId}`));
  const metadata = asRecord(subscription["metadata"]);
  const existing = await prisma.pluginSubscription.findUnique({ where: { stripeSubscriptionId } });
  if (!existing && metadata["app"] !== APP) return null;
  if (!existing && (!asString(metadata["site_id"]) || !asString(metadata["user_id"]))) return null;

  const items = asRecord(subscription["items"]);
  const price = asRecord(asRecord(Array.isArray(items["data"]) ? items["data"][0] : null)["price"]);
  const plan = (asString(metadata["plan"]) as PlanId | null) ?? (existing?.plan as PlanId | undefined) ?? "monthly";
  const cancelAtPeriodEnd = subscription["cancel_at_period_end"] === true;
  const status = ourStripeStatus(asString(subscription["status"]) ?? "incomplete", cancelAtPeriodEnd);
  const { start, end } = periodOf(subscription);

  const data = {
    plan,
    status,
    stripePriceId: asString(price["id"]),
    amountMinor: asNumber(price["unit_amount"]) ?? existing?.amountMinor ?? 0,
    currency: asString(price["currency"]) ?? existing?.currency ?? "usd",
    currentPeriodStart: start,
    currentPeriodEnd: end,
    cancelAtPeriodEnd,
    canceledAt: fromUnix(subscription["canceled_at"]),
    ...(status !== "incomplete" && !existing?.startedAt ? { startedAt: fromUnix(subscription["start_date"]) ?? new Date() } : {}),
  };
  const row = existing
    ? await prisma.pluginSubscription.update({ where: { id: existing.id }, data })
    : await prisma.pluginSubscription.create({ data: { ...data, siteId: asString(metadata["site_id"])!, userId: asString(metadata["user_id"])!, stripeSubscriptionId } });

  if (status === "active" || status === "past_due" || status === "canceling") await markTrialConverted(row.siteId);
  invalidateLicense(row.siteId);
  return {
    id: row.id,
    siteId: row.siteId,
    userId: row.userId,
    plan: row.plan,
    previousStatus: existing?.status ?? "incomplete",
    previousCancelAtPeriodEnd: existing?.cancelAtPeriodEnd ?? false,
    status,
    cancelAtPeriodEnd,
    currentPeriodEnd: end,
  };
}

/** A legacy lifetime PaymentIntent that succeeded (one started before the switch). Idempotent. */
export async function recordStripeLifetime(input: {
  siteId: string;
  userId: string;
  amountMinor: number;
  creditMinor: number;
  currency: string;
  paymentIntentId: string;
  replacesSubscription: string | null;
}): Promise<{ id: string; created: boolean }> {
  const now = new Date();
  const existing = await prisma.pluginSubscription.findUnique({ where: { stripePaymentIntentId: input.paymentIntentId } });
  if (existing?.status === "paid") return { id: existing.id, created: false };
  const row = existing
    ? await prisma.pluginSubscription.update({ where: { id: existing.id }, data: { status: "paid", startedAt: now } })
    : await prisma.pluginSubscription.create({
        data: { siteId: input.siteId, userId: input.userId, plan: "lifetime", status: "paid", stripePaymentIntentId: input.paymentIntentId, amountMinor: input.amountMinor, currency: input.currency, startedAt: now },
      });
  await recordPayment({ subscriptionId: row.id, kind: "lifetime", amountMinor: input.amountMinor, creditMinor: input.creditMinor, currency: input.currency, stripePaymentIntentId: input.paymentIntentId, paidAt: now });
  if (input.replacesSubscription) await endStripeNow(input.replacesSubscription, "upgraded_to_lifetime");
  await markTrialConverted(input.siteId);
  invalidateLicense(input.siteId);
  return { id: row.id, created: true };
}

/** Stop a legacy Stripe subscription at once, no refund (its unused time was the lifetime credit). */
export async function endStripeNow(stripeSubscriptionId: string, reason: string): Promise<void> {
  const now = new Date();
  if (legacyStripeReady()) {
    await platformStripe("DELETE", `/subscriptions/${stripeSubscriptionId}`, { prorate: false, invoice_now: false }).catch(() => undefined);
  }
  await prisma.pluginSubscription.updateMany({
    where: { stripeSubscriptionId },
    data: { status: "canceled", canceledAt: now, cancelReason: reason, expiredNotifiedAt: now },
  });
}

function assertReady(): void {
  if (!legacyStripeReady()) {
    throw new PlatformBillingError(503, "This plan was bought through our previous payment provider, which is not reachable right now. Contact support.", "legacy_billing_unavailable");
  }
}

export async function cancelStripeAtPeriodEnd(stripeSubscriptionId: string, reason: string): Promise<StripeSynced | null> {
  assertReady();
  const subscription = await platformStripe("POST", `/subscriptions/${stripeSubscriptionId}`, { cancel_at_period_end: true, metadata: { cancel_reason: reason.slice(0, 450) } });
  await prisma.pluginSubscription.updateMany({ where: { stripeSubscriptionId }, data: { cancelReason: reason.slice(0, 500) } });
  return syncStripeSubscription(stripeSubscriptionId, subscription);
}

export async function resumeStripe(stripeSubscriptionId: string): Promise<void> {
  assertReady();
  const subscription = await platformStripe("POST", `/subscriptions/${stripeSubscriptionId}`, { cancel_at_period_end: false });
  await prisma.pluginSubscription.updateMany({ where: { stripeSubscriptionId }, data: { cancelReason: null } });
  await syncStripeSubscription(stripeSubscriptionId, subscription);
}

export async function stripePortalUrl(userId: string): Promise<string> {
  assertReady();
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { stripeCustomerId: true } });
  if (!user?.stripeCustomerId) throw new PlatformBillingError(400, "No billing account was found for this plan.", "no_customer");
  const session = await platformStripe("POST", "/billing_portal/sessions", { customer: user.stripeCustomerId, return_url: env.legacyStripe.returnUrl });
  return asString(session["url"]) ?? env.legacyStripe.returnUrl;
}

/**
 * LEGACY: events from MemberFrame's platform Stripe account, for plans bought
 * there before 2026-12-06 (legacyStripe.ts). New plans are sold on Paddle
 * (paddleWebhook.ts). Delete this file once no Stripe subscription is left.
 *
 * Mounted before the JSON parser: the signature is over the exact bytes. Each
 * event is processed once (`platform_webhook_events.stripe_event_id`), and
 * only events about a MemberFrame plan are acted on. No email to the creator
 * (2026-12-06): the team hears in Slack.
 */

import type { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { verifyStripeSignature } from "../payments/stripe.js";
import { asNumber, asRecord, asString, type StripeObject } from "../../lib/stripeRest.js";
import { recordStripeLifetime, syncStripeSubscription } from "./legacyStripe.js";
import { recordPayment } from "./pluginPayments.js";
import { teamAlert, type TeamAlertKind, type TeamDetails } from "./licenseMail.js";
import { paymentExpiredOnce } from "./paddleWebhook.js";

const APP = "memberframe";

async function alert(siteId: string, kind: TeamAlertKind, details: TeamDetails = {}): Promise<void> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { siteName: true, user: { select: { email: true, name: true } } } });
  if (site) teamAlert(kind, { name: site.user.name, email: site.user.email, projectName: site.siteName, siteId }, { ...details, source: "Stripe (legacy)" });
}

const RECEIPT_KIND: Record<string, "initial" | "renewal" | "upgrade"> = {
  subscription_create: "initial",
  subscription_cycle: "renewal",
  subscription_update: "upgrade",
};

/** What one event does. Exported for the tests. */
export async function processPlatformEvent(event: StripeObject): Promise<void> {
  const type = asString(event["type"]) ?? "";
  const data = asRecord(asRecord(event["data"])["object"]);

  if (type === "invoice.paid") {
    const subscriptionId = asString(data["subscription"]);
    if (!subscriptionId) return;
    const synced = await syncStripeSubscription(subscriptionId);
    if (!synced) return;
    const kind = RECEIPT_KIND[asString(data["billing_reason"]) ?? ""] ?? "renewal";
    const lines = asRecord(data["lines"]);
    const credit = (Array.isArray(lines["data"]) ? lines["data"] : [])
      .map((line) => asNumber(asRecord(line)["amount"]) ?? 0)
      .filter((amount) => amount < 0)
      .reduce((sum, amount) => sum - amount, 0);
    const amountMinor = asNumber(data["amount_paid"]) ?? 0;
    const currency = asString(data["currency"]) ?? "usd";
    const fresh = await recordPayment({ subscriptionId: synced.id, kind, amountMinor, creditMinor: credit, currency, stripeInvoiceId: asString(data["id"]), paidAt: new Date() });
    if (fresh) {
      await alert(synced.siteId, kind === "renewal" ? "recurring" : kind === "upgrade" ? "upgrade" : "purchase", {
        plan: synced.plan,
        amountMinor,
        currency,
        transactionId: asString(data["id"]),
        nextBillingDate: synced.currentPeriodEnd,
      });
    }
    return;
  }

  if (type === "invoice.payment_failed") {
    const subscriptionId = asString(data["subscription"]);
    if (!subscriptionId) return;
    const synced = await syncStripeSubscription(subscriptionId);
    if (!synced) return;
    await alert(synced.siteId, "payment_failed", { plan: synced.plan, amountMinor: asNumber(data["amount_due"]) ?? 0, currency: asString(data["currency"]) ?? "usd", attempt: asNumber(data["attempt_count"]) ?? 1 });
    await paymentExpiredOnce(synced);
    return;
  }

  if (type === "customer.subscription.updated" || type === "customer.subscription.created") {
    const id = asString(data["id"]);
    if (!id) return;
    const synced = await syncStripeSubscription(id, data);
    if (!synced) return;
    if (synced.cancelAtPeriodEnd && !synced.previousCancelAtPeriodEnd) {
      await alert(synced.siteId, "cancel", { plan: synced.plan, effectiveDate: synced.currentPeriodEnd, feedback: asString(asRecord(data["metadata"])["cancel_reason"]) });
    }
    return;
  }

  if (type === "customer.subscription.deleted") {
    const id = asString(data["id"]);
    if (!id) return;
    const synced = await syncStripeSubscription(id, data);
    if (!synced) return;
    // An upgrade to lifetime ends the old plan on purpose and is stamped already.
    const claimed = await prisma.pluginSubscription.updateMany({ where: { id: synced.id, expiredNotifiedAt: null }, data: { expiredNotifiedAt: new Date() } });
    if (claimed.count === 1) await alert(synced.siteId, "plan_expired", { plan: synced.plan });
    return;
  }

  if (type === "payment_intent.succeeded") {
    const metadata = asRecord(data["metadata"]);
    if (metadata["app"] !== APP || metadata["plan"] !== "lifetime") return;
    const siteId = asString(metadata["site_id"]);
    const userId = asString(metadata["user_id"]);
    const paymentIntentId = asString(data["id"]);
    if (!siteId || !userId || !paymentIntentId) return;
    const amountMinor = asNumber(data["amount"]) ?? 0;
    const currency = asString(data["currency"]) ?? "usd";
    const creditMinor = Number(metadata["credit_minor"] ?? 0) || 0;
    const result = await recordStripeLifetime({ siteId, userId, amountMinor, creditMinor, currency, paymentIntentId, replacesSubscription: asString(metadata["replaces_subscription"]) });
    if (result.created) await alert(siteId, creditMinor > 0 ? "upgrade" : "purchase", { plan: "lifetime", amountMinor, currency, transactionId: paymentIntentId, coupon: asString(metadata["promotion_code"]) });
  }
}

/** POST /api/webhooks/platform/stripe (legacy). */
export async function handlePlatformWebhook(req: Request, res: Response): Promise<void> {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  const secrets = [env.legacyStripe.webhookSecret, env.isProduction ? "" : env.payments.stripeCliWebhookSecret];
  if (!verifyStripeSignature(raw, req.header("stripe-signature"), secrets)) {
    res.status(400).json({ error: "invalid_signature" });
    return;
  }

  let event: StripeObject;
  try {
    event = asRecord(JSON.parse(raw.toString("utf8")));
  } catch {
    res.status(400).json({ error: "invalid_body" });
    return;
  }
  const eventId = asString(event["id"]);
  if (!eventId) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }

  if (await prisma.platformWebhookEvent.findUnique({ where: { stripeEventId: eventId }, select: { id: true } })) {
    res.json({ received: true, duplicate: true });
    return;
  }

  try {
    await processPlatformEvent(event);
  } catch (error) {
    // Not recorded, so Stripe's retry processes it again.
    process.stderr.write(`[billing] legacy ${String(event["type"])} ${eventId} failed: ${error instanceof Error ? error.message : String(error)}\n`);
    res.status(500).json({ error: "processing_failed" });
    return;
  }

  try {
    await prisma.platformWebhookEvent.create({ data: { stripeEventId: eventId, type: String(event["type"] ?? "").slice(0, 80) } });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
  }
  res.json({ received: true });
}

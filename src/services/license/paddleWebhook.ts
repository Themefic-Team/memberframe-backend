/**
 * Events from Framefic's Paddle account about MemberFrame plans (2026-12-06,
 * replaces the platform Stripe webhook; ported from calfic-backend).
 *
 * They arrive through the Framefic payment gateway (sandbox:
 * app.framefic.com/sandbox-payments, live: app.framefic.com/payments), which
 * verifies Paddle's signature once, routes on `custom_data.product =
 * memberframe`, and re-signs the same bytes with ROUTE_MEMBERFRAME_SECRET
 * (= this server's PADDLE_WEBHOOK_SECRET_KEY).
 *
 *   transaction.completed            plan paid or renewed: rows, payment, Slack (billingService)
 *   transaction.payment_failed       a renewal declined: sync, Slack
 *   transaction.canceled             an unpaid checkout closed
 *   subscription.created|activated   sync
 *   subscription.updated             sync; a newly scheduled cancel tells Slack once
 *   subscription.past_due|paused|resumed   sync
 *   subscription.canceled            sync; Slack once
 *   adjustment.created|updated       a lifetime plan fully refunded or charged back: revoked
 *
 * The only creator email from here is "your recurring payment is expired",
 * once, when a paying plan first moves to past due (paddle-skill 8). Paddle,
 * the Merchant of Record, sends receipts. Mounted before the JSON parser: the
 * signature is over the exact bytes. Each event is processed once
 * (`platform_webhook_events.paddle_event_id`); the state is always read back
 * from Paddle, so a late or replayed event cannot restore old access.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { asRecord, asString, verifyPaddleSignature, type PaddleObject } from "../../lib/paddleRest.js";
import { reconcileTransaction, syncSubscription } from "./billingService.js";
import { invalidateLicense } from "./licenseService.js";
import { paymentExpiredMail, teamAlert, type TeamAlertKind, type TeamDetails } from "./licenseMail.js";
import { sendMail } from "../../lib/mailer.js";

export const PADDLE_EVENTS = [
  "transaction.completed",
  "transaction.payment_failed",
  "transaction.canceled",
  "subscription.created",
  "subscription.activated",
  "subscription.updated",
  "subscription.canceled",
  "subscription.past_due",
  "subscription.paused",
  "subscription.resumed",
  "adjustment.created",
  "adjustment.updated",
] as const;

async function alert(siteId: string, kind: TeamAlertKind, details: TeamDetails = {}): Promise<void> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { siteName: true, user: { select: { email: true, name: true } } } });
  if (site) teamAlert(kind, { name: site.user.name, email: site.user.email, projectName: site.siteName, siteId }, details);
}

/**
 * "Your recurring payment is expired" (paddle-skill 8), once: when a plan that
 * was paying first moves to past due. Paddle sends transaction.payment_failed
 * and subscription.past_due for the same failure, and retries both; only the
 * event whose sync sees the move sends it.
 */
export async function paymentExpiredOnce(synced: { siteId: string; plan: string; status: string; previousStatus: string }): Promise<boolean> {
  if (synced.status !== "past_due" || synced.previousStatus === "past_due" || synced.previousStatus === "incomplete") return false;
  const site = await prisma.site.findUnique({ where: { id: synced.siteId }, select: { siteName: true, user: { select: { email: true, name: true } } } });
  if (!site) return false;
  void sendMail(paymentExpiredMail(site.user.email, { projectName: site.siteName, plan: synced.plan }, site.user.name)).catch(() => undefined);
  return true;
}

/** "plan ended", once per row: an upgrade to lifetime ends the old plan on purpose and is stamped already. */
async function endedOnce(rowId: string, siteId: string, plan: string): Promise<void> {
  const claimed = await prisma.pluginSubscription.updateMany({ where: { id: rowId, expiredNotifiedAt: null }, data: { expiredNotifiedAt: new Date() } });
  if (claimed.count === 1) await alert(siteId, "plan_expired", { plan });
}

/** What one event does. Exported for the tests. */
export async function processPaddleEvent(event: PaddleObject): Promise<void> {
  const type = asString(event["event_type"]) ?? "";
  const data = asRecord(event["data"]);
  const id = asString(data["id"]);
  if (!id) return;

  if (type === "transaction.completed" || type === "transaction.canceled") {
    // Rows, the payment row and the Slack alert are written in reconcileTransaction, once.
    await reconcileTransaction(id);
    return;
  }

  if (type === "transaction.payment_failed") {
    const result = await reconcileTransaction(id);
    const subscriptionId = asString(result?.transaction["subscription_id"]);
    if (!result || !subscriptionId) return;
    // A card declined inside the first checkout is Paddle's to show; only a paying plan's renewal is told.
    const synced = await syncSubscription(subscriptionId);
    if (!synced || synced.previousStatus === "incomplete") return;
    await alert(synced.siteId, "payment_failed", { plan: synced.plan });
    await paymentExpiredOnce(synced);
    return;
  }

  if (type.startsWith("subscription.")) {
    const synced = await syncSubscription(id);
    if (!synced) return;
    // Cancelled at period end, in the panel or in Paddle's portal: said once, on the change.
    if (synced.cancelAtPeriodEnd && !synced.previousCancelAtPeriodEnd && synced.status === "canceling") {
      const row = await prisma.pluginSubscription.findUnique({ where: { id: synced.id }, select: { cancelReason: true } });
      await alert(synced.siteId, "cancel", { plan: synced.plan, effectiveDate: synced.currentPeriodEnd, feedback: row?.cancelReason ?? null });
    }
    if (!synced.cancelAtPeriodEnd && synced.previousCancelAtPeriodEnd && synced.status === "active") await alert(synced.siteId, "resumed", { plan: synced.plan });
    if (synced.status === "canceled" && synced.previousStatus !== "canceled") await endedOnce(synced.id, synced.siteId, synced.plan);
    await paymentExpiredOnce(synced);
    return;
  }

  if (type === "adjustment.created" || type === "adjustment.updated") {
    // Recurring access follows the subscription. A lifetime plan has none, so a full refund or chargeback revokes it here.
    const action = asString(data["action"]);
    if (asString(data["status"]) !== "approved" || (action !== "refund" && action !== "chargeback") || asString(data["type"]) !== "full") return;
    const transactionId = asString(data["transaction_id"]);
    if (!transactionId) return;
    const row = await prisma.pluginSubscription.findUnique({ where: { paddleTransactionId: transactionId } });
    if (!row || row.plan !== "lifetime" || row.status !== "paid") return;
    await prisma.pluginSubscription.update({ where: { id: row.id }, data: { status: "refunded", canceledAt: new Date() } });
    invalidateLicense(row.siteId);
    await alert(row.siteId, "refunded", { plan: "lifetime", transactionId, feedback: action });
  }
}

/** Headers the Framefic payment gateway adds when it forwards an event. */
export interface GatewayHeaders {
  /** `X-Framefic-Paddle-Environment`: sandbox or production. */
  environment?: string | undefined;
}

/**
 * Verify, record once, process. A failure forgets the event so Paddle's retry
 * runs it again (any non-2xx makes the gateway answer Paddle 502).
 */
export async function handlePaddleWebhook(raw: Buffer, signature: string | undefined, gateway: GatewayHeaders = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!verifyPaddleSignature(raw, signature, env.paddle.webhookSecrets)) return { status: 400, body: { reason: "invalid_signature" } };
  // The sandbox gateway pointed at a production backend (or the reverse) is a setup mistake. Its events
  // cannot be read back with this API key, so they are acknowledged and logged, not retried forever.
  const from = gateway.environment?.trim().toLowerCase();
  if (from && from !== env.paddle.environment) {
    process.stderr.write(`[billing] ignored an event from the ${from.slice(0, 20)} gateway; this server runs PADDLE_ENVIRONMENT=${env.paddle.environment}\n`);
    return { status: 200, body: { received: true, ignored: true, reason: "environment_mismatch" } };
  }
  let event: PaddleObject;
  try {
    event = asRecord(JSON.parse(raw.toString("utf8")));
  } catch {
    return { status: 400, body: { reason: "invalid_body" } };
  }
  const eventId = asString(event["event_id"]);
  const type = asString(event["event_type"]) ?? "";
  if (!eventId) return { status: 400, body: { reason: "invalid_body" } };
  if (!(PADDLE_EVENTS as ReadonlyArray<string>).includes(type)) return { status: 200, body: { received: true, ignored: true } };

  try {
    await prisma.platformWebhookEvent.create({ data: { paddleEventId: eventId.slice(0, 255), type: type.slice(0, 80) } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { status: 200, body: { received: true, duplicate: true } };
    throw error;
  }
  try {
    await processPaddleEvent(event);
  } catch (error) {
    await prisma.platformWebhookEvent.deleteMany({ where: { paddleEventId: eventId } });
    process.stderr.write(`[billing] ${type} ${eventId} failed: ${error instanceof Error ? error.message.slice(0, 200) : "error"}\n`);
    return { status: 500, body: { reason: "processing_failed" } };
  }
  return { status: 200, body: { received: true } };
}

/**
 * F19: the Paddle webhook (2026-12-06), the legacy Stripe webhook, the hourly
 * job, and the server block. Development doc: 19-pro-lock-and-trial.md;
 * docs/stripe-to-paddle-changes-requirement.md.
 *
 * Paddle, Stripe and the billing service are mocked: what is pinned is what
 * this code does with an event (once, signed by the Framefic gateway, in the
 * right environment), that the team hears in Slack, and that the creator gets
 * no email but the two trial ones.
 */

import { createHmac } from "node:crypto";
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  pluginTrial: { findMany: vi.fn(async (_query: any): Promise<unknown[]> => []), updateMany: vi.fn() },
  pluginSubscription: { findMany: vi.fn(async (_query: any): Promise<unknown[]> => []), updateMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  platformWebhookEvent: { findUnique: vi.fn(), create: vi.fn(async (_args: unknown) => ({})), deleteMany: vi.fn(async () => ({ count: 1 })) },
  user: { findUnique: vi.fn(async () => ({ email: "creator@example.com", name: "Creator" })) },
  site: { findUnique: vi.fn(async () => ({ siteName: "Portfolio", user: { email: "creator@example.com", name: "Creator" } })) },
}));
vi.mock("../src/config/db.js", () => ({ prisma: db }));

const mail = vi.hoisted(() => ({ sendMail: vi.fn(async (_mail: { template: string }) => ({ sent: true, messageId: null })) }));
vi.mock("../src/lib/mailer.js", () => ({ sendMail: mail.sendMail }));

const alerts = vi.hoisted(() => ({ teamAlert: vi.fn() }));
vi.mock("../src/services/license/licenseMail.js", async (original) => ({ ...(await original<object>()), teamAlert: alerts.teamAlert }));

const billing = vi.hoisted(() => ({ syncSubscription: vi.fn(), reconcileTransaction: vi.fn() }));
vi.mock("../src/services/license/billingService.js", () => billing);

const legacy = vi.hoisted(() => ({ syncStripeSubscription: vi.fn(), recordStripeLifetime: vi.fn() }));
vi.mock("../src/services/license/legacyStripe.js", () => legacy);
const payments = vi.hoisted(() => ({ recordPayment: vi.fn() }));
vi.mock("../src/services/license/pluginPayments.js", () => payments);

const license = vi.hoisted(() => ({ siteLicense: vi.fn(), invalidateLicense: vi.fn() }));
vi.mock("../src/services/license/licenseService.js", () => license);

import { env } from "../src/config/env.js";
import { handlePaddleWebhook, processPaddleEvent } from "../src/services/license/paddleWebhook.js";
import { handlePlatformWebhook, processPlatformEvent } from "../src/services/license/platformWebhook.js";
import { TRIAL_ENDING_NOTICE_MS, runLicenseJob } from "../src/services/license/licenseJobs.js";
import { requireActiveLicense } from "../src/middleware/license.js";

const NOW = new Date("2026-10-18T12:00:00Z");
const DAY = 86_400_000;
const templates = () => mail.sendMail.mock.calls.map((call) => call[0].template);
const alerted = () => alerts.teamAlert.mock.calls.map((call) => call[0] as string);

beforeEach(() => {
  vi.clearAllMocks();
  db.pluginTrial.findMany.mockResolvedValue([]);
  db.pluginSubscription.findMany.mockResolvedValue([]);
});

describe("Paddle events", () => {
  const synced = (overrides: Record<string, unknown> = {}) => ({
    id: "row1",
    siteId: "site1",
    userId: "u1",
    plan: "monthly",
    previousStatus: "active",
    previousCancelAtPeriodEnd: false,
    status: "active",
    cancelAtPeriodEnd: false,
    currentPeriodEnd: new Date(NOW.getTime() + 30 * DAY),
    ...overrides,
  });

  it("hands a completed transaction to the billing service, and emails the creator nothing", async () => {
    billing.reconcileTransaction.mockResolvedValue({ siteId: "site1" });
    await processPaddleEvent({ event_id: "evt_1", event_type: "transaction.completed", data: { id: "txn_1" } });
    expect(billing.reconcileTransaction).toHaveBeenCalledWith("txn_1");
    expect(mail.sendMail).not.toHaveBeenCalled();
  });

  it("tells Slack about a cancellation once, when it is first scheduled", async () => {
    db.pluginSubscription.findUnique.mockResolvedValue({ cancelReason: "too_expensive" });
    billing.syncSubscription.mockResolvedValueOnce(synced({ status: "canceling", cancelAtPeriodEnd: true }));
    await processPaddleEvent({ event_id: "evt_2", event_type: "subscription.updated", data: { id: "sub_1" } });
    billing.syncSubscription.mockResolvedValueOnce(synced({ status: "canceling", cancelAtPeriodEnd: true, previousCancelAtPeriodEnd: true }));
    await processPaddleEvent({ event_id: "evt_3", event_type: "subscription.updated", data: { id: "sub_1" } });
    expect(alerted()).toEqual(["cancel"]);
    expect(alerts.teamAlert.mock.calls[0]![2]).toMatchObject({ feedback: "too_expensive", plan: "monthly" });
    expect(mail.sendMail).not.toHaveBeenCalled();
  });

  it("tells Slack a plan ended once, on its first canceled event", async () => {
    billing.syncSubscription.mockResolvedValue(synced({ status: "canceled", previousStatus: "canceling" }));
    db.pluginSubscription.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await processPaddleEvent({ event_id: "evt_4", event_type: "subscription.canceled", data: { id: "sub_1" } });
    await processPaddleEvent({ event_id: "evt_5", event_type: "subscription.canceled", data: { id: "sub_1" } });
    expect(alerted()).toEqual(["plan_expired"]);
  });

  it("tells Slack about a failed renewal, not a decline inside the first checkout", async () => {
    billing.reconcileTransaction.mockResolvedValue({ siteId: "site1", transaction: { subscription_id: "sub_1" } });
    billing.syncSubscription.mockResolvedValueOnce(synced({ status: "past_due" }));
    await processPaddleEvent({ event_id: "evt_6", event_type: "transaction.payment_failed", data: { id: "txn_2" } });
    billing.syncSubscription.mockResolvedValueOnce(synced({ previousStatus: "incomplete" }));
    await processPaddleEvent({ event_id: "evt_7", event_type: "transaction.payment_failed", data: { id: "txn_3" } });
    expect(alerted()).toEqual(["payment_failed"]);
    // paddle-skill 8: the creator hears "your recurring payment is expired" once.
    expect(templates()).toEqual(["plugin_payment_expired"]);
  });

  it("emails a payment expiry once, however many past due events Paddle sends", async () => {
    billing.syncSubscription
      .mockResolvedValueOnce(synced({ status: "past_due", previousStatus: "active" }))
      .mockResolvedValueOnce(synced({ status: "past_due", previousStatus: "past_due" }));
    await processPaddleEvent({ event_id: "evt_20", event_type: "subscription.past_due", data: { id: "sub_1" } });
    await processPaddleEvent({ event_id: "evt_21", event_type: "subscription.past_due", data: { id: "sub_1" } });
    expect(templates()).toEqual(["plugin_payment_expired"]);
  });

  it("revokes a lifetime plan on a full refund, and ignores a partial one", async () => {
    db.pluginSubscription.findUnique.mockResolvedValue({ id: "row2", siteId: "site1", plan: "lifetime", status: "paid" });
    await processPaddleEvent({ event_id: "evt_8", event_type: "adjustment.created", data: { id: "adj_1", action: "refund", status: "approved", type: "partial", transaction_id: "txn_9" } });
    expect(db.pluginSubscription.update).not.toHaveBeenCalled();
    await processPaddleEvent({ event_id: "evt_9", event_type: "adjustment.updated", data: { id: "adj_1", action: "refund", status: "approved", type: "full", transaction_id: "txn_9" } });
    expect(db.pluginSubscription.update).toHaveBeenCalledWith({ where: { id: "row2" }, data: expect.objectContaining({ status: "refunded" }) });
    expect(license.invalidateLicense).toHaveBeenCalledWith("site1");
    expect(alerted()).toEqual(["refunded"]);
  });
});

describe("the Paddle webhook endpoint (through the Framefic gateway)", () => {
  const SECRET = "route-memberframe-secret-0123456789abcdef";
  /** Signed exactly as framefic-gateway re-signs a forwarded event: ts=...;h1=HMAC(ts:body). */
  const signed = (body: object, secret = SECRET) => {
    const raw = Buffer.from(JSON.stringify(body));
    const ts = Math.floor(Date.now() / 1000);
    return { raw, signature: `ts=${ts};h1=${createHmac("sha256", secret).update(`${ts}:`).update(raw).digest("hex")}` };
  };
  const EVENT = { event_id: "evt_10", event_type: "transaction.completed", data: { id: "txn_10" } };

  beforeEach(() => {
    (env.paddle as { webhookSecrets: string[]; environment: string }).webhookSecrets = [SECRET];
    (env.paddle as { environment: string }).environment = "sandbox";
    billing.reconcileTransaction.mockResolvedValue({ siteId: "site1" });
  });

  it("refuses a body signed with another key", async () => {
    const { raw, signature } = signed(EVENT, "not-the-route-secret-0123456789abcdef0");
    expect(await handlePaddleWebhook(raw, signature)).toMatchObject({ status: 400, body: { reason: "invalid_signature" } });
    expect(billing.reconcileTransaction).not.toHaveBeenCalled();
  });

  it("processes a gateway-signed event once, recorded by its Paddle event id", async () => {
    const { raw, signature } = signed(EVENT);
    expect(await handlePaddleWebhook(raw, signature, { environment: "sandbox" })).toEqual({ status: 200, body: { received: true } });
    expect(db.platformWebhookEvent.create).toHaveBeenCalledWith({ data: { paddleEventId: "evt_10", type: "transaction.completed" } });
    expect(billing.reconcileTransaction).toHaveBeenCalledWith("txn_10");
  });

  it("answers a duplicate without processing it", async () => {
    db.platformWebhookEvent.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "6" }));
    const { raw, signature } = signed(EVENT);
    expect(await handlePaddleWebhook(raw, signature)).toEqual({ status: 200, body: { received: true, duplicate: true } });
    expect(billing.reconcileTransaction).not.toHaveBeenCalled();
  });

  it("ignores an event from the other environment's gateway instead of retrying it forever", async () => {
    const { raw, signature } = signed(EVENT);
    expect(await handlePaddleWebhook(raw, signature, { environment: "production" })).toMatchObject({ status: 200, body: { ignored: true, reason: "environment_mismatch" } });
    expect(db.platformWebhookEvent.create).not.toHaveBeenCalled();
  });

  it("forgets a failed event so Paddle's retry runs it again", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    billing.reconcileTransaction.mockRejectedValueOnce(new Error("Paddle could not be reached"));
    const { raw, signature } = signed(EVENT);
    expect(await handlePaddleWebhook(raw, signature)).toMatchObject({ status: 500 });
    expect(db.platformWebhookEvent.deleteMany).toHaveBeenCalledWith({ where: { paddleEventId: "evt_10" } });
  });

  it("acknowledges an event type it does not handle", async () => {
    const { raw, signature } = signed({ event_id: "evt_11", event_type: "customer.updated", data: { id: "ctm_1" } });
    expect(await handlePaddleWebhook(raw, signature)).toEqual({ status: 200, body: { received: true, ignored: true } });
  });
});

describe("legacy Stripe events (plans bought before 2026-12-06)", () => {
  const synced = { id: "row1", siteId: "site1", userId: "u1", plan: "yearly", previousStatus: "active", previousCancelAtPeriodEnd: false, status: "active", cancelAtPeriodEnd: false, currentPeriodEnd: new Date(NOW.getTime() + 365 * DAY) };

  it("records a paid renewal once and tells Slack, with no email to the creator", async () => {
    legacy.syncStripeSubscription.mockResolvedValue(synced);
    payments.recordPayment.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const event = { id: "evt_s1", type: "invoice.paid", data: { object: { id: "in_1", subscription: "sub_1", billing_reason: "subscription_cycle", amount_paid: 4999, currency: "usd", lines: { data: [] } } } };
    await processPlatformEvent(event);
    await processPlatformEvent(event);
    expect(payments.recordPayment).toHaveBeenCalledWith(expect.objectContaining({ kind: "renewal", amountMinor: 4999, stripeInvoiceId: "in_1" }));
    expect(alerted()).toEqual(["recurring"]);
    expect(mail.sendMail).not.toHaveBeenCalled();
  });

  it("ignores events about other products on the same Stripe account", async () => {
    legacy.syncStripeSubscription.mockResolvedValue(null);
    await processPlatformEvent({ id: "evt_s2", type: "invoice.paid", data: { object: { id: "in_2", subscription: "sub_other" } } });
    await processPlatformEvent({ id: "evt_s3", type: "payment_intent.succeeded", data: { object: { metadata: { app: "beaf", plan: "lifetime" } } } });
    expect(payments.recordPayment).not.toHaveBeenCalled();
    expect(legacy.recordStripeLifetime).not.toHaveBeenCalled();
    expect(alerts.teamAlert).not.toHaveBeenCalled();
  });

  it("refuses an unsigned or wrongly signed request", async () => {
    (env.legacyStripe as { webhookSecret: string }).webhookSecret = "whsec_test";
    const res = { statusCode: 200, body: undefined as unknown, status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; return this; } };
    await handlePlatformWebhook({ body: Buffer.from("{}"), header: () => "t=1,v1=bad" } as never, res as never);
    expect(res.statusCode).toBe(400);
  });
});

describe("the hourly job", () => {
  it("expires an ended trial, emails it once, and tells Slack", async () => {
    db.pluginTrial.findMany.mockImplementation(async (query: { where: { endsAt?: { lte?: Date; gt?: Date } } }) =>
      query.where.endsAt?.gt ? [] : [{ id: "t1", siteId: "site1", userId: "u1", email: "creator@example.com", projectName: "Portfolio" }]
    );
    db.pluginTrial.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    expect((await runLicenseJob(NOW)).trialsEnded).toBe(1);
    expect(license.invalidateLicense).toHaveBeenCalledWith("site1");
    expect(templates()).toEqual(["plugin_trial_ended"]);
    expect(alerted()).toEqual(["trial_ended"]);

    // A second server, or the next run: the claim fails, nothing is sent.
    expect((await runLicenseJob(NOW)).trialsEnded).toBe(0);
    expect(templates()).toEqual(["plugin_trial_ended"]);
  });

  it("warns a trial 24 hours before it ends, once", async () => {
    expect(TRIAL_ENDING_NOTICE_MS).toBe(DAY);
    db.pluginTrial.findMany.mockImplementation(async (query: { where: { endsAt?: { lte?: Date; gt?: Date } } }) =>
      query.where.endsAt?.gt && query.where.endsAt.lte?.getTime() === NOW.getTime() + DAY
        ? [{ id: "t2", userId: "u1", email: "creator@example.com", projectName: "Portfolio", endsAt: new Date(NOW.getTime() + 20 * 3_600_000) }]
        : []
    );
    db.pluginTrial.updateMany.mockResolvedValueOnce({ count: 1 });
    expect((await runLicenseJob(NOW)).trialsWarned).toBe(1);
    expect(templates()).toEqual(["plugin_trial_ending"]);
    expect(mail.sendMail.mock.calls[0]![0]).toMatchObject({ subject: "Your MemberFrame trial ends in 24 hours" });
  });

  it("ends a cancelled plan past its period with a Slack alert and no email", async () => {
    db.pluginSubscription.findMany.mockImplementation(async (query: { where: { status?: string } }) =>
      query.where.status === "canceling" ? [{ id: "c1", siteId: "site1", userId: "u1", plan: "monthly", expiredNotifiedAt: null }] : []
    );
    db.pluginSubscription.updateMany.mockResolvedValue({ count: 1 });
    expect((await runLicenseJob(NOW)).plansExpired).toBe(1);
    expect(mail.sendMail).not.toHaveBeenCalled();
    expect(alerted()).toEqual(["plan_expired"]);
  });
});

describe("the server block", () => {
  const run = async (licensed: boolean, enforce = true) => {
    (env.billing as { enforce: boolean }).enforce = enforce;
    license.siteLicense.mockResolvedValue({ licensed, state: licensed ? "active" : "expired" });
    const next = vi.fn();
    requireActiveLicense({ site: { id: "site1" } } as never, {} as never, next);
    await vi.waitFor(() => expect(next).toHaveBeenCalled());
    return next.mock.calls[0]![0] as { status?: number; reason?: string } | undefined;
  };

  it("refuses an unlicensed site with 402 license_inactive", async () => {
    expect(await run(false)).toMatchObject({ status: 402, reason: "license_inactive" });
  });

  it("lets a licensed site through, and everything through when enforcement is off", async () => {
    expect(await run(true)).toBeUndefined();
    expect(await run(false, false)).toBeUndefined();
    (env.billing as { enforce: boolean }).enforce = false;
  });
});

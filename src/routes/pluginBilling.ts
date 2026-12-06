/**
 * The panel's billing routes, /api/plugin. F19, 19-pro-lock-and-trial.md 5.
 *
 * Every route needs the creator's token and checks they own the project.
 * BEAF's billing endpoints trusted any `siteId` they were sent, so anyone
 * could cancel anyone's plan; that is the first thing not copied.
 */

import { Router, type Request } from "express";
import { z } from "zod";
import { ApiError, ok, rateLimited, route } from "../middleware/errors.js";
import { creatorAuth, requireCreator } from "../middleware/creator.js";
import { hit } from "../middleware/rateLimit.js";
import { requireOwnedSite } from "../services/creatorAuthService.js";
import { PlatformBillingError } from "../lib/stripeRest.js";
import { PaddleRestError, TRANSACTION_ID } from "../lib/paddleRest.js";
import { invalidateLicense, resolveLicense } from "../services/license/licenseService.js";
import { onLicenseChanged } from "../services/license/licenseEvents.js";
import { startTrialIfEligible } from "../services/license/trialService.js";
import { teamAlert } from "../services/license/licenseMail.js";

import { prisma } from "../config/db.js";
import { issueSeal, verifySeal } from "../lib/instanceSeal.js";
import {
  applyCoupon,
  billingPortalUrl,
  cancelAtPeriodEnd,
  checkCoupon,
  confirmCheckout,
  plansView,
  resume,
  startCheckout,
  upgrade,
  upgradePreview,
} from "../services/license/billingService.js";

export const pluginBillingRouter = Router();
pluginBillingRouter.use(creatorAuth);

const siteId = z.string().trim().min(1).max(36);
const plan = z.enum(["monthly", "yearly", "lifetime"]);

/**
 * A Paddle refusal (2026-12-06), or a legacy Stripe one, becomes a 4xx/5xx the
 * panel can show, with the provider's own words. Every billing failure is
 * logged for Coolify's runtime logs (paddle-skill gotcha 6), without emails or secrets.
 */
async function billing<T>(req: Request, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const failure =
      error instanceof PaddleRestError || error instanceof PlatformBillingError
        ? new ApiError(error.status >= 400 && error.status < 600 ? error.status : 502, error.code ?? "billing_failed", error.message, { message: error.message })
        : error;
    if (failure instanceof ApiError) {
      process.stderr.write(`[billing] ${req.method} ${req.originalUrl.split("?")[0]} ${failure.status} ${failure.reason ?? ""}\n`);
    }
    throw failure;
  }
}

async function ownedProject(req: Request, id: string) {
  const creator = requireCreator(req);
  const site = await requireOwnedSite(creator.userId, id);
  return {
    owner: { id: creator.userId, email: creator.email, name: creator.name },
    project: { siteId: site.id, siteName: site.siteName },
  };
}

/** Each creator may start a few payments a minute: each one is a Stripe call. */
function guardPayments(req: Request): void {
  const decision = hit(`plugin-billing:${requireCreator(req).userId}`, 10, 60);
  if (!decision.allowed) throw rateLimited(decision.retryAfterSeconds);
}

pluginBillingRouter.get(
  "/license",
  route(async (req, res) => {
    const input = z.object({ siteId }).parse(req.query);
    const { project } = await ownedProject(req, input.siteId);
    ok(res, { license: await resolveLicense(project.siteId) });
  })
);

/** Streams one creator may hold open: a panel per open project, with room for a reconnect overlap. */
export const MAX_STREAMS_PER_CREATOR = 5;
/** A ping comment this often keeps proxies from closing a quiet stream. */
export const STREAM_PING_MS = 25_000;
/**
 * Each open stream also reads the license itself this often, and sends it only
 * when it changed: a trial ends by date before the hourly license job runs,
 * and a row edited outside this process (a script, the database) calls nothing.
 * One small read a minute per open panel, and no request from the panel.
 */
export const STREAM_RECHECK_MS = 60_000;
/** A stream ends after this long and the panel opens a fresh one, so none outlives its token check. */
export const STREAM_LIFETIME_MS = 60 * 60 * 1000;
const openStreams = new Map<string, number>();

/** One server-sent event frame. */
export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * The license, pushed (19-pro-lock-and-trial.md 5.1). The panel holds this
 * open while it is open: the license now, then again whenever it changes (a
 * trial ends, a plan is bought, renewed, or expires). The panel rewrites the
 * components' baked lines, so the canvas locks at once and nothing polls.
 */
pluginBillingRouter.get(
  "/events",
  route(async (req, res) => {
    const input = z.object({ siteId }).parse(req.query);
    const { owner, project } = await ownedProject(req, input.siteId);
    const held = openStreams.get(owner.id) ?? 0;
    if (held >= MAX_STREAMS_PER_CREATOR) throw rateLimited(60);
    openStreams.set(owner.id, held + 1);

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // nginx and similar proxies buffer responses unless told not to.
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 5000\n\n");

    let closed = false;
    let lastSent = "";
    let sending = false;
    let again = false;
    // Changes that arrive while one is being sent collapse into one more send.
    const send = async (): Promise<void> => {
      if (closed) return;
      if (sending) {
        again = true;
        return;
      }
      sending = true;
      try {
        do {
          again = false;
          const frame = sseFrame("license", { license: await resolveLicense(project.siteId) });
          // Unchanged since the last frame: nothing to tell the panel.
          if (!closed && frame !== lastSent) {
            lastSent = frame;
            res.write(frame);
          }
        } while (again && !closed);
      } catch {
        // A failed read sends nothing; the next change, or the next stream, tries again.
      } finally {
        sending = false;
      }
    };

    const unsubscribe = onLicenseChanged(project.siteId, () => void send());
    const ping = setInterval(() => {
      if (!closed) res.write(": ping\n\n");
    }, STREAM_PING_MS);
    const recheck = setInterval(() => void send(), STREAM_RECHECK_MS);
    const lifetime = setTimeout(() => res.end(), STREAM_LIFETIME_MS);

    const close = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      clearInterval(ping);
      clearInterval(recheck);
      clearTimeout(lifetime);
      const left = (openStreams.get(owner.id) ?? 1) - 1;
      if (left > 0) openStreams.set(owner.id, left);
      else openStreams.delete(owner.id);
    };
    req.on("close", close);
    res.on("close", close);

    await send();
  })
);

/**
 * Profile's "Start Free Trial" (BEAF's button). Attaching a project already
 * starts the trial when it can; this is the same check, for a project that
 * was attached without one. One trial per account, email, and site, as
 * always: a refusal answers the license as it stands.
 */
pluginBillingRouter.post(
  "/start-trial",
  route(async (req, res) => {
    const input = z.object({ siteId }).parse(req.body);
    const { owner, project } = await ownedProject(req, input.siteId);
    const before = await resolveLicense(project.siteId);
    if (before.state !== "none") {
      ok(res, { started: false, license: before });
      return;
    }
    const trial = await startTrialIfEligible({
      userId: owner.id,
      email: owner.email,
      siteId: project.siteId,
    });
    if (trial.started) {
      invalidateLicense(project.siteId);
      teamAlert("trial_started", { name: owner.name, email: owner.email, projectName: project.siteName, siteId: project.siteId }, { trialEnd: trial.endsAt });
    }
    ok(res, { started: trial.started, license: await resolveLicense(project.siteId) });
  })
);

/**
 * A seal for the next component the Builder inserts (27-instance-seal.md).
 * Only the site's owner gets one, and only for their own site.
 */
pluginBillingRouter.post(
  "/instance-seal",
  route(async (req, res) => {
    const input = z.object({ siteId }).parse(req.body);
    const { project } = await ownedProject(req, input.siteId);
    const decision = hit(`instance-seal:${requireCreator(req).userId}`, 120, 60);
    if (!decision.allowed) throw rateLimited(decision.retryAfterSeconds);
    ok(res, { seal: issueSeal(project.siteId) });
  })
);

/**
 * Which of these seals were issued for this site. The plugin asks about a seal
 * it has no record of: valid ones are adopted, the rest belong to another
 * project and are cleared, which locks the pasted copy.
 */
pluginBillingRouter.post(
  "/instance-seal/verify",
  route(async (req, res) => {
    const input = z.object({ siteId, seals: z.array(z.string().max(200)).max(200) }).parse(req.body);
    const { project } = await ownedProject(req, input.siteId);
    ok(res, { valid: input.seals.filter((seal) => verifySeal(project.siteId, seal)) });
  })
);

pluginBillingRouter.get(
  "/plans",
  route(async (req, res) => {
    ok(res, await billing(req, () => plansView()));
  })
);

/** Is this discount code valid (before paying). */
pluginBillingRouter.post(
  "/coupon/check",
  route(async (req, res) => {
    const input = z.object({ code: z.string().trim().min(1).max(60) }).parse(req.body ?? {});
    guardPayments(req);
    ok(res, await billing(req, () => checkCoupon(input.code)));
  })
);

pluginBillingRouter.post(
  "/checkout",
  route(async (req, res) => {
    // `noDiscount`: the creator removed the code in the payment dialog, so not even the plan's own applies.
    const input = z.object({ siteId, plan, coupon: z.string().trim().max(60).optional(), noDiscount: z.boolean().optional() }).parse(req.body);
    const { owner, project } = await ownedProject(req, input.siteId);
    guardPayments(req);
    ok(res, { ...(await billing(req, () => startCheckout(owner, project, input.plan, input.coupon || undefined, input.noDiscount === true))) });
  })
);

pluginBillingRouter.post(
  "/apply-coupon",
  route(async (req, res) => {
    const input = z.object({ siteId, coupon: z.string().trim().min(1).max(60) }).parse(req.body);
    const { owner, project } = await ownedProject(req, input.siteId);
    guardPayments(req);
    ok(res, { ...(await billing(req, () => applyCoupon(owner, project, input.coupon))) });
  })
);

pluginBillingRouter.post(
  "/checkout/confirm",
  route(async (req, res) => {
    // The Paddle transaction the panel's checkout made (2026-12-06; was a Stripe PaymentIntent).
    const input = z.object({ siteId, transactionId: z.string().trim().regex(TRANSACTION_ID) }).parse(req.body);
    const { project } = await ownedProject(req, input.siteId);
    // The panel polls this every 4 seconds while the Paddle tab is open (15 a
    // minute); 40 leaves room for focus checks and stops a runaway loop (paddle-skill 9.2).
    const decision = hit(`plugin-billing-confirm:${requireCreator(req).userId}`, 40, 60);
    if (!decision.allowed) throw rateLimited(decision.retryAfterSeconds);
    await billing(req, () => confirmCheckout(project.siteId, input.transactionId));
    ok(res, { license: await resolveLicense(project.siteId) });
  })
);

pluginBillingRouter.get(
  "/upgrade-preview",
  route(async (req, res) => {
    const input = z.object({ siteId, targetPlan: plan, coupon: z.string().trim().max(60).optional() }).parse(req.query);
    const { project } = await ownedProject(req, input.siteId);
    ok(res, { preview: await billing(req, () => upgradePreview(project.siteId, input.targetPlan, new Date(), input.coupon || undefined)) });
  })
);

pluginBillingRouter.post(
  "/upgrade",
  route(async (req, res) => {
    const input = z.object({ siteId, targetPlan: plan, coupon: z.string().trim().max(60).optional() }).parse(req.body);
    const { owner, project } = await ownedProject(req, input.siteId);
    guardPayments(req);
    ok(res, { ...(await billing(req, () => upgrade(owner, project, input.targetPlan, input.coupon || undefined))) });
  })
);

pluginBillingRouter.post(
  "/cancel",
  route(async (req, res) => {
    const input = z.object({ siteId, reason: z.string().trim().max(500).default("") }).parse(req.body);
    const { owner, project } = await ownedProject(req, input.siteId);
    const result = await billing(req, () => cancelAtPeriodEnd(project.siteId, input.reason));
    // This call saw the change, so the webhook after it will not: the team hears once, here.
    if (result.newlyCanceled) {
      teamAlert("cancel", { name: owner.name, email: owner.email, projectName: project.siteName, siteId: project.siteId }, { plan: result.plan ?? undefined, effectiveDate: result.endsAt ? new Date(result.endsAt) : null, feedback: input.reason || null });
    }
    ok(res, { endsAt: result.endsAt, license: await resolveLicense(project.siteId) });
  })
);

pluginBillingRouter.post(
  "/resume",
  route(async (req, res) => {
    const input = z.object({ siteId }).parse(req.body);
    const { owner, project } = await ownedProject(req, input.siteId);
    await billing(req, () => resume(project.siteId));
    teamAlert("resumed", { name: owner.name, email: owner.email, projectName: project.siteName, siteId: project.siteId });
    ok(res, { license: await resolveLicense(project.siteId) });
  })
);

pluginBillingRouter.get(
  "/billing-portal",
  route(async (req, res) => {
    const input = z.object({ siteId }).parse(req.query);
    const { owner, project } = await ownedProject(req, input.siteId);
    ok(res, { url: await billing(req, () => billingPortalUrl(owner, project.siteId)) });
  })
);


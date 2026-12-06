/**
 * The hourly license job. F19, 19-pro-lock-and-trial.md 2.4.
 *
 *   trials past their end          expired, "trial ended" email (once), Slack
 *   trials ending within 24 hours  "trial ends in 24 hours" email (once)
 *   cancelled plans past their end expired, Slack (once)
 *
 * 2026-12-06: renewal reminders and "plan ended" emails are gone. A creator gets
 * only codes, the welcome, and the two trial emails (licenseMail.ts); Paddle
 * emails receipts and renewals itself. The team hears in Slack.
 *
 * Each email is recorded on its row before it is sent, so two servers or a
 * restart mid-run cannot send it twice. BEAF ran the same sweep hourly at boot.
 */

import { prisma } from "../../config/db.js";
import { sendMail } from "../../lib/mailer.js";
import { invalidateLicense } from "./licenseService.js";
import { teamAlert, trialEndedMail, trialEndingMail } from "./licenseMail.js";

const DAY = 86_400_000;
/** The "trial ends soon" email goes 24 hours before the end (product owner, 2026-12-06). */
export const TRIAL_ENDING_NOTICE_MS = DAY;
const BATCH = 100;

/** Claim a row for one email: true only for the run that set the stamp. */
async function claim(update: () => Promise<{ count: number }>): Promise<boolean> {
  return (await update()).count === 1;
}

async function nameOf(userId: string): Promise<string> {
  return (await prisma.user.findUnique({ where: { id: userId }, select: { name: true } }))?.name ?? "there";
}

export async function runLicenseJob(now: Date = new Date()): Promise<{ trialsEnded: number; trialsWarned: number; plansExpired: number }> {
  const counts = { trialsEnded: 0, trialsWarned: 0, plansExpired: 0 };

  // ---- trials that have ended ----
  const ended = await prisma.pluginTrial.findMany({
    where: { status: "trialing", endsAt: { lte: now } },
    take: BATCH,
    select: { id: true, siteId: true, userId: true, email: true, projectName: true, startedAt: true, endsAt: true },
  });
  for (const trial of ended) {
    const mine = await claim(() =>
      prisma.pluginTrial.updateMany({ where: { id: trial.id, status: "trialing" }, data: { status: "expired", endedNotifiedAt: now } })
    );
    if (!mine) continue;
    invalidateLicense(trial.siteId);
    const name = await nameOf(trial.userId);
    void sendMail(trialEndedMail(trial.email, trial.projectName || "your project", name));
    teamAlert("trial_ended", { name, email: trial.email, projectName: trial.projectName, siteId: trial.siteId }, { trialStart: trial.startedAt, trialEnd: trial.endsAt });
    counts.trialsEnded += 1;
  }

  // ---- trials ending within 24 hours ----
  const ending = await prisma.pluginTrial.findMany({
    where: { status: "trialing", endingNotifiedAt: null, endsAt: { gt: now, lte: new Date(now.getTime() + TRIAL_ENDING_NOTICE_MS) } },
    take: BATCH,
    select: { id: true, userId: true, email: true, projectName: true, endsAt: true },
  });
  for (const trial of ending) {
    const mine = await claim(() =>
      prisma.pluginTrial.updateMany({ where: { id: trial.id, endingNotifiedAt: null }, data: { endingNotifiedAt: now } })
    );
    if (!mine) continue;
    void sendMail(trialEndingMail(trial.email, trial.projectName || "your project", trial.endsAt, await nameOf(trial.userId)));
    counts.trialsWarned += 1;
  }

  // ---- cancelled plans whose paid time is over ----
  const lapsed = await prisma.pluginSubscription.findMany({
    where: { status: "canceling", currentPeriodEnd: { lte: now } },
    take: BATCH,
    select: { id: true, siteId: true, userId: true, plan: true, expiredNotifiedAt: true },
  });
  for (const row of lapsed) {
    const mine = await claim(() =>
      prisma.pluginSubscription.updateMany({ where: { id: row.id, status: "canceling" }, data: { status: "expired" } })
    );
    if (!mine) continue;
    invalidateLicense(row.siteId);
    counts.plansExpired += 1;
    const notify = await claim(() =>
      prisma.pluginSubscription.updateMany({ where: { id: row.id, expiredNotifiedAt: null }, data: { expiredNotifiedAt: now } })
    );
    if (!notify) continue;
    const [owner, site] = await Promise.all([
      prisma.user.findUnique({ where: { id: row.userId }, select: { email: true, name: true } }),
      prisma.site.findUnique({ where: { id: row.siteId }, select: { siteName: true } }),
    ]);
    if (owner) teamAlert("plan_expired", { name: owner.name, email: owner.email, projectName: site?.siteName ?? null, siteId: row.siteId }, { plan: row.plan });
  }

  return counts;
}

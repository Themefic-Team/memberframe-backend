/**
 * What MemberFrame tells creators by email, and what it tells the team.
 * F19, 19-pro-lock-and-trial.md 2.4.
 *
 * 2026-12-06 (product owner, and paddle-skill section 8), the creator gets only:
 *   - every sign in, sign up and reset code (lib/mailer.ts, accountCodeMail)
 *   - a welcome email when the account is created
 *   - "your trial ends in 24 hours" (content locks; reply with feedback)
 *   - "your trial is over" (every component is locked)
 *   - "your recurring payment is expired" (a renewal failed: the plugin will lock)
 * Nothing else. Paddle, the Merchant of Record, sends receipts itself.
 * Every one is answered at hello@framefic.com (FRAMEFIC_REPLY_TO).
 *
 * The team hears about everything in Slack (`teamAlert`, lib/slack.ts). The
 * old team emails (BEAF's team-*-mail.html) still exist but are off unless
 * TEAM_MAIL_ENABLED=true (paddle-skill section 7).
 */

import { env } from "../../config/env.js";
import { customerMail, teamMail } from "../../lib/frameficMail.js";
import { sendMail, type Mail } from "../../lib/mailer.js";
import { notifySlack, type SlackField, type SlackTone } from "../../lib/slack.js";

export const PLAN_LABELS: Record<string, string> = {
  monthly: "Pro Monthly",
  yearly: "Pro Yearly",
  lifetime: "Lifetime Deal",
};

export function formatMoney(minor: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(minor / 100);
  } catch {
    return `${(minor / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

export function formatDate(date: Date): string {
  return date.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

function formatDateTime(date: Date): string {
  return `${date.toLocaleString("en-US", { year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC" })} UTC`;
}

/**
 * The project as an email names it. A site created since 2026-10-28 has no
 * name (the plugin no longer reads it from Framer), so it is "your project".
 */
function projectLabel(name: string | null | undefined): string {
  return name?.trim() || "your project";
}

const SUPPORT = "Questions? Reply to this email or visit framefic.com/support.";

// ============================================================================
// TO THE CREATOR: the only three, besides the codes
// ============================================================================

/** Once, when the Framefic account is created (any sign up: email code, password, Google). */
export function welcomeMail(to: string, name = "there"): Mail {
  return customerMail(to, "plugin_welcome", "Welcome to MemberFrame", {
    heading: "Welcome to MemberFrame",
    subheading: "Your account is ready",
    greetingName: name,
    paragraphs: [
      "Thanks for creating your **MemberFrame** account. Gate any frame, sell memberships, and manage members without leaving Framer.",
      `Connect a Framer project in the plugin to start your **${env.billing.trialDays}-day free trial**. Every Pro feature is unlocked during the trial, no card needed.`,
      "Open the setup guide on the plugin's Home tab: it walks you through pages, tiers, payments, email sending (your own SMTP), page locks, and your domain.",
    ],
    footnote: SUPPORT,
  });
}

/** 24 hours before a trial ends (licenseJobs.ts). */
export function trialEndingMail(to: string, projectName: string | null, endsAt: Date, name = "there"): Mail {
  return customerMail(to, "plugin_trial_ending", "Your MemberFrame trial ends in 24 hours", {
    heading: "Your trial ends in 24 hours",
    subheading: `Free trial for ${projectLabel(projectName)}`,
    greetingName: name,
    paragraphs: [
      `Your free trial for **${projectLabel(projectName)}** ends on **${formatDateTime(endsAt)}**.`,
      "When it ends, your gated content locks, members can no longer sign in or pay, and you can no longer edit your MemberFrame components. Pro features in the plugin are restricted until you upgrade.",
      "Upgrade to **Pro** in the MemberFrame plugin (Profile, Upgrade) before your components lock. Your members and settings stay saved either way.",
      "How was your trial? Just reply to this email with anything we could improve. We read every reply.",
    ],
    footnote: SUPPORT,
  });
}

export function trialEndedMail(to: string, projectName: string | null, name = "there"): Mail {
  return customerMail(to, "plugin_trial_ended", "Your MemberFrame trial has ended", {
    heading: "Your trial is over",
    subheading: "Upgrade now to keep using MemberFrame",
    greetingName: name,
    paragraphs: [
      `Your trial is over and every component will be locked on **${projectLabel(projectName)}**: gated content stays locked, members cannot sign in or pay, and components can no longer be edited.`,
      "To upgrade, open the MemberFrame plugin in Framer, then Profile, Upgrade, and choose a Pro plan. Your members and settings are saved and waiting.",
    ],
    footnote: SUPPORT,
  });
}

/**
 * A renewal could not be charged (paddle-skill 8, 2026-12-06): Paddle's
 * transaction.payment_failed or subscription.past_due. Sent once, when the
 * plan first moves to past due (paddleWebhook.ts, platformWebhook.ts).
 */
export function paymentExpiredMail(to: string, input: { projectName: string | null; plan: string }, name = "there"): Mail {
  const label = PLAN_LABELS[input.plan] ?? input.plan;
  return customerMail(to, "plugin_payment_expired", "Your MemberFrame payment is expired", {
    heading: "Your recurring payment is expired",
    subheading: label,
    greetingName: name,
    paragraphs: [
      `Your recurring payment is expired, your plugin will be locked. We could not renew **${label}** for **${projectLabel(input.projectName)}**.`,
      "To keep it running, update your payment details: open the MemberFrame plugin in Framer, then Profile, Manage Subscription, Manage Billing.",
    ],
    footnote: SUPPORT,
  });
}

// ============================================================================
// TO THE TEAM: Slack, and (only when switched on) BEAF's team emails
// ============================================================================

export interface TeamPerson {
  name: string;
  email: string;
  projectName?: string | null;
  siteId?: string;
}

export type TeamAlertKind =
  | "signup"
  | "signin"
  | "project_connected"
  | "trial_started"
  | "trial_ended"
  | "purchase"
  | "recurring"
  | "upgrade"
  | "cancel"
  | "resumed"
  | "payment_failed"
  | "plan_expired"
  | "refunded";

export interface TeamDetails {
  plan?: string;
  amountMinor?: number;
  currency?: string;
  transactionId?: string | null;
  coupon?: string | null;
  nextBillingDate?: Date | null;
  effectiveDate?: Date | null;
  feedback?: string | null;
  attempt?: number;
  source?: string;
  trialStart?: Date | null;
  trialEnd?: Date | null;
}

const now = (): string => new Date().toUTCString();

const SLACK: Record<TeamAlertKind, { title: string; tone: SlackTone }> = {
  signup: { title: "New MemberFrame sign up", tone: "info" },
  signin: { title: "MemberFrame sign in", tone: "info" },
  project_connected: { title: "Framer project connected", tone: "info" },
  trial_started: { title: "Free trial started", tone: "info" },
  trial_ended: { title: "Free trial ended without a purchase", tone: "warning" },
  purchase: { title: "New MemberFrame purchase", tone: "good" },
  recurring: { title: "Recurring payment received", tone: "good" },
  upgrade: { title: "Plan upgraded", tone: "good" },
  cancel: { title: "Subscription cancelled", tone: "danger" },
  resumed: { title: "Cancellation undone (plan resumed)", tone: "good" },
  payment_failed: { title: "Payment failed", tone: "danger" },
  plan_expired: { title: "Plan ended", tone: "warning" },
  refunded: { title: "Lifetime plan refunded or charged back", tone: "danger" },
};

/** The Slack message for one event. Exported for the tests. */
export function teamSlackMessage(kind: TeamAlertKind, person: TeamPerson, details: TeamDetails = {}) {
  // Owner, 2026-12-06: no project name, site ID, or transaction/payment ID in Slack.
  // Customer, plan, amount and coupon are enough; the rest is in the database and Paddle.
  const fields: SlackField[] = [
    { title: "Name", value: person.name || "-" },
    { title: "Email", value: person.email },
  ];
  if (details.plan) fields.push({ title: "Plan", value: PLAN_LABELS[details.plan] ?? details.plan });
  if (details.amountMinor !== undefined && details.currency) fields.push({ title: "Amount", value: formatMoney(details.amountMinor, details.currency) });
  if (details.amountMinor !== undefined || details.coupon) fields.push({ title: "Coupon", value: details.coupon || "None" });
  if (details.nextBillingDate) fields.push({ title: "Next billing", value: formatDate(details.nextBillingDate) });
  if (details.effectiveDate) fields.push({ title: "Access ends", value: formatDate(details.effectiveDate) });
  if (details.trialStart) fields.push({ title: "Trial start", value: formatDate(details.trialStart) });
  if (details.trialEnd) fields.push({ title: "Trial end", value: formatDate(details.trialEnd) });
  if (details.attempt) fields.push({ title: "Attempt", value: String(details.attempt) });
  if (details.source) fields.push({ title: "Source", value: details.source });
  if (details.feedback) fields.push({ title: "Reason", value: details.feedback, short: false });
  return { title: SLACK[kind].title, tone: SLACK[kind].tone, fields };
}

/**
 * Tell the team: Slack first, always (when configured); the old team email
 * only when TEAM_MAIL_ENABLED=true and TEAM_NOTIFICATION_EMAIL is set.
 * Never throws, never waits.
 */
export function teamAlert(kind: TeamAlertKind, person: TeamPerson, details: TeamDetails = {}): void {
  notifySlack(teamSlackMessage(kind, person, details));
  if (!env.billing.teamMailEnabled) return;
  const notice = teamNotice(kind, person, details);
  if (notice) void sendMail(notice).catch(() => undefined);
}

/** BEAF's team email for the events it had one for. Null when no TEAM_NOTIFICATION_EMAIL is set. */
export function teamNotice(kind: TeamAlertKind, person: TeamPerson, details: TeamDetails = {}): Mail | null {
  const to = env.billing.teamEmail;
  if (!to) return null;

  const label = details.plan ? (PLAN_LABELS[details.plan] ?? details.plan) : "-";
  const money =
    details.amountMinor !== undefined && details.currency
      ? { value: (details.amountMinor / 100).toFixed(2), currency: details.currency.toUpperCase() }
      : undefined;
  const who = [
    { label: "Customer Name", value: person.name },
    { label: "Customer Email", value: person.email, kind: "email" as const },
    { label: "Site Name", value: person.projectName || "-" },
    { label: "Framer Site ID", value: person.siteId ?? "-", kind: "mono" as const },
  ];

  switch (kind) {
    case "signup":
      return teamMail(to, "team_signup", `New MemberFrame registration: ${person.email}`, {
        title: "New User Registration",
        badge: "Account Registration",
        tone: "blue",
        heading: "New User Registration",
        intro: "A new user has registered for the MemberFrame plugin. Account details are provided below:",
        summaryLabel: "New User",
        summaryValue: person.name,
        rows: [
          { label: "User Name", value: person.name },
          { label: "User Email", value: person.email, kind: "email" },
          { label: "Sign Up Source", value: details.source ?? "Email" },
          { label: "Registration Date", value: now() },
        ],
      });
    case "purchase":
    case "upgrade":
      return teamMail(to, `team_${kind}`, `${kind === "upgrade" ? "Plan upgrade" : "New order"}: ${label} by ${person.email}`, {
        title: kind === "upgrade" ? "Plan Upgrade" : "New Subscription Purchase",
        badge: details.plan === "lifetime" ? "Lifetime Order" : kind === "upgrade" ? "Plan Upgrade" : "Subscription Order",
        tone: "green",
        heading: kind === "upgrade" ? "Plan Upgrade Received" : "New Subscription Order Received",
        intro: "A new purchase has been successfully processed for the MemberFrame plugin. Order summary and customer details are provided below:",
        summaryLabel: "Plan Purchased",
        summaryValue: label,
        ...(money ? { summaryAmount: money } : {}),
        rows: [
          ...who,
          { label: "Transaction ID", value: details.transactionId ?? "-", kind: "mono" },
          { label: "Coupon Applied", value: details.coupon || "None", kind: "good" },
          { label: "Transaction Date", value: now() },
        ],
      });
    case "recurring":
      return teamMail(to, "team_recurring", `Recurring payment: ${label} by ${person.email}`, {
        title: "Recurring Payment Successful",
        badge: "Recurring Payment Successful",
        tone: "green",
        heading: "Recurring Payment Received",
        intro: "A subscription renewal payment has been processed for the MemberFrame plugin. Details are provided below:",
        summaryLabel: "Plan Renewed",
        summaryValue: label,
        ...(money ? { summaryAmount: money } : {}),
        rows: [
          ...who,
          { label: "Transaction ID", value: details.transactionId ?? "-", kind: "mono" },
          { label: "Next Billing Date", value: details.nextBillingDate ? formatDate(details.nextBillingDate) : "-" },
          { label: "Payment Date", value: now() },
        ],
      });
    case "cancel":
      return teamMail(to, "team_cancel", `Plan cancelled: ${label} by ${person.email}`, {
        title: "Plan Cancelled",
        badge: "Subscription Cancelled",
        tone: "red",
        heading: "Subscription Plan Cancelled",
        intro: "A customer has cancelled their MemberFrame subscription. Details are provided below:",
        summaryLabel: "Cancelled Plan",
        summaryValue: label,
        rows: [
          ...who,
          { label: "Access Ends", value: details.effectiveDate ? formatDate(details.effectiveDate) : "-" },
          { label: "Feedback", value: details.feedback || "-" },
          { label: "Cancellation Date", value: now() },
        ],
      });
    case "payment_failed":
      return teamMail(to, "team_payment_failed", `Payment failed: ${label} by ${person.email}`, {
        title: "Payment Failed / Incomplete",
        badge: "Payment Failed",
        tone: "red",
        heading: "Payment Failed",
        intro: "A payment for the MemberFrame plugin could not be completed. Paddle will retry automatically. Details are provided below:",
        summaryLabel: "Plan",
        summaryValue: label,
        ...(money ? { summaryAmount: money } : {}),
        rows: [...who, { label: "Attempt", value: String(details.attempt ?? 1) }, { label: "Date", value: now() }],
      });
    case "trial_ended":
      return teamMail(to, "team_trial_ended", `Free trial ended: ${person.email}`, {
        title: "Free Trial Ended",
        badge: "Free Trial Ended",
        tone: "amber",
        heading: "Free Trial Ended",
        intro: "A MemberFrame free trial has ended without a purchase. Details are provided below:",
        summaryLabel: "Trial Project",
        summaryValue: person.projectName || "-",
        rows: [
          ...who,
          { label: "Trial Start", value: details.trialStart ? formatDate(details.trialStart) : "-" },
          { label: "Trial End", value: details.trialEnd ? formatDate(details.trialEnd) : "-" },
        ],
      });
    default:
      // Sign ins, connections, trials started, resumes, expiries and refunds: Slack only.
      return null;
  }
}

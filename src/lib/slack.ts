/**
 * Team alerts in a Slack channel (2026-12-06, paddle-skill section 7). They
 * replace the team notice emails: sign ups, sign ins, trials, purchases,
 * renewals, upgrades, cancellations, failed payments, refunds.
 *
 *   SLACK_WEBHOOK_URL            an Incoming Webhook (https://hooks.slack.com/services/...)
 *   SLACK_NOTIFICATIONS_ENABLED  on by default once the URL is set
 *
 * Fire and forget: a Slack outage never fails the request or the webhook that
 * caused it, so this never throws. Nothing secret is sent (no tokens, codes,
 * passwords, card data); the customer's name and email are, since the channel
 * is the team's.
 */

import { env } from "../config/env.js";
import { allowedInTests } from "./testGuard.js";

export type SlackTone = "good" | "warning" | "danger" | "info";

const COLORS: Record<SlackTone, string> = {
  good: "#2EB67D",
  warning: "#ECB22E",
  danger: "#E01E5A",
  info: "#5271FF",
};

export interface SlackField {
  title: string;
  value: string;
  short?: boolean;
}

export interface SlackNotification {
  title: string;
  text?: string;
  tone?: SlackTone;
  fields?: ReadonlyArray<SlackField>;
}

/** Whether alerts go out at all: switched on, with an https webhook URL. */
export function slackEnabled(): boolean {
  return env.slack.enabled && env.slack.webhookUrl.startsWith("https://");
}

/** The Slack payload. Exported for the tests. */
export function slackPayload(input: SlackNotification, now: Date = new Date()): Record<string, unknown> {
  const fields = (input.fields ?? [])
    .filter((field) => field.value !== "")
    .map((field) => ({ title: field.title.slice(0, 100), value: field.value.slice(0, 500), short: field.short !== false }));
  return {
    text: input.title.slice(0, 200),
    attachments: [
      {
        color: COLORS[input.tone ?? "info"],
        title: input.title.slice(0, 200),
        ...(input.text ? { text: input.text.slice(0, 1500) } : {}),
        fields,
        footer: `MemberFrame${env.paddle.environment === "sandbox" ? " (Paddle sandbox)" : ""}`,
        ts: Math.floor(now.getTime() / 1000),
      },
    ],
  };
}

/** Send one alert. Resolves true when Slack accepted it; never throws. */
export async function sendSlackNotification(input: SlackNotification, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!slackEnabled()) return false;
  // Under tests only a *.invalid or loopback webhook may be called (lib/testGuard.ts).
  if (!allowedInTests(env.slack.webhookUrl)) return false;
  try {
    const response = await fetchImpl(env.slack.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(slackPayload(input)),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) process.stderr.write(`[slack] "${input.title.slice(0, 60)}" refused: ${response.status}\n`);
    return response.ok;
  } catch (error) {
    process.stderr.write(`[slack] "${input.title.slice(0, 60)}" failed: ${error instanceof Error ? error.name : "error"}\n`);
    return false;
  }
}

/** Fire and forget, for request handlers and webhooks. */
export function notifySlack(input: SlackNotification): void {
  void sendSlackNotification(input).catch(() => undefined);
}

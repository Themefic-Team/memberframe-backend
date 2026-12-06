/**
 * Team alerts in Slack (2026-12-06, paddle-skill section 7). Hermetic: a dummy
 * hooks.slack.invalid URL and a stubbed fetch; no live Slack webhook is called.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config/db.js", () => ({ prisma: {} }));

import { env } from "../src/config/env.js";
import { sendSlackNotification, slackEnabled } from "../src/lib/slack.js";

const slack = env.slack as { webhookUrl: string; enabled: boolean };

beforeEach(() => {
  slack.webhookUrl = "https://hooks.slack.invalid/services/T000/B000/test";
  slack.enabled = true;
});
afterEach(() => vi.restoreAllMocks());

describe("Slack alerts", () => {
  it("posts the attachment to the webhook URL", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => new Response("ok", { status: 200 }));
    expect(await sendSlackNotification({ title: "New MemberFrame sign up", tone: "info", fields: [{ title: "Email", value: "sam@x.co" }] }, fetchImpl as never)).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://hooks.slack.invalid/services/T000/B000/test");
    const body = JSON.parse(String(init.body)) as { text: string; attachments: Array<{ title: string; fields: Array<{ title: string; value: string }> }> };
    expect(body.text).toBe("New MemberFrame sign up");
    expect(body.attachments[0]!.fields).toEqual([{ title: "Email", value: "sam@x.co", short: true }]);
  });

  it("sends nothing when switched off or without a URL", async () => {
    const fetchImpl = vi.fn();
    slack.enabled = false;
    expect(slackEnabled()).toBe(false);
    expect(await sendSlackNotification({ title: "x" }, fetchImpl as never)).toBe(false);
    slack.enabled = true;
    slack.webhookUrl = "";
    expect(await sendSlackNotification({ title: "x" }, fetchImpl as never)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("never throws when Slack is down or refuses", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(sendSlackNotification({ title: "x" }, down as never)).resolves.toBe(false);
    const refused = vi.fn(async () => new Response("no_service", { status: 404 }));
    await expect(sendSlackNotification({ title: "x" }, refused as never)).resolves.toBe(false);
  });
});

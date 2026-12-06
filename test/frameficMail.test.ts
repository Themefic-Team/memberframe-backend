/**
 * Framefic's email designs, as MemberFrame sends them (F19). The layouts are
 * BEAF's; what is pinned here is that every value is escaped, the images are
 * attached by cid, and each email says what it is for.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config/db.js", () => ({ prisma: {} }));

import { env } from "../src/config/env.js";
import { customerMailHtml, teamMailHtml } from "../src/lib/frameficMail.js";
import { accountCodeMail } from "../src/lib/mailer.js";
import { paymentExpiredMail, teamNotice, teamSlackMessage, trialEndedMail, trialEndingMail, welcomeMail } from "../src/services/license/licenseMail.js";
import { slackPayload } from "../src/lib/slack.js";

const HOSTILE = `Evil <script>alert(1)</script> & "Co"`;

describe("the customer design", () => {
  it("escapes every value and keeps the brand highlight", () => {
    const html = customerMailHtml({
      heading: HOSTILE,
      subheading: HOSTILE,
      greetingName: HOSTILE,
      paragraphs: [`Your project **${HOSTILE}** is ready.`],
      footnote: HOSTILE,
    });
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('<strong style="color: #8aa2ff; font-weight: 700;">');
  });

  it("draws the code box and attaches the Framefic logo and the wave by cid", () => {
    const mail = accountCodeMail("me@example.com", "123456", "signup", "Sam");
    expect(mail.html).toContain(">123456</span>");
    expect(mail.html).toContain("cid:framefic-logo");
    expect(mail.html).toContain("cid:wave-image");
    expect(mail.attachments?.map((file) => file.cid)).toEqual(["framefic-logo", "wave-image"]);
    expect(mail.text).toContain("123456");
  });

  it("words the three code emails as BEAF does", () => {
    expect(accountCodeMail("a@b.co", "1", "signup").subject).toBe("Verify your MemberFrame account email");
    expect(accountCodeMail("a@b.co", "1", "reset").subject).toBe("Reset your MemberFrame password");
    expect(accountCodeMail("a@b.co", "1", "signin").subject).toBe("Your MemberFrame sign-in code");
    expect(accountCodeMail("a@b.co", "1", "reset").html).toContain("your account remains unchanged");
  });

  it("sends the welcome and the two trial emails in the same design (the only ones besides codes, 2026-12-06)", () => {
    const welcome = welcomeMail("a@b.co", "Sam");
    expect(welcome.subject).toBe("Welcome to MemberFrame");
    expect(welcome.html).toContain("Hi Sam,");
    expect(welcome.html).toContain("SMTP");
    const ending = trialEndingMail("a@b.co", "Portfolio", new Date("2026-12-07T12:00:00Z"), "Sam");
    expect(ending.subject).toBe("Your MemberFrame trial ends in 24 hours");
    expect(ending.text).toContain("gated content locks");
    expect(ending.text).toContain("no longer edit");
    expect(trialEndedMail("a@b.co", "Portfolio").subject).toBe("Your MemberFrame trial has ended");
  });

  it("words the lifecycle emails as paddle-skill section 8 asks, with replies going to hello@framefic.com", () => {
    const ending = trialEndingMail("a@b.co", "Portfolio", new Date("2026-12-07T12:00:00Z"), "Sam");
    expect(ending.text).toContain("reply to this email");
    expect(trialEndedMail("a@b.co", "Portfolio").text).toContain("Your trial is over and every component will be locked");
    const expired = paymentExpiredMail("a@b.co", { projectName: "Portfolio", plan: "monthly" }, "Sam");
    expect(expired.subject).toBe("Your MemberFrame payment is expired");
    expect(expired.text).toContain("Your recurring payment is expired, your plugin will be locked.");
    expect(expired.text).toContain("Manage Billing");
    for (const mail of [welcomeMail("a@b.co"), ending, expired]) expect(mail.replyTo).toBe("hello@framefic.com");
  });
});

describe("the team design", () => {
  it("is sent only when a team address is set", () => {
    (env.billing as { teamEmail: string }).teamEmail = "";
    expect(teamNotice("signup", { name: "Sam", email: "sam@x.co" })).toBeNull();
    (env.billing as { teamEmail: string }).teamEmail = "team@framefic.com";
    const mail = teamNotice("purchase", { name: "Sam", email: "sam@x.co", projectName: "Portfolio", siteId: "site_1" }, { plan: "monthly", amountMinor: 499, currency: "usd", transactionId: "in_1" });
    expect(mail?.to).toBe("team@framefic.com");
    expect(mail?.html).toContain("Subscription Order");
    expect(mail?.html).toContain("4.99 <span");
    expect(mail?.html).toContain("Pro Monthly");
    (env.billing as { teamEmail: string }).teamEmail = "";
  });

  it("puts the same facts in the Slack alert, with no secret in it", () => {
    const message = teamSlackMessage("purchase", { name: "Sam", email: "sam@x.co", projectName: "Portfolio", siteId: "site_1" }, { plan: "lifetime", amountMinor: 4999, currency: "usd", transactionId: "txn_1", coupon: "LTD50" });
    expect(message.title).toBe("New MemberFrame purchase");
    expect(message.tone).toBe("good");
    expect(message.fields).toEqual(expect.arrayContaining([{ title: "Plan", value: "Lifetime Deal" }, { title: "Amount", value: "$49.99" }, { title: "Coupon", value: "LTD50" }]));
    // Owner, 2026-12-06: no project name, site ID, or transaction/payment ID in Slack.
    const titles = message.fields.map((field) => field.title);
    expect(titles).toEqual(["Name", "Email", "Plan", "Amount", "Coupon"]);
    expect(JSON.stringify(message)).not.toContain("site_1");
    expect(JSON.stringify(message)).not.toContain("txn_1");
    expect(JSON.stringify(message)).not.toContain("Portfolio");
    // A sign up has no money, so no coupon line either.
    expect(teamSlackMessage("signup", { name: "Sam", email: "sam@x.co" }, { source: "Google" }).fields.map((field) => field.title)).toEqual(["Name", "Email", "Source"]);
    const payload = slackPayload(message, new Date("2026-12-06T00:00:00Z")) as { attachments: Array<{ ts: number; fields: unknown[] }> };
    expect(payload.attachments[0]!.ts).toBe(1_796_515_200);
    expect(JSON.stringify(payload)).not.toContain("password");
  });

  it("escapes what a customer typed", () => {
    const html = teamMailHtml(
      { title: "t", badge: "b", tone: "red", heading: "h", intro: "i", summaryLabel: "s", summaryValue: HOSTILE, rows: [{ label: "Feedback", value: HOSTILE }] },
      "team@framefic.com"
    );
    expect(html).not.toContain("<script>alert(1)");
  });
});

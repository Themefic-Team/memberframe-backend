/**
 * paddle-skill section 9 (2026-12-06): script-safe JSON and HTML escaping,
 * the hermetic test guard, and the baseline security headers.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config/db.js", () => ({ prisma: {} }));

import { escapeHtml, jsonForScript, safeReasonCode } from "../src/lib/htmlSafe.js";
import { allowedInTests } from "../src/lib/testGuard.js";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";

describe("script-safe JSON", () => {
  it("never lets a value close the script tag, and reads back the same", () => {
    const value = { a: "</script><script>alert(1)</script>", b: "x & y > z", c: `line${String.fromCharCode(0x2028)}break${String.fromCharCode(0x2029)}` };
    const out = jsonForScript(value);
    expect(out).not.toMatch(/[<>&]/);
    expect(out).not.toContain(String.fromCharCode(0x2028));
    expect(out).not.toContain(String.fromCharCode(0x2029));
    expect(JSON.parse(out)).toEqual(value);
  });

  it("escapes HTML text and attributes", () => {
    expect(escapeHtml(`<img src=x onerror="alert('1')">&`)).toBe("&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;");
  });

  it("keeps only a short safe reason code from a query string", () => {
    expect(safeReasonCode("access_denied")).toBe("access_denied");
    expect(safeReasonCode("<script>alert(1)</script>")).toBe("cancelled");
    expect(safeReasonCode("x".repeat(65))).toBe("cancelled");
    expect(safeReasonCode(undefined)).toBe("cancelled");
  });
});

describe("hermetic test guard", () => {
  it("lets only *.invalid and loopback hosts through under tests", () => {
    expect(allowedInTests("https://hooks.slack.invalid/services/T/B/x", "test")).toBe(true);
    expect(allowedInTests("127.0.0.1", "test")).toBe(true);
    expect(allowedInTests("localhost", "test")).toBe(true);
    expect(allowedInTests("https://hooks.slack.com/services/T/B/x", "test")).toBe(false);
    expect(allowedInTests("smtp.gmail.com", "test")).toBe(false);
  });

  it("changes nothing outside tests", () => {
    expect(allowedInTests("https://hooks.slack.com/services/T/B/x", "production")).toBe(true);
    expect(allowedInTests("smtp.gmail.com", "development")).toBe(true);
  });

  it("is what this test run uses: the real Slack host is refused", () => {
    expect(process.env["NODE_ENV"]).toBe("test");
    expect(allowedInTests("https://hooks.slack.com/services/T/B/x")).toBe(false);
    expect(env.slack.enabled).toBe(false);
  });
});

describe("security headers", () => {
  it("sends nosniff and a referrer policy, and no X-Powered-By", async () => {
    const server = createApp().listen(0);
    try {
      const { port } = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(response.headers.get("x-powered-by")).toBeNull();
    } finally {
      server.close();
    }
  });
});

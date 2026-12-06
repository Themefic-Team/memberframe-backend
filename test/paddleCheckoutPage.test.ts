/**
 * The hosted Paddle checkout page, /checkout/paddle (2026-12-06). Only the
 * public client token is written into it, and only when it belongs to the
 * environment the server runs in.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config/db.js", () => ({ prisma: {} }));

import { env } from "../src/config/env.js";
import { clientTokenFits, renderCheckoutPage } from "../src/routes/paddle.js";

const paddle = env.paddle as { environment: string; clientToken: string; apiKey: string };

beforeEach(() => {
  paddle.environment = "sandbox";
  paddle.clientToken = "test_abc123";
  paddle.apiKey = "pdl_sdbx_apikey_01secret_part";
});

describe("the checkout page", () => {
  it("opens Paddle's sandbox with the client token, and never shows the API key", () => {
    const html = renderCheckoutPage();
    expect(html).toContain("https://cdn.paddle.com/paddle/v2/paddle.js");
    expect(html).toContain('Paddle.Environment.set("sandbox");');
    expect(html).toContain('"test_abc123"');
    expect(html).toContain("MemberFrame Secure Checkout");
    expect(html).not.toContain("pdl_sdbx_apikey");
  });

  it("does not set the sandbox in production", () => {
    paddle.environment = "production";
    paddle.clientToken = "live_abc123";
    expect(renderCheckoutPage()).not.toContain("Paddle.Environment.set");
    expect(clientTokenFits()).toBe(true);
  });

  it("stays closed with a token from the other environment", () => {
    paddle.environment = "production";
    paddle.clientToken = "test_abc123";
    expect(clientTokenFits()).toBe(false);
  });
});

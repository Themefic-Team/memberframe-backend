/**
 * `npm run paddle:prices` (add `-- --write` to put the ids in .env).
 * 2026-12-06: MemberFrame's plans moved to Paddle Billing; replaces stripe:prices.
 *
 * Creates MemberFrame's product and its three prices in the Paddle account
 * behind PADDLE_API_KEY, in PADDLE_ENVIRONMENT, and prints their ids. The
 * Framefic standard prices, unchanged (PRD 4): Pro Monthly $4.99 a month, Pro
 * Yearly $49.99 a year, Lifetime $99.99 once.
 * No Paddle trial on the prices: the 7-day trial is MemberFrame's own (trialService.ts).
 *
 * Safe to run again: the product and each price carry `custom_data.app =
 * memberframe` (and the plan), so a second run finds what it made. Sandbox only,
 * unless `-- --live`.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { env } from "../src/config/env.js";
import { asRecord, asString, paddleList, paddleRequest } from "../src/lib/paddleRest.js";

const APP = "memberframe";
const PLANS = [
  { plan: "monthly", env: "PADDLE_PRICE_MONTHLY", amount: "499", interval: "month", name: "Pro Monthly" },
  { plan: "yearly", env: "PADDLE_PRICE_YEARLY", amount: "4999", interval: "year", name: "Pro Yearly" },
  { plan: "lifetime", env: "PADDLE_PRICE_LIFETIME", amount: "9999", interval: null, name: "Lifetime Deal" },
] as const;

const PRODUCT_NAME = "MemberFrame Pro";

async function findOrCreateProduct(): Promise<string> {
  const existing = (await paddleList("/products?status=active&per_page=200")).find((product) => asRecord(product["custom_data"])["app"] === APP);
  if (existing) return asString(existing["id"])!;
  const created = await paddleRequest("POST", "/products", {
    name: PRODUCT_NAME,
    tax_category: "standard",
    description: "MemberFrame for Framer: memberships, gated content and payments, every Pro feature, no watermark.",
    custom_data: { app: APP },
  });
  return asString(created["id"])!;
}

async function findOrCreatePrice(product: string, plan: (typeof PLANS)[number]): Promise<{ id: string; created: boolean }> {
  const hit = (await paddleList(`/prices?product_id=${product}&status=active&per_page=200`)).find((price) => asRecord(price["custom_data"])["plan"] === plan.plan);
  if (hit) return { id: asString(hit["id"])!, created: false };
  const price = await paddleRequest("POST", "/prices", {
    product_id: product,
    name: plan.name,
    description: `MemberFrame ${plan.name}`,
    unit_price: { amount: plan.amount, currency_code: "USD" },
    tax_mode: "account_setting",
    quantity: { minimum: 1, maximum: 1 },
    custom_data: { app: APP, plan: plan.plan },
    ...(plan.interval ? { billing_cycle: { interval: plan.interval, frequency: 1 } } : {}),
  });
  return { id: asString(price["id"])!, created: true };
}

/** Put each id on its line in .env. */
function writeEnv(ids: Record<string, string>): void {
  const file = path.join(process.cwd(), ".env");
  let text = readFileSync(file, "utf8");
  for (const plan of PLANS) {
    const line = `${plan.env}=${ids[plan.plan]}`;
    const pattern = new RegExp(`^#?\\s*${plan.env}=.*$`, "m");
    text = pattern.test(text) ? text.replace(pattern, line) : `${text.trimEnd()}\n${line}\n`;
  }
  writeFileSync(file, text);
}

async function main(): Promise<void> {
  if (!env.paddle.apiKey) {
    process.stderr.write("\n  No Paddle key. Set PADDLE_API_KEY (and PADDLE_ENVIRONMENT) in .env first.\n\n");
    process.exit(1);
  }
  const live = env.paddle.environment === "production";
  if (live && !process.argv.includes("--live")) {
    process.stderr.write("\n  PADDLE_ENVIRONMENT is production. Run with -- --live to create real prices.\n\n");
    process.exit(1);
  }

  process.stdout.write(`\n  MemberFrame plan prices, Paddle ${live ? "PRODUCTION" : "sandbox"}\n\n`);
  const product = await findOrCreateProduct();
  process.stdout.write(`  product  ${PRODUCT_NAME.padEnd(18)} ${product}\n`);
  const ids: Record<string, string> = {};
  for (const plan of PLANS) {
    const price = await findOrCreatePrice(product, plan);
    ids[plan.plan] = price.id;
    process.stdout.write(`  ${price.created ? "created" : "found  "}  ${plan.name.padEnd(18)} ${price.id}\n`);
  }
  process.stdout.write("\n  For .env:\n\n");
  for (const plan of PLANS) process.stdout.write(`  ${plan.env}=${ids[plan.plan]}\n`);
  if (process.argv.includes("--write")) {
    writeEnv(ids);
    process.stdout.write("\n  Written to .env. Restart the backend to use them.\n\n");
  } else {
    process.stdout.write("\n  Run with -- --write to put them in .env.\n\n");
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`\n  Paddle said: ${error instanceof Error ? error.message : String(error)}\n\n`);
  process.exit(1);
});

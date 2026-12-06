/**
 * Paddle Billing over REST, for MemberFrame's own plans (2026-12-06, copied from
 * calfic-backend: replaces the platform Stripe account; the creators' own gateways
 * for member payments stay). The same client and signature check as Social Share's backend
 * (Framer-Share-Button-Backend_Paddle, src/billing.js), in TypeScript.
 *
 *   sandbox     https://sandbox-api.paddle.com
 *   production  https://api.paddle.com
 *
 * Amounts are strings of minor units in Paddle's API ("499"); `minor` reads
 * them. Webhooks are signed `Paddle-Signature: ts=...;h1=...`, an HMAC SHA-256
 * of `ts:` plus the raw body, with the notification destination's secret key.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../config/env.js";

export type PaddleObject = Record<string, unknown>;

export class PaddleRestError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = "PaddleRestError";
    this.status = status;
    this.code = code;
  }
}

export const asRecord = (value: unknown): PaddleObject => (value && typeof value === "object" && !Array.isArray(value) ? (value as PaddleObject) : {});
export const asString = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
export const asList = (value: unknown): PaddleObject[] => (Array.isArray(value) ? value.map(asRecord) : []);
/** Paddle's minor units, a string of digits (a credit may be negative). */
export const minor = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
  return null;
};
export const isoDate = (value: unknown): Date | null => {
  const text = asString(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? date : null;
};

/** Whether Paddle can be called at all. Off in a development setup with no key. */
export function paddleReady(): boolean {
  return env.paddle.apiKey !== "";
}

export function paddleApiOrigin(): string {
  return env.paddle.environment === "production" ? "https://api.paddle.com" : "https://sandbox-api.paddle.com";
}

/** One call. Paddle answers `{ data, meta }`; this returns `data`. */
export async function paddleRequest(method: "GET" | "POST" | "PATCH", path: string, body?: Record<string, unknown>): Promise<PaddleObject & { __list?: PaddleObject[] }> {
  if (!paddleReady()) throw new PaddleRestError(503, "Paddle billing is not set up on this server yet.", "billing_not_configured");
  let response: Response;
  try {
    response = await fetch(`${paddleApiOrigin()}${path}`, {
      method,
      headers: { Authorization: `Bearer ${env.paddle.apiKey}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new PaddleRestError(502, "Paddle could not be reached. Try again in a moment.", "paddle_unreachable");
  }
  const result = asRecord(await response.json().catch(() => null));
  if (!response.ok) {
    const error = asRecord(result["error"]);
    const status = response.status >= 500 ? 502 : response.status || 502;
    throw new PaddleRestError(status, asString(error["detail"]) ?? "Paddle could not complete this request. Try again later.", asString(error["code"]));
  }
  const data = result["data"];
  if (Array.isArray(data)) return { __list: data.map(asRecord) };
  return asRecord(data);
}

/** A list endpoint's items. */
export async function paddleList(path: string): Promise<PaddleObject[]> {
  return (await paddleRequest("GET", path)).__list ?? [];
}

/**
 * Paddle's webhook signature: one `ts`, any `h1` matching, within five seconds.
 * The Framefic payment gateway re-signs each event in exactly this format with
 * MemberFrame's own key, so the same check covers both.  Several keys may be given
 * (gateway and old direct destination while moving over).
 */
export function verifyPaddleSignature(raw: Buffer, header: string | undefined, secrets: string | ReadonlyArray<string>, now: number = Date.now()): boolean {
  const keys = (typeof secrets === "string" ? [secrets] : secrets).filter((key) => key !== "");
  if (keys.length === 0 || !header) return false;
  const parts = header.split(";").map((part) => part.trim().split("="));
  const stamps = parts.filter(([key]) => key === "ts");
  if (stamps.length !== 1 || !/^\d+$/.test(stamps[0]![1] ?? "")) return false;
  const stamp = stamps[0]![1]!;
  if (Math.abs(now / 1000 - Number(stamp)) > 5) return false;
  const given = parts.filter(([key, value]) => key === "h1" && /^[a-f0-9]{64}$/i.test(value ?? "")).map(([, value]) => Buffer.from(value!, "hex"));
  return keys.some((key) => {
    const expected = createHmac("sha256", key).update(`${stamp}:`).update(raw).digest();
    return given.some((candidate) => timingSafeEqual(expected, candidate));
  });
}

/** Sign a body as Paddle does. Tests and local replays only. */
export function signPaddleBody(raw: string, secret: string, now: number = Date.now()): string {
  const stamp = Math.floor(now / 1000);
  return `ts=${stamp};h1=${createHmac("sha256", secret).update(`${stamp}:${raw}`).digest("hex")}`;
}

/** Transaction ids as Paddle writes them. */
export const TRANSACTION_ID = /^txn_[a-z0-9]{26}$/;

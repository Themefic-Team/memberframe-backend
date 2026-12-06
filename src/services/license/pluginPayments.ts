/**
 * One `plugin_payments` row per paid plan payment: initial, renewal, upgrade,
 * lifetime. Idempotent on the provider's id (the Paddle transaction since
 * 2026-12-06; a legacy Stripe invoice or PaymentIntent before), so the webhook
 * and the panel's confirm can both call it: `true` only for the call that wrote it.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../../config/db.js";

export type PaymentKind = "initial" | "renewal" | "upgrade" | "lifetime";

export async function recordPayment(input: {
  subscriptionId: string;
  kind: PaymentKind;
  amountMinor: number;
  creditMinor: number;
  currency: string;
  paddleTransactionId?: string | null;
  stripeInvoiceId?: string | null;
  stripePaymentIntentId?: string | null;
  paidAt: Date;
}): Promise<boolean> {
  try {
    await prisma.pluginPayment.create({
      data: {
        subscriptionId: input.subscriptionId,
        kind: input.kind,
        amountMinor: input.amountMinor,
        creditMinor: input.creditMinor,
        currency: input.currency,
        paddleTransactionId: input.paddleTransactionId ?? null,
        stripeInvoiceId: input.stripeInvoiceId ?? null,
        stripePaymentIntentId: input.stripePaymentIntentId ?? null,
        paidAt: input.paidAt,
      },
    });
    return true;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return false;
    throw error;
  }
}

/**
 * Paddle Billing's doors on this server (2026-12-06, copied from calfic-backend):
 *
 *   GET  /checkout/paddle?_ptxn=txn_...       the hosted checkout page: Paddle.js
 *                                             opens the transaction the panel made
 *   POST /api/webhooks/platform/paddle        Paddle's notifications (raw body)
 *   POST /api/paddle/webhook                  the same, at the Framefic gateway's standard path
 *
 * The checkout page is this server's own, so Paddle's "Default payment link"
 * can point at <API_BASE_URL>/checkout/paddle and the page needs no other
 * product's site. Only the public client token is written into it; the API key
 * and the webhook secret never leave the server.
 */

import express, { Router, type Request, type Response } from "express";
import { env } from "../config/env.js";
import { TRANSACTION_ID } from "../lib/paddleRest.js";
import { handlePaddleWebhook } from "../services/license/paddleWebhook.js";

export const paddleRouter = Router();

const raw = express.raw({ type: "*/*", limit: "1mb" });

function webhook(req: Request, res: Response): void {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  void handlePaddleWebhook(body, req.header("paddle-signature"), { environment: req.header("x-framefic-paddle-environment") })
    .then((answer) => res.status(answer.status).json(answer.body))
    .catch(() => res.status(500).json({ reason: "processing_failed" }));
}

// The original path, and the Framefic payment gateway's standard one
// (ROUTE_MEMBERFRAME_URL=<API_BASE_URL>/api/paddle/webhook). Same handler, same check.
paddleRouter.post("/api/webhooks/platform/paddle", raw, webhook);
paddleRouter.post("/api/paddle/webhook", raw, webhook);

/** The client token must match the environment: test_ for the sandbox, live_ for production. */
export function clientTokenFits(): boolean {
  const token = env.paddle.clientToken;
  if (!/^(test|live)_[A-Za-z0-9_]+$/.test(token)) return false;
  return env.paddle.environment === "production" ? token.startsWith("live_") : token.startsWith("test_");
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The page. Exported for the tests. */
export function renderCheckoutPage(): string {
  const sandbox = env.paddle.environment !== "production";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>MemberFrame Secure Checkout</title>
<link rel="icon" type="image/svg+xml" href="${escapeHtml(env.apiBaseUrl.replace(/\/+$/, ""))}/assets/memberframe-icon.svg">
<style>
:root{color-scheme:dark;}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box;background:#0f172a;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
.card{width:100%;max-width:400px;padding:32px 24px;border:1px solid #334155;border-radius:14px;background:#1e293b;text-align:center;box-shadow:0 20px 48px -10px rgba(0,0,0,.55);}
h1{margin:0 0 8px;font-size:18px;font-weight:650;color:#ffffff;letter-spacing:-.01em;}
p{margin:0 0 16px;color:#94a3b8;font-size:13px;line-height:1.5;}
.spinner{width:32px;height:32px;margin:16px auto;border:3px solid rgba(82,113,255,.2);border-top-color:#5271FF;border-radius:50%;animation:spin 1s linear infinite;}
.done{display:none;}
.is-done .waiting{display:none;}
.is-done .done{display:block;}
.check{width:64px;height:64px;margin:0 auto 18px;display:flex;align-items:center;justify-content:center;border-radius:50%;background:rgba(16,185,129,.12);border:1px solid rgba(16,185,129,.3);color:#10b981;animation:pop .35s cubic-bezier(.16,1,.3,1);}
.check svg{width:30px;height:30px;}
.close{display:none;width:100%;height:38px;margin-top:4px;border:none;border-radius:10px;background:linear-gradient(180deg,#5271FF 0%,#3B51B8 100%);color:#fff;font:inherit;font-size:13px;font-weight:600;cursor:pointer;}
.close:focus-visible{outline:2px solid #5271FF;outline-offset:2px;}
.can-close .close{display:block;}
@keyframes spin{to{transform:rotate(360deg);}}
@keyframes pop{from{transform:scale(.6);opacity:0;}to{transform:scale(1);opacity:1;}}
@media (prefers-reduced-motion:reduce){.spinner{animation-duration:3s;}.check{animation:none;}}
</style>
<script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script>
</head>
<body>
<main class="card" id="card">
<div class="waiting">
<h1>MemberFrame Secure Checkout</h1>
<div id="loader" class="spinner" aria-hidden="true"></div>
<p id="status" role="status">Opening the secure Paddle checkout...</p>
<p>When you have paid, go back to Framer. Your plan turns on by itself.</p>
</div>
<div class="done" role="status" aria-live="polite">
<div class="check" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></div>
<h1>Payment complete</h1>
<p id="doneText">Your MemberFrame plan is on. Taking you back to Framer...</p>
<button type="button" class="close" id="closeTab">Close this tab and go back to Framer</button>
</div>
</main>
<script>
(function () {
  var card = document.getElementById("card");
  var statusNode = document.getElementById("status");
  var loader = document.getElementById("loader");
  function say(text) { if (loader) loader.style.display = "none"; statusNode.textContent = text; }
  // 2026-11-10: paid, so this tab closes itself and the browser returns to the Framer tab,
  // where the plugin checks and shows the plan. A browser that refuses gets a button.
  function finish() {
    card.className = "card is-done";
    try { Paddle.Checkout.close(); } catch (ignored) {}
    setTimeout(function () {
      window.close();
      setTimeout(function () {
        if (window.closed) return;
        card.className = "card is-done can-close";
        document.getElementById("doneText").textContent = "Your MemberFrame plan is on. Close this tab to go back to Framer.";
      }, 400);
    }, 1600);
  }
  document.getElementById("closeTab").addEventListener("click", function () { window.close(); });
  try {
    var params = new URLSearchParams(location.search);
    var ids = params.getAll("_ptxn");
    if (ids.length !== 1 || !${TRANSACTION_ID}.test(ids[0])) throw new Error("Open the checkout from the MemberFrame plugin in Framer.");
    var theme = params.get("theme") === "light" ? "light" : "dark";
    var discountCode = params.get("discountCode") || "";
    // Exactly as Social Share's page: Paddle's one page checkout (the summary beside
    // card or PayPal, Name on card, Country, Add VAT number), not the step by step one.
    var settings = { variant: "one-page", displayMode: "overlay", theme: theme, showAddDiscounts: true, allowDiscountRemoval: true };
    ${sandbox ? 'Paddle.Environment.set("sandbox");' : ""}
    Paddle.Initialize({
      token: ${JSON.stringify(env.paddle.clientToken)},
      checkout: { settings: { variant: "one-page", theme: theme, showAddDiscounts: true, allowDiscountRemoval: true } },
      eventCallback: function (event) {
        if (event.name === "checkout.completed") finish();
        if (event.name === "checkout.closed" && card.className.indexOf("is-done") < 0) say("Checkout closed. Go back to the plugin to try again.");
      }
    });
    var options = { transactionId: ids[0], settings: settings };
    if (discountCode) options.discountCode = discountCode;
    Paddle.Checkout.open(options);
  } catch (error) {
    say(error && error.message ? error.message : "The checkout could not be opened.");
  }
})();
</script>
</body>
</html>`;
}

paddleRouter.get("/checkout/paddle", (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  // Paddle's overlay is an iframe on this page; this page itself is never framed.
  res.setHeader("X-Frame-Options", "DENY");
  if (!clientTokenFits()) {
    res.status(503).type("text/plain").send("Paddle checkout is not set up on this server yet (PADDLE_CLIENT_TOKEN for this PADDLE_ENVIRONMENT).");
    return;
  }
  res.type("html").send(renderCheckoutPage());
});

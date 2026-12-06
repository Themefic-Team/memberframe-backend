/**
 * Hermetic test guard (paddle-skill 9.4, 2026-12-06).
 *
 * `.env` is read under `npm test` too, so a test that forgets a mock could
 * post to the team's real Slack channel or send a real email. Under
 * NODE_ENV=test, every outbound Slack or SMTP call goes through
 * `allowedInTests`, which only lets through hosts that cannot be live:
 * `*.invalid` (RFC 2606) and the loopback addresses (Mailpit, a local stub).
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** True outside tests; under tests, only for `*.invalid` or loopback hosts. */
export function allowedInTests(target: string, nodeEnv: string | undefined = process.env["NODE_ENV"]): boolean {
  if (nodeEnv !== "test") return true;
  let host = target.trim().toLowerCase();
  try {
    if (host.includes("://")) host = new URL(host).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host.endsWith(".invalid") || host === "invalid" || LOOPBACK.has(host);
}

/** The error a blocked call reports. */
export const BLOCKED_IN_TESTS = "Blocked under NODE_ENV=test: only *.invalid or loopback hosts may be called.";

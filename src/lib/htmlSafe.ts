/**
 * Putting values into server-rendered HTML safely (paddle-skill 9.3, 2026-12-06).
 *
 *   escapeHtml(text)      for text and attribute values in HTML
 *   jsonForScript(value)  for EVERY value written into an inline <script>
 *
 * `JSON.stringify` alone is not enough inside a script: a string holding
 * `</script>` closes the tag, and U+2028 / U+2029 end a line in older
 * JavaScript. So `<`, `>`, `&` and both separators are written as \u escapes,
 * which JSON and JavaScript both read back as the same characters.
 */

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]!);
}

const LINE_SEPARATOR = new RegExp(String.fromCharCode(0x2028), "g");
const PARAGRAPH_SEPARATOR = new RegExp(String.fromCharCode(0x2029), "g");

export function jsonForScript(value: unknown): string {
  return (JSON.stringify(value) ?? "null")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(LINE_SEPARATOR, "\\u2028")
    .replace(PARAGRAPH_SEPARATOR, "\\u2029");
}

/**
 * A reason code from a query string (an OAuth `error`), cut to a short safe
 * word before it is shown or posted anywhere. Anything else becomes the fallback.
 */
export function safeReasonCode(value: unknown, fallback = "cancelled"): string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : fallback;
}

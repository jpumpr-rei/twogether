/**
 * Reads the insights out of a model reply, or null if they aren't there (the reply was cut off,
 * or isn't the JSON we asked for). Text can follow other kinds of blocks, so all are checked.
 *
 * No runtime imports, so it can be unit tested directly (scripts/ai-insights.test.mjs).
 */
export function parseInsights(content: { type: string; text?: string }[]): string[] | null {
  const text = content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const { insights } = JSON.parse(text.slice(start, end + 1));
    if (!Array.isArray(insights)) return null;
    return insights.filter((i): i is string => typeof i === "string" && i.trim() !== "");
  } catch {
    return null;
  }
}

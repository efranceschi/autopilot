/**
 * "Permitir sempre": rules a person leaves on a project so the same kind of
 * request stops asking. A rule never covers a high-risk command (it can destroy
 * the machine or run code from the internet): those always ask.
 */
import { z } from "zod";

export const AllowRule = z.object({
  tool: z.string().trim().min(1).max(40),
  /** exact: this text only; prefix: anything that starts with it (e.g. "npm install"); site: reads from this site, by any tool. */
  match: z.enum(["exact", "prefix", "site"]),
  text: z.string().trim().min(1).max(500),
});
export type AllowRule = z.infer<typeof AllowRule>;

/** The rule a person means by "sempre" for this request. A command's prefix is its first two words. */
export function ruleFor(tool: string, detail: string, match: "exact" | "prefix"): AllowRule {
  const text = detail.trim();
  if (match === "exact" || tool !== "bash") return { tool, match: "exact", text: text.slice(0, 500) };
  const words = text.split(/\s+/).slice(0, 2).join(" ");
  return { tool, match: "prefix", text: words };
}

/** The rules for reading from the sites of a request. */
export const siteRules = (sites: readonly string[]): AllowRule[] => sites.map((text) => ({ tool: "http", match: "site", text }));

/** `sites`: given for a call to other addresses, with the sites it only reads from. */
export function allowedByRule(rules: unknown, tool: string, detail: string, level?: string, sites?: readonly string[]): AllowRule | null {
  if (level === "high" || !Array.isArray(rules)) return null;
  const text = detail.trim();
  if (sites?.length) {
    const allowed = new Set(rules.map((r) => AllowRule.safeParse(r)).flatMap((r) => (r.success && r.data.match === "site" ? [r.data.text] : [])));
    if (sites.every((s) => allowed.has(s))) return { tool: "http", match: "site", text: sites.join(", ") };
  }
  for (const raw of rules) {
    const r = AllowRule.safeParse(raw);
    if (!r.success || r.data.tool !== tool || r.data.match === "site") continue;
    // The first words of a call ("curl -s") say nothing about where it goes.
    if (sites && r.data.match === "prefix") continue;
    if (r.data.match === "exact" ? text === r.data.text : text === r.data.text || text.startsWith(`${r.data.text} `)) {
      // A prefix rule never stretches over a second command chained after the first one.
      if (r.data.match === "prefix" && /[;&|`]|\$\(/.test(text)) continue;
      return r.data;
    }
  }
  return null;
}

export const sameRule = (a: AllowRule, b: AllowRule) => a.tool === b.tool && a.match === b.match && a.text === b.text;

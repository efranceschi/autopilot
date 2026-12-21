/** What the documents define (ADRs, stories, criteria), read from their Markdown. */
import { describe, expect, it } from "vitest";
import { collectItems, itemType } from "../src/doc-items.js";

const one = (content: string, kind = "architecture") => collectItems([{ kind, content }]);

describe("items written in the documents", () => {
  it("takes a heading's own section, whatever its level or number", () => {
    const items = one(
      "# Arquitetura\n\n## Decisões\n\n### ADR-001: Usar Postgres\n\n**Contexto.** Dados relacionais.\n\n#### Consequências\n\nBackup diário.\n\n### 5.2 ADR 2 — Fila no banco\n\nSem broker.\n\n## Segurança\n\nTLS.",
    );
    expect(items.map((i) => [i.key, i.type, i.title])).toEqual([
      ["ADR-001", "adr", "Usar Postgres"],
      ["ADR-2", "adr", "Fila no banco"],
    ]);
    expect(items[0]!.content).toBe("**Contexto.** Dados relacionais.\n\n#### Consequências\n\nBackup diário.");
    expect(items[1]!.content).toBe("Sem broker.");
  });

  it("reads list items with what is under them, bold and plain paragraphs, and table rows", () => {
    const list = one("- **US-01** (must): Entrar com e-mail\n  - AC-01: senha errada mostra erro\n  - AC-02: sessão de 1h\n- **US-02**: Sair\n\nFim.", "prd");
    expect(list.map((i) => i.key)).toEqual(["AC-01", "AC-02", "US-01", "US-02"]);
    expect(list.find((i) => i.key === "US-01")).toMatchObject({ title: "(must) Entrar com e-mail" });
    expect(list.find((i) => i.key === "US-01")!.content).toContain("- AC-02: sessão de 1h");
    expect(list.find((i) => i.key === "US-02")!.content).not.toContain("Fim");

    const bold = one("**ADR-001 Usar Node.**\n\nPorque sim.\n\n**ADR-002 Usar CSS puro**\n\nSem build.");
    expect(bold.map((i) => [i.key, i.title])).toEqual([["ADR-001", "Usar Node."], ["ADR-002", "Usar CSS puro"]]);
    expect(bold[0]!.content).toContain("Porque sim.");
    expect(bold[0]!.content).not.toContain("Sem build");
    expect(one("# Decisões\n\nADR-001 usar Node.\n")[0]).toMatchObject({ key: "ADR-001", title: "usar Node.", content: "ADR-001 usar Node." });

    const row = one("| Id | Decisão | Motivo |\n| --- | --- | --- |\n| ADR-003 | Redis | Cache |");
    expect(row).toEqual([{ key: "ADR-003", type: "adr", title: "Redis", doc: "architecture", content: "- **Decisão**: Redis\n- **Motivo**: Cache" }]);
  });

  it("leaves out mentions, code, and the ids that have records of their own", () => {
    expect(one("Atende US-01.\n\n- US-01, US-02: cobertas pelo serviço\n- US-03 a US-05: idem\n\n```\n## ADR-009 exemplo\n```\n\n- T-001: tarefa\n- I-002: issue")).toEqual([]);
    expect(itemType("T-012")).toBeNull();
    expect(itemType("RNF-05")).toBe("other");
  });

  it("prefers the document that owns the item, and its clearest form", () => {
    const items = collectItems([
      { kind: "architecture", content: "### US-01 no serviço\n\nAPI." },
      { kind: "prd", content: "| Id | Nome |\n|---|---|\n| US-01 | resumo |\n\n### US-01 Login\n\nTexto." },
    ]);
    expect(items).toEqual([{ key: "US-01", type: "story", title: "Login", doc: "prd", content: "Texto." }]);
  });

  it("keeps every part of an id used again (AC-01 of two stories)", () => {
    const [ac] = one("### US-01\n\n- AC-01: um\n\n### US-02\n\n- AC-01: dois", "prd");
    expect(ac!.content).toBe("AC-01: um\n\n---\n\nAC-01: dois");
  });

  it("handles a very long document quickly", () => {
    const doc = Array.from({ length: 6000 }, (_, i) => `### US-${i + 1} História\n\n- AC-${i + 1}: critério\n`).join("\n");
    const at = Date.now();
    expect(one(doc, "prd")).toHaveLength(12000);
    expect(Date.now() - at).toBeLessThan(3000);
  });
});

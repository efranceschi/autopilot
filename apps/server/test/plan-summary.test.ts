import { describe, expect, it } from "vitest";
import { planMarkdown } from "../src/lifecycle/engine.js";

describe("planMarkdown", () => {
  it("formats releases as headings and milestones as a list, without repeating the numbers", () => {
    const md = planMarkdown([
      { rseq: 1, release: "Release 1 — Base documental", mseq: 1, milestone: "Marco 1.1 — Aprovação do PO", exit_check: "docs/backup.md\n contém o inventário", tasks: 2 },
      { rseq: 1, release: "Release 1 — Base documental", mseq: 2, milestone: "Estado atual", exit_check: null, tasks: 1 },
      { rseq: 2, release: "Dados protegidos", mseq: 1, milestone: "Marco 2.1: Política", exit_check: "", tasks: 6 },
    ]);
    expect(md).toBe([
      "### Release 1 — Base documental",
      "",
      "- **1.1 Aprovação do PO** · 2 tarefas",
      "  - Saída: docs/backup.md contém o inventário",
      "- **1.2 Estado atual** · 1 tarefa",
      "",
      "### Release 2 — Dados protegidos",
      "",
      "- **2.1 Política** · 6 tarefas",
    ].join("\n"));
  });
});

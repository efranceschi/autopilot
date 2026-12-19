import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The browser's diff reading (public/js/diff.js), loaded as the page loads it.
const src = readFileSync(new URL("../public/js/diff.js", import.meta.url), "utf8");
const { textBeforePatch } = new Function(`${src}; return { parseDiff, textBeforePatch };`)() as {
  textBeforePatch: (now: string, patch: string) => string | null;
};

const BEFORE = ["import json", "", "", "def carregar(caminho):", "    dados = json.load(open(caminho))", "    return Inventario(dados)", "", "", "def total(inv):", "    return sum(i.quantidade for i in inv.itens)", ""].join("\n");
const AFTER = ["import json", "", "", "def carregar(caminho):", "    with open(caminho) as f:", "        dados = json.load(f)", "    return Inventario(dados)", "", "", "def total(inv):", "    return sum(i.quantidade * i.preco for i in inv.itens)", ""].join("\n");
const PATCH = `diff --git a/src/inv.py b/src/inv.py
index 1111111..2222222 100644
--- a/src/inv.py
+++ b/src/inv.py
@@ -2,9 +2,10 @@ import json
 
 
 def carregar(caminho):
-    dados = json.load(open(caminho))
+    with open(caminho) as f:
+        dados = json.load(f)
     return Inventario(dados)
 
 
 def total(inv):
-    return sum(i.quantidade for i in inv.itens)
+    return sum(i.quantidade * i.preco for i in inv.itens)
`;

describe("the file before its changes", () => {
  it("puts removed lines back and takes added lines out", () => {
    expect(textBeforePatch(AFTER, PATCH)).toBe(BEFORE);
  });

  it("keeps lines outside the hunks", () => {
    const patch = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -3,1 +3,1 @@
-c
+C
`;
    expect(textBeforePatch("a\nb\nC\nd\ne\n", patch)).toBe("a\nb\nc\nd\ne\n");
    expect(textBeforePatch("a\nb\nC\nd\ne", patch)).toBe("a\nb\nc\nd\ne");
  });

  it("is the removed lines for a removed file, and empty for a new one", () => {
    expect(textBeforePatch("", "diff --git a/x b/x\ndeleted file mode 100644\n--- a/x\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-um\n-dois\n")).toBe("um\ndois\n");
    expect(textBeforePatch("novo\n", "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+novo\n")).toBe("");
  });

  it("gives up when the file no longer matches the diff", () => {
    expect(textBeforePatch(AFTER.replace("with open", "with abrir"), PATCH)).toBeNull();
  });
});

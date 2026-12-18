import { describe, expect, it } from "vitest";
import { conflictMessage, folderConflict, normalizeFolder } from "../src/project-folder.js";

describe("the project's folder on its agent", () => {
  it("spells the same folder the same way", () => {
    expect(normalizeFolder(" ./clientes//loja/ ")).toBe("clientes/loja");
    expect(normalizeFolder("C:\\Projetos\\loja\\")).toBe("C:/Projetos/loja");
    expect(normalizeFolder("/")).toBe("/");
    expect(normalizeFolder(".")).toBe("");
  });

  it("is never the agent's shared folder itself", () => {
    for (const p of ["", ".", "./", "/", "/Users/edu/Projects", "/Users/edu/Projects/"]) {
      expect(folderConflict(p, "/Users/edu/Projects", [])).toEqual({ reason: "root" });
    }
    expect(folderConflict(".", null, [])).toEqual({ reason: "root" });
    expect(folderConflict("loja", "/Users/edu/Projects", [])).toBeNull();
  });

  it("is not another project's folder, nor inside or around one", () => {
    const others = [{ name: "Loja", path: "clientes/loja" }];
    const root = "/Users/edu/Projects";
    expect(folderConflict("clientes/loja", root, others)).toEqual({ reason: "same", project: "Loja" });
    expect(folderConflict("Clientes/Loja/", root, others)).toEqual({ reason: "same", project: "Loja" });
    expect(folderConflict("/Users/edu/Projects/clientes/loja", root, others)).toEqual({ reason: "same", project: "Loja" });
    expect(folderConflict("clientes/loja/api", root, others)).toEqual({ reason: "inside", project: "Loja" });
    expect(folderConflict("clientes", root, others)).toEqual({ reason: "contains", project: "Loja" });
    expect(folderConflict("clientes/loja2", root, others)).toBeNull();
    // Offline agent: relative folders are still compared.
    expect(folderConflict("clientes/loja/api", null, others)).toEqual({ reason: "inside", project: "Loja" });
  });

  it("is inside an older project that uses the whole shared folder", () => {
    expect(folderConflict("nova", "/r", [{ name: "Antigo", path: null }])).toEqual({ reason: "inside", project: "Antigo" });
    expect(conflictMessage({ reason: "inside", project: "Antigo" })).toBe("a pasta está dentro da pasta do projeto Antigo");
  });
});

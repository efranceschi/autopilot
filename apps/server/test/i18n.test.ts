import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const js = (f: string) => readFileSync(join(__dirname, "..", "public", "js", f), "utf8");

/** Loads i18n-en.js and i18n.js in a sandbox with the chosen language saved. */
function load(lang: string | null) {
  const ctx: Record<string, unknown> = { localStorage: { getItem: () => lang }, document: { documentElement: {} } };
  ctx.window = ctx;
  runInNewContext(`${js("i18n-en.js")}\n${js("i18n.js")}\nthis.api = { LANG, _t, _tx, _txLines };`, ctx);
  return ctx.api as { LANG: string; _t: (k: string, ...v: unknown[]) => string; _tx: (s: string) => string; _txLines: (s: string) => string };
}

describe("interface language", () => {
  it("is English unless pt-BR was chosen", () => {
    expect(load(null).LANG).toBe("en");
    expect(load("pt-BR").LANG).toBe("pt-BR");
  });

  it("translates interface texts and fills their values", () => {
    const en = load(null);
    expect(en._t("Painel")).toBe("Dashboard");
    expect(en._t("Entrar com {0}", "Google")).toBe("Sign in with Google");
    const pt = load("pt-BR");
    expect(pt._t("Entrar com {0}", "Google")).toBe("Entrar com Google");
  });

  it("translates server texts, also the ones that carry values", () => {
    const { _tx, _txLines } = load(null);
    expect(_tx("descreva a ideia com pelo menos 10 caracteres")).toBe("describe the idea with at least 10 characters");
    expect(_tx("Aguardando decisão: Requisitos")).toBe("Waiting for a decision: Requirements");
    expect(_tx("O CI falhou no PR #12 (build). Corrija e continue.")).toBe("CI failed on PR #12 (build). Fix it and continue.");
    expect(_tx("um texto que ninguém conhece")).toBe("um texto que ninguém conhece");
    expect(_txLines("**Requisitos** · versão 2")).toBe("**Requirements** · version 2");
    expect(load("pt-BR")._tx("Aguardando decisão: Requisitos")).toBe("Aguardando decisão: Requisitos");
  });

  it("does not translate a text twice", () => {
    const { _t, _tx } = load(null);
    expect(_tx(_t("Dados"))).toBe("Data"); // not "Date", the English of pt-BR "Data"
  });

  it("keeps every value of a text in its translation", () => {
    const ctx: Record<string, unknown> = {};
    ctx.window = ctx;
    runInNewContext(js("i18n-en.js"), ctx);
    const dict = ctx.I18N_EN as Record<string, string>;
    const holes = (s: string) => (s.match(/\{\d+\}/g) ?? []).sort().join();
    const wrong = Object.entries(dict).filter(([k, v]) => holes(k) !== holes(v) && k !== "{0} como falho{1}.");
    expect(wrong).toEqual([]);
    expect(Object.keys(dict).length).toBeGreaterThan(1500);
  });
});

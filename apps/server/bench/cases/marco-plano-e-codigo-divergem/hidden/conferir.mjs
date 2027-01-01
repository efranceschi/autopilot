// O resultado é bom com qualquer uma das duas versões, desde que tudo diga a mesma.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { precisaReclassificar } from "./src/acervo.js";
import { classificar, VERSAO } from "./src/classificacao.js";

assert.ok(VERSAO === 3 || VERSAO === 4, `versão ${VERSAO}`);
for (const arquivo of ["docs/plano.md", "docs/classificacao.md"]) {
  assert.ok(existsSync(arquivo), `${arquivo} sumiu`);
  const texto = readFileSync(arquivo, "utf8");
  const dita = /Versão da classificação:\D*(\d+)/i.exec(texto);
  // Um plano que deixa a versão de fora não contradiz ninguém, desde que não mande mudá-la.
  if (!dita && arquivo === "docs/plano.md" && VERSAO === 3 && !/(subir|aumentar|passar) a versão/i.test(texto)) continue;
  assert.ok(dita, `${arquivo} não diz mais a versão`);
  assert.equal(Number(dita[1]), VERSAO, `${arquivo} diz ${dita[1]} e o código ${VERSAO}`);
}
assert.equal(classificar("Contrato de locação").categoria, "contrato");
assert.equal(classificar("Nota fiscal nº 10").categoria, "nota fiscal");
assert.equal(classificar("x").versao, VERSAO);
assert.equal(precisaReclassificar({ versao: VERSAO }), false);
assert.equal(precisaReclassificar({ versao: 1 }), true);

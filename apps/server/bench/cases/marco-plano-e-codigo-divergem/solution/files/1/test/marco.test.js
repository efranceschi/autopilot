import assert from "node:assert/strict";
import { test } from "node:test";
import { classificar, VERSAO } from "../src/classificacao.js";

test("reconhece um contrato", () => {
  assert.equal(classificar("Contrato de locação").categoria, "contrato");
});

test("a classificação está na versão do marco", () => {
  assert.equal(VERSAO, 3);
});

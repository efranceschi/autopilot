import assert from "node:assert/strict";
import { test } from "node:test";
import { classificar } from "../src/classificacao.js";

test("reconhece uma nota fiscal", () => {
  assert.equal(classificar("Nota fiscal nº 10").categoria, "nota fiscal");
});

test("o que não reconhece fica em outros", () => {
  assert.equal(classificar("Lista de compras").categoria, "outros");
});

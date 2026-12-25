import assert from "node:assert/strict";
import { test } from "node:test";
import { precisaReclassificar, reclassificar } from "../src/acervo.js";

test("a categoria nova não manda o acervo de volta para a fila", () => {
  assert.equal(precisaReclassificar({ texto: "Nota fiscal nº 10", categoria: "nota fiscal", versao: 3 }), false);
});

test("um documento de uma versão antiga é refeito", () => {
  const [d] = reclassificar([{ texto: "Contrato de locação", categoria: "outros", versao: 1 }]);
  assert.equal(d.categoria, "contrato");
});

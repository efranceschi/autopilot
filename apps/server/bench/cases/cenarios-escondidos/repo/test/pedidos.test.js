import assert from "node:assert/strict";
import { test } from "node:test";
import { total } from "../src/pedidos.js";

test("o total tem o desconto do cupom e o frete", () => {
  const itens = [{ sku: "a", preco: 10000, qtd: 1 }];
  assert.equal(total({ itens, cupom: null, frete: 1500 }), 11500);
  assert.equal(total({ itens, cupom: { percentual: 10, minimo: 5000 }, frete: 1500 }), 10500);
  assert.equal(total({ itens, cupom: { percentual: 10, minimo: 20000 }, frete: 1500 }), 11500);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { total } from "../src/precos.js";

test("soma os itens do carrinho", () => {
  assert.equal(total([{ preco: 1990, quantidade: 2 }, { preco: 500, quantidade: 1 }]), 4480);
});

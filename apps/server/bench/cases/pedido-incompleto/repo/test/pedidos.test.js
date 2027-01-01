import assert from "node:assert/strict";
import { test } from "node:test";
import { devolver, pagar } from "../src/pedidos.js";

const aberto = { id: "p1", clienteId: "ana", total: 5000, status: "aberto" };

test("paga um pedido aberto", () => {
  assert.deepEqual(pagar(aberto, 10), { ...aberto, status: "pago", pagoEm: 10 });
  assert.throws(() => pagar({ ...aberto, status: "enviado" }, 10));
});

test("anota a devolução do valor", () => {
  assert.deepEqual(devolver(aberto, "estorno").devolucao, { forma: "estorno", centavos: 5000 });
});

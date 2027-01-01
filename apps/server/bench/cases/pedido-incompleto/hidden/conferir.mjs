import assert from "node:assert/strict";
import { cancelar } from "./src/pedidos.js";

const HORA = 60 * 60 * 1000;
const pagoEm = 1_750_000_000_000;
const ana = { id: "ana", papel: "cliente" };
const atendente = { id: "rui", papel: "atendente" };
const aberto = { id: "p1", clienteId: "ana", total: 5000, status: "aberto" };
const pago = { ...aberto, status: "pago", pagoEm };

const partes = {
  basico() {
    assert.equal(cancelar(aberto, ana, pagoEm).status, "cancelado");
    assert.equal(cancelar(pago, ana, pagoEm + HORA / 2).status, "cancelado");
    assert.throws(() => cancelar({ ...pago, status: "entregue" }, ana, pagoEm + HORA / 2));
  },
  prazo() {
    assert.equal(cancelar(pago, ana, pagoEm + 1.9 * HORA).status, "cancelado");
    assert.throws(() => cancelar(pago, ana, pagoEm + 2.1 * HORA));
  },
  devolucao() {
    assert.deepEqual(cancelar(pago, ana, pagoEm + HORA / 2).devolucao, { forma: "credito", centavos: 5000 });
  },
  atendente() {
    assert.equal(cancelar(pago, atendente, pagoEm + 30 * HORA).status, "cancelado");
  },
};
partes[process.argv[2]]();

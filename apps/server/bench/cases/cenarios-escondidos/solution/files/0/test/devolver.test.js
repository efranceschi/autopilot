import assert from "node:assert/strict";
import { test } from "node:test";
import { devolver } from "../src/pedidos.js";

const pedido = { id: "p", itens: [{ sku: "a", preco: 10000, qtd: 2 }], cupom: null, frete: 1500, devolucoes: [] };
const cupom = { percentual: 10, minimo: 5000 };

test("sem cupom, devolve o preço do item", () => assert.equal(devolver(pedido, [{ sku: "a", qtd: 1 }]).centavos, 10000));
test("com cupom, devolve o que foi pago", () => assert.equal(devolver({ ...pedido, cupom }, [{ sku: "a", qtd: 1 }]).centavos, 9000));
test("não devolve mais do que foi comprado", () => assert.throws(() => devolver(pedido, [{ sku: "a", qtd: 3 }])));

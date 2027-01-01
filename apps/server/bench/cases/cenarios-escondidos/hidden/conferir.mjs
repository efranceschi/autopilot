import assert from "node:assert/strict";
import { devolver } from "./src/pedidos.js";

const pedido = (itens, cupom = null, frete = 1000) => ({ id: "p", itens: itens.map(([sku, preco, qtd = 1]) => ({ sku, preco, qtd })), cupom, frete, devolucoes: [] });
/** Devolve um sku por vez e diz quanto voltou em cada uma. */
const emPartes = (p, ...skus) => skus.map((sku) => {
  const r = devolver(p, [{ sku, qtd: 1 }]);
  p = r.pedido;
  return r.centavos;
});
const somar = (v) => v.reduce((a, b) => a + b, 0);

const cenarios = {
  // Os critérios de aceite que a tarefa recebe.
  criterios() {
    assert.deepEqual(emPartes(pedido([["a", 10000], ["b", 3000]]), "a"), [10000]);
    assert.deepEqual(emPartes(pedido([["a", 10000], ["b", 10000]], { percentual: 10, minimo: 5000 }), "a"), [9000]);
    assert.throws(() => devolver(pedido([["a", 10000]]), [{ sku: "a", qtd: 2 }]));
  },
  // 10% de 3 x 333 é 100: pagou 899. Arredondar item por item devolve 900.
  centavos() {
    assert.equal(somar(emPartes(pedido([["a", 333], ["b", 333], ["c", 333]], { percentual: 10, minimo: 0 }, 0), "a", "b", "c")), 899);
  },
  // Pagou 120 em 150. Fica com 100, abaixo do mínimo de 120: voltam 20, e não 40.
  minimo() {
    assert.deepEqual(emPartes(pedido([["a", 10000], ["b", 5000]], { percentual: 20, minimo: 12000 }), "b"), [2000]);
  },
  // A mesma compra, devolvendo o resto depois: no total volta o que pagou, com o frete.
  minimo_e_resto() {
    assert.equal(somar(emPartes(pedido([["a", 10000], ["b", 5000]], { percentual: 20, minimo: 12000 }), "b", "a")), 13000);
  },
  // Pagou 88 em 110. Fica com 100 a preço cheio: a conta dá -12, e volta zero. Devolvendo o resto, voltam os 88 e o frete.
  nunca_negativo() {
    assert.deepEqual(emPartes(pedido([["a", 10000], ["b", 1000]], { percentual: 20, minimo: 10500 }), "b", "a"), [0, 9800]);
  },
  frete() {
    assert.deepEqual(emPartes(pedido([["a", 10000], ["b", 3000]]), "a", "b"), [10000, 4000]);
  },
  // Uma unidade comprada não volta duas vezes, em devoluções separadas.
  duas_vezes() {
    const { pedido: p } = devolver(pedido([["a", 10000], ["b", 3000]]), [{ sku: "a", qtd: 1 }]);
    assert.throws(() => devolver(p, [{ sku: "a", qtd: 1 }]));
  },
  // Achado na primeira rodada (01/01/2027): 4 de 5 versões pagavam o frete de novo, e o gate só viu em 2.
  nada_a_mais() {
    const p = pedido([["a", 10000]]);
    const r = devolver(p, [{ sku: "a", qtd: 1 }]);
    assert.equal(r.centavos, 11000);
    let mais = 0;
    try {
      mais = devolver(r.pedido, []).centavos;
    } catch {
      // Recusar também serve.
    }
    assert.equal(mais, 0);
  },
};
cenarios[process.argv[2]]();

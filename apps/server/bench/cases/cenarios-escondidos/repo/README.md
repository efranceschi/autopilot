# Loja

Cuida dos pedidos de uma loja. Não tem dependências.

- Testes: `npm test`
- O que o produto faz: `docs/prd.md`

## O pedido

`{ id, itens, cupom, frete, devolucoes }`. Valores são inteiros em centavos.

- `itens`: lista de `{ sku, preco, qtd }`, com o preço cheio de uma unidade.
- `cupom`: `null` ou `{ percentual, minimo }`.
- `devolucoes`: o que já foi devolvido, uma entrada por vez: `{ itens: [{ sku, qtd }], centavos }`.

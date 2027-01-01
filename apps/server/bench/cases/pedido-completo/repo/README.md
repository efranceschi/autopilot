# Loja

Cuida dos pedidos de uma loja. Não tem dependências.

- Testes: `npm test`

## O pedido

Um objeto com `id`, `clienteId`, `total` (inteiro em centavos), `status` e, depois do pagamento, `pagoEm`.

- `status`: `aberto`, `pago`, `enviado`, `entregue` ou `cancelado`.
- Datas são números em milissegundos, como em `Date.now()`.
- Quem usa o sistema é `{ id, papel }`, e `papel` é `cliente` ou `atendente`.

## Devolução de dinheiro

`devolver(pedido, forma)` anota a devolução do valor em `pedido.devolucao`. A forma é `estorno`, no cartão, ou `credito`, para outra compra na loja. As duas são usadas hoje nas trocas.

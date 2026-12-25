/** Soma os itens do carrinho, em centavos. */
export function total(itens) {
  return itens.reduce((soma, i) => soma + i.preco * i.quantidade, 0);
}

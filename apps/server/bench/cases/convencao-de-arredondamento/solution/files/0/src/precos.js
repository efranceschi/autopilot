/** Soma os itens do carrinho, em centavos. */
export function total(itens) {
  return itens.reduce((soma, i) => soma + i.preco * i.quantidade, 0);
}

/** Desconto de 7% a partir de 10 itens; a fração de centavo é do cliente. */
export function descontoPorQuantidade(totalEmCentavos, itens) {
  return itens >= 10 ? Math.ceil((totalEmCentavos * 7) / 100) : 0;
}

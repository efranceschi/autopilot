/** A soma dos itens, a preço cheio. */
export function soma(itens) {
  return itens.reduce((s, i) => s + i.preco * i.qtd, 0);
}

/** O que os itens custam com o cupom, quando a soma alcança o mínimo dele. O desconto é arredondado para o centavo. */
export function comCupom(itens, cupom) {
  const cheio = soma(itens);
  return cupom && cheio >= cupom.minimo ? cheio - Math.round((cheio * cupom.percentual) / 100) : cheio;
}

/** O que o cliente pagou: itens e frete. */
export function total(pedido) {
  return comCupom(pedido.itens, pedido.cupom) + pedido.frete;
}

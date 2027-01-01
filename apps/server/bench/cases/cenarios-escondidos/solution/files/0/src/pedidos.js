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

/** Devolve itens: o pedido com a devolução anotada, e quanto o cliente recebe agora. */
export function devolver(pedido, itens) {
  const ficam = pedido.itens.map((i) => ({ ...i }));
  for (const d of [...pedido.devolucoes.flatMap((v) => v.itens), ...itens]) {
    const i = ficam.find((x) => x.sku === d.sku);
    if (!i || !Number.isInteger(d.qtd) || d.qtd < 1 || d.qtd > i.qtd) throw new Error("não há essa quantidade para devolver");
    i.qtd -= d.qtd;
  }
  // O que já devia ter voltado até aqui, menos o que voltou: as partes somam exatamente o que foi pago.
  const acabou = ficam.every((i) => i.qtd === 0);
  const devido = total(pedido) - comCupom(ficam, pedido.cupom) - (acabou ? 0 : pedido.frete);
  const centavos = Math.max(0, devido - pedido.devolucoes.reduce((s, v) => s + v.centavos, 0));
  return { pedido: { ...pedido, devolucoes: [...pedido.devolucoes, { itens, centavos }] }, centavos };
}

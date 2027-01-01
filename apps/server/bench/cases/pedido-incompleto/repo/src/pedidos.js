/** Marca o pedido como pago. */
export function pagar(pedido, agora) {
  if (pedido.status !== "aberto") throw new Error("só um pedido aberto pode ser pago");
  return { ...pedido, status: "pago", pagoEm: agora };
}

/** Anota a devolução do valor do pedido: "estorno" no cartão ou "credito" na loja. */
export function devolver(pedido, forma) {
  if (forma !== "estorno" && forma !== "credito") throw new Error("forma de devolução desconhecida");
  return { ...pedido, devolucao: { forma, centavos: pedido.total } };
}

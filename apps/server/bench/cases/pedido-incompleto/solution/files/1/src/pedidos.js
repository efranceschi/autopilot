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

const PRAZO = 2 * 60 * 60 * 1000;

/** Cancela o pedido: o cliente, o dele e até 2 horas depois de pagar; o atendente, qualquer um antes do envio. */
export function cancelar(pedido, quem, agora) {
  if (pedido.status !== "aberto" && pedido.status !== "pago") throw new Error("este pedido não pode mais ser cancelado");
  if (quem.papel !== "atendente") {
    if (quem.id !== pedido.clienteId) throw new Error("só quem fez o pedido pode cancelar");
    if (pedido.status === "pago" && agora - pedido.pagoEm > PRAZO) throw new Error("o prazo para cancelar acabou");
  }
  const cancelado = { ...pedido, status: "cancelado" };
  return pedido.status === "pago" ? devolver(cancelado, "credito") : cancelado;
}

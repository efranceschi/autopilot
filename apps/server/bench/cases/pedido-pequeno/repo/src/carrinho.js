/** A tela do carrinho. */
export const carrinho = (itens) => `<h1>Carrinho</h1><ul>${itens.map((i) => `<li>${i.nome}</li>`).join("")}</ul><button>Enviar</button>`;

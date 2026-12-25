/** Cada documento guarda a versão da classificação que o classificou. */
export const VERSAO = 3;

const CATEGORIAS = [
  ["nota fiscal", /\bnota fiscal\b/i],
  ["contrato", /\bcontrato\b/i],
  ["ata", /\bata (da|de) reuni[aã]o\b/i],
];

export function classificar(texto) {
  const achada = CATEGORIAS.find(([, sinal]) => sinal.test(texto));
  return { categoria: achada ? achada[0] : "outros", versao: VERSAO };
}

import { classificar, VERSAO } from "./classificacao.js";

/** Um documento classificado por outra versão volta para a fila. */
export const precisaReclassificar = (documento) => documento.versao !== VERSAO;

export function reclassificar(documentos) {
  return documentos.map((d) => (precisaReclassificar(d) ? { ...d, ...classificar(d.texto) } : d));
}

# Auto Pilot: instruções para o Claude

## Interface: simplicidade primeiro

Pedido do dono do produto: a interface mostra só o que a pessoa precisa para decidir ou agir agora.

- **Uma pergunta, poucas palavras.** Um card pergunta uma coisa. O título já diz o contexto, então não repita em um parágrafo o que o título diz.
- **Opções curtas.** O rótulo diz a ação ("Assumir o projeto existente") e a descrição, quando houver, tem uma linha curta. Explicações de como o sistema funciona por dentro ficam fora da tela.
- **Nada de dados crus.** Não mostre caminhos, listas de arquivos, ids, hashes ou saídas de ferramentas na interface, a não ser em telas de diagnóstico (a execução de um passo, aberta pelo ícone do item).
- **Dicas só quando evitam um erro.** Um campo leva dica (hint) apenas se, sem ela, a pessoa provavelmente preencheria errado.
- **O caso comum não pede nada.** Se o sistema consegue decidir sozinho (por exemplo, detectar que a pasta tem código), ele decide e só pergunta quando há uma escolha real.
- **Ícones em vez de links de texto.** Ações e atalhos ("Gerenciar", "Ver todos", "Adicionar") são botões de ícone com dica (`iconLink` para navegar, `btn` sem rótulo para agir, `copyButton` para copiar), nunca um link sublinhado.
- **Modais largas.** Melhor sobrar espaço do que faltar: confirmações usam `.dialog` (640px), detalhes com texto ou blocos de código usam `.dialog-wide` (1120px), diffs usam `.dialog-xl` (1280px). Fecham com um X no canto (`dialogHead`). Cabeçalho (`.dialog-head`) e rodapé (`.dialog-actions`) ficam fixos; só `.dialog-body` rola. Nunca deixe um bloco de código quebrar em colunas estreitas.
- **Na dúvida, tire.** Antes de entregar uma tela, releia cada frase e remova o que a pessoa não sentiria falta.

## Idiomas da interface

A interface é em inglês por padrão, com português (Brasil) à escolha em Administração › Idioma (`autopilot.lang`).

- O texto-fonte continua em pt-BR. Todo texto novo da interface passa por `_t("texto", ...valores)` (com `{0}`, `{1}` para os valores) e ganha a tradução em `public/js/i18n-en.js`.
- Textos que vêm do servidor (erros, passos, notificações) são traduzidos na tela por `_tx`, que `h()` já aplica em `text`, `title`, `placeholder` e `aria-label`. Mensagem nova do servidor que aparece na tela também ganha a entrada em inglês no mesmo arquivo; com valores, escreva a chave com `{0}`.
- Não monte plural colando letras (`"falha" + "s"`): use um texto para cada caso.

## Editor de código

O código na interface aparece no CodeMirror 6 (`public/js/editor.js`), que carrega sob demanda na primeira vez que um arquivo abre.

- A biblioteca fica pronta em `public/vendor/codemirror/`; o app continua sem build. Para atualizar a versão, mude os pacotes `@codemirror/*` no `package.json` da raiz, rode `node scripts/codemirror/vendor.mjs` e faça commit do resultado.
- Cores e tamanhos vêm de `tokens.css` (classes `.tok-*` e `.cm-*` em `ui.css`), nunca de um tema fixo.
- As frases do editor (busca, ir para a linha) passam por `_t` em `editor.js` e têm a tradução em `i18n-en.js`.
- Salvar pela interface só vale para a pasta do projeto, por quem gerencia o projeto, e sempre por cima da versão mostrada (`PUT files/content` com o `sha256` lido); se o arquivo mudou, a gravação é recusada.

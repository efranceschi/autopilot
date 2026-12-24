/**
 * What every project's conventions say before anyone writes in them: good
 * practice that holds whatever the language, the framework or the product. A
 * person changes it as they like; what comes from the project goes next to it.
 */
import type { Subject } from "./conventions.js";

export interface Standard {
  title: string;
  /** What it keeps, and so when to open it. */
  about: string;
  /** Under the document's title, for the subjects that have no sections. */
  text?: string;
  sections: [heading: string, text: string][];
}

export const PT: Record<Subject, Standard> = {
  rules: {
    title: "Regras",
    about: "O que vale para todo o trabalho neste projeto.",
    text: `- **Só o que foi pedido.** Uma melhoria fora do pedido vira sugestão, não mudança.
- **Siga o que já existe.** Antes de criar algo, procure o padrão, o nome e o componente que o projeto já usa.
- **O mais simples que resolve.** Sem abstração, opção ou configuração para um uso que ainda não existe.
- **Dependência nova só com motivo.** Prefira o que o projeto já tem.
- **Comportamento novo vem com teste.** A correção de um erro vem com um teste que falha sem ela.
- **Nenhum segredo no repositório.** Senhas, chaves e tokens ficam na configuração do ambiente.
- **Dados guardados não se perdem.** Quem muda o formato de um dado também converte os que já existem.`,
    sections: [],
  },
  decisions: {
    title: "Decisões",
    about: "O que foi decidido, por quê e o que foi descartado.",
    sections: [
      ["Produto", `- **Primeiro o fluxo principal.** Os casos raros entram depois que ele funciona de ponta a ponta.
- **O que os requisitos não dizem não é inventado.** Vale a leitura mais simples, e a dúvida aparece no resultado.`],
      ["Técnicas", `- **Escolhas fáceis de desfazer.** Entre duas opções boas, fica a que dá menos trabalho para trocar depois.
- **Versões estáveis.** Nada experimental ou sem manutenção.`],
    ],
  },
  business: {
    title: "Negócio",
    about: "Os termos e as regras do negócio.",
    sections: [
      ["Termos", "- **Um nome para cada coisa.** O termo dos requisitos é o mesmo na tela, no código e nos documentos."],
      ["Regras do negócio", `- **Dinheiro.** Valor exato, com a moeda, sem arredondar no meio da conta.
- **Datas e horas.** Guardadas sem ambiguidade de fuso e mostradas no fuso de quem usa.
- **Dados pessoais.** Só os necessários, vistos só por quem precisa deles.
- **O que não dá para desfazer.** Pede confirmação antes.`],
    ],
  },
  code: {
    title: "Código",
    about: "Padrões, nomes e ligações entre partes que não aparecem lendo um arquivo só.",
    sections: [
      ["Padrões", `- **Erros aparecem.** Nenhuma falha é engolida: ou é tratada, ou chega a quem pode agir.
- **O que vem de fora é conferido na chegada.** Dali para dentro, o código confia no dado.
- **O comentário diz o porquê.** O que o código faz, ele mesmo mostra.`],
      ["Nomes", "- **O nome diz o que a coisa é.** Por extenso e no idioma que o projeto já usa no código."],
      ["Ligações entre partes", "- **Cada regra em um lugar só.** Quem precisa dela a chama, em vez de copiar."],
    ],
  },
  pitfalls: {
    title: "Armadilhas",
    about: "O que já falhou, a causa e o que resolveu.",
    text: `- **Duas ações ao mesmo tempo.** Conferir e depois gravar deixa passar repetidos. A garantia fica onde o dado é guardado.
- **A mesma ação duas vezes.** Clique duplo e pedido reenviado não podem repetir o efeito.
- **Serviço externo fora do ar.** Toda chamada tem tempo limite e um caminho para a falha.
- **Listas que crescem.** O que funciona com dez itens precisa funcionar com dez mil: busque por partes, sem uma consulta por item.
- **Vazio, zero e texto longo.** São os casos que mais escapam dos testes.`,
    sections: [],
  },
  environment: {
    title: "Ambiente",
    about: "Serviços, comandos e testes que exigem cuidado.",
    sections: [
      ["Serviços", `- **Configuração fora do código.** O repositório guarda só um exemplo, sem valores reais.
- **Produção não é ambiente de teste.** Desenvolvimento e testes nunca usam dados ou contas de produção.`],
      ["Comandos", "- **Os comandos do projeto.** Use os que ele define, não equivalentes instalados na máquina."],
      ["Testes", "- **Cada teste se basta.** Cria o que precisa e passa sozinho, em qualquer ordem."],
    ],
  },
  quality: {
    title: "Qualidade",
    about: "O que as revisões devolvem e o que as pessoas rejeitam.",
    text: `- **O pedido inteiro.** Cada critério de aceite está cumprido e tem um teste.
- **Permissão conferida no servidor.** Esconder o botão não basta.
- **Telas completas.** Carregando, vazio, erro e tela pequena também foram feitos.
- **Acesso para todos.** Teclado, contraste e rótulos funcionam.
- **Mensagens de erro úteis.** Dizem o que houve e o que fazer, sem detalhes internos.
- **Sem sobras.** Nada de código morto, registro de depuração ou pendência escondida.`,
    sections: [],
  },
};

export const EN: Record<Subject, Standard> = {
  rules: {
    title: "Rules",
    about: "What holds for all the work in this project.",
    text: `- **Only what was asked.** An improvement outside the request is a suggestion, not a change.
- **Follow what exists.** Before creating something, look for the pattern, the name and the component the project already uses.
- **The simplest thing that works.** No abstraction, option or setting for a use that does not exist yet.
- **A new dependency needs a reason.** Prefer what the project already has.
- **New behavior comes with a test.** A bug fix comes with a test that fails without it.
- **No secrets in the repository.** Passwords, keys and tokens live in the environment's configuration.
- **Stored data is not lost.** Whoever changes the format of a piece of data also converts what is already there.`,
    sections: [],
  },
  decisions: {
    title: "Decisions",
    about: "What was decided, why, and what was turned down.",
    sections: [
      ["Product", `- **The main flow first.** Rare cases come after it works from end to end.
- **What the requirements do not say is not made up.** Take the simplest reading, and show the doubt in the result.`],
      ["Technical", `- **Choices that are easy to undo.** Between two good options, take the one that is less work to replace later.
- **Stable versions.** Nothing experimental or unmaintained.`],
    ],
  },
  business: {
    title: "Business",
    about: "The terms and the rules of the business.",
    sections: [
      ["Terms", "- **One name for each thing.** The term in the requirements is the same on the screen, in the code and in the documents."],
      ["Business rules", `- **Money.** The exact amount, with its currency, never rounded halfway through the math.
- **Dates and times.** Stored with no doubt about the time zone, and shown in the zone of whoever is using it.
- **Personal data.** Only what is needed, seen only by those who need it.
- **What cannot be undone.** It asks for confirmation first.`],
    ],
  },
  code: {
    title: "Code",
    about: "Patterns, names and links between parts that do not show in a single file.",
    sections: [
      ["Patterns", `- **Errors show.** No failure is swallowed: it is handled, or it reaches someone who can act.
- **What comes from outside is checked on arrival.** From there on, the code trusts the data.
- **A comment says why.** What the code does, it shows by itself.`],
      ["Names", "- **The name says what the thing is.** In full, and in the language the project's code already uses."],
      ["Links between parts", "- **Each rule in one place.** Whoever needs it calls it instead of copying it."],
    ],
  },
  pitfalls: {
    title: "Pitfalls",
    about: "What already failed, the cause and what solved it.",
    text: `- **Two actions at once.** Checking and then saving lets duplicates through. The guarantee lives where the data is stored.
- **The same action twice.** A double click or a request sent again must not repeat the effect.
- **An outside service is down.** Every call has a time limit and a way out when it fails.
- **Lists that grow.** What works with ten items must work with ten thousand: load in parts, without a query per item.
- **Empty, zero and long text.** These are the cases tests miss the most.`,
    sections: [],
  },
  environment: {
    title: "Environment",
    about: "Services, commands and tests that need care.",
    sections: [
      ["Services", `- **Configuration outside the code.** The repository keeps only an example, with no real values.
- **Production is not a test environment.** Development and tests never use production data or accounts.`],
      ["Commands", "- **The project's commands.** Use the ones it defines, not equivalents installed on the machine."],
      ["Tests", "- **Each test stands alone.** It creates what it needs and passes by itself, in any order."],
    ],
  },
  quality: {
    title: "Quality",
    about: "What the reviews send back and what people reject.",
    text: `- **The whole request.** Every acceptance criterion is met and has a test.
- **Permission is checked on the server.** Hiding the button is not enough.
- **Complete screens.** Loading, empty, error and small screens are done too.
- **Access for everyone.** Keyboard, contrast and labels work.
- **Useful error messages.** They say what happened and what to do, without internal details.
- **No leftovers.** No dead code, debug logging or hidden to-dos.`,
    sections: [],
  },
};

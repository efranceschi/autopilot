# Auto Pilot

Plataforma web para desenvolver aplicações com agentes, de forma orquestrada e com metodologia ágil. É a reescrita do [dev-kit](https://github.com/efranceschi/dev-kit) como aplicação multiusuário: o ciclo de vida dos projetos vive num banco de dados, e o Claude roda no servidor. As máquinas dos usuários só executam, por meio de um agente leve conectado por túnel de saída, as operações que o servidor pede (ler e gravar arquivos, rodar comandos, git), sem Claude Code instalado.

Especificação: documento "Auto Pilot: especificação do harness de desenvolvimento".

## Estado atual

**Protocolo 2 (execução remota)**: o Claude Agent SDK roda no servidor, com as ferramentas próprias de arquivo e shell desligadas; as ferramentas `read`, `write`, `edit`, `glob`, `grep` e `bash` são um servidor MCP em processo que repassa cada chamada à máquina do passo. Proposta: documento "Auto Pilot: agente remoto leve".

**Fase 4 (operação)**, sobre a construção e as releases (fase 3), o motor de concepção e planejamento (fase 2), a plataforma (fase 1) e o spike (fase 0).

| Pacote | O que faz |
| --- | --- |
| `packages/protocol` | Mensagens entre servidor e agente e as operações que a máquina executa, validadas com zod nos dois lados |
| `apps/server` | API, Postgres com Row-Level Security, página web mínima, relay WebSocket das máquinas e o executor de passos (Claude Agent SDK com ferramentas remotas) |
| `apps/agent` | `autopilot-agent`, em Go (binário único, sem dependências na máquina): instalação com entrevista, pareamento, túnel só de saída e execução das operações pedidas, dentro da política da máquina. Não depende do Claude |

O que já funciona:

- **Login**: o administrador escolhe ao iniciar o servidor como as pessoas entram, com `AUTOPILOT_AUTH`:
  - `oidc` (padrão quando há provedor configurado): login OpenID Connect (fluxo de código com PKCE, `state` e `nonce`, preso ao navegador que começou). A conta é encontrada pelo par emissor + `sub`; o e-mail precisa vir confirmado pelo provedor (`email_verified`), e uma conta que já existe com o mesmo e-mail passa a entrar pelo OIDC (uma senha que ela tinha deixa de valer). Quem pode ganhar conta sem convite: por padrão só a primeira pessoa (`AUTOPILOT_SIGNUP=first-user|open|closed`), e só de domínios permitidos quando `AUTOPILOT_OIDC_ALLOWED_DOMAINS` está definido. Convites valem só para o e-mail convidado. **Convidados**: um administrador convida uma pessoa de fora (Pessoas → +) e envia o link gerado; ela cria a própria senha (scrypt) e entra com e-mail e senha, sem passar pelo OIDC, e nunca é ligada a uma identidade OIDC. A tela de login comum mostra só o SSO: o formulário de senha aparece no endereço `/?convidado` e, depois do primeiro acesso, sozinho no navegador do convidado.
  - `password` (padrão sem provedor OIDC): todos entram com e-mail e senha. Num servidor vazio, a tela de login pede a conta de administrador. Depois, as contas vêm de Pessoas → + (link onde a pessoa cria a senha) ou de um convite para um projeto (o link abre um formulário com o e-mail convidado, nome e senha). Ninguém se cadastra sozinho.
  - `none`: sem login, para uso em localhost. Toda requisição é o primeiro administrador ativo (criado como *Você*, `local@localhost`, num servidor vazio). O servidor só sobe com `HOST` em localhost e recusa requisições que não venham desta máquina ou que usem outro nome de host (proteção contra DNS rebinding). Não ponha um proxy na frente: ele faria qualquer um virar administrador.

  Senha esquecida: o administrador gera um link de nova senha na página da pessoa. Cinco senhas erradas em 15 minutos bloqueiam o e-mail por um tempo. Sessão em cookie httpOnly e recusa de requisições de outra origem.
- **Administração**: a primeira conta vira **administradora do servidor**; administradores criam projetos, pareiam máquinas, promovem ou desativam pessoas e leem a auditoria, e podem tudo em qualquer projeto. O servidor nunca fica sem um administrador ativo.
- **Cada pessoa usa a própria subscrição Claude**: não há organizações. Cada pessoa salva o token da sua assinatura em **Subscrição Claude** (menu da conta), e cada passo roda com o token de quem o causou: quem iniciou, respondeu, aprovou, pediu algo ao Claude ou clicou em Continuar. Os passos que o motor cria em seguida herdam esse pagador, e uma tarefa pedida por alguém (pedido ao Claude, ajuste, issue, tentar de novo) roda com o token dessa pessoa. Assim, várias pessoas mexendo ao mesmo tempo no mesmo projeto não gastam a subscrição umas das outras. Quem criou o projeto é o **dono**: pode tudo nele e decide quem tem acesso.
- **Segregação**: toda tabela de projeto tem `project_id` e política RLS sobre `app.project_id`. O servidor conecta como `autopilot_app`, que não enxerga outro projeto nem sem filtro; buscas entre projetos (a lista de projetos de uma pessoa, convites, os passos de uma máquina) passam por funções `SECURITY DEFINER` estreitas.
- **Projetos e acesso**: o dono do projeto dá acesso a uma pessoa e diz se ela **pode executar ações** no projeto (papel *Gestor*, todas as ações) ou só acompanha (*Leitor*). Os papéis da especificação (Product Owner, Aprovador, Desenvolvedor) continuam valendo para quem já os tinha. Quem não pode ver um projeto recebe 404, não 403. Por e-mail: quem já tem conta recebe o acesso na hora; quem não tem recebe um convite de uso único, válido por 7 dias e preso ao e-mail.
- **Máquinas**: recurso do servidor, pareadas por um administrador com código de uso único, atribuídas a projetos, revogáveis (a conexão cai na hora e não volta). O agente prova a identidade assinando um desafio Ed25519, e o servidor assina cada operação com a própria chave Ed25519, que a máquina fixa no pareamento: chamada sem essa assinatura, repetida ou com horário fora de 5 minutos é recusada.
- **Política da máquina** (só ela muda, o servidor não): caminhos só dentro das pastas liberadas (`allow`), com symlinks resolvidos; arquivos de segredo (`.env`, `*.pem`, chaves SSH, `.npmrc`…) nunca são lidos nem buscados; comandos arriscados (`git push`, `sudo`, `ssh`, `curl | sh`, `curl` ou `wget` a um endereço fora da máquina, mesmo só de leitura…) só rodam com aprovação de uma pessoa, ou nunca (`policy --risky deny`); variáveis de ambiente com cara de segredo não passam para os comandos; `policy --sandbox bwrap` roda os comandos no bubblewrap, gravando só nas pastas liberadas e em `/tmp`; cada operação vai para `~/.autopilot-agent/audit.jsonl`.
- **Isolamento por projeto** (Configurações › Permissões, desligado por padrão): o que os passos rodam, inclusive em segundo plano, enxerga só a pasta do projeto, os programas do sistema e as ferramentas do `PATH` (só leitura) e as pastas liberadas ali. A pasta pessoal (`~`) e o `/tmp` viram pastas do projeto, guardadas em `~/.autopilot-agent/isolated`; Docker, ssh-agent e chaves não aparecem; a configuração e os hooks do git ficam só para leitura. As ferramentas de arquivo da IA seguem o mesmo limite. Um comando que falha por isso diz qual pasta faltou. No Linux usa o bubblewrap, no macOS o `sandbox-exec` (que a Apple marca como obsoleto, mas mantém); o agente testa se consegue antes de oferecer, e um passo nunca roda sem a proteção fingindo que a tem. Ficam de fora a rede, o git e o `gh` do próprio Auto Pilot (que rodam sem hooks), o deploy, o Terminal e o app iniciado por uma pessoa. É uma cerca contra enganos e programas curiosos, não uma máquina virtual.
- **Comandos do projeto**: o Auto Pilot não conhece linguagem nem framework. Antes da primeira tarefa, a IA lê o projeto (instruções, README, manifestos, CI) e responde como instalar, compilar, conferir e testar cada tipo de teste. A resposta fica em `projects.project_map` e só é refeita quando os arquivos de onde ela saiu mudam ou quando uma tarefa descobre que o comando é outro. O que a pessoa define nas configurações sempre vale mais. Código em `apps/server/src/runner/project-map.ts`.
- **Ferramentas próprias** (Configurações do projeto › Geral › "Utilizar otimizações de ferramentas de IA do Autopilot"; ligadas por padrão, precisam do agente atualizado): `inspect`, `git`, `edit`, `run_tests`, `run_check`, `start_service`, `process`, `http_request` e `run_script` cobrem o que a IA fazia pelo Bash, que vira exceção. Quando outra ferramenta já faz o que o comando pede, o Bash roda e a resposta traz a chamada certa; se a IA repete uma busca ou leitura dessas na mesma execução, o comando é recusado com a chamada a fazer. Comandos que rodam testes são sempre recusados e vão para o `run_tests`. Um script que altera arquivos do projeto roda, e a resposta aponta o `edit`. As instruções ficam em `apps/server/src/runner/tool-texts.ts`; a aba Tempo mostra quanto das chamadas fica fora do Bash.
- **Convenções**, a Torre de Comando do projeto (menu Convenções do projeto; ligadas por padrão): sete documentos em Markdown, já com boas práticas gerais e editáveis, um por assunto (regras, decisões, negócio, código, armadilhas, ambiente e qualidade), guardados no banco. Cada passo recebe as regras em vigor e a lista de assuntos, com o título do que o projeto anotou em cada um, e abre um assunto quando precisa (`read_conventions`). As tarefas e o Cap. Tom anotam fatos com a origem (`note_convention`); uma regra só vale depois que alguém que gerencia o projeto a aceita, e a espera não para o projeto. Num projeto que já existe, *Importar do projeto* acrescenta o que a IA encontra no código, nos documentos e no histórico, sem alterar o que já está escrito.
- **Índice de código** (`explore`): o agente mantém, por pasta e por worktree, onde cada nome é definido e usado, e o Claude recebe a definição, os usos e os testes numa só chamada. Análise completa só de Python (outras linguagens: busca aproximada por texto); o índice é conferido com os arquivos antes de cada resposta, inclusive após troca de branch. Liga e desliga em Configurações do projeto. Ao atualizar as dependências do agente, use `scripts/agent-vendor.sh`.
- **Passos**: gravados no banco com eventos, perguntas e resultado. Perguntas exigem `answer_questions`; pedidos de permissão de ferramenta exigem `authorize_sensitive`. Cada pergunta traz contexto, um exemplo e o efeito de cada opção, com um desenho rápido de cada uma quando ajuda (`runner/asking.ts`; a página o mostra lacrado, sem scripts nem acesso à rede). A resposta pode ser um texto longo com imagens, PDFs e arquivos de texto (`ask-files.ts`): eles vão para `.autopilot/anexos` na pasta do projeto, fora do git, e a pessoa confirma o que a IA entendeu antes de enviar (`understanding.ts`).
- **Auditoria**: pareamentos, convites, papéis, passos, respostas, revogações, revisões e decisões.
- **Ciclo de vida (concepção e planejamento)**: o motor no servidor (`apps/server/src/lifecycle`) segue as etapas do dev-kit 3.x: entrevista → mockup e *Validar mockup* (só em produto novo com interface) → PRD → revisão do PRD → *Confirmar PRD* → arquitetura → UX → UI (só com interface) → revisão de design → plano → revisão do plano → *Confirmar plano*. Decide o próximo passo só a partir do banco, com o projeto travado em transação, então reinícios não perdem nada.
  - **Revisões** com a pontuação do dev-kit: penalidades 40/20/8/2 (baixas somam no máximo 10), teto 40 com crítico e 69 com alto, mínimos por dimensão (segurança 90, spec 85, testes 80, a11y 80, demais 70) e corte por preset (protótipo 70, padrão 80, premium 88 nos documentos). Até 3 rodadas de revisão e correção; esgotadas, a decisão vai para uma pessoa.
  - **Checkpoints**: Product Owner ou administrador aprova ou pede mudanças (com nota, que volta ao autor e passa por nova revisão).
  - **Presença**: `supervisionado` (para nas confirmações e nas perguntas) ou `autônomo` (escolhe a opção recomendada e registra a decisão como política).
  - **Requisitos mínimos** (`requirements.ts`): nada é construído enquanto faltar algo que mude o produto. Um analista, separado de quem escreve e de quem constrói, confere sete pontos: quem usa, o que acontece, regras, exceções, quem pode, o que fica de fora e como saber que está pronto (protótipo: três). Um ponto só conta com as palavras da pessoa (o servidor confere a citação), uma resposta dela ou "não se aplica", e nunca quando o analista vê outra resposta possível que ela não descartou; o resto vira pergunta, em todos os níveis de autonomia. Vale para projeto novo, Novo pedido, API e `/instructions`; o pedido espera fora das releases até a resposta. Hotfix passa direto e é confirmado depois de publicado. Pedidos anteriores à migração seguem como estavam. No chat do Cap. Tom a regra é só instrução ao modelo.
  - **O que a IA decidiu** (`assumptions.ts`): depois que o documento de requisitos é escrito, quem não o escreveu procura nele as regras que ninguém pediu (o servidor confere que o trecho citado existe). As que pesam (quem pode, dinheiro, perda de dados, algo que a pessoa deixa de conseguir fazer) viram pergunta, no máximo cinco por documento e em todos os níveis de autonomia, e o documento segue as respostas. O resto fica na lista "O que a IA decidiu", que a pessoa corrige na confirmação ou, depois dela, como mudança de escopo. Numa revisão, só o que mudou é conferido.
  - **Dúvida de produto durante a tarefa**: nos níveis de autonomia Passo a passo e Técnica, a tarefa para e pergunta o que os documentos não respondem (nunca detalhe técnico), e as outras que não dependem dela seguem. Em Entregas, Máxima e nos protótipos vale a resposta recomendada, guardada como decisão, que a pessoa pode corrigir na aba Assertividade; as próximas tarefas seguem a correção.
  - **Assertividade** (`routes/project-accuracy.ts`): acerto de primeira, entendimento do pedido, aceite da release, retrabalho, defeito que escapou e perguntas a você (quantas respondeu, quantas com a resposta sugerida e a espera mediana; as de requisitos e de Novo pedido contam a partir desta versão), sempre com a contagem, ao lado do custo e das trocas de estratégia ou versão. Todo bug novo recebe uma sugestão de release de origem, que uma pessoa confirma.
  - **Documentos versionados** no banco e exportados para `docs/` no workspace da máquina; o plano vira releases, marcos e tarefas (`T-001`…) com dependências.
  - Um passo que falha bloqueia o projeto até alguém clicar em *Continuar*.

- **Só manutenção** (pasta com código): o Claude estuda o código sem perguntar e o projeto fica pronto para issues e hotfixes, sem PRD, design nem plano. Um hotfix pode entrar antes mesmo do estudo terminar; mudança de escopo vira manutenção comum.

- **Construção** (`apps/server/src/lifecycle/construction.ts`): os marcos de uma release são construídos um após o outro; dentro do marco, as tarefas rodam em ordem de dependência, até N ao mesmo tempo (`parallel`, 1 a 6, padrão 2).
  - **Na máquina**, cada tarefa roda num `git worktree` próprio (`task/T-001`) e é integrada à branch `release/R<n>` sem checkout (`git merge-tree`); conflito bloqueia a tarefa, e *Continuar* tenta de novo a partir da branch atualizada. O Claude escreve código e testes; o git é decidido pelo servidor e roda como comandos comuns na máquina, então nenhum passo faz push nem reescreve histórico. Comandos arriscados (`git push`, `sudo`, `curl | sh`, `ssh`…) sempre pedem permissão a uma pessoa, e a máquina confere de novo.
  - **Respeita o repositório da pessoa**: a branch base é a padrão do repositório (a do `origin`, senão a que está em uso: `main`, `master`, `develop`...), aprendida na primeira tarefa e editável nas configurações. Do checkout da pessoa, o Auto Pilot só faz commit dos próprios documentos (`docs/prd.md` e afins), e só quando ele está na branch base; alterações não commitadas ficam como estão, e `.autopilot/` vai para `.git/info/exclude`. A publicação recusa um checkout sujo na branch base e, se a pessoa estiver em outra branch, faz o merge sem checkout.
  - **Mudanças revisáveis**: cada tarefa guarda o próprio diff (desde onde começou); a release mostra o diff contra a base, lido do agente na hora. No diff, clicar no número de uma linha cita `arquivo:linha` num pedido de ajuste, que vira uma tarefa de correção na release em construção (Desenvolvedor ou Product Owner).
  - **Gate de QA** por marco: piso obrigatório (build, testes, nenhum segredo no diff), critério de saída do marco e revisão pontuada por uma equipe de auditores que rodam lado a lado, cada um numa sessão do Claude com seu foco e seu modelo (testes, rastreabilidade, código, segurança, desempenho, volumes grandes, dados, dependências, operação e documentação; com interface, também acessibilidade, textos, usabilidade e visual, este com fotos das telas). O Auto Pilot roda ele mesmo o build e a suíte antes, e o piso e o critério de saída são julgados primeiro: se falham, a rodada termina ali e vira correção, e os outros auditores só entram quando isso passa (as duas primeiras rodadas assim não contam no limite). No gate ninguém espera por permissão: um comando que sairia do projeto é recusado com o motivo, e o auditor segue por outro caminho. A suíte que já passou exatamente no mesmo código não roda de novo. Uma decisão de produto em aberto vira pergunta (ou a opção recomendada, no modo autônomo), e o que reprova dois marcos seguidos entra como regra nas próximas tarefas. Um auditor sem o que julgar (sem banco, sem app para abrir) fica fora da nota. Corte de gate do preset (85 no padrão). Reprovado, vira tarefas de correção no mesmo marco; até 3 rodadas, depois uma pessoa decide, com a ajuda da IA: um passo de investigação, que não muda nada, descobre por que o marco não passa e propõe até três saídas; a escolhida (ou a orientação da própria pessoa) vai para a correção e para os próximos gates, e dá para só testar de novo depois de corrigir à mão (no modo autônomo, aceita sozinho só sem achado crítico/alto, com piso cumprido e segurança no mínimo). O gate aprende os comandos de build e teste do projeto. Para gastar menos: documentos grandes (mais de 20 mil caracteres) não vão inteiros no pedido das tarefas e dos auditores, e sim como índice, com os itens citados (US, AC, ADR) e os arquivos em `.autopilot/docs/`; fora de Máxima qualidade, desempenho, volumes grandes, acessibilidade, usabilidade e visual são julgados no gate da release, quando ela tem mais de um marco; o auditor de dependências só entra quando um manifesto ou arquivo de travas mudou; se o build ou os testes falham na execução do próprio Auto Pilot, a correção nasce direto, sem auditor; e os achados viram poucas tarefas (documentação e textos em uma, os médios em uma, os graves agrupados por auditor e arquivo, até 5 por tarefa).
  - **Release**: com todos os marcos fechados, o Claude escreve a revisão da release (entregas contra o PRD, riscos, como testar e reverter) e propõe a versão. **Só Aprovador (ou administrador) aprova**, mesmo no modo autônomo. Rejeitar cria um marco de correções na mesma release; aprovar faz o merge na branch base e cria a tag `v<versão>` com a revisão na mensagem. Quem aprova vê a **entrega** (`runner/captures.ts`, `public/js/delivery.js`): o que mudou em uma frase, as telas antes e depois, o que a IA decidiu sozinha e o que ninguém conseguiu conferir. As telas são fotografadas pela própria IA, com o app rodando numa cópia da base e em outra da release, só em projetos com interface e fora do modo Protótipo; ficam no banco (`captures`). **Testar agora** inicia o app a partir da branch da release, sem mexer na pasta do projeto. O pedido de mudança aceita imagens e arquivos. As telas que o auditor visual confere em cada marco ficam na aba Qualidade.

- **Controle por tarefa** (Desenvolvedor ou Product Owner, no detalhe da tarefa): tentar de novo com uma nota (que vai para o Claude), marcar como feita à mão, pular (conta como resolvida para quem depende dela), editar título e descrição, ou fazer primeiro. Um projeto parado só por tarefas volta a andar sozinho depois da ação. O Product Owner também edita os documentos (PRD, arquitetura, UX, UI) à mão: vira uma nova versão.
- **Plantão** (Configurações > Construção): desenvolvedores também autorizam comandos arriscados e clicam em *Continuar*. A interface mostra a cada pessoa só o que ela pode fazer (`myActions` em `GET /api/projects/:id`), e o painel e o sino contam só o que é dela.
- **Operação**: issues com as classes de serviço do dev-kit. Quem tem papel no projeto (menos Leitor) abre; o servidor propõe a classe, e só o Product Owner muda ou rejeita.
  - *expedite* (bug crítico ou alto): vira uma release de hotfix (patch) que passa na frente de tudo, com gate e aprovação.
  - *current*: entra no marco em construção.
  - *standard* e *intangible*: esperam uma release de manutenção, aberta pelo Product Owner ou, no modo autônomo, sozinha.
  - *change*: reabre a concepção (o PRD é revisado com o pedido, e as especificações, as revisões, o plano e as confirmações rodam de novo). O novo plano mantém o que já foi construído e acrescenta releases só com o trabalho novo.
  - Issues fecham quando a release delas é publicada.
- **Sincronização com o remoto** (Visão geral): uma linha mostra a branch base contra o `origin` (em dia, commits novos no remoto, releases não enviadas, os dois lados mudaram, alterações não salvas) e oferece a ação que cabe: *Atualizar* (só fast-forward), *Juntar* (merge sem reescrever histórico; conflito escolhido trecho a trecho), *Enviar* (push da base e das tags `v*`, nunca forçado; o clique é a autorização) e *Resolver alterações*. O remoto é lido no máximo a cada 5 minutos (ou na hora pelo ícone), só a branch base e sem tags, sem prompt de senha (`GIT_TERMINAL_PROMPT=0`, comandos numa sessão sem terminal) e fora da trava do repositório. Antes de uma release começar, a base acompanha o remoto sozinha quando isso é um fast-forward. O agente deixa passar `SSH_AUTH_SOCK` (e o monta no sandbox), para o git usar as chaves do ssh-agent da máquina.
- **GitHub** (opcional, por projeto, em Configurações > Repositório): tudo passa pela máquina do agente, com as credenciais do git e o GitHub CLI (`gh auth login`) de lá; o servidor nunca guarda token do GitHub. Ligar a opção é a autorização para o Auto Pilot enviar as próprias branches `release/*` e tags ao `origin`.
  - Depois da revisão, a release vai para o GitHub como **pull request** (a revisão é o texto do PR); o card de aprovação mostra o PR, o CI e a revisão do time.
  - Aprovar publica **pelo PR**: o CI precisa ter passado (falha ou CI rodando param a publicação com o motivo), o GitHub faz o merge (proteção de branch e revisões obrigatórias valem), a tag vai no commit do merge e é enviada, e a branch base local acompanha por fast-forward quando isso não mexe no trabalho da pessoa. Um PR já mergeado à mão também vale.
- **Deploy** (opcional, por projeto): depois da aprovação e da tag, a máquina roda o comando de deploy num checkout da tag, verifica a saúde e, se falhar, reverte para a tag anterior. Uma falha vira uma issue *expedite*. **O comando fica só na máquina** (`autopilot-agent deploy <projeto> --command "..." --health <url> --rollback "..."`): o servidor pede o deploy, mas nunca diz o que roda.
- **Custos**: custo e tempo por etapa, a partir do que as máquinas relatam. Um **orçamento** por projeto (Configurações > Construção) avisa a partir de 80% e, ao ser atingido, nenhum passo novo começa: o projeto para até alguém aumentar o limite e clicar em *Continuar*. A presença (supervisionado ou autônomo) também muda ali, a qualquer momento.

- **Reinício do servidor**: passos em andamento quando o servidor para não continuam; ao subir, ele os marca como falhos e o projeto espera *Continuar*. Uma máquina que cai no meio de uma operação tem 60 s para voltar.

Ainda não: long-polling para proxies que barram WebSocket, proxy HTTP no agente, MFA (fica a cargo do provedor OIDC), envio de e-mail, flags de release, painel de métricas (velocidade, previsão).

## Interface web

A interface (`apps/server/public`) segue o design system do projeto: tokens em `css/tokens.css` (grid de 8 pt, cores 60-30-10 com contraste WCAG AA medido, escala tipográfica, raios e elevação, tema claro e escuro), componentes em `css/ui.css`, ícones de traço único em `icons.svg` e a aplicação em `js/app.js`, sem dependências nem build. A tela de projeto põe primeiro o que precisa de você (checkpoint, perguntas e permissões) e organiza o resto em abas: Visão geral, Backlog, Qualidade, Issues e Configurações. O guia de estilo vivo, com todos os componentes e estados, fica em `/styleguide.html`.

As telas são visuais por padrão: a execução de um passo aparece como uma linha do tempo com frases curtas ("Rodou os testes", "Alterou 3 arquivos") e contadores, e o resultado aparece como campos com nome. O botão deslizante **Detalhado** troca para o modo completo, com o console, o JSON e a tabela de tráfego; a escolha fica guardada no navegador. Documentos, resumos e achados em Markdown aparecem formatados; o HTML do texto nunca é interpretado e só links http(s) e mailto viram links. Não há uma lista com todos os passos: cada item executado (etapa, tarefa, release, revisão, gate) abre a execução dele num diálogo, ao vivo enquanto roda, e o ícone de atividade na barra superior lista o que está em execução em todos os projetos (`GET /api/projects/:id/steps?stage=|task=|release=|milestone=` filtra os passos de um item; `stage=avulso` traz os enviados à mão). A tela de projetos mostra lista, cards pequenos ou cards médios.

O menu lateral (Projetos, Organizações para quem administra alguma, Máquinas e, para administradores, Administração) pode ser recolhido para só ícones; a escolha fica guardada. **Administração** (menu do avatar) reúne Pessoas e Atualizações (`#/settings/<seção>`; os endereços antigos continuam valendo). Na construção, a Visão geral do projeto abre com o **quadro**: o momento do projeto numa frase, os marcos da release, o progresso e as tarefas em A fazer, Fazendo, Em revisão e Pronto (do marco atual ou da release inteira); um clique abre os detalhes da tarefa. Na execução de um passo, subagentes e comandos em segundo plano aparecem em "Em paralelo", cada um com seu estado, e as ações de cada subagente ficam agrupadas sob ele. A página inicial é o **Painel** (`GET /api/dashboard`): o que precisa de você, passos em andamento e na fila, falhas dos últimos 7 dias, máquinas e custo, e uma linha por projeto com fase e pontos de atenção; ele se atualiza sozinho. O avatar na barra superior abre o menu da conta: atalho para Administração, tema (automático, claro ou escuro) e Sair.

O **sino** na barra superior é a central de notificações (`GET /api/notifications`). Em **Precisa de atenção** ficam, até serem resolvidos, decisões, perguntas e autorizações que cabem a você, projetos bloqueados, falta do seu token do Claude (quando você move algum projeto) e, para administradores, passos na fila sem nenhuma máquina online. Em **Novidades** ficam os últimos 7 dias: passos que falharam, mudanças de fase, marcos fechados, releases aprovadas, rejeitadas ou publicadas, tarefas bloqueadas, issues novas, decisões automáticas e, para administradores, versão nova do Auto Pilot no git e atualização que falhou. Eventos que você mesmo causou não aparecem. O número no sino conta o que você ainda não leu (fica em destaque quando há algo importante); abrir uma notificação marca como lida e *Marcar todas como lidas* limpa o contador. Nada é guardado por notificação: o servidor as monta a partir do banco e só registra o que cada pessoa já leu (`notification_reads`).

## Como rodar

Requisitos: Node 22+, pnpm 10 e Postgres 16 no servidor. O Claude usa a assinatura de cada pessoa: cada uma cola um token de `claude setup-token` em **Subscrição Claude** (veja abaixo). O servidor não precisa do Go: os binários do agente vêm de `AUTOPILOT_AGENT_DIST` (gerados com `pnpm build:agent`), ou são gerados com o Go 1.27+ se ele estiver instalado (dependências no `vendor/`, sem rede), ou são baixados da release `agent-<hash>` que o GitHub Actions publica a cada mudança do agente no main, conferidos pelo `SHA256SUMS` (`AUTOPILOT_AGENT_RELEASES_URL` muda a origem; `off` desliga). O servidor prepara o binário de Linux amd64 ao subir e registra no log se não conseguir. Na máquina: só git 2.38+; ripgrep e bubblewrap são opcionais.

```bash
pnpm install
psql -U postgres -f scripts/db-setup.sql      # cria os papéis e o banco; troque as senhas
pnpm test                                     # os testes de banco usam AUTOPILOT_TEST_PG_URL (superusuário)

export DATABASE_URL=postgres://autopilot_app:app@127.0.0.1/autopilot
export DATABASE_OWNER_URL=postgres://autopilot_owner:owner@127.0.0.1/autopilot   # aplica as migrações ao subir
# validade do cache de prompt do Claude: 5m (padrão) ou 1h, que só compensa com pausas longas frequentes
# export AUTOPILOT_PROMPT_CACHE_TTL=1h
# como as pessoas entram: AUTOPILOT_AUTH=oidc|password|none (sem OIDC configurado, o padrão é password;
# none só em localhost: export AUTOPILOT_AUTH=none e pronto, sem tela de login)
# provedor OIDC (Google, Entra ID, Keycloak, Authentik...): registre o redirect
# <AUTOPILOT_PUBLIC_URL>/api/auth/oidc/callback
export AUTOPILOT_OIDC_ISSUER=https://accounts.google.com
export AUTOPILOT_OIDC_CLIENT_ID=...
export AUTOPILOT_OIDC_CLIENT_SECRET=...
export AUTOPILOT_OIDC_LABEL=Google                     # texto do botão (opcional)
# opcionais: AUTOPILOT_OIDC_SCOPES (padrão "openid email profile"),
# AUTOPILOT_OIDC_ALLOWED_DOMAINS=empresa.com,outra.com,
# AUTOPILOT_OIDC_TRUST_EMAIL=true só para provedores que não enviam email_verified mas são donos dos e-mails
# o token da assinatura (claude setup-token) se configura na interface (Organizações);
# CLAUDE_CODE_OAUTH_TOKEN no ambiente ainda vale quando a página não tem nenhum
# AUTOPILOT_SECRET_KEY_FILE (padrão data/secret.key): criada no primeiro start; cifra o token guardado no banco, guarde-a junto do backup
# AUTOPILOT_SIGNING_KEY_FILE (padrão data/signing-key.pem): criada no primeiro start; guarde-a, as máquinas só confiam nela
pnpm dev:server
# abra http://127.0.0.1:8787, entre pelo SSO ou crie a conta de administrador (a primeira pessoa vira administradora), crie um projeto e gere um código de pareamento

# na máquina onde o código vai ficar (não precisa de Claude Code): o comando
# aparece pronto na tela Máquinas, depois de gerar o código
curl -fsSL http://<servidor>:8787/agent/install.sh | sh -s -- <CÓDIGO>
```

O servidor entrega o agente, um binário Go para Linux, macOS e Windows (amd64 e arm64), em `/agent/download/<so>/<arq>` com o sha256 ao lado, e o script de instalação em `/agent/install.sh` (no Windows, `/agent/install.ps1`, experimental). O script confere o sha256 e roda `autopilot-agent setup`, que entrevista quem instala:

- **Como rodar**: como serviço, sempre ligado (systemd no Linux, launchd no macOS, tarefa agendada no Windows), ou só quando a pessoa rodar `autopilot-agent run`.
- **Qual usuário roda o agente** (serviço no Linux): os comandos dos projetos rodam com as permissões e credenciais dele (git, chaves SSH, ferramentas). O serviço é o modelo `autopilot-agent@.service` com `User=%i`, e cada usuário ganha a própria instância `autopilot-agent@<usuário>`, então vários usuários podem rodar agentes na mesma máquina. Configurar outro usuário pede `sudo`.
- **Pasta dos projetos** (padrão `~/autopilot-workspaces`): o agente só mexe dentro dela.

Sem terminal (ou com `--yes`), valem as opções `--mode service|manual`, `--user <usuário>` e `--dir <pasta>`; o padrão é a execução manual. Para atualizar depois, um administrador usa a página **Agentes**: um agente em versão antiga mostra *Versão antiga* e um botão para atualizar, e *Atualizar todos* pede o mesmo a todos de uma vez (`POST /api/machines/:id/update` e `POST /api/machines/update`). O pedido fica guardado até o agente voltar na versão nova: um agente offline se atualiza quando conectar, e um ocupado espera não haver comando nem processo em segundo plano rodando lá. O servidor manda uma chamada assinada com o hash do binário; o agente baixa do servidor pareado, confere esse hash, se troca e reinicia no mesmo processo (no serviço do Linux, cujo binário em `/usr/local/bin` é do root, a versão nova fica em `~/.autopilot-agent/bin` e o binário do sistema passa a vez para ela enquanto for o mesmo que ela substituiu). A máquina pode recusar com `autopilot-agent policy --updates manual`. Na máquina, `autopilot-agent update` continua fazendo o mesmo à mão (`--check` só diz se há versão nova); agentes anteriores a este recurso precisam dele uma vez. Rodar o comando de instalação sem o código faz o mesmo. Para desenvolver o agente a partir do repositório: `pnpm agent pair|allow|run` (usa `go run`).

Atribua a máquina ao projeto, abra o projeto, escolha `write_prd`, descreva a aplicação e envie. As perguntas do Claude aparecem no cartão do passo para quem tem papel no projeto.

Para expor o servidor fora da rede local, coloque-o atrás de um proxy com TLS e defina `AUTOPILOT_PUBLIC_URL=https://...`; o cookie passa a ser `Secure` e os agentes usam `wss://`.

**Certificado que as máquinas não reconhecem** (autoassinado ou de uma CA interna): nada muda para quem instala. O servidor olha o próprio certificado conectando-se ao endereço público (ou a `AUTOPILOT_TLS_PROBE=host:porta`, se o servidor não alcança o próprio endereço). Se ele não é de uma CA pública, o comando de instalação da página Agentes já leva a chave do certificado (`curl --pinnedpubkey` e `--tls-pin`): o download só aceita esse certificado e o agente guarda a chave em `tlsPins`, sem tocar na lista de CAs da máquina. A verificação nunca é desligada: o agente aceita o que a máquina confia (inclusive `SSL_CERT_FILE`) ou uma chave fixada. Quando o certificado muda, o agente pergunta ao servidor em `GET /api/agents/tls-trust`, que responde a chave atual numa declaração assinada com a chave Ed25519 que o agente fixou no pareamento; o agente só aceita se a chave for a da própria conexão, então ninguém no meio do caminho consegue se passar pelo servidor. Agentes de antes deste recurso recebem, uma vez e sem ninguém clicar, o pedido de atualização (quem usa `--updates manual` continua decidindo). No Windows, o comando confere o certificado no Windows PowerShell 5.1; no PowerShell 7 instale a CA ou use um certificado público.

### Com Docker

O `Dockerfile` na raiz gera a imagem do servidor: só o ambiente (Node, pnpm e git). No primeiro start, o container clona o Auto Pilot do git para um volume, e a página **Atualizações** funciona como num servidor comum (veja abaixo). Em `docker/` há um exemplo com Postgres para cada modo de login; escolha um e suba a partir da raiz do repositório:

| Exemplo | Login | Para quem |
| --- | --- | --- |
| `docker/localhost` | nenhum (`AUTOPILOT_AUTH=none`) | uma pessoa, no próprio computador |
| `docker/senha` | e-mail e senha (`AUTOPILOT_AUTH=password`) | um servidor sem provedor de identidade |
| `docker/oidc` | OpenID Connect (`AUTOPILOT_AUTH=oidc`) | uma equipe com Google, Entra ID, Keycloak, Authentik... |

```bash
# sem login, só nesta máquina: abra http://127.0.0.1:8787
docker compose -f docker/localhost/compose.yaml up -d --build

# e-mail e senha: a tela de login pede a conta de administrador no primeiro acesso
cp docker/senha/.env.example docker/senha/.env     # troque as senhas e o endereço
docker compose -f docker/senha/compose.yaml up -d --build

# OIDC: registre o redirect <AUTOPILOT_PUBLIC_URL>/api/auth/oidc/callback no provedor
cp docker/oidc/.env.example docker/oidc/.env       # provedor, senhas e endereço
docker compose -f docker/oidc/compose.yaml up -d --build
```

- **Sem login** usa a rede do computador (`network_mode: host`), porque o servidor só atende pedidos vindos de `127.0.0.1` e, com a porta publicada do jeito comum, eles chegariam pela rede interna do Docker. Funciona no Linux; no Docker Desktop (macOS, Windows), ligue *Enable host networking* em Settings > Resources > Network. O Postgres fica em `127.0.0.1:55432`.
- **`AUTOPILOT_PUBLIC_URL`** precisa ser o endereço exato que as pessoas abrem no navegador e que as máquinas alcançam: o servidor recusa pedidos de outra origem. Fora da rede local, ponha um proxy com TLS na frente e use `https://`.
- O banco é criado no primeiro start do Postgres por `docker/postgres/init.sh`, com as senhas do `.env` (só letras, números, `-` e `_`, porque entram no endereço de conexão). Trocar as senhas depois exige mudar os papéis no banco à mão.
- O volume `data` guarda a chave que as máquinas fixam no pareamento e a chave que cifra os tokens do Claude: faça backup dele junto com o do banco (volume `db`). Perder o `data` obriga a parear de novo todas as máquinas e salvar de novo os tokens.
- **Atualizações**: o código fica no volume `code`, clonado de `AUTOPILOT_GIT_URL` (padrão, este repositório) no branch `AUTOPILOT_GIT_BRANCH` (padrão `main`). A página Atualizações avança esse clone, instala as dependências e sai com o código 75; o Docker sobe o container de novo (`restart: unless-stopped`) já na versão nova, e uma versão que não sobe volta sozinha para a anterior. Reconstruir a imagem não muda a versão do Auto Pilot, só o ambiente. Para recomeçar do zero do git, apague o volume `code` (os dados ficam no `db` e no `data`). O primeiro start precisa de acesso ao GitHub e ao npm.
- Os binários do agente vêm da release que o GitHub Actions publica para cada versão (a imagem não tem o Go).
- As demais variáveis (`AUTOPILOT_MAX_STEPS`, `AUTOPILOT_LOG_RETENTION_DAYS`...) entram em `environment:` no `compose.yaml`.

## Bancada: medir se uma mudança no harness melhora o resultado

`pnpm bench` roda casos conhecidos com os executores e o agente de verdade, cada execução numa pasta temporária, e confere o resultado sem IA (testes escondidos, respostas que precisam dizer certa coisa). Precisa do Go 1.27+ e do Claude Code com login no computador (ou `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` no ambiente); não usa o banco nem o servidor.

```bash
pnpm bench check                                        # os casos separam o bom do ruim? não chama a IA
pnpm bench run --times 3 --label antes                  # na main
pnpm bench run --times 3 --label depois                 # na branch com a mudança
pnpm bench compare antes depois
pnpm bench run --times 5 --variant com --variant sem:conventions=off   # com e sem as Convenções
pnpm bench run pedido-incompleto --variant com --variant sem:requirements=off,ask=off   # com e sem as perguntas à pessoa
pnpm bench run pedido-pequeno --variant isolado:isolate=on   # com os comandos isolados (precisa de bubblewrap ou macOS)
```

Num caso com `person`, a bancada faz o papel da pessoa: responde o que ela quer quando a pergunta toca no assunto, e a opção sugerida no resto.

O relatório traz, por caso, quantas execuções passaram, custo, tokens, tempo, turnos e perguntas, e só diz *melhor* ou *pior* quando o acaso é uma explicação improvável (no acerto, teste exato de Fisher até 0,1; no resto, faixas que não se cruzam). Com menos de três execuções de cada lado, ele não conclui nada. O passo a passo de cada execução fica ao lado do resultado.

**Uma falha real vira caso**: `pnpm bench steps <projeto>` lista os passos, e `pnpm bench new <nome> --step <id> --repo <pasta do projeto>` guarda o pedido do passo, as convenções e o repositório como estava antes dele (`DATABASE_OWNER_URL` aponta para o banco do servidor). Numa investigação de marco, a correção que a IA recomendar entra como segundo passo, e a suíte do projeto diz se resolveu. Um caso capturado leva código e documentos do projeto: ele e os resultados ficam em `~/.autopilot-bench` (`AUTOPILOT_BENCH_HOME`), nunca neste repositório, que é público. O formato está em `apps/server/bench/cases.ts`; os casos do repositório, em `apps/server/bench/cases`, são projetos inventados.

## Credencial do Claude

O Claude roda no servidor com a assinatura do Claude (Pro ou Max) de quem causou cada passo, por meio de um token de longa duração. As máquinas só executam as ferramentas e não precisam de login. Para configurar, cada pessoa abre **Subscrição Claude** no menu da conta e segue os passos:

1. Num computador com o Claude Code, rode `claude setup-token` e entre com a conta da assinatura no navegador.
2. Copie o token que o comando mostra (`sk-ant-oat01-...`, vale um ano) e cole na página.

O token fica cifrado no banco (AES-256-GCM) com a chave de `AUTOPILOT_SECRET_KEY_FILE`, que fica fora do banco, e cada passo o recebe como `CLAUDE_CODE_OAUTH_TOKEN`. *Testar* roda o Claude Code uma vez com ele, o que gasta alguns tokens da assinatura. O uso dos passos conta nos limites do plano. Sem token, os passos com Claude falham na hora, dizendo quem precisa salvar o seu, e um token vencido ou revogado faz o mesmo; depois de salvar, Continuar roda de novo com o token de quem clicou. O anel de uso do plano e o *Retomar sozinho* mostram e valem só para a subscrição de quem está vendo. Os resumos em palavras simples usam o token de quem os lê. Uma credencial no ambiente do servidor (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`) nunca é usada. Na migração, o token de cada organização passou para o primeiro administrador dela (o da *Edubas*, para quem a criou), e quem administrava uma organização continua nos projetos dela como quem pode executar ações.

## Atualizar o servidor

Um administrador atualiza o Auto Pilot pela própria interface, na página **Atualizações**: *Procurar atualizações* busca no git (`git fetch`) o branch que o servidor segue e lista os commits novos; *Atualizar agora* avança o checkout, instala as dependências quando `package.json` ou `pnpm-lock.yaml` mudaram e reinicia o servidor. As migrações do banco rodam quando ele sobe (com `DATABASE_OWNER_URL`), e a página recarrega sozinha na versão nova.

- Só avança (fast-forward) um checkout limpo: com arquivos alterados à mão ou commits locais que não estão no remoto, a página explica e não mexe em nada.
- Se a instalação falhar, ou se a versão nova não carregar ou não subir, o servidor volta sozinho para o commit anterior e a página mostra o erro.
- Passos em andamento são interrompidos pelo reinício (a página avisa antes) e os projetos esperam *Continuar*.
- Cada atualização vai para a auditoria (`server.update_started`).

O servidor precisa rodar a partir de um clone git do repositório, com acesso de leitura ao remoto (repositório público ou credencial do git configurada para o usuário do serviço). Variáveis:

| Variável | Padrão | O que faz |
| --- | --- | --- |
| `AUTOPILOT_UPDATE_REMOTE` | `origin` | remoto de onde vem a versão nova |
| `AUTOPILOT_UPDATE_BRANCH` | o branch do checkout | branch que o servidor segue |
| `AUTOPILOT_UPDATE_INSTALL` | `pnpm install --frozen-lockfile` | comando que instala as dependências (vazio não instala) |
| `AUTOPILOT_RESTART` | `auto` | `exit`: sai com código 75 e deixa o supervisor (systemd com `Restart=on-failure`, Docker com política de restart, pm2) subir de novo; `spawn`: o próprio servidor inicia o substituto. `auto` escolhe `exit` sob systemd, Docker, Kubernetes ou pm2 |
| `AUTOPILOT_UPDATE_CHECK_HOURS` | `24` | de quanto em quanto tempo o servidor procura versão nova no remoto para avisar os administradores (ícone na barra superior e sino) (`0` só procura quando alguém pede) |
| `AUTOPILOT_UPDATES` | ligado | `off` desliga a atualização pela interface (a página só mostra a versão) |
| `AUTOPILOT_DATA_DIR` | `data` | onde ficam a atualização pendente e o resultado da última |

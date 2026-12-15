# Auto Pilot

Plataforma web para desenvolver aplicações com agentes, de forma orquestrada e com metodologia ágil. É a reescrita do [dev-kit](https://github.com/efranceschi/dev-kit) como aplicação multiusuário: o ciclo de vida dos projetos vive num banco de dados, e as máquinas que rodam o Claude Code apenas executam os passos que o servidor envia, por meio de um agente conectado por túnel reverso.

Especificação: documento "Auto Pilot: especificação do harness de desenvolvimento".

## Estado atual

**Fase 1 (plataforma)**, sobre o spike da fase 0.

| Pacote | O que faz |
| --- | --- |
| `packages/protocol` | Mensagens entre servidor e agente, validadas com zod nos dois lados |
| `apps/server` | API, relay WebSocket das máquinas, Postgres com Row-Level Security e uma página web mínima |
| `apps/agent` | `autopilot-agent`: pareamento, túnel só de saída e execução de passos com o Claude Agent SDK |

O que já funciona:

- **Login**: cadastro com e-mail e senha (scrypt, 12+ caracteres), sessão em cookie httpOnly, limite de 10 tentativas por 15 minutos, recusa de requisições de outra origem. Por padrão só a primeira conta se cadastra sem convite (`AUTOPILOT_SIGNUP=first-user|open|closed`).
- **Organizações**: papéis `owner`, `admin` e `member`; convites por link de uso único válidos por 7 dias e presos ao e-mail convidado; a organização sempre mantém um dono.
- **Segregação**: toda tabela da organização tem `org_id` e política RLS sobre `app.org_id`. O servidor conecta como `autopilot_app`, que não enxerga outras organizações nem sem filtro; buscas entre organizações (login, pareamento, identidade da máquina) passam por funções `SECURITY DEFINER` estreitas.
- **Projetos e papéis**: Product Owner, Aprovador, Desenvolvedor e Leitor, conforme a matriz da especificação. Quem não pode ver um projeto recebe 404, não 403.
- **Máquinas**: pareadas por organização com código de uso único, atribuídas a projetos, revogáveis (a conexão cai na hora e não volta). O agente prova a identidade assinando um desafio Ed25519.
- **Passos**: gravados no banco com eventos, perguntas e resultado. Perguntas exigem `answer_questions`; pedidos de permissão de ferramenta exigem `authorize_sensitive`.
- **Auditoria**: pareamentos, convites, papéis, passos, respostas e revogações.

Ainda não: MFA, SSO, envio de e-mail, motor de ciclo de vida (fases 2 e 3).

## Como rodar

Requisitos: Node 22+, pnpm 10, Postgres 16, e Claude Code autenticado na máquina do agente.

```bash
pnpm install
psql -U postgres -f scripts/db-setup.sql      # cria os papéis e o banco; troque as senhas
pnpm test                                     # os testes de banco usam AUTOPILOT_TEST_PG_URL (superusuário)

export DATABASE_URL=postgres://autopilot_app:app@127.0.0.1/autopilot
export DATABASE_OWNER_URL=postgres://autopilot_owner:owner@127.0.0.1/autopilot   # aplica as migrações ao subir
pnpm dev:server
# abra http://127.0.0.1:8787, crie a conta, um projeto e gere um código de pareamento

# na máquina que roda o Claude Code
pnpm agent pair http://<servidor>:8787 <CÓDIGO>
pnpm agent allow ~/autopilot-workspaces
pnpm agent run
```

Atribua a máquina ao projeto, abra o projeto, escolha `write_prd`, descreva a aplicação e envie. As perguntas do Claude aparecem no cartão do passo para quem tem papel no projeto.

Para expor o servidor fora da rede local, coloque-o atrás de um proxy com TLS e defina `AUTOPILOT_PUBLIC_URL=https://...`; o cookie passa a ser `Secure` e os agentes usam `wss://`.

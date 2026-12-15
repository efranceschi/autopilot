# Auto Pilot

Plataforma web para desenvolver aplicações com agentes, de forma orquestrada e com metodologia ágil. É a reescrita do [dev-kit](https://github.com/efranceschi/dev-kit) como aplicação multiusuário: o ciclo de vida dos projetos vive num banco de dados, e as máquinas que rodam o Claude Code apenas executam os passos que o servidor envia, por meio de um agente conectado por túnel reverso.

Especificação: documento "Auto Pilot: especificação do harness de desenvolvimento".

## Estado atual: fase 0 (spike de execução remota)

Objetivo: provar que o servidor consegue mandar um passo para uma máquina atrás de NAT, que o Claude Code executa esse passo e que as perguntas dele são respondidas pelo navegador.

| Pacote | O que faz |
| --- | --- |
| `packages/protocol` | Mensagens entre servidor e agente, validadas com zod nos dois lados |
| `apps/server` | API, relay WebSocket dos agentes e uma página web mínima (armazenamento em memória nesta fase) |
| `apps/agent` | `autopilot-agent`: pareamento, túnel só de saída e execução de passos com o Claude Agent SDK |

O que já funciona:

- Pareamento com código de uso único (10 minutos). O agente gera um par de chaves Ed25519 e só envia a chave pública.
- Conexão WebSocket de saída. O agente prova a identidade assinando um desafio do servidor; reconecta com backoff e reenvia o que ficou pendente.
- Passos tipados (`write_prd`, `echo`). O agente recusa qualquer outro tipo e só cria workspaces nas pastas que o dono da máquina liberou com `autopilot-agent allow`.
- Ponte de perguntas: o `canUseTool` do Agent SDK intercepta `AskUserQuestion`, a pergunta aparece na web e a resposta volta no campo `answers`. Outras ferramentas fora do workspace viram pedidos de permissão na web.
- Passo `write_prd`: entrevista curta e PRD devolvido como saída estruturada (JSON Schema).

Ainda não: banco de dados, login e permissões (fase 1), motor de ciclo de vida (fases 2 e 3).

## Como rodar

Requisitos: Node 22+, pnpm 10, e Claude Code autenticado na máquina do agente.

```bash
pnpm install
pnpm test

# servidor (gera um token de admin se AUTOPILOT_ADMIN_TOKEN não estiver definido)
AUTOPILOT_ADMIN_TOKEN=troque-isto pnpm dev:server
# abra http://127.0.0.1:8787/?token=troque-isto e gere um código de pareamento

# na máquina que roda o Claude Code
pnpm agent pair http://<servidor>:8787 <CÓDIGO>
pnpm agent allow ~/autopilot-workspaces
pnpm agent run
```

Na web, escolha a máquina, o tipo `write_prd`, descreva a aplicação e envie. As perguntas do Claude aparecem no cartão do passo.

Para expor o servidor fora da rede local, coloque-o atrás de um proxy com TLS e defina `AUTOPILOT_PUBLIC_URL=https://...`; os agentes passam a usar `wss://`.

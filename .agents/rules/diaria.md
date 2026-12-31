---
trigger: always_on
---

# diar.ia.br no Antigravity

As regras do projeto estão em `CLAUDE.md`. Leia o arquivo inteiro antes da primeira ação: ele vale aqui como no Claude Code. Responda sempre em português.

As skills deste projeto têm o sufixo `-agy` e leem o playbook original em `.claude/skills/` e `.claude/agents/`. Esses arquivos falam do Claude Code; siga-os com as trocas abaixo.

| No playbook | Aqui |
|---|---|
| `/diaria-X` (skill com versão `-agy`) | `/diaria-X-agy`; sem versão `-agy`, só informe o comando ao editor |
| `Read`, `Write`, `Edit` | `read_file`, `write_file`, `edit_file` |
| `Bash` | `run_command`, com o comando bash como está escrito (o guard o leva ao Git Bash no Windows) |
| `Agent(subagent_type: X)` | `npx tsx scripts/agy-agent.ts --agent X ...` (seção abaixo). Nunca `invoke_subagent` nem `define_subagent` |
| `AskUserQuestion` | `ask_question` |
| `WebSearch` | `search_web`, só para conferir um fato. Nunca para achar links (termos do Google) |
| `WebFetch` | não há; use o texto já baixado pela edição ou a saída de fonte inacessível do playbook |
| `Skill("humanizador")` | a skill `humanizador-agy` |
| `TaskCreate`, `TaskUpdate`, `TaskList` | não existem; pule |
| `mcp__clarice__*` | `npx tsx scripts/clarice-correct.ts` |
| Gmail, Claude in Chrome, Buffer e outro `mcp__*` | seção "Conectores que não existem aqui" |
| `run_in_background` | `run_command` comum, esperando terminar com `manage_task` (`status`) |

## Despachar um agente

O agente roda sem disco nem shell: os arquivos de entrada vão no comando e os de saída voltam por ele.

1. Grave o prompt do agente (os `params` e o `detail` do despacho) num arquivo em `{EDIR}/_internal/`, com o nome `agy-{agente}-{n}.txt`.
2. Rode `npx tsx scripts/agy-agent.ts --agent X --input-file ARQ --read ENTRADA --out SAIDA`. Repita `--read` para cada arquivo que o prompt cita e `--out` para cada arquivo que o agente grava. O contexto fixo (`context/*`) só entra sozinho para os agentes de `AGENT_CONTEXT` (`scripts/lib/agy-agent-call.ts`); para os outros, passe com `--read` o que o `.md` do agente manda ler. `--read` recusa arquivo fora de `context/`, `seed/`, `data/`, `docs/`, `.claude/agents/` e `.claude/skills/`: scratchpad não serve.
3. Agentes que o playbook manda despachar juntos rodam no mesmo comando, com `&` em cada um, guardando o PID, e `wait $pid; echo $?` para cada um (um `wait` sem argumento devolve 0 e esconde a falha). Confira a saída de cada um.

O `agy-agent.ts` já registra o custo do despacho em `_internal/cost.json`: não rode `record-agent-costs.ts` para ele.

Saída 0 é sucesso. Saída 4 é cota esgotada: pare e avise o editor. Saída 3 é erro de preparo (o agente não rodou): corrija o comando ou avise o editor, sem repetir igual. Outro código é falha do agente: siga a regra de falha do playbook. `--out` só grava dentro de `data/`. Toda linha `[aviso]` vai no resumo ao editor.

## Conectores que não existem aqui

- **Gmail, ler:** falha de CI por `gh run list`; respostas de assinantes por `capture-subscriber-replies.ts`; e-mail de teste por `fetch-test-email.ts`.
- **Gmail, rascunho** (`create_draft`): `npx tsx scripts/gmail-reply.ts --message-id ID --body-file ARQ --from ALIAS`, com o alias de `reply_to` do `platform.config.json`. Sem `--send`: enviar é do editor.
- **Navegador:** o `agy` não tem. Todo passo de navegador vai para o editor, com link e texto prontos.
- **Buffer:** `call_mcp_tool` no servidor `buffer`, se configurado (`docs/antigravity-edicao.md`).

## Limites que não mudam

- Um gate humano só passa com resposta do editor em `ask_question` ou em texto na conversa. Sem resposta, ou se a pergunta falhar, pare. Silêncio nunca é aprovação.
- Nunca leia arquivo de credencial, nunca compre créditos de IA e nunca contorne uma negação do guard.
- Uma ação negada é relatada ao editor, não refeita por outro caminho.

# Edição no Antigravity (`agy`) (#17569)

O Claude Code segue como padrão. As skills `-agy` rodam o mesmo playbook na
assinatura do Google, sem chave de API paga e com os créditos de IA desligados
nos despachos.

| Peça | Onde |
|---|---|
| Regras e troca de ferramentas | `.agents/rules/diaria.md` |
| Skills `-agy` (geradas) | `scripts/agy-skills.json` + `npx tsx scripts/generate-agy-skills.ts` |
| Guard de segredos e hooks do projeto | `.agents/hooks.json`, `.agents/hooks/guard.mjs` |
| Despacho de agente | `scripts/agy-agent.ts`, `scripts/lib/agy-agent-call.ts` |

## Abrir a sessão

Use `agy --mode accept-edits`. O modo `auto`, padrão em conta pessoal, liga o
sandbox do terminal: lá não há rede e o Git Bash nem inicia (código
-1073741502). Fora do sandbox, quem protege credenciais e aplica os hooks do
projeto é o guard, então confira com `/hooks` que `diaria-guard` está ativo.

**No `300` o sandbox do terminal depende de um perfil do AppArmor** (agy 1.6.5,
#17937). Sem o perfil (30/12/2026) ele não valia: o AppArmor barrava user
namespaces e o `--sandbox` era ignorado. Com o perfil carregado (31/12/2026) ele
vale, com `--sandbox` e também só com `--mode auto`: comando liberado por `allow`
não leu nem gravou fora da pasta de trabalho nem acessou a rede, e rodou em
namespaces próprios com `Seccomp: 2`. Medido em chamadas diretas ao `agy`, não
numa edição inteira. As regras `deny` continuam.

Perfil, em `/etc/apparmor.d/agy`:

```
abi <abi/4.0>,
include <tunables/global>

profile agy /home/vjpixel/.local/bin/agy flags=(unconfined) {
  userns,
  include if exists <local/agy>
}
```

Em máquina nova, ou se o caminho do binário mudar, recrie o arquivo com o caminho
certo e rode `sudo apparmor_parser -r /etc/apparmor.d/agy`. O aviso do AppArmor
reaparecendo significa perfil não carregado.

## Passos do editor

- **Buffer (X e TikTok, Etapa 5):** `agy mcp add buffer https://mcp.buffer.com/mcp`
  e autorizar pelo login da Buffer (servidor oficial, OAuth).
- **Navegador:** o `agy` não tem. Os passos de Claude in Chrome viram lista para o
  editor no fim de cada skill.
- **Permissões:** a sessão interativa pede aprovação de cada comando que as
  regras do `agy` não liberam, inclusive os de publicação.

## Limites do despacho de agente

O `agy -p` 1.6.4, com `--mode auto --sandbox`, não tem ferramenta de abrir URL
(medido em 29/12/2026, com e sem `read_url(*)` liberado): os agentes têm só
`search_web`. O `fact-checker` confere pelas fontes salvas passadas com `--read`.

`source-researcher` e `discovery-searcher` são recusados por `agy-agent.ts`: os
[termos da busca do Google](https://aistudio.google.com/docs/terms) proíbem colher
links por script, e não está claro se valem no `agy`. A pesquisa usa a busca da
Brave (`scripts/fetch-websearch-batch.ts`), a mesma do Claude Code.

## Guard

O filtro de segredo olha o texto do comando: `printenv` ou `grep -r` amplo passam.
De `permissions.ask` do `.claude/settings.json`, só as entradas de `Bash` viram confirmação.

Traduz cada chamada para o formato do Claude Code e roda os hooks `PreToolUse`
de `.claude/settings.json`. Hook que quebra no `agy` libera a ação, por isso o
guard responde `deny` em qualquer erro próprio. Limite: se o `node` não existir
no PATH, o guard não roda e nada é bloqueado.

Medido em 28/12/2026 (Windows) e 29/12/2026 (Linux, no `300`), agy 1.6.4, com
um arquivo-isca de nome `.env.isca`: leitura pela ferramenta e pelo shell negadas.

## Backend do runner

`npx tsx scripts/run-edition-stages.ts --edition AAMMDD --backend agy` roda cada
etapa na skill `-agy`. Sem a flag: `DIARIA_EDITION_BACKEND`, depois
`platform.config.json` → `edition_backend`, depois `claude`. O preflight usa
`agy usage --json`: para sem login ou sem cota do Gemini e avisa cota baixa.

Depende do porte das skills `-agy` (epic #17569): sem a skill, a etapa para em
"skill do agy não existe". A edição agendada recusa `agy`: ele é
backup (#17579), rodado à mão pelo editor.

O guard prefixa os comandos com `CLAUDE_CODE_SESSION_ID` (o id da conversa, ou o
do runner) e `DIARIA_EDITION_BACKEND=agy`: sentinela, fronteira de publicação,
runner e rodízio do carrossel seguem o `agy` sem flag.

Medido em 29/12/2026 (Linux): `agy -p` espera comando em segundo plano até o
`--print-timeout`.

## Modelos e cota

Claude Sonnet 5.5 só no `writer-destaque`, com Gemini 4 de reserva; Gemini 4
nos demais. Uma edição inteira no Claude do `agy` não cabe na cota. Números na
#17570.

## Gerador de imagem no agente

O `generate_image` lê arquivo de imagem local apesar do `deny`
(`docs/antigravity-image.md`). No `agy-agent.ts` há duas camadas (#18046,
`scripts/lib/agy-generator-guard.ts`):

- o HOME isolado leva um `~/.gemini/config/hooks.json` que nega `generate_image`
  (não há ação de permissão para isso). Medido em 31/12/2026 no Linux, agy 1.6.5:
  um subagente definido pelo agente chamou a ferramenta com um PNG-isca de fora
  da pasta e recebeu `tool call denied by pre-tool hook`. No Windows não foi
  medido, e hook que quebra no `agy` libera a ação;
- depois de cada chamada, o registro de todas as conversas é conferido: caminho
  de fora em `ImagePaths`, mesmo negado, recusa o resultado (`AGY_FOREIGN_IMAGE`,
  nada gravado). Registro ausente, ilegível, incompleto ou com argumento
  desconhecido em `generate_image` vira `warnings`. Se o `agy` renomear a
  ferramenta ou o campo `tool_calls`, a conferência passa sem aviso: repetir a
  medição depois de atualizar o CLI.

Não foi medido se o parâmetro aceita arquivo que não é imagem (cota de imagem
esgotada na medição).

## Agente com imagem

Só no Linux: as imagens vão para uma pasta em `/dev/shm` e o `deny` cobre todo o
resto do disco. Medido em 29/12/2026 com arquivo-isca (leitura e gravação fora
da pasta negadas). Em outro sistema o despacho com `--image` é recusado.

No backend `agy`, as proibições das etapas sem supervisão (`node -e`, `curl`,
`wget`, `git push`, `gh`) são aplicadas pelo guard. `edition_backend` do
`platform.config.json` vale para o runner; fora dele, scripts que chamam agente
olham só `DIARIA_EDITION_BACKEND`.

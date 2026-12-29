---
name: diaria-claude-semanal
description: E-mail semanal "Claude em Dia" (#14329/#15390) — coleta as atualizações oficiais do Claude da semana, escreve de 8 a 15 itens com resumo e como usar, valida e, com a aprovação do editor no gate, agenda o broadcast Kit para domingo 08:00 BRT (Conselho e Núcleo). Uso — `/diaria-claude-semanal [AAMMDD-do-domingo]`.
disable-model-invocation: true
---

# /diaria-claude-semanal

E-mail semanal com as atualizações do Claude, escrito para quem assina (Pro/Max,
apps web, desktop e mobile, Claude Code) e quer tirar o máximo da ferramenta.
Critério de entrada de cada item: **isso muda o que um assinante consegue fazer
com o Claude?** Decisões do editor em 27/11/2026 (#14329):

- **Público:** Conselho e Núcleo (`mantenedor`, `patrono`), decisão do editor
  de 30/11/2026 publicada no apoia.se e nos e-mails de 01/12 (#14544, #12613),
  onde a recompensa se chama **Claude em Dia**. O Clube recebe o Atualiza AI
  (e-mail da Stack, `/diaria-stack`). Antes era fase de teste só com o Núcleo
  e, entre o #14534 e o #14544, a config ficou em Clube e acima. É
  config, não código:
  `platform.config.json` → `kit_claude_semanal.audience_niveis` /
  `audience_tag` (+ `preview_text`, `footer_note`). Trocar o público é editar o
  config e rodar o sync da tag (Passo 5).
- **Fontes:** só oficiais da Anthropic/Claude, nada de comunidade ou terceiros
  (`isOfficialClaudeUrl` em `scripts/lib/claude-semanal.ts` barra o resto).
- **Formato:** resumo de 2 a 3 frases + uma linha "como usar" por item, nas
  seções Lançamentos, No dia a dia, Claude Code e Aprenda.
- **Selo "Plano gratuito: sim/não"** (#14538): por item, só quando o candidato
  diz em que planos o recurso vale, com o trecho literal da fonte no campo
  `plano_gratuito`. Selo sem trecho, ou com trecho que não está no candidato,
  aparece como problema na prévia (Passo 5) e trava o `--send`. Regra:
  `context/selo-plano-gratuito.md`.
- **Também no `/diaria-pacote-semanal`** (#15394): o pacote produz este
  e-mail com os mesmos scripts e guards, no gate consolidado. Esta skill
  segue como entrada isolada (retry, reagendamento, semana fora do pacote).
- **Nunca pula semana.** Semana fraca completa com No dia a dia, Claude Code e
  Aprenda e, se faltar, amplia a coleta nas fontes oficiais. O gate não tem
  opção de pular.

Peças: `scripts/claude-semanal-collect.ts` (coleta), `.claude/agents/claude-semanal-writer.md`
(escrita), `scripts/publish-claude-semanal-kit.ts` (validação, prévia e envio),
`scripts/sync-apoio-claude-semanal-tag-kit.ts` (audiência), lógica pura em
`scripts/lib/claude-semanal.ts`, estado em `data/claude-semanal/{AAMMDD}/`.

## Argumentos

- `AAMMDD` (opcional) — o **dia do envio** (default domingo, `send_weekday`).
  Omitido: `npx tsx scripts/claude-semanal-collect.ts --resolve-week` devolve o
  próximo domingo (hoje incluído); imprimir o banner
  `Data não informada — assumindo {AAMMDD} (próximo domingo). Passe AAMMDD explicitamente para outra semana.`
  e seguir, sem perguntar. Data que não cai no dia de envio configurado é
  recusada pelos scripts (exit 2).

A janela de coleta começa 48h antes do menor entre o `feedsFetchedAt` da
coleta (`01-candidates.json`) da última semana `sent` (o instante em que os
feeds daquela semana foram lidos de fato) e o fim da janela daquela semana, e
vai até o fim da sexta anterior ao envio (envio − 2 dias, 23:59 BRT, #14844):
item publicado no sábado ou no domingo do envio entra na semana seguinte. Sem `feedsFetchedAt` legível, recua para o dia
desse envio − 7 dias − 48h; sem nenhum envio anterior, 14 dias antes do envio.
O `feedsFetchedAt` só muda quando os feeds são lidos: um `--merge` tardio
atualiza o `collectedAt`, não a âncora. O `min` com o fim da janela anterior
cobre a coleta feita depois da sexta (sábado, domingo ou segunda), e as 48h cobrem item datado antes da
coleta mas publicado depois, ou datado só pelo dia; a sobreposição é segura
porque o dedup casa por várias chaves. Depois de uma semana perdida, nada entre
a última coleta enviada e agora some. Se o domingo anterior não tem envio
`sent` (ou a coleta dele não tem `feedsFetchedAt`), o collect imprime um banner
(`banner` no JSON); repassar ao editor. O e-mail exibe só a semana de sábado
até a sexta anterior ao envio (`window.displayFirstDay` a `window.lastDay`; envio
06/12 → `28/nov a 4/dez`, #14844), e o writer escolhe só itens com
`published_at` nesse intervalo; o editor pode abrir exceção para aviso com
prazo publicado fora dele. Depois de semana perdida (`previousWeekSent: false`)
os candidatos dela também entram, para nada sumir.

O dedup entre semanas não depende só da URL exata: casa também pelo título
normalizado (24+ caracteres e não só uma data, para um título genérico não
bloquear item novo), pela versão do Claude Code (`2.1.43`, no título ou na URL) e, em
página de release notes/changelog, pela página sem fragmento + dia de
`published_at` (`claudeSemanalDedupKeys`).

## Guard de execução

- O Passo 7 (agendamento) só roda com a aprovação do editor no gate do Passo 6
  NESTA invocação (no pacote, o gate consolidado do Passo 6 dele). Nunca rodar o Passo 7 dentro de `/diaria-overnight`,
  `/diaria-continuo` ou `/diaria-develop`: rodadas autônomas podem mexer no
  código desta skill, nunca agendar o envio.
- Passos 1 a 4 só leem fontes oficiais e gravam arquivos locais em
  `data/claude-semanal/{AAMMDD}/`. O Passo 5 escreve no Kit (membresia da tag) e
  lê a tag; o Passo 7 cria o broadcast.
- Tag inexistente ou vazia **recusa** o envio (exit 2 do publicador) e nunca
  cai na base inteira (#6126). O broadcast é relido depois de criado para
  conferir filtro, agendamento e `public: false` (#6582); sem as três
  confirmações ele é apagado.

<!-- anchor: passo-1 -->
## Passo 1 — Coleta

1. `npx tsx scripts/claude-semanal-collect.ts --week {AAMMDD}` — lê os feeds
   oficiais (`kind: "rss"` em `kit_claude_semanal.sources`), filtra pela janela,
   por fonte oficial e pelo dedup contra os envios anteriores, e grava
   `data/claude-semanal/{AAMMDD}/_internal/01-candidates.json`. A saída lista
   `pages_to_fetch`: as fontes sem feed, mais a página de cobertura
   (`coverage_page`) de cada feed que falhou ou não cobre a janela inteira
   (entrada mais antiga posterior ao início da janela, inclusive por corte do
   teto de itens), registrado em `feed_errors`. Lista também
   `summaries_to_fetch` (#14854): os candidatos cujo `summary` veio vazio ou
   curto (menos de 80 caracteres; o feed do blog do Claude chega sem texto),
   `changelog_to_resolve` (#14845, ver item 2) e `display_week_count`: os
   candidatos com data na semana exibida (sábado a sexta), a base do `volume`
   (#14855; os da sobreposição de 48h da janela não contam). Data só com o dia
   (`AAAA-MM-DD`, sem hora) é o dia civil em BRT: um item datado só "sábado"
   fica para a semana seguinte.
2. **O changelog do Claude nunca é o link de um item (#14845).** O changelog
   (`claude.com/changelog`, para onde as antigas release notes dos apps em
   `support.claude.com/.../release-notes` redirecionam, #15402) e as release
   notes da plataforma servem só para
   DESCOBRIR o que saiu. Para cada entrada dentro da janela (as de
   `pages_to_fetch` e as de `changelog_to_resolve`), separar as novidades e
   achar a página oficial de CADA uma (anúncio em `claude.com/blog` ou
   `claude.com/resources`, artigo de `support.claude.com`, página de
   `docs.claude.com`/`code.claude.com`), e mesclar cada novidade com a URL
   dessa página, a data da entrada e o resumo da página. Novidade sem página
   própria fica fora (ou vai ao gate para o editor decidir), nunca com o link
   do changelog: o publicador recusa o rascunho que o use
   (`isClaudeChangelogUrl`). Exceção: o Claude Code (releases de
   `anthropics/claude-code` e `code.claude.com/docs/en/changelog`) segue com o
   link do release, um item por mudança.
3. Para cada página de `pages_to_fetch`, ler com WebFetch e extrair os itens
   **publicados ou atualizados dentro da janela** (`window` do JSON), com a URL
   oficial de cada um, título, data (`published_at` ISO) e um resumo curto do
   que a página diz. A URL é a do post; numa página de release notes (uma URL
   para todas as entradas) é a da página **com fragmento por entrada**: a
   âncora da entrada se a página tiver, senão `#AAAA-MM-DD` da data dela. O
   fragmento é a chave do dedup entre semanas (`normalizeClaudeSemanalUrl`):
   sem ele, a 1ª entrada enviada marcaria a página inteira como "já enviada".
   Fora do Claude Code, essa URL com fragmento é só candidato a resolver
   (item 2): o item do e-mail leva a página própria da novidade.
   Release notes de API e Agent SDK: só o que chega ao assinante. Releases do
   Claude Code: o feed traz o resumo truncado; ler a página do release (ou
   `https://code.claude.com/docs/en/changelog`) e passar no `summary` do
   candidato os itens de Added/Changed relevantes ao usuário (o changelog de
   uma semana passa de 150 mil caracteres e o WebFetch não devolve o texto
   inteiro, #14854), para o writer fazer um item por mudança relevante (nunca
   um por versão). Para cada candidato de `summaries_to_fetch`, ler a página
   da `url` com WebFetch e remesclar o candidato com a MESMA `url`, `title`,
   `published_at`, `source` e `section_hint`, e um `summary` com o que a
   página anuncia e, quando ela disser em que planos o recurso vale, essa
   frase copiada literal (é o trecho que o selo "Plano gratuito" exige,
   #14538); na mesma URL vence o item mesclado. Gravar a lista num arquivo do scratchpad com o número
   da issue e sufixo aleatório (ex.: `paginas-14329-{random}.json`) e mesclar:
   `npx tsx scripts/claude-semanal-collect.ts --week {AAMMDD} --merge {arquivo}`.
   O merge passa pelos mesmos filtros: item sem data ou não oficial sai em
   `rejected`, já enviado em `already_sent`, e fora da janela só entra na
   contagem `out_of_window_count` (não é listado). O merge soma à coleta
   gravada; sem `01-candidates.json` legível, ele busca os feeds de novo antes
   de mesclar.
4. Imprimir um resumo: candidatos por fonte, já enviados, rejeitados, fora da
   janela, `feed_errors`, quantos seguem em `summaries_to_fetch` e em
   `changelog_to_resolve` depois do
   merge (página que não abriu) e o `banner`, se houver.

<!-- anchor: passo-2 -->
## Passo 2 — Volume: nunca pular semana

Se `volume.kind` for `abaixo` (menos de `min_items`, default 8), ampliar a
coleta **dentro das fontes oficiais**: artigos novos ou atualizados da central
de ajuda (`support.claude.com`), páginas de boas práticas e guias de
`docs.claude.com`/`code.claude.com`, cursos da Academy, cookbooks da
organização `anthropics` no GitHub. Mesclar com `--merge` e repetir até chegar
ao mínimo. Não existe saída "sem e-mail esta semana": se mesmo assim faltar, o
writer escreve os que houver, e o gate mostra o volume abaixo do mínimo para o
editor decidir o que acrescentar (nunca se ele quer pular). Volume fora de
`min_items`..`max_items` é **aviso**, nunca bloqueio: aprovado no gate, o
`--send` cria o broadcast assim mesmo e grava o volume no registro.

<!-- anchor: passo-3 -->
## Passo 3 — Escrita (agente `claude-semanal-writer`)

```
Agent(subagent_type: "claude-semanal-writer",
      prompt: "Insumo: {abs}/data/claude-semanal/{AAMMDD}/_internal/01-candidates.json. Grave o rascunho em {abs}/data/claude-semanal/{AAMMDD}/_internal/02-draft.json.")
```

Se o rascunho já existe (rodada anterior ou ajuste do editor), dizer isso no
prompt para o agente preservar o que estiver bom. Resposta com `FALTAM: N`:
voltar ao Passo 2 com a dica do agente e chamá-lo de novo.

<!-- anchor: passo-4 -->
## Passo 4 — Humanizador e Clarice

Igual à diária, sobre `02-draft.json` ({D}): este passo roda o humanizador e
chama a Clarice; nenhum script faz isso sozinho.

**Carimbos (#15428).** O rascunho guarda o que já passou sobre o texto atual
(`humanizado_at`, `clarice_at`, com o hash do texto). Antes do item 1, e em
toda retomada (rascunho reaproveitado, pacote retomado), rodar
`npx tsx scripts/claude-semanal-passes.ts status --week {AAMMDD}` e rodar só o
que vier em `falta`. Carimbo de texto que mudou depois (writer regravou,
ajuste à mão) não vale: `texto_mudou: true` e os dois passes voltam a faltar.

1. Humanizador, passe completo:
   Skill("humanizador", "Leia {D}, humanize SÓ os campos intro, subject_options, subject e, em cada item de sections[].items, title, resumo e como_usar (passe completo), e salve no mesmo arquivo sem tocar week, id, url nem plano_gratuito (o trecho é cópia literal da fonte, #14538). Tetos: subject e cada subject_option até 55 caracteres; intro 320; title 120; resumo 2 a 3 frases e 480 caracteres; como_usar uma linha e 220 caracteres. Sem markdown, sem URL, sem emoji, sem seta, sem bajulação. Nomes de produto e de recurso ficam como estão.")
2. Clarice: `mcp__clarice__correct_text` sobre a intro, o assunto e o resumo e
   o "como usar" de cada item; filtrar com
   `npx tsx scripts/clarice-filter.ts --suggestions {S}.json --out {S}-filtrado.json`
   (#11798), aplicar as filtradas (aceitar as sugestões da Clarice é o padrão do
   projeto) e regravar {D}. **Fallback REST (#14857, #1329):** se a ferramenta
   `mcp__clarice__correct_text` não estiver na sessão (MCP fora do ar, ou
   conectado sem a ferramenta aparecer no `ToolSearch`), montar o texto por
   campo, um campo por parágrafo separado por linha em branco, em
   `{S}-texto.txt` (`{S}` = `data/claude-semanal/{AAMMDD}/_internal/clarice-semanal`,
   o mesmo prefixo das sugestões acima), rodar
   `npx tsx scripts/clarice-correct.ts --in {S}-texto.txt --out {S}.json --corrected-out {S}-corrigido.txt --retry`
   (Bash com `timeout: 600000`) e o mesmo
   `npx tsx scripts/clarice-filter.ts --suggestions {S}.json --out {S}-filtrado.json`.
   O `--out` é lista plana `{from, to}` sem o campo de origem (e acima de 4.500
   caracteres o script divide em blocos com âncoras locais), então não se
   aplica à mão: o `--corrected-out` já traz o texto inteiro com as sugestões
   aplicadas e preserva as linhas em branco (sugestão que injeta quebra de
   linha é descartada como ruído). Se o filtro não descartou nada (`dropped`
   vazio no stdout) e `{S}-corrigido.txt` separado por linha em branco der o
   mesmo número de parágrafos que `{S}-texto.txt`, cada parágrafo volta ao seu
   campo, na ordem. Se o filtro descartou alguma sugestão (o `--corrected-out`
   não passa pelo filtro) ou a contagem não bater, rodar o REST um campo por
   vez (`--in {S}-campo.txt --out {S}-campo.json --retry`, um campo por
   arquivo, filtrar com o `clarice-filter.ts` e aplicar as filtradas só
   naquele campo). Halt banner (#738) só quando o REST também
   falha com exit 2 (sem `CLARICE_API_KEY`).
   **Exit 6 `clarice_unavailable`** (teto de tempo estourado, HTTP/timeout/rede
   depois das tentativas, ou a sonda zerada nas 3, `probe_empty`, #14849) não para:
   decisão do editor de 08/12, não depender da Clarice. Seguir com o texto
   humanizado e dizer no gate que a Clarice não revisou o e-mail (e por quê,
   do `{"failure"}` do stdout); nunca seguir em silêncio.
3. Carimbar cada passe logo que ele termina, com o arquivo já regravado:
   `npx tsx scripts/claude-semanal-passes.ts humanized --week {AAMMDD}` depois
   do item 1 (só quando ele rodou; repetido sem texto novo é no-op, #15532) e `npx tsx scripts/claude-semanal-passes.ts clarice --week {AAMMDD}`
   depois do item 2 (no exit 6, `clarice --week {AAMMDD} --indisponivel
   "<motivo>"`: o gate lê o motivo em `clarice_indisponivel` e a retomada
   tenta a Clarice de novo). Clarice sem o humanizador carimbado sai exit 2.

<!-- anchor: passo-5 -->
## Passo 5 — Audiência e prévia

1. Audiência (projeção do `apoio_nivel`, escrita no Kit só da tag):
   ```
   npx tsx scripts/sync-apoio-nivel-kit.ts --push               # se ainda não rodou nesta semana
   npx tsx scripts/sync-apoio-claude-semanal-tag-kit.ts          # dry-run: quem entra/sai da tag
   npx tsx scripts/sync-apoio-claude-semanal-tag-kit.ts --push   # aplica
   ```
   O 1º `--push` é quem cria a tag `claude-semanal`. Blast radius bloqueado
   (exit 1) = parar e mostrar ao editor; `--force-blast-radius` só com a
   decisão dele.
2. Validação + prévia + contagem real:
   `npx tsx scripts/publish-claude-semanal-kit.ts --week {AAMMDD} --check-audience`
   (só GET no Kit). Grava a prévia em `_internal/claude-semanal-preview.html` e
   `.txt` e devolve `problems`, `volume`, `audienceMemberCount`, `sendAt` e
   `late`. `audienceMemberCount` é conferido assinante por assinante (GET
   singular da tag, #14856): a listagem agregada do Kit segue mostrando por
   horas quem o sync acabou de tirar. Quando as duas divergem, sai
   `audienceListedCount` e o aviso `audienceCountNote`; mostrar o aviso no gate. Exit 2 com tag vazia ou inexistente: voltar ao item 1, nunca seguir.
3. Cada item de `problems` é consertado no rascunho (fonte não oficial ou item
   já enviado: trocar pelo próximo candidato; teto de caracteres: reescrever,
   nunca truncar; seta/markdown/URL no texto: tirar) e o item 2 roda de novo,
   até `problems` vir vazio. O volume não está em `problems`: fora de
   `min_items`..`max_items`, ele vai ao gate como aviso, depois do Passo 2
   esgotado.
4. Publicar a prévia como Artifact privado (`Artifact(file_path: "{abs do HTML}",
   title: "Claude em Dia {AAMMDD}", description: "Prévia do e-mail semanal do Claude", icon: "news")`;
   na 2ª rodada da mesma semana, republicar no mesmo arquivo). Sem a ferramenta
   (sessão sem Artifact): mostrar o `.txt` no chat.

<!-- anchor: passo-6 -->
## Passo 6 — Gate do editor

Uma `AskUserQuestion` só, com a prévia (link do Artifact), o assunto, as 3
opções de assunto, o total de itens por seção, a audiência (`tag`,
`audienceMemberCount` membros) e o horário (`sendAt` em BRT; `late: true` =
o horário configurado já passou e o envio sai daqui a pouco). Opções:

- **Aprovar e agendar** — segue para o Passo 7.
- **Trocar o assunto** — o editor escolhe outra opção (ou escreve uma); gravar
  em `subject`, refazer o Passo 5 item 2 e voltar ao gate.
- **Ajustar** — o editor diz o que mudar (tirar/trocar item, reescrever);
  aplicar no rascunho (ou chamar o writer de novo com o pedido), refazer o
  Passo 5 item 2 e voltar ao gate.

Não há opção de pular a semana nem de não enviar (decisão do editor, #14329).
Falha do `AskUserQuestion` = halt banner (#3938).

<!-- anchor: passo-7 -->
## Passo 7 — Agendamento

`npx tsx scripts/publish-claude-semanal-kit.ts --week {AAMMDD} --send`

Cria o broadcast agendado para `sendAt`, com a tag como filtro e
`public: false`, relê e confere, e grava
`_internal/claude-semanal-published.json` com os itens e o volume (é dele que o
dedup das semanas seguintes lê). Até `sendAt` o envio é cancelável no painel
do Kit, **mas cancelar no painel não mexe no registro**: ele continua `sent`, a
semana responde "já enviada" e os itens dela nunca mais entram (o dedup os
conta como enviados). Cancelou no painel: apagar o
`claude-semanal-published.json` da semana antes de agendar de novo. Um
`--force` por cima do registro também agenda, mas guarda os itens anteriores
em `previousItems`, que seguem no dedup: só serve quando o envio anterior saiu
de fato.

| Saída | O que fazer |
|---|---|
| `exit 0`, `kind: "enviado"` | informar o editor: broadcast id, horário BRT, membros da tag, volume |
| `exit 0`, `kind: "ja-enviado"` | a semana já estava agendada; informar o id e o horário |
| `exit 2` (guard) | nada foi criado: mostrar a mensagem, corrigir e rodar de novo |
| `exit 3` (cancelado, exclusão conferida) | o broadcast foi criado, a audiência não se confirmou e ele foi APAGADO com a exclusão conferida: nada saiu. Corrigir a causa (tag, filtro) e rodar de novo, sem `--force` |
| `exit 1` (incidente) | um broadcast PODE existir no Kit: mostrar a mensagem inteira ao editor e não reexecutar; `--force` só depois de ele conferir o Kit |
| `exit 1`, registro `pending` (tentativa parou entre o POST e a confirmação) | o editor confere no Kit (Broadcasts, descrição `diar.ia.br Claude na semana — {AAMMDD}`). **Saiu ou está agendado:** `npx tsx scripts/publish-claude-semanal-kit.ts --week {AAMMDD} --mark-sent --broadcast-id {id}` faz só um GET do broadcast, confere filtro da tag, `public: false`, `send_at`/status (`draft`/`aborted` recusa; status ausente ou desconhecido só avisa e decide o `send_at`) e a descrição da semana (nula ou de outra semana recusa), e grava o `sent` sem nenhum POST (os itens do `pending` passam ao dedup como enviados). **Não existe:** apagar o registro e rodar o `--send` de novo. Enquanto o `pending` existir, os itens dele contam no dedup como possivelmente enviados |

## Fora de escopo

- Task agendada: esta skill roda à mão. Se virar task depois, entra em
  `scripts/lib/scheduled-tasks.ts` e `docs/scheduled-tasks-registry.md`.
- Comunicação do benefício (apoia.se, página de apoio): fica para depois da
  decisão do público definitivo.

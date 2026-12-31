---
name: diaria-pacote-semanal
description: Pacote semanal numa sessão só (#13022) — retro (carrosséis de sábado e domingo), newsletter semanal do LinkedIn, post da Stack, e-mail semanal do Claude (Claude em Dia) e resumo semanal dos apoiadores, com seleção por clique compartilhada e UM gate consolidado; depois do sim agenda a retro, aprova a Stack e agenda os dois e-mails. Uso — `/diaria-pacote-semanal [AAMMDD-do-sabado] [--no-gates]`.
disable-model-invocation: true
---

# /diaria-pacote-semanal

Produz numa invocação os cinco conteúdos semanais, quatro deles de skills
separadas, cortando o tempo do editor: em vez de revisar 4 a 5 prévias com
um gate cada, ele revisa UM Artifact com uma seção por produto e aprova uma
vez (decisões do editor de 13/11/2026 na #13022; o Claude em Dia entrou em
12/12/2026, #15394). O quinto produto, o **resumo semanal dos apoiadores**
(#17315, 29/12/2026), não tem skill própria: os comandos dele vivem aqui.

**Orquestra, não funde (#4456 segue de pé).** `/diaria-retro-semanal`,
`/diaria-linkedin-semanal`, `/diaria-stack` e `/diaria-claude-semanal`
continuam sendo os produtos e as entradas isoladas, para retry,
reagendamento ou um produto só. Esta skill chama os MESMOS scripts, com os
mesmos guards, e só muda três coisas:

1. **Uma janela, um preflight:** âncoras derivadas uma vez, `kit-sync.ts` uma
   vez, `--check-slot` da retro antes de tudo.
2. **Seleção única compartilhada** entre o carrossel clicked e as manchetes do
   LinkedIn (`scripts/weekly-shared-selection.ts`, ver "O que muda em cada
   produto").
3. **Escrita, passes e renders em leva, gate consolidado no fim.**

Quando um passo abaixo diz "como no Passo N da skill X", leia aquele passo na
`SKILL.md` da skill X e siga-o: o detalhe (formatos, recuperação de erro,
casos de borda) vive lá e não é repetido aqui. **Leia só a seção, nunca o
arquivo inteiro (#14119):** as quatro skills somam ~160 KB e cada passo citado
tem uma âncora estável (`<!-- anchor: nome -->` antes do título), lida com

```bash
npx tsx scripts/read-skill-section.ts --skill {skill} --section {âncora}[,{âncora}...]
```

Exit 1 = âncora inexistente (o script lista as que existem; nada sai no
stdout), e aí sim leia o arquivo inteiro e registre a premissa. Se o passo
lido apontar outra seção da mesma skill, `--list` mostra as âncoras.

| Citado abaixo como | `--skill` | `--section` |
|---|---|---|
| Passo 0 de `/diaria-retro-semanal` | `diaria-retro-semanal` | `passo-0` |
| Passos 2a/2b de `/diaria-retro-semanal` (o 2a vive dentro do 2b) | `diaria-retro-semanal` | `passo-2b` |
| Passo 2c de `/diaria-retro-semanal` | `diaria-retro-semanal` | `passo-2c` |
| Passo 4 de `/diaria-retro-semanal` | `diaria-retro-semanal` | `passo-4` |
| Passo 4 da skill do LinkedIn | `diaria-linkedin-semanal` | `passo-4` |
| Passo 7 da skill do LinkedIn (inclui "Frase do vídeo") | `diaria-linkedin-semanal` | `passo-7` |
| Passo 7b da skill do LinkedIn | `diaria-linkedin-semanal` | `passo-7b` |
| Passos 8a a 8c de `/diaria-linkedin-semanal` (com a abertura do Passo 8) | `diaria-linkedin-semanal` | `passo-8` |
| Passo 8d de `/diaria-linkedin-semanal` | `diaria-linkedin-semanal` | `passo-8d` |
| Passo 9 do LinkedIn | `diaria-linkedin-semanal` | `passo-9` |
| Passo 1 de `/diaria-stack` | `diaria-stack` | `passo-1` |
| Passos 3-4 de `/diaria-stack` | `diaria-stack` | `passo-3,passo-4` |
| Passo 5 de `/diaria-stack` | `diaria-stack` | `passo-5` |
| Passo 6 de `/diaria-stack` | `diaria-stack` | `passo-6` |
| Passos 1-2 de `/diaria-claude-semanal` | `diaria-claude-semanal` | `passo-1,passo-2` |
| Passo 3 de `/diaria-claude-semanal` | `diaria-claude-semanal` | `passo-3` |
| Passo 4 de `/diaria-claude-semanal` | `diaria-claude-semanal` | `passo-4` |
| Passo 5 de `/diaria-claude-semanal` | `diaria-claude-semanal` | `passo-5` |
| Passo 6 de `/diaria-claude-semanal` | `diaria-claude-semanal` | `passo-6` |
| Passo 7 de `/diaria-claude-semanal` | `diaria-claude-semanal` | `passo-7` |

## Argumentos

- `AAMMDD-do-sabado` — o sábado da retro. **Omitido (#5321): o próximo
  sábado** (`nextSaturdayAAMMDD()` em `scripts/lib/select-weekly-d1.ts`; se
  hoje é sábado, hoje), com o banner `AAMMDD-do-sabado não informado —
  assumindo {S} (próximo sábado). Passe explicitamente para outra data.`
  Nunca parar para confirmar a data.
- `--no-gates` — pula o gate consolidado. Agenda a retro (com a sugestão nos
  empates do clicked, via `--allow-suggested-ties`; não é idêntico ao
  automático da retro isolada, porque a diversidade de dia do #8817 agora
  decide antes do desempate editorial) e para:
  **não aprova a Stack, não cola o LinkedIn e não agenda o Claude em Dia**
  (#13022, #15394: ele nunca sai sem o editor). O resumo final lista os três
  como pendentes; o Claude em Dia fica com o rascunho e a prévia prontos, e
  `/diaria-claude-semanal {D}` recomeça pela coleta (reaproveitando o
  `02-draft.json` existente) até chegar ao gate dele. O resumo dos
  apoiadores também não é agendado sem o editor (#17315): fica com a prévia
  pronta, na mesma lista de pendentes.

## Âncoras (derivadas uma vez, no Passo 0)

| Âncora | Valor | Quem usa |
|---|---|---|
| `{S}` | o sábado | retro (`--saturday`), highlights publica no próprio sábado; resumo dos apoiadores (`--saturday`, envio em `{D}` 09:00 BRT) |
| `{D}` | `{S}` + 1 | dia do carrossel clicked e semana do Claude em Dia (`--week {D}`, envio 18:00 BRT) |
| `{M}` | `{S}` + 2 (segunda) | LinkedIn (`--publish-monday`) e Stack (`--publish-monday`) |
| `{cycle}` | `{YY}w{WW}` da semana de conteúdo | `data/weekly/{cycle}/` (LinkedIn, Stack, seleção compartilhada) |

A semana de conteúdo (segunda a sexta antes de `{S}`) é a mesma para os três
primeiros. O Claude em Dia tem janela própria (sábado a sexta antes de `{D}`,
âncora no `feedsFetchedAt` do envio anterior; Passo 1 de
`/diaria-claude-semanal`) e estado em `data/claude-semanal/{D}/`.
O `{cycle}` sai impresso pelo Passo 1 (`weekly-shared-selection.ts`).

## Guards (continuam valendo, não negociáveis)

- **Stack:** o envio só sai pela task de segunda 06:00 com o ciclo aprovado,
  ou com `/diaria-stack {M} --publish`, que esta skill nunca roda; o e-mail
  aos apoiadores sai no sábado 12:00, agendado pela aprovação (#15391). A
  aprovação (`--approve`) só depois do sim do editor no gate consolidado, e
  nunca dentro de `/diaria-overnight`, `/diaria-develop` ou
  `/diaria-continuo` (guard de execução de `/diaria-stack`).
- **LinkedIn:** capa e agendamento são manuais (#8031). A skill cola,
  audita (8c) e para no Passo 9 da skill do LinkedIn.
- **Claude em Dia (#15394):** o `--send` só depois do sim do editor no gate
  consolidado, nunca com `--no-gates` e nunca dentro de `/diaria-overnight`,
  `/diaria-develop` ou `/diaria-continuo` (guard de execução de
  `/diaria-claude-semanal`). Tag vazia ou inexistente recusa (#6126); nunca
  pula semana, então o gate não tem opção de tirá-lo do pacote. Clarice fora
  aqui NÃO é halt: segue com o texto humanizado e avisa no gate (exit 6 do
  Passo 4 de `/diaria-claude-semanal`).
- **Resumo dos apoiadores (#17315):** o `--send` só depois do sim do editor no
  gate consolidado, nunca com `--no-gates` e nunca dentro de
  `/diaria-overnight`, `/diaria-develop` ou `/diaria-continuo`. O texto é o já
  publicado nas edições: sem humanizador nem Clarice, salvo trecho novo
  escrito a pedido do editor.
- **Humanizador + Clarice (com `clarice-filter.ts`, #11798) só em texto
  NOVO:** resumos da retro, abertura/notas/descrição de vídeo da Stack, post
  de feed do LinkedIn, intro/assunto/itens do Claude em Dia. Manchetes do LinkedIn (#8818) e destaques da Stack
  (#11184) são isentos, como nas skills isoladas.
- **Retro:** nunca publica carrossel parcial, nunca passa
  `--force-incomplete-week`/`--force-incomplete-click-data` sem o editor
  confirmar (casos de borda de `/diaria-retro-semanal`).
- `AskUserQuestion` falhando = halt banner (#3938); MCP fora = halt banner
  (#738). Clarice fora na Stack = halt banner (regra de `/diaria-stack`).

## Passo 0 — Preflight (uma vez)

1. Resolver `{S}`, `{D}`, `{M}`.
   **Claude in Chrome (#13053):** conferir as ferramentas disponíveis nesta
   sessão (incluindo descoberta de ferramentas, quando houver) e registrar
   `chromeAvailable`: só é verdadeiro se o Claude in Chrome estiver
   disponível para operar o navegador. Não inferir pela máquina ou por um
   browser genérico. Se ausente (caso do `300`), avisar já: "Sem Claude in
   Chrome nesta sessão: o paste do LinkedIn ficará para o Neo; entregarei
   o prompt de handoff no fim." Continuar a produção e levar esse aviso ao
   gate. Ausência desde o preflight não é desconexão MCP (#738); se uma
   ferramenta disponível desconectar durante o uso, segue o halt normal.
2. Slot da retro (#10389), antes de tudo:
   `npx tsx scripts/publish-weekly-social.ts --saturday {S} --mode both --check-slot`.
   Exit 2 segue o Passo 0 de `/diaria-retro-semanal` (opções de `--time`,
   `--day-offset` ou pular um modo; com `--no-gates`, aplica a sugestão e
   registra a premissa). Rodando no sábado depois do horário do highlights,
   é aqui que aparece.
   **Slot curto (#13822):** o `--check-slot` só acusa slot vencido ou a
   menos de 10 min (`expired`/`too-soon`, exit 2). Com
   `status: ok`, ler o `minutesFromNow` do highlights no JSON: abaixo de
   **120 min** (tempo típico de produção + passes + gate do pacote; no 26w47,
   69 min de folga não bastaram e o slot das 11:00 venceu antes do pós-gate),
   registrar o risco `slotCurto` com o horário, a folga em minutos e um
   horário alternativo (`--time HH:MM` a pelo menos 120 min de agora,
   arredondado ao quarto de hora; sem horário no mesmo dia, `--day-offset`),
   num banner já no Passo 0. O alternativo vale só para o highlights: no
   Passo 7 o agendamento sai em duas chamadas, `--saturday {S} --mode
   highlights --time {HH:MM}` (ou `--day-offset N`) e `--saturday {S} --mode
   clicked` (`--time` com `--mode both` moveria também o clicked de `{D}`, e
   `--day-offset` com `--mode both` é recusado); receita completa no item 2
   do Passo 7. Com `--no-gates`, aplicar o alternativo sozinho e
   registrar a premissa. Sem `--no-gates`, levar o `slotCurto` ao topo do
   gate (Passo 6, item 1).
   **Slot do Claude em Dia (#15394):** o envio é `{D}` às 18:00 BRT
   (`kit_claude_semanal.send_weekday`/`send_time_brt`). A folga sai de
   `npx tsx scripts/claude-semanal-passes.ts slot --week {D}` (#15428):
   `status: "curto"` (menos de 120 min) registra `claudeSlotCurto`;
   `status: "late"` (o horário já passou) quer dizer que o publicador agenda
   para daqui a pouco e marca `late: true` (Passo 5 de
   `/diaria-claude-semanal`). Os dois vão ao topo do gate; o horário não muda
   (premissa da #15394).
3. `npx tsx scripts/kit-sync.ts` (#7629), uma vez para retro, LinkedIn e Stack.
4. Conferir `data/editions/{AAMMDD}/02-reviewed.md` das 5 edições da semana;
   as que faltarem entram no bloco de avisos do gate.
5. **Retomada.** Ler o que já saiu e pular o produto concluído, como o
   `/diaria-edicao`:
   - retro: `data/weekly/{S}/06-weekly-published.json` com
     `weekly-highlights` e `weekly-clicked` agendados nos 4 canais;
   - Stack: `data/weekly/{cycle}/_internal/circle-stack-approval.json` com o
     sha da seleção atual, ou `circle-stack-published.json`;
   - LinkedIn: `data/weekly/{cycle}/ln-{cycle}.json` com
     `published_manually`/URL (#12745). Rascunho já colado não deixa rastro
     em arquivo: se o editor disser que já colou, pule o paste;
   - Claude em Dia: `data/claude-semanal/{D}/_internal/claude-semanal-published.json`
     com `status: "sent"` (broadcast agendado ou enviado) = concluído. Outro
     status (`pending`, `cancel-failed`) ou arquivo ilegível é ambíguo: não
     produzir de novo, seguir a tabela do Passo 7 de `/diaria-claude-semanal`
     e listar como exceção no Passo 8;
   - resumo dos apoiadores: `data/apoio-semanal/{S}/published.json` com
     `status: "sent"` = concluído. Outro status é ambíguo: conferir Broadcasts
     no Kit e listar como exceção no Passo 8.
     `data/apoio-semanal/{S}/pulada.json` = fora da semana por decisão do
     editor (#17872): não refazer rascunho (Passo 5), não levar ao gate nem
     agendar; só listar como fora no Passo 8. Reabrir apenas a pedido dele, com
     `publish-apoio-semanal-kit.ts --saturday {S} --reabrir`.
   Texto já escrito e já passado pelo humanizador/Clarice também é
   reaproveitado: os trilhos de cada produto (`06-summaries.json` com
   `summary_clarice`, `circle-stack-copy.json` aplicado na seleção,
   `ln-feed-post-review.json`, o `02-draft.json` do Claude em Dia com os
   carimbos lidos por `claude-semanal-passes.ts status --week {D}`, #15428)
   dizem o que falta.

## Passo 1 — Seleção compartilhada

```bash
npx tsx scripts/weekly-shared-selection.ts --saturday {S}
```

Grava `data/weekly/{cycle}/_internal/shared-selection.json`: o ranking único
da semana, o recorte `clicked` (5 itens, D1/D2/D3/RADAR), o recorte `linkedin`
(até 3, só destaques, teto menor em semana curta), a idade do dado de clique
por edição e os avisos. Os empates do #5109 saem com a SUGESTÃO do desempate
editorial pré-marcada (`pending.resolution: "suggestion"`), e é ela que as
prévias mostram até o gate.

## Passo 2 — Seleção de cada produto (em paralelo)

Quatro frentes independentes, na mesma leva:

- Retro, prévia dos dois modos (sem `--schedule`):
  `npx tsx scripts/publish-weekly-social.ts --saturday {S} --mode both --shared-selection {arquivo do Passo 1}`.
  O highlights ignora a flag; o clicked usa o recorte `clicked`.
- LinkedIn:
  `npx tsx scripts/select-linkedin-weekly.ts --publish-monday {M} --shared-selection {arquivo do Passo 1}`,
  depois o Passo 4 da skill do LinkedIn (`verify-linkedin-weekly-sources.ts`
  + `render-linkedin-swap-checkpoint.ts`, só informativos).
- Stack: `npx tsx scripts/publish-circle-stack.ts --publish-monday {M}`
  (Passo 1 de `/diaria-stack`; a seleção da Stack não é por clique e fica
  fora do ranking compartilhado, decisão do #10904).
- Claude em Dia (#15394), coleta dos candidatos:
  `npx tsx scripts/claude-semanal-collect.ts --week {D}`, depois o resto dos
  Passos 1-2 de `/diaria-claude-semanal` (WebFetch de `pages_to_fetch` e
  `summaries_to_fetch`, changelog resolvido em páginas próprias, `--merge`,
  ampliação até `min_items`). Grava
  `data/claude-semanal/{D}/_internal/01-candidates.json`; o `banner` da
  coleta (semana anterior sem envio) vai ao bloco de avisos do gate. A
  seleção dele também fica fora do ranking compartilhado.

## Passo 3 — Escrita em paralelo

Gerar os insumos (cada um num arquivo do scratchpad):

- `npx tsx scripts/publish-weekly-social.ts --saturday {S} --mode clicked --shared-selection {arquivo} --summary-manifest > {scratchpad}/summary-manifest-clicked.json`
- `npx tsx scripts/publish-weekly-social.ts --saturday {S} --mode highlights --summary-manifest > {scratchpad}/summary-manifest-highlights.json`
- `npx tsx scripts/circle-stack-copy.ts --publish-monday {M} --manifest > {scratchpad}/stack-manifest-{cycle}.json`

E disparar NUMA mensagem só, para rodarem juntos:

```
Agent(subagent_type="weekly-summary-writer", prompt="Manifest: {scratchpad}/summary-manifest-clicked.json")
Agent(subagent_type="weekly-summary-writer", prompt="Manifest: {scratchpad}/summary-manifest-highlights.json")
Agent(subagent_type="stack-writer", prompt="Manifest: {scratchpad}/stack-manifest-{cycle}.json")
Agent(subagent_type="claude-semanal-writer", prompt="Insumo: {abs}/data/claude-semanal/{D}/_internal/01-candidates.json. Grave o rascunho em {abs}/data/claude-semanal/{D}/_internal/02-draft.json.")
```

O `claude-semanal-writer` segue o Passo 3 de `/diaria-claude-semanal`:
rascunho já existente (retomada) é citado no prompt para o agente preservar
o que estiver bom, e resposta `FALTAM: N` volta à ampliação da coleta
(Passo 2 daquela skill) e chama o agente de novo, sem segurar os outros
produtos.

Enquanto os agentes rodam, a sessão escreve o **post de feed do LinkedIn**
(Passo 8d de `/diaria-linkedin-semanal`: estrutura do #12787, título = manchete
1 literal) a partir das manchetes do `ln-selection.json`. Ele só depende das
manchetes, então sai antes do paste, não depois. O convite do fim segue o
item 4 do Passo 8d (#13048: "Para assinar, clique em "Veja minha
newsletter", logo abaixo do meu nome."). Comentário do Use Melhor
continua opcional e nunca inventado (#5970): só entra se o editor oferecer.

Quando o `ln-selection.json` tem `video`, a sessão escreve junto a **frase
do vídeo** (#13045, Passo 7 de `/diaria-linkedin-semanal`, "Frase do
vídeo"): lê a legenda `diaria-comentada-{video.editionDate}.srt` da edição
do vídeo e escreve UMA frase (até 280 caracteres) com o que o vídeo explica
e o artigo não traz, gravada em `{scratchpad}/ln-video-pitch-{cycle}.txt`.

**Trocar o vídeo da semana (#13820).** Se o editor pedir outro vídeo (no
gate ou antes), a troca é uma só e vale para LinkedIn e Stack: rodar
`npx tsx scripts/select-linkedin-weekly.ts --publish-monday {M} --shared-selection {arquivo} --video-edition AAMMDD`
(ou `--video-url URL`) e
`npx tsx scripts/publish-circle-stack.ts --publish-monday {M} --video-edition AAMMDD`,
com a mesma edição nas duas. A edição pode ser de fora da janela; título e
URL vêm do `_internal/05-video-url.txt` e do `_internal/05-youtube-published.json`
dela. A escolha fica gravada em `videoOverride` e a re-seleção do Passo 7
(`--require-approved`, `--reselect`) a reaplica, então não editar `video` à
mão nem salvar e restaurar o campo. Trocar o vídeo apaga a frase do vídeo
(#13045) e a descrição do vídeo da Stack (#12549), que eram sobre o
anterior: reescrever a frase a partir da legenda
`diaria-comentada-{AAMMDD}.srt` da edição nova e re-disparar o
`stack-writer` (com um novo `circle-stack-copy.ts --manifest`) antes do
Passo 4; troca feita no gate repassa esses dois textos pelo
humanizador/Clarice e refaz os renders do Passo 5. Para voltar ao mais
visto, o par é `select-linkedin-weekly.ts ... --video-auto` e
`publish-circle-stack.ts --publish-monday {M} --video-auto --reselect`: na
seleção da Stack já gravada, `--video-auto` sozinho só apaga o vídeo e pede
o `--reselect` para medir o mais visto de novo.

## Passo 4 — Humanizador + Clarice numa leva

Todos os textos novos de uma vez, na ordem da diária. `{P}` = o arquivo de
resumos de cada modo, `data/weekly/{S}-{modo}/_internal/06-summaries.json`
(`{modo}` = `clicked` ou `highlights`).

1. Snapshot dos resumos (cada modo):
   `npx tsx scripts/weekly-summaries-passes.ts snapshot --path {P}`.
2. **Uma chamada do humanizador** (passe completo) cobrindo: o campo
   `summary` dos dois `06-summaries.json` (só item sem `summary_clarice`,
   teto 200 caracteres e 2 frases), `opening`/`notes[].stackNote`/
   `videoDescription` do `circle-stack-copy.json` (tetos do Passo 3 de
   `/diaria-stack`), o texto do post de feed, a frase do vídeo (quando
   houver) e, no `02-draft.json` do Claude em Dia, `intro`,
   `subject_options`, `subject` e `title`/`resumo`/`como_usar` de cada item
   (tetos e instrução do Passo 4 de `/diaria-claude-semanal`). Mesmas
   instruções de campo das skills isoladas: não tocar `url`, `title`,
   `summary_raw`, `carouselKey`, `cycle` (e, no Claude em Dia, `week`, `id`,
   `url` nem `plano_gratuito`, que é cópia literal da fonte, #14538).
   O Claude em Dia entra no humanizador só se `claude-semanal-passes.ts
   status --week {D}` listar `humanizador` em `falta` (retomada, #15428).
   Depois: `weekly-summaries-passes.ts humanized --path {P}` (cada modo),
   `claude-semanal-passes.ts humanized --week {D}` só quando o Claude em Dia
   passou pelo humanizador nesta chamada (#15532; repetido sem texto novo, o
   carimbo é no-op e não apaga a Clarice) e tirar todo travessão do post de
   feed antes da Clarice.
3. **Clarice, uma chamada por texto, em série (#4952)**, cada lista de
   sugestões filtrada por `clarice-filter.ts` antes de aplicar:
   - resumos: `weekly-summaries-passes.ts clarice --path {P} --suggestions ...`
     (Passo 2c de `/diaria-retro-semanal`), com a sonda de erro conhecido
     (`weekly-summaries-passes.ts probe-text` pelo MCP) gravada em
     `"__probe__"` no JSON de sugestões (#15007);
   - Stack, post de feed e frase do vídeo: a mesma resposta da sonda,
     gravada como array em `{P}.json`, vai em `clarice-filter.ts ... --probe {P}.json`
     (#15042); exit 3 = sonda com 0 sugestões, Clarice que não revisou: não
     aplicar nada e tratar como Clarice indisponível;
   - Stack: aplicar as filtradas no `circle-stack-copy.json` e rodar
     `npx tsx scripts/circle-stack-copy.ts --publish-monday {M} --apply`
     (Passos 3-4 de `/diaria-stack`);
   - post de feed: gravar o texto em
     `data/weekly/{cycle}/_internal/ln-feed-post-clarice-input.txt`, filtrar
     com `--source-text` e fechar com o guard do #12794
     (`weekly-feed-post-review.ts --cycle {cycle} --mark --humanizador --clarice-filtered ...`);
     Clarice indisponível e o editor decidiu seguir sem ela: `--mark
     --humanizador --clarice-skipped --reason '<motivo>'` no lugar do
     `--clarice-filtered` (#15387), e o `AVISO:` que o `--check` imprimir vai
     ao editor junto com o texto;
   - frase do vídeo (quando houver): Clarice sobre
     `{scratchpad}/ln-video-pitch-{cycle}.txt`, filtrada por
     `clarice-filter.ts`, com as sugestões aplicadas no mesmo arquivo;
   - Claude em Dia: intro, assunto, resumo e "como usar" de cada item, como
     no item 2 do Passo 4 de `/diaria-claude-semanal` (fallback REST
     `clarice-correct.ts` quando o MCP falta; exit 6 `clarice_unavailable`
     segue com o texto humanizado e vira aviso no gate, nunca halt). Depois,
     `claude-semanal-passes.ts clarice --week {D}` (ou com `--indisponivel
     "<motivo>"` no exit 6), para a retomada saber que já passou (#15428).

## Passo 5 — Renders e rascunho do LinkedIn (antes do gate)

Na mesma leva:

- Retro, imagens reais de cada modo (Passo 2a de `/diaria-retro-semanal`):
  `publish-weekly-social.ts --saturday {S} --mode clicked --shared-selection {arquivo} --images-only`
  e `--mode highlights --images-only`; baixar as `carouselImageUrls` para
  `{scratchpad}/pacote-{cycle}/`.
- Retro, prévia de texto final de cada modo (legendas com os resumos), sem
  `--schedule`.
- LinkedIn: `npx tsx scripts/render-linkedin-weekly.ts --cycle {cycle}`,
  com `--video-pitch-file {scratchpad}/ln-video-pitch-{cycle}.txt` quando
  houver vídeo (#13045: o script confere a frase contra a legenda e grava
  `video.pitch`; exit 1 = recusada, nada gravado) (Passo 7 da skill do
  LinkedIn; copiar a capa e a imagem do vídeo para o scratchpad, #12788).
- Stack: `npx tsx scripts/publish-circle-stack.ts --publish-monday {M}` e
  `npx tsx scripts/publish-circle-stack-email-kit.ts --publish-monday {M}`
  (Passo 5 de `/diaria-stack`; o HTML sai em
  `data/weekly/{cycle}/_internal/circle-stack-preview.html`).
- Claude em Dia: audiência e prévia como no Passo 5 de
  `/diaria-claude-semanal` (`sync-apoio-nivel-kit.ts --push` se ainda não
  rodou na semana, `sync-apoio-claude-semanal-tag-kit.ts` dry-run e `--push`,
  depois `publish-claude-semanal-kit.ts --week {D} --check-audience`, só GET
  no Kit). Cada item de `problems` é consertado no rascunho e a prévia roda
  de novo até `problems` vir vazio; o HTML sai em
  `data/claude-semanal/{D}/_internal/claude-semanal-preview.html`. Blast
  radius bloqueado no sync da tag ou exit 2 de tag vazia: parar este produto
  e levar ao gate, sem segurar os outros.
- Resumo dos apoiadores (#17315):
  `npx tsx scripts/publish-apoio-semanal-kit.ts --saturday {S} --rebuild`
  (monta o rascunho com os cliques de agora, por cima do que a task de sábado
  07:30 deixou; não toca o Kit). A prévia sai em
  `data/apoio-semanal/{S}/preview.html`; guardar o `sha` e o `sendAt` do JSON.
  Recusa por rascunho já ajustado (retomada): rodar sem `--rebuild`. Outro
  exit 2: produto parado, sem segurar os outros; levar o motivo ao gate e
  **não** mostrar a `preview.html` antiga. Os `AVISO:` do stderr vão ao bloco
  de avisos.

**Paste antecipado (#13037):** assim que o render do LinkedIn terminar,
enquanto os outros renders rodam, se `chromeAvailable: true` e sem
`--no-gates`, executar os Passos 8a a 8c de `/diaria-linkedin-semanal`:
abrir pela página da newsletter, colar com o sentinela e auditar com
`auditLinkedinPaste`. É somente um **rascunho reversível**, sem publicar
nem agendar. Respeitar a retomada do Passo 0: não repetir artigo já
colado/publicado sem mudança no conteúdo.
Registrar o resultado da auditoria e a versão do HTML/título efetivamente
colados para comparar após ajustes e no pós-gate. `ok: false` aparece como
falha no Artifact do Passo 6; no máximo 2 tentativas de correção, conforme
8c. Nunca declarar o paste aceito enquanto a auditoria falhar. Desconexão
MCP segue o halt #738. Sem Chrome ou com `--no-gates`, não colar.

## Passo 6 — Gate consolidado (pulado com `--no-gates`)

**Um Artifact só**, montado em `{scratchpad}/pacote-{cycle}/index.html`
(imagens e HTMLs de apoio copiados para a mesma pasta e publicados em
`files`; nada de `data/` direto, #12788). Título "Pacote semanal {cycle}".
Antes de publicar, nas páginas montadas à mão (doctype e charset, #13055):
`npx tsx scripts/ensure-html-document.ts {scratchpad}/pacote-{cycle}/*.html`.

1. **Bloco de avisos no topo**, abrindo pelo `slotCurto` do Passo 0, quando
   houver (#13822), refeito com o relógio da hora do gate: "O slot do
   highlights às {HH:MM} vence antes da aprovação provável (folga de {N}
   min); sugestão: `--time {HH:MM alternativo}`." Slot vencido ou a menos de
   10 min na hora do gate (`--check-slot` de novo, `expired`/`too-soon`,
   exit 2) entra no mesmo lugar, com as opções
   do Passo 0. Depois, juntando os de todos os scripts: avisos do
   `shared-selection.json` (empates pendentes com a sugestão, trocas que não
   se aplicaram a um produto, edição sem dado de clique), a **tabela de
   idade do dado de clique por edição** com as edições de menos de 48 h
   (tipicamente a sexta) marcadas como imaturas
   (premissa abaixo), avisos da retro (empate, semana curta, resumo faltando,
   linguagem comercial, item sem imagem), do `ln-{cycle}.json` (capa
   ausente, trocas #5538, Use Melhor sem comentário), os `⚠` da Stack e os
   do Claude em Dia (`claudeSlotCurto`/`late` do Passo 0, `banner` da
   coleta, volume fora de `min_items`..`max_items`, `audienceCountNote`,
   Clarice que não revisou).
   Se `chromeAvailable: false`, incluir explicitamente: "Paste e auditoria
   do LinkedIn pendentes para outra máquina (Neo); aprovar este pacote não
   cola o artigo. O prompt de handoff será entregue no Passo 8."
2. **Uma seção por produto, no formato final:**
   - carrossel highlights (slides reais, legendas dos 4 canais, horário de `{S}`);
   - carrossel clicked (slides, legendas, horário de `{D}`, taxa de cada item);
   - artigo do LinkedIn renderizado (como o Passo 7b da skill do LinkedIn,
     com a nota do mecanismo de colagem) + o post de feed final;
   - post da Stack (o `circle-stack-preview.html` como página de apoio,
     embutida e linkada) com o estado do ciclo;
   - e-mail do Claude em Dia (o `claude-semanal-preview.html` como página de
     apoio, embutida e linkada): assunto e as 3 opções, itens por seção com
     o "como usar", audiência (`tag`, `audienceMemberCount` membros) e o
     horário (`sendAt` em BRT), como o gate do Passo 6 de
     `/diaria-claude-semanal`;
   - resumo dos apoiadores (o `preview.html` como página de apoio, embutida e
     linkada): assunto, itens por seção e o horário (`sendAt` em BRT:
     `{D}` 09:00, ou daqui a 5 min se já passou). A seleção dele é própria:
     troca no ranking compartilhado não o altera.
3. **O ranking compartilhado** (título, edição, taxa, onde cada item entrou)
   para o editor trocar um item sem abrir arquivo.
4. **Status do paste do LinkedIn:** rascunho colado e auditoria aceita,
   falha (`ok: false`, com os erros da auditoria), ou pendente com o motivo.
   Exibir o resultado real do Passo 5 junto da prévia; falha de auditoria
   não pode ser apresentada como sucesso nem liberada pelo "aprovar".

Apresentar o link e fazer UMA pergunta (`AskUserQuestion`): aprovar tudo
(recomendado), pedir ajuste (com o que mudar) ou abortar.

**Abortar não agenda nada e não faz a semana do Claude em Dia sumir:** o
produto fica pendente, com rascunho e prévia prontos, e entra no Passo 8
como exceção pendente com `/diaria-claude-semanal {D}` (igual ao
`--no-gates`). "Nunca pula semana" vale também aqui.

**Ajuste volta só para o produto afetado**, e o Artifact é republicado no
mesmo endereço:
- trocar item do clicked ou do LinkedIn:
  `npx tsx scripts/weekly-shared-selection.ts --saturday {S} --swap-file {scratchpad}/arg-swap.txt --with-file {scratchpad}/arg-with.txt` (gravar cada URL com Write, #16732).
  A troca vale nos dois produtos quando o item novo é elegível nos dois
  (destaque) e só no clicked quando ele é RADAR; o script avisa onde não
  aplicou e marca os produtos com troca do gate (`manual: true`). Troca que
  mexe num item do empate pendente é recusada: resolva o empate antes com
  `--pick`.
  Depois, refazer só o que mudou: seleção + render do LinkedIn, resumo do
  item novo no clicked (`weekly-summary-writer` via SendMessage ou de novo,
  e os passes só nesse item), post de feed se a manchete mudou;
- escolher o empate de outro jeito:
  `weekly-shared-selection.ts --saturday {S} --pick clicked|linkedin --urls-file {scratchpad}/arg-pick-urls.txt` (URLs separadas por vírgula);
- ordem das manchetes do LinkedIn diferente da ordem por taxa (#15385):
  `weekly-shared-selection.ts --saturday {S} --order-file {scratchpad}/arg-order.txt`, com
  exatamente as URLs do recorte linkedin. Fica gravada em
  `overrides.order` e a re-seleção `--require-approved` do Passo 7 a
  reaplica: nunca reordenar `ln-selection.json` à mão. Zera a aprovação como
  `--pick`/`--swap`; troca posterior que mude as manchetes descarta a ordem,
  com aviso;
- texto (resumo, nota da Stack, post de feed): editar e repassar só aquele
  texto pelo humanizador/Clarice, com os guards de cada skill;
- Use Melhor do LinkedIn (#11777): `select-linkedin-weekly.ts ... --use-melhor-url`;
- Claude em Dia (trocar o assunto, tirar/trocar item, reescrever): como as
  opções "Trocar o assunto" e "Ajustar" do Passo 6 de
  `/diaria-claude-semanal`, aplicadas só no `02-draft.json` dele. O
  humanizador + Clarice só se repassam sobre texto escrito à mão pelo
  editor (assunto livre, item reescrito); escolher uma das 3 opções de
  assunto só grava o subject e refaz o item 2 do Passo 5 dele, como na skill
  isolada. Depois, a prévia (`--check-audience`) é refeita. Não existe ajuste
  "pular a semana";
- resumo dos apoiadores: assunto e texto de prévia em
  `data/apoio-semanal/{S}/draft.json`, corpo em `draft.html` (edição
  cirúrgica: tirar item, trocar frase). Depois, rodar
  `publish-apoio-semanal-kit.ts --saturday {S}`, sem `--rebuild`, que refaz só
  a prévia e dá um `sha` novo (o anterior deixa de valer). O editor pode deixar
  o resumo fora da semana: rodar
  `publish-apoio-semanal-kit.ts --saturday {S} --pular` (silencia o aviso de
  pendência e faz o envio recusar, até um `--reabrir` a pedido dele), não
  agendar e listar no Passo 8.

**Invalidar o rascunho após ajustes:** depois de `--swap` ou `--pick` (ou `--order`),
reexecutar a seleção e o render dos produtos afetados. Se o HTML ou título
do LinkedIn mudar (também por ajuste do Use Melhor), marcar o rascunho
anterior como defasado e voltar ao paste e à auditoria do Passo 5 antes de
reapresentar o gate. Substituir o corpo anterior, sem duplicá-lo. Troca só
no clicked que não muda o artigo não exige recolar. Republicar o Artifact
com o novo status da auditoria; auditoria aceita de uma versão anterior
não vale para a nova.

## Passo 7 — Pós-gate (sem nova pergunta)

Com o "aprovar":

1. **Gravar a aprovação, sempre (com ou sem empate):**
   `npx tsx scripts/weekly-shared-selection.ts --saturday {S} --confirm-suggestions`.
   Ele refaz a seleção com o cache de agora e as decisões gravadas e confere
   que ela é a mesma que o gate mostrou; grava as sugestões aceitas como
   escolha exata e o hash da seleção aprovada. **Exit ≠ 0 aqui para tudo**:
   nada de agendar, aprovar ou colar. Exit 2 = a seleção mudou depois do gate
   (kit-sync ou edição nova que mexeu nos itens): re-rodar o Passo 1 e levar
   a seleção nova ao gate. Com exit 0, re-rodar
   `select-linkedin-weekly.ts --shared-selection {arquivo} --require-approved`
   + render, para o `ln-selection.json` sair sem `pendingGroup` (#13035:
   exit 2 = a seleção não tem aprovação gravada, um `--pick`/`--swap`
   depois do `--confirm-suggestions`; gravar a aprovação de novo antes de
   colar).
2. Só depois do item 1 ok, em paralelo:
   - retro: `publish-weekly-social.ts --saturday {S} --mode both --shared-selection {arquivo} --schedule`
     (com `slotCurto` aplicado, #13822, ou slot vencido resolvido no Passo 0:
     duas chamadas em vez desta,
     `publish-weekly-social.ts --saturday {S} --mode highlights --time {HH:MM alternativo} --schedule`
     (ou `--day-offset N` no lugar de `--time`, quando a alternativa foi
     outro dia) e
     `publish-weekly-social.ts --saturday {S} --mode clicked --shared-selection {arquivo} --schedule`,
     porque `--time` com `--mode both` moveria também o clicked de `{D}` e
     `--day-offset` com `--mode both` é recusado)
     (Passo 4 de `/diaria-retro-semanal`, cujo trecho `passo-4` traz também o
     TikTok pela Buffer, Passo 4b: rodá-lo depois do `--schedule`; o `publish-weekly-social.ts`
     recusa com exit 2 se o replay da
     seleção com o cache de agora der outra seleção, se as URLs não baterem
     com o hash da aprovação, se o empate do clicked ainda for só
     sugestão, ou se o arquivo não tiver aprovação gravada (`--pick`/`--swap`
     depois do `--confirm-suggestions`, #13035); taxa que mudou sem mexer na seleção, como a sexta ainda
     acumulando clique, é só aviso). Sábado e domingo saem às 19:00 (grade
     fixa do #10305, cabeçalho "Horário fixo" de `/diaria-retro-semanal`);
     com o teste rotativo encerrado em 25/11/2026 não há registro de fim de
     semana a gravar em `data/social-schedule-rotation.jsonl`;
   - Stack: `npx tsx scripts/publish-circle-stack-scheduled.ts --approve --publish-monday {M}`
     (Passo 6 de `/diaria-stack`; com `scheduledRunPast: true`, não aprovar e
     dizer que o ciclo só sai com `/diaria-stack {M} --publish`). A aprovação
     também agenda o e-mail do Atualiza AI aos apoiadores Clube+ para o
     sábado 12:00 BRT do ciclo, ou para daqui a 5 min se já passou (#15391):
     guardar a linha "agendado para ..." para o Passo 8. Exit 1 com a
     aprovação gravada = o e-mail não foi agendado; o motivo vai literal ao
     Passo 8;
   - Claude em Dia: `npx tsx scripts/publish-claude-semanal-kit.ts --week {D} --send`
     (Passo 7 de `/diaria-claude-semanal`; a tabela de saídas dele vale
     inteira: exit 1 é incidente, mostrar ao editor e não reexecutar, e
     `--force` só depois de ele conferir o Kit). **Só roda se o Passo 5 do
     Claude em Dia terminou limpo** (sync da tag sem blast radius bloqueado,
     sem exit 2 de tag vazia, `problems` vazio): produto parado ali não
     recebe `--send` mesmo após "aprovar tudo"; vira exceção pendente no
     Passo 8, com `/diaria-claude-semanal {D}`, onde `--force-blast-radius`
     exige decisão do editor. A seleção compartilhada não toca este
     produto: o `--send` não roda se o item 1 sair com exit ≠ 0 (aí tudo
     volta ao gate); o exit do próprio `--send` segue só a tabela do Passo 7
     de `/diaria-claude-semanal`;
   - resumo dos apoiadores:
     `npx tsx scripts/publish-apoio-semanal-kit.ts --saturday {S} --send --sha {sha}`,
     com o `sha` da prévia mostrada no gate. **Só roda se o Passo 5 dele
     terminou limpo**; parado ali, é exceção pendente no Passo 8. O script
     recusa se o rascunho mudou depois da prévia: refazê-la e voltar ao gate.
     Sincroniza a tag, agenda o rascunho revisado para `{D}` 09:00 BRT (ou para
     daqui a 5 min, se já passou) e relê no Kit. `sem-destinatarios` = ninguém
     marcou o resumo: nada criado, e não é erro. Exit 2 = recusa antes de
     criar; exit 1 = incidente: mostrar a mensagem ao editor e não reexecutar
     antes de conferir Broadcasts no Kit.
3. Se `chromeAvailable: false`, não tentar o paste: marcar LinkedIn como
   pendente e gerar o handoff no Passo 8, sem nova pergunta.
   Se `chromeAvailable: true`, reaproveitar o paste e a auditoria do Passo 5.
   Comparar o HTML e título finais após o render do item 1 com a versão
   colada: confirmação de sugestão sem mudança no artigo não repete paste.
   Só se estiver defasado, executar novamente os Passos 8a a 8c de `/diaria-linkedin-semanal`
   e atualizar o Artifact com a auditoria; `ok: false` para a entrega do
   LinkedIn e envolve o editor, máximo 2 tentativas de correção. Auditoria
   anterior falha continua pendente, mesmo após o sim. Em ambos os casos,
   antes de entregar o post de feed:
   `weekly-feed-post-review.ts --cycle {cycle} --check`.

Com `--no-gates`: sem o item 1 (ninguém aprovou nada); só a retro do item
2, com `--allow-suggested-ties` no `--schedule` (o único lugar onde essa
flag é usada). Stack não é aprovada, o LinkedIn não é colado e o Claude em
Dia não é agendado (fica pendente com a prévia pronta, #15394). O resumo dos
apoiadores também não (#17315).

## Passo 8 — Lista única ao editor (Passo 9 do LinkedIn)

A skill termina aqui, com uma lista só:

- **Feito:** retro agendada (horário de cada modo e canais), Stack aprovada
  para segunda 06:00 (ou o motivo de não estar), e-mail do Atualiza AI aos
  apoiadores Clube+ agendado (horário BRT e broadcast; ou o motivo de não
  estar, #15391), Claude em Dia agendado
  (broadcast id, horário BRT, membros da tag, volume; ou `ja-enviado` da
  retomada), resumo dos apoiadores agendado (broadcast, horário BRT, membros;
  ou `sem-destinatarios`), artigo do LinkedIn colado e
  auditado no rascunho **somente se executado com auditoria aceita**, link do Artifact.
- **Falta à mão (#8031):** somente capa e agendamento do LinkedIn no fluxo
  com rascunho auditado. Entregar a capa (`data/weekly/{cycle}/04-d1-2x1.jpg`
  e, havendo vídeo, a imagem dele), o post de feed pronto para usar no
  agendamento (trocando o "@diar.ia.br" digitado pela página diar.ia.br na
  lista de menções do LinkedIn, item 4 do Passo 9 do LinkedIn, #13049, com a
  conferência `weekly-feed-post-mention-audit.ts` antes de agendar, #13261) e o horário de
  `social-schedule-rotation.ts --linkedin-article --date {M}`;
  registrar `--record ... --kind linkedin_article` depois de agendar.
  A conferência da menção e o `--record` a sessão faz sozinha, sem pedir
  aviso ao editor (#14421, itens 4 e 6 do Passo 9 do LinkedIn).
- **Task de conferência pós-publicação (#14421, item 7 do Passo 9 do
  LinkedIn), sempre que o artigo foi colado:** montar com
  `npx tsx scripts/linkedin-weekly-postpublish-check.ts --task-spec --date {M}`,
  criar com `mcp__scheduled-tasks__create_scheduled_task` (ou
  `mcp__scheduled-tasks__update_scheduled_task` se o taskId do ciclo já
  existir com outro horário), gravar o marcador com
  `npx tsx scripts/linkedin-weekly-postpublish-check.ts --mark-expected --date {M}`
  e informar ao editor o `taskId`, o horário do disparo e os avisos de modo
  de permissão e de app fechado. Os detalhes estão no item 7; sem Chrome
  (handoff para o Neo, abaixo), o prompt do handoff manda a sessão do Neo
  criar a task.
- **Exceções pendentes:** falha de paste/auditoria (desde o #15085 a menção
  "diar.ia.br" da abertura é texto puro e não gera mais ajuste manual da
  âncora); handoff sem Chrome;
  ou o que `--no-gates` deixou pendente (aprovação da Stack, paste do
  LinkedIn e agendamento do Claude em Dia, que sai com
  `/diaria-claude-semanal {D}` no gate dele); Claude em Dia pendente por
  "abortar" no gate ou por Passo 5 parado (blast radius, tag vazia), também
  com `/diaria-claude-semanal {D}`; Claude em Dia com registro
  ambíguo ou `--send` com exit 1/3; resumo dos apoiadores não agendado, com o
  motivo (para sair até domingo: refazer a prévia sem `--rebuild`, mostrar ao
  editor e, com o sim, rodar o `--send` do Passo 7 com o `sha` dela; a
  task `Diaria-Apoio-Semanal-Pendente` avisa por e-mail no sábado 18:00). Listar somente as exceções que de fato ocorreram.

### Handoff automático para o Neo sem Chrome (#13053)

Se o paste estiver pendente e `chromeAvailable: false`, entregar SEM o
editor precisar pedir um **prompt pronto para colar numa sessão do Neo**.
Gravar também em `data/weekly/{cycle}/_internal/ln-chrome-handoff.txt`.
Expandir `{cycle}`, `{M}`, todos os caminhos e o título com os valores
reais do ciclo; não entregar placeholders. Ler o título literal de
`headlines[0].title` em `_internal/ln-selection.json`. Usar este modelo:

```text
Retome apenas o paste do artigo do LinkedIn do pacote semanal {cycle}.
Leia CLAUDE.md e os Passos 8a-8c e 9 de /diaria-linkedin-semanal (só as
seções: npx tsx scripts/read-skill-section.ts --skill diaria-linkedin-semanal --section passo-8,passo-9),
bem como context/publishers/linkedin.md. Não re-renderizar, não refazer
seleção/escrita/passes e não agendar a retro nem aprovar a Stack de novo.
HTML final: I:\Meu Drive\diaria-studio-data\weekly\{cycle}\ln-{cycle}.html
Seleção: I:\Meu Drive\diaria-studio-data\weekly\{cycle}\_internal\ln-selection.json
Metadados: I:\Meu Drive\diaria-studio-data\weekly\{cycle}\ln-{cycle}.json
Capa: I:\Meu Drive\diaria-studio-data\weekly\{cycle}\04-d1-2x1.jpg
Título do artigo (literal): {headlines[0].title}
Confirme os arquivos sincronizados; se faltarem, pare e informe, sem gerar outros.
8a: abra pela página DA newsletter e confirme o destino no cabeçalho.
Confira se já há corpo colado antes de qualquer paste, para não duplicar.
8b: use o HTML final via ClipboardEvent com o sentinela <p>&nbsp;</p>.
Espere estabilizar. Retorno [BLOCKED] não autoriza colar de novo.
8c: extraia âncoras (texto, base e utm_content, sem href cru) e tamanho do
texto; monte pastedAnchors com o href da FONTE só quando texto, utm_content
E base (origem + caminho) baterem com a âncora da fonte; senão use a base
colada (âncora sem UTM: sem comparar a base, uma troca de destino passa
despercebida). Chame auditLinkedinPaste de
scripts/lib/linkedin-paste-audit.ts contra o HTML fonte sem sentinela. Confira TODAS as âncoras e UTMs,
sem presumir que o paste preservou os links. Desde o #15085 a menção
diar.ia.br da abertura é texto puro, sem âncora na fonte; o auto-link que o
LinkedIn cria nela é tolerado pela auditoria e não pede correção. Só com
HTML de render anterior ao #15085 (menção ainda linkada, #10385, #13049) o
WORDMARK_HREF_REWRITE_HINT aparece na menção, e aí segue como ajuste manual
documentado; TRAILING_WORDMARK_SPLIT_HINT se corrige como no 8c; outros erros param a entrega,
com no máximo 2 tentativas de correção conforme 8c. result.warnings (auto-link
de domínio em texto puro, #14850) não para a entrega: repasse no Passo 9 como
remoção manual do link. Não declarar auditado
sem executar a auditoria. Preencha o título diretamente no campo.
Pare no Passo 9: capa, imagem de vídeo quando houver e agendamento são
manuais (#8031). Entregue o resultado da auditoria e o ajuste da menção,
com a URL original completa para o editor conferir após salvar. Depois,
siga os itens 4, 6 e 7 do Passo 9 (#14421): conferência da menção pelo
diálogo, --record e a task de conferência pós-publicação (--task-spec,
create_scheduled_task, --mark-expected).
```

Incluir no prompt também o caminho Windows de `videoImagePath`, se houver
nos metadados (normalmente `video-04-d1-2x1.jpg`), e o post de feed já
revisado, após o `weekly-feed-post-review.ts --cycle {cycle} --check`.
Com `--no-gates`, explicitar que o pacote **não foi aprovado** e que o
prompt só pode executar o paste depois da aprovação do editor; entregar
handoff não autoriza a colagem. Em retomada com artigo já colado/publicado,
não gerar instrução para repetir o paste.

## O que muda em cada produto

**Ranking compartilhado** (`scripts/lib/weekly-shared-ranking.ts`):

- **Métrica:** a taxa de clique verificado que as duas skills já usavam,
  `(cliques verificados + cliques web) / aberturas únicas` da edição de
  origem, com a mesma exclusão comercial/própria. Nenhum número muda.
- **Regra de empate:** a do LinkedIn, para os dois recortes. Fora da banda
  de 1 clique a taxa decide; banda que cabe nas vagas entra inteira; banda
  maior que as vagas é decidida pela diversidade de dia quando cabe exato
  (#8817) e, se não couber, vai ao editor (#5109) com a sugestão do desempate
  editorial pré-marcada.
- **Retro clicked:** o empate maior que as vagas deixa de ser resolvido
  sozinho pelo desempate editorial (ângulo Brasil > implicação profissional >
  categoria, com a preferência do #10378); esse critério vira a sugestão que
  o editor confirma no gate. A diversidade de dia (#8817) passa a valer antes
  dele. A intro "mais lidas" só muda para a neutra quando há troca no gate.
- **LinkedIn:** a regra não muda. Muda a origem: as manchetes vêm do ranking
  compartilhado, e uma troca de destaque feita para o clicked vale aqui
  também.
- **Stack:** nada muda; a seleção dela não é por clique.
- **Claude em Dia (#15394):** nada muda no conteúdo, na janela, no horário
  (domingo 18:00) nem no público (Conselho e Núcleo); muda só o gate, que é
  o consolidado. Rodando na sexta, a coleta lê os feeds antes do fim da
  janela; o que sair depois entra na semana seguinte pela âncora
  `feedsFetchedAt` com a sobreposição de 48 h.
- **Skills isoladas:** sem `--shared-selection`, `publish-weekly-social.ts` e
  `select-linkedin-weekly.ts` seguem com a seleção própria de sempre.

## Premissa: cliques de sexta imaturos (#13022)

O pacote roda entre sexta e sábado, e a edição de sexta tem poucas horas de
clique. **Default adotado: aceitar e avisar no gate.** O ranking não
normaliza por idade nem exclui a sexta; o `shared-selection.json` traz a
idade do dado de clique por edição (`clickAge`), e as edições com menos de
48 horas (tipicamente a sexta) aparecem marcadas como imaturas no topo do
gate. O editor pode mudar essa
premissa depois (normalizar por idade ou tirar a sexta do ranking por
clique); a mudança mora em `weekly-shared-ranking.ts`.

## Casos de borda

- **Um produto falhou e os outros não:** siga com os outros e liste a falha
  no Passo 8; o retry é a skill isolada daquele produto.
- **`kit-sync` rodou depois:** se a seleção não mudou, os scripts seguem e
  só avisam a taxa nova. Se mudou, o script da seleção, o `--schedule` da
  retro e o `select-linkedin-weekly.ts --shared-selection` saem com exit 2:
  re-rodar o Passo 1 e voltar ao gate. Troca ou escolha gravada que deixou
  de valer também dá exit 2 (nada gravado); `--reset-overrides` recomeça do
  automático.
- **Troca de item empatado:** com o empate ainda só sugerido, a troca é
  recusada (resolva com `--pick` ou `--confirm-suggestions` antes); com o
  empate já decidido, a troca vale e o empate daquele produto sai do
  arquivo (a lista final é escolha do editor).
- **Semana curta:** o LinkedIn reduz as manchetes sozinho
  (`computeHeadlineCap`); a retro aborta abaixo de 4 itens e só segue com
  `--force-incomplete-week` confirmado pelo editor.
- **Sem nenhuma edição na janela:** `weekly-shared-selection.ts` sai com
  exit 1; reportar e parar.

---
name: diaria-artigo-especial
description: DESCONTINUADA em 01/12/2026 (#14533) — o Artigo Especial saiu dos níveis de apoio (#12613); os artigos publicados seguem no ar, mas produção e divulgação de artigo novo estão desligadas e os scripts de divulgação recusam sem `--forcar-descontinuado`. Histórico — produzia e divulgava um Artigo Especial (`especial.diar.ia.br/{ano}/{slug}/`). Produção (#9099, Etapas A-E, gate humano entre elas) — tema da votação dos apoiadores, briefing (fontes, estrutura, tese), rascunho em `data/artigo-especial/{ano}-{slug}/draft.md` iterado no chat com passada do humanizador, HTML no template dos artigos (`articles-src/{slug}.html` + registros), PR, deploy pelo `deploy-artigos.yml` e probe da URL. Divulgação (Passos 0-6) — post teaser no apoia.se, posts agendados no LinkedIn (página diar.ia.br D+1 09:30 BRT + perfil pessoal D+2 09:30 BRT — #6014), atualização + pin do box "Artigo Especial" (slot 2, desde #6748 — era slot 3, eliminado) da diária, e e-mail pros apoiadores R$10+ via Kit (#7659). Resumível pelo state file. A divulgação requer a máquina do editor (Claude in Chrome logado) — não roda no `300`. Uso — `/diaria-artigo-especial --slug {slug} [--ano AAAA] [--ciclo AAMM | --tema "..."] [--so-divulgacao] [--at ISO] [--skip apoiase,linkedin,box,email] [--dry-run] [--unpin]`.
---

> **DESCONTINUADA (#14533, 01/12/2026).** Decisão do editor de 30/11/2026
> (#12613): o Artigo Especial saiu dos níveis de apoio, junto com a sugestão
> de temas do Núcleo. **Não rodar esta skill.** Se for invocada, parar e
> informar isso ao editor, sem executar nenhum passo abaixo.
>
> - **Artigos publicados:** continuam acessíveis em especial.diar.ia.br
>   (decisão do editor de 01/12/2026). O gate (`workers/artigos`,
>   `ARTIGOS_ESPECIAIS_APOIO_THRESHOLD`) e o deploy (`deploy-artigos.yml`)
>   seguem como estão.
> - **Votação do tema:** continua, agora para o tema do mês (Manual de Bolso
>   e Hora Prática), em `/diaria-voto-tema`.
> - **Guard mecânico:** `publish-artigo-especial-kit.ts`,
>   `publish-artigo-especial-linkedin.ts`, `update-artigo-especial-box.ts`
>   (exceto `--unpin`) e `sync-apoio-especial-tag-kit.ts` saem com exit 2
>   (`scripts/lib/artigo-especial-descontinuado.ts`). `--forcar-descontinuado`
>   só com pedido explícito do editor.
>
> O texto abaixo fica como registro do fluxo antigo.

## Agenda de divulgação ciente da grade (#10819)

Esta regra substitui as menções abaixo a horários fixos de divulgação: os
horários antigos são preferências para posts NOVOS. Reusar o planner de
`scripts/divulgacao-slot-planner.ts` (2h entre posts da mesma conta, picos
07–09/12–14/18–21 BRT como palpite geral, sem dados por conta; janela 06–22).
A grade lê os stores diários (incluindo Reels/Shorts e collab do Instagram)
e GET /list do Worker, os agendados direto no Facebook (Graph API
`scheduled_posts`, por página habilitada) e a fila do X no Buffer
(`BUFFER_ACCESS_TOKEN`); cada fonte tem timeout de 10s e é fail-soft com
aviso. Stage 5 segue fixo conforme #10305. Não reagendar posts já registrados.
Mostrar os horários efetivos por conta e as premissas no gate; respeitar
avisos de grade incompleta. Não afirmar que todas as redes saem juntas.

`publish-artigo-especial-linkedin.ts --dry-run` já planeja os defaults da
página e do perfil. `--at` explícito preserva o override humano; não o use
para copiar o antigo default e assim contornar o planner. Mostrar o horário
planejado do perfil para o agendamento manual também.


# /diaria-artigo-especial

Cobre o ciclo inteiro de um Artigo Especial: a **produção** (Etapas A-E,
#9099 — do tema ao artigo no ar) e a **divulgação** (Passos 0-6, #5979).
Na divulgação, todo mês o artigo sai com 4 ações manuais repetidas pelo editor:
post teaser no apoia.se, posts agendados no LinkedIn (página + perfil),
e-mail pros apoiadores R$10+ (#7659) e atualização do box "Artigo
Especial" da diária pinado no slot 2 (desde
#6748 — era slot 3 até 29/08/2026, quando o #6748 eliminou o slot 3 da
rotação inteira; pinar no slot 3 hoje escreveria a config e reportaria
sucesso sem NENHUM efeito, porque `stitch-newsletter.ts` nunca mais
renderiza esse slot). **Trade-off aceito na troca para o slot 2**: o slot 2
só existe no gap D2/D3 — em edição de 2 destaques (#2343/#3369) o box do
Artigo Especial não aparece nessa edição, mesmo pinado (diferente do antigo
slot 3, que injetava sempre após o último destaque, independente da
contagem). Esta skill empacota as 4 ações num único playbook, com gate
humano único antes de qualquer publicação e state file por canal pra
resumir com segurança.

**Produção e divulgação, nesta ordem (#9099).** Até o #9099 a skill
pressupunha o artigo já deployado e nunca gerava o HTML — os três artigos
publicados até então (`o-agente`, `engenharia-de-ilusao`, `o-jev`) foram
escritos à mão em HTML (o último no PR #9225). Agora as Etapas A-E produzem
o artigo e só entregam pra divulgação depois que a URL pública responde com
ele. Artigo já publicado por fora (feito à mão, sem bloco `producao` no
state file) ou `--so-divulgacao` → pular direto pro Passo 0, como antes.

## Classificação de execução

`windows` → **Develop**, nunca Overnight (mesma regra do #5751 documentado em `CLAUDE.md`). O Passo 3 (apoia.se) exige
Claude in Chrome com o editor logado — sem navegador utilizável, a skill
inteira não fecha de ponta a ponta.
As Etapas A-E (produção) não precisam de navegador logado, mas têm gates
editoriais — rodam com o editor presente, em qualquer máquina com `data/`.

## Decisões já tomadas (editor, 23/08/2026 — não reabrir, issue #5979)

| Pergunta | Decisão |
|---|---|
| **Onde fica o rascunho do artigo** (#9099, editor 07/10/2026) | Markdown local `data/artigo-especial/{ano}-{slug}/draft.md`, iterado no chat como uma edição, com passada do `humanizador` antes do HTML. Formato: docstring de `scripts/lib/artigo-especial-draft.ts`. |
| **Como o artigo é publicado** (#9099, editor 07/10/2026) | **Por PR**: a skill gera `workers/artigos/articles-src/{slug}.html` (+ registros), abre o PR, e depois do merge o `.github/workflows/deploy-artigos.yml` publica. A skill confere com um probe HTTP que a URL responde com o artigo antes das 4 ações de divulgação. Nunca `wrangler deploy` à mão. |
| Conteúdo do post apoia.se | **CHAMADA, não recorte (revisto pelo editor 23/08/2026, 1ª execução ao vivo — substitui a decisão original de reaproveitar os `leadParagraphs`).** Título + 2 parágrafos curtos que despertem curiosidade + URL. O texto levanta uma tensão e para; o mecanismo/a tese fica no artigo, que é o que a pessoa vai lá buscar. Nunca o texto integral nem o conteúdo do paywall (`retrospectiva.diar.ia.br/AAMM`, `workers/retrospectiva` — canal separado). |
| Conteúdo dos posts LinkedIn | Mesma regra de chamada acima (editor, 23/08/2026): o post não entrega a tese completa no feed. Isca concreta (o caso real) + promessa do que o artigo responde, sem responder. |
| **Link do artigo no LinkedIn** | **NUNCA divulgar a URL direta de `especial.diar.ia.br` nos posts de LinkedIn** (editor, 23/08/2026; justificativa corrigida em #6014/#6013: o artigo é PÚBLICO e indexado de propósito — está no `sitemap.xml` com `robots.txt` liberando crawlers de IA. O que o tier R$10+ compra é antecedência, entrega por e-mail e arquivo, não exclusividade de leitura). O CTA fecha no apoia.se porque é lá que a conversão acontece, não porque o artigo seja inacessível. Os 2 posts de LinkedIn fecham com a linha literal `Apoie nosso trabalho e leia o artigo completo em: apoia.se/diaria` (frase do editor, não reescrever, não passar por Clarice/humanizador). Só `apoiase.md` leva a URL direta, porque ali o público já é apoiador. Vale pra qualquer canal público futuro (Facebook, Instagram, X): CTA aponta pro apoia.se, nunca pro artigo. |
| Conta(s) e horário LinkedIn | Página diar.ia.br (`webhook_target: "diaria"`) **D+1 09:30 BRT** (09:00 até 25/11/2026, #10305) e perfil pessoal (`webhook_target: "pixel"`) **D+2 09:30 BRT**, textos distintos (#6014 item 1 — o default único antigo D+1 17:30 colidia com o `d3` da edição diária no mesmo minuto). Agenda do dia na época: `09:00 especial-pagina | 09:45 d1 | 12:15 d2 | 17:15 d3`. Desde 25/11/2026 (#10305) a grade da diária é `09:00 um | 12:00 d2 | 18:00 d1 | 21:00 d3`, e a página foi para 09:30 para sair do minuto do Use Melhor (o planner #10819 não vê a grade do config em dia ainda sem store). |
| Box | Reescrever `data/snippets/artigo-especial-apoiadores.md` + pinar no slot 2 (`boxes_divulgacao.slot2` + `boxes_divulgacao_auto.pinned_slots: [2]` em `platform.config.json` — era slot 3 até o #6748 eliminá-lo, ver seção "Decisões já tomadas" acima). |
| **E-mail: íntegra ou chamada + link?** (#7659) | **Chamada + link**, e por impossibilidade técnica, não por gosto: o artigo é um documento web de 43–52 KB com `<style>`, CSS grid, infográficos e barra de progresso — não sobrevive a cliente de e-mail, e acima de ~102 KB o Gmail corta a mensagem (cortando o pixel de abertura junto). Mandar a íntegra entregaria um artigo quebrado E perderia a medição. |
| **E-mail: envio extra ou substitui a diária?** (#7659) | **Extra** — a diária do dia sai normal, mesma escolha da anual (#7569). Audiências diferentes (R$10+ × base inteira) e o volume é de 1 e-mail a mais por mês pra algumas dezenas de pessoas que pagam justamente por ele. |
| **E-mail: unificar com a Retrospectiva do Mês?** (#7659) | **Não** — dois envios distintos, com audiências distintas: Retrospectiva do Mês é recompensa a partir do Clube desde o #12613 (R$10+, tag `apoio-retrospectiva`, renomeada de `apoio-mensal` no #7867 item 4; até 30/11/2026 era Conselho/Núcleo), Artigo Especial é do Clube (R$10+, tag `apoio-especial`). Os conjuntos hoje coincidem, mas os envios seguem distintos: conteúdo e calendário diferentes, e cada recompensa pode mudar de nível sozinha. |
| Visibilidade apoia.se | **Restrito a apoiadores R$10+ (revisto pelo editor 23/08/2026, 1ª execução ao vivo — substitui "público").** Motivo: `data/snippets/artigo-especial-apoiadores.md` vende o Artigo Especial como benefício de R$10+/mês; post público entregaria o benefício a quem não paga no mesmo instante. A restrição é do POST — o artigo em si segue público em `especial.diar.ia.br` (o canal com paywall continua sendo outro: `retrospectiva.diar.ia.br/AAMM`, `workers/retrospectiva`). Consequência no texto: o `apoiase.md` fala com quem JÁ apoia, sem CTA de conversão. |

## Argumentos

- `--slug` **obrigatório** — nunca inferido (mesma regra de todas as
  `/diaria-*`: data/identificador sempre explícito). Única exceção: a 1ª
  chamada de um artigo novo com `--ciclo`, em que a Etapa A sugere o slug a
  partir do tema e o editor confirma no Gate A.
- `--ciclo AAMM` — ciclo da votação de tema (`/diaria-voto-tema`) de onde a
  Etapa A lê o vencedor.
- `--tema "..."` — tema dado direto (artigo fora do ciclo de voto); vence
  `--ciclo`.
- `--so-divulgacao` — pula as Etapas A-E (artigo já publicado por fora) e
  começa no Passo 0. Sem a flag, artigo cujo state file não tem bloco
  `producao` e cujo `public/{ano}/{slug}/index.html` já existe é tratado do
  mesmo jeito (os artigos feitos à mão antes do #9099).
- `--ano AAAA` — default: ano corrente.
- `--at ISO` — horário do agendamento LinkedIn quando quiser os DOIS
  canais no mesmo instante. Default (#6014 item 1): cada canal tem o seu —
  **página D+1 09:30 BRT, perfil D+2 09:30 BRT**, via
  `scripts/lib/artigo-especial-schedule.ts::resolveArtigoEspecialScheduledAts`
  (reusa `computeScheduledAt`, não reimplementa — ver docstring do módulo).
  Imprimir os horários assumidos em destaque quando `--at` for omitido
  (banner, regra #5321 do `CLAUDE.md`).
- `--skip apoiase,linkedin,box,email` — pula canal(is) especificados (mesmo
  padrão `--skip` do Stage 5 diário).
- `--dry-run` — gera os 4 textos, mostra tudo, não publica/agenda/grava
  nada. Para no gate humano (Passo 2 abaixo).
- `--unpin` — só remove o `2` de `boxes_divulgacao_auto.pinned_slots`
  (`platform.config.json`) — usar quando o artigo envelhecer e o slot 2
  deve voltar pro auto-select por cliques (#4626). Não mexe em nenhum outro
  canal; ignora `--slug`/`--ano` (não precisa do artigo).
- `--force` — reexecuta um canal já `done` no state file (ver Passo 0).

## Produção — Etapas A-E (#9099)

As etapas rodam em ordem, cada uma termina num **gate humano** (A-C) ou num
fato externo conferido por script (D-E), e cada uma é gravada no bloco
`producao` do mesmo `published.json` dos canais
(`scripts/lib/artigo-especial-state.ts` — `PRODUCAO_ETAPAS`,
`nextProducaoEtapa`, `withProducaoEtapa`). Gravar é sempre pelo CLI, nunca
editando o JSON à mão (mesma razão do `mark-artigo-especial-channel.ts`):

```bash
npx tsx scripts/artigo-especial-producao.ts status --ano {ano} --slug {slug}
npx tsx scripts/artigo-especial-producao.ts mark --ano {ano} --slug {slug} \
  --etapa {tema|briefing|rascunho|html|pr|publicado} --status {done|failed} \
  [--url ...] [--reason "..."] [--tema "..."]
```

**Resume**, nesta ordem:

1. **Artigo feito por fora?** `--so-divulgacao`, OU o state file não tem
   bloco `producao` E `workers/artigos/public/{ano}/{slug}/index.html` já
   existe (os artigos escritos à mão antes do #9099) → Passo 0 direto. Esta
   checagem vem ANTES do `status`, que para esses artigos responderia
   "próxima etapa: tema" e recomeçaria a produção de um artigo já no ar.
2. Senão, `status`: a skill retoma da etapa que ele aponta como próxima.
   `produção concluída` → Passo 0.

`done` fora de ordem é recusado pelo script (nenhum PR sai de um rascunho
que o editor não aprovou), e refazer uma etapa já `done` (ex.: o editor
pede outra tese depois do HTML) **apaga todas as posteriores** — refazer o
`rascunho` invalida `html`, `pr` e `publicado`: o HTML de um rascunho velho
não vale para o novo. `failed` é sempre retentável. `mark` recusa gravar
se o `published.json` estiver ilegível (conserte à mão antes: a leitura
tolerante o trataria como vazio e a escrita apagaria os canais).

**Onde o state mora.** Sempre no `data/` do checkout PRINCIPAL (a junction
do OneDrive). Todo `mark`, `status` e `probe --mark` roda com cwd no
checkout principal — nunca num worktree, cujo `data/` é outro diretório (ou
nem existe) e esconderia o progresso do próximo resume.

**Gates A-C são perguntas legítimas** (critérios 2 e 4 de "Perguntar é
exceção", `CLAUDE.md`): tema, tese e texto mudam o que o apoiador lê, e cada
resposta muda o trabalho seguinte. `AskUserQuestion` falhando → halt banner
(#3938). Fora dos gates, decidir e registrar a premissa.

### Etapa A — tema e slug

1. **Tema.** Com `--tema "..."`, usar o texto dado (artigo fora do ciclo de
   voto). Senão, com `--ciclo AAMM`, ler o resultado da votação
   (`/diaria-voto-tema`):

   ```bash
   npx tsx scripts/voto-tema-stats.ts --ciclo {AAMM} --json > {scratchpad}/stats.json
   npx tsx scripts/artigo-especial-producao.ts tema --stats-json {scratchpad}/stats.json \
     --ballot data/artigo-especial/votacao/{AAMM}/ballot.json
   ```

   O 2º comando (`lib/artigo-especial-tema.ts::resolveTemaVencedor`) recusa
   votação aberta, empatada ou sem voto (exit 2, a mensagem traz o comando
   que destrava — fechar/forçar vencedor é do `voto-tema-close.ts`, nunca
   desta skill) e devolve título, descrição da cédula e um **slug sugerido**
   (`suggestSlug`). Sem `--tema` e sem `--ciclo` → halt banner pedindo um
   dos dois.

2. **Slug.** `--slug` passado vence; senão vale a sugestão. O slug vira URL
   pública e não muda depois do deploy — por isso entra no gate.

3. **Gate A**: tema + slug + ano. Aprovado →
   `mark --etapa tema --status done --tema "{tema}"`.

### Etapa B — briefing (fontes, estrutura, tese)

Pesquisa feita pelo top-level (WebSearch/WebFetch; dados do próprio projeto
quando o tema é sobre a diar.ia.br, como no `o-jev`), gravada em
`data/artigo-especial/{ano}-{slug}/briefing.md`:

- **Tese** — a frase que o artigo defende, em 1-2 linhas.
- **Estrutura** — abertura (lede) + 4-7 seções com 1 linha cada; marcar qual
  é a 1ª (o teaser público vai até ela, o resto é dos apoiadores — a 1ª
  seção precisa se sustentar sozinha e deixar a pergunta aberta).
- **Fontes** — URLs primárias abertas e conferidas (sem agregador, sem
  paywall marcado como acessível — `context/editorial-rules.md`), e para
  cada número que o texto vai citar, de onde ele sai.
- **O que falta** — dado que só o editor tem (medição interna, opinião,
  história pessoal). Os artigos são em 1ª pessoa do Pixel.

**Gate B**: o editor aprova, ajusta ou troca a tese. Aprovado →
`mark --etapa briefing --status done`.

### Etapa C — rascunho (`draft.md`), iterado como uma edição

1. **Escrita: 1 dispatch** de `adhoc-opus-low` (agent dedicado,
   `claude-opus-5-5` + `effort: low` no frontmatter, #9081):

   ```
   Agent(subagent_type="adhoc-opus-low", prompt=<
     Escreva o Artigo Especial descrito em data/artigo-especial/{ano}-{slug}/briefing.md
     (aprovado pelo editor) em data/artigo-especial/{ano}-{slug}/draft.md.
     Formato do arquivo: docstring de scripts/lib/artigo-especial-draft.ts
     (frontmatter titulo/dek/slug/ano/data/capa_alt, 1º parágrafo = lede,
     seções "## ", fontes em "## Fontes ..."). Siga a estrutura e a tese do
     briefing; só afirme o que as fontes do briefing sustentam. Tom e
     extensão: leia workers/artigos/articles-src/o-jev.html como referência
     (1ª pessoa do Pixel, ~9 min de leitura, frases curtas, sem jargão sem
     explicação). Regras de context/editorial-rules.md valem (sem seta,
     sem markdown no texto que chega ao leitor além do formato do draft).
     O dek tem 1-2 frases e serve de og:description. capa_alt descreve a
     ilustração que você propõe em data/artigo-especial/{ano}-{slug}/capa-prompt.md.
     Formato do capa-prompt.md (é o que scripts/image-generate.ts --editorial
     lê, igual aos _internal/02-d{N}-prompt.md da diária): só a DESCRIÇÃO DA
     CENA, em texto corrido, 1 parágrafo, uma cena concreta que traduza a
     tese. Sem título, sem lista, sem markdown (o script remove negrito/
     heading/link e junta as linhas). Não escreva estilo nem proporção: o
     script acrescenta o sufixo Van Gogh impasto e o 2:1 sozinho. Nunca
     resolução em pixels, nunca Noite Estrelada.
   >)
   ```

2. **Passada do humanizador** (decisão do editor, 07/10/2026) sobre o corpo
   inteiro do `draft.md` — `Skill("humanizador", ...)`, passada completa
   (todos os padrões, não amostra), preservando o frontmatter e as linhas
   `## ` como estão. Depois `mcp__clarice__correct_text` parágrafo a
   parágrafo, aceitando as sugestões depois de salvar as sugestões em `{S}.json` (array `[{from,to,...}]`), rodar `npx tsx scripts/clarice-filter.ts --suggestions {S}.json --out {S}-filtrado.json` e aplicar só o filtrado (ruído do MCP, #11798; exit ≠ 0 = não aplicar, avisar o editor); mesma disciplina do Stage 2, #4514),
   exceto as que quebram marca, nome próprio ou a sintaxe do draft.

3. **Iteração no chat.** Mostrar o texto ao editor e iterar como uma edição
   (não como PR): ele pede ajustes, a skill aplica no `draft.md` e mostra de
   novo. O editor pode editar o arquivo direto — reler antes de cada ajuste
   e editar **cirurgicamente** (#495), nunca reescrever o arquivo inteiro
   por cima de uma edição dele. Ajuste grande de texto → nova passada do
   humanizador só no trecho reescrito.

4. **Gate C**: "rascunho aprovado". → `mark --etapa rascunho --status done`.
   Pedido de ajuste depois disso (inclusive já na Etapa D ou E) é refazer a
   Etapa C: o `mark` invalida `html`, `pr` e `publicado` sozinho (ver os
   casos de PR aberto/mergeado em "Casos de borda").

### Etapa D — HTML no template dos artigos + capa

0. **Branch PRIMEIRO, no checkout principal** (é lá que está o `data/` com o
   `draft.md` e o state). Antes de copiar qualquer coisa para `workers/`:

   ```bash
   git fetch origin && git checkout -b artigo-especial/{ano}-{slug} origin/master
   ```

   Checkout principal sujo de outra sessão → não trocar de branch; halt
   banner pedindo ao editor para liberar o checkout. Nunca um worktree: o
   render leria o `draft.md` e o `mark` gravaria o state no `data/` errado.

1. **Capa** (2:1, obrigatória — o teste `artigo-especial-registry-sync-9226`
   reprova artigo gateado sem `capa.jpg`):

   ```bash
   npx tsx scripts/image-generate.ts --editorial data/artigo-especial/{ano}-{slug}/capa-prompt.md \
     --out-dir data/artigo-especial/{ano}-{slug}/ --destaque d1 --ratio 2x1
   mkdir -p workers/artigos/public/{ano}/{slug}
   cp data/artigo-especial/{ano}-{slug}/04-d1-2x1.jpg workers/artigos/public/{ano}/{slug}/capa.jpg
   # #12226: o image-generate não grava mais o 1:1 — a capa quadrada sai do 2:1
   npx tsx scripts/crop-resize.ts data/artigo-especial/{ano}-{slug}/04-d1-2x1.jpg \
     workers/artigos/public/{ano}/{slug}/capa-quadrada.jpg --width 800 --height 800
   ```

   Mostrar a capa ao editor junto com o resultado do passo 2 (não é um gate
   à parte).

2. **Conversão**, na branch do passo 0:

   ```bash
   npx tsx scripts/render-artigo-especial-html.ts --ano {ano} --slug {slug} --dry-run
   npx tsx scripts/render-artigo-especial-html.ts --ano {ano} --slug {slug}
   ```

   Faz de uma vez o que o PR #9225 fez à mão: escreve
   `workers/artigos/articles-src/{slug}.html` no template dos artigos
   existentes (CSS base extraído do artigo mais recente, menu global,
   masthead, capa, sumário, `<p class="lede">`, seções `h3.sect`, fontes,
   JSON-LD, marcador `<!-- ESPECIAL:GATE_CUT -->` antes da 2ª seção ou onde
   o draft tiver `<!-- corte -->`); registra o artigo em `ARTICLES`,
   `GATED_ARTICLES`, `run_worker_first`, `public/index.html` e
   `public/sitemap.xml`; gera o teaser e o `{slug}-full.generated.ts`; e
   relê a fonte com o mesmo `parseArtigoMetaHtml` da divulgação. Exit 2 =
   rascunho/capa/âncora inválidos, slug já usado em outro ano, ou HTML sem
   exatamente 1 marcador de corte (a mensagem diz qual). O CSS base vem do
   último artigo de `ARTICLES` que não seja este (`--reference slug` para
   outro). Corte explícito só vale dentro da 1ª seção: mais tarde que isso o
   teaser público entregaria o artigo pago. Componente próprio
   do artigo (tabela, infográfico) entra no `draft.md` como bloco HTML cru.

3. **Conferência local**: `npx tsx scripts/build-artigo-especial-teaser.ts --check`
   (sem drift) e os testes do Worker de artigos
   (`npx tsx --test test/artigo-especial-registry-sync-9226.test.ts test/artigo-especial-teaser-drift.test.ts test/artigos-sitemap-5126.test.ts test/site-global-nav-8497.test.ts`).
   Abrir `workers/artigos/public/{ano}/{slug}/index.html` (teaser) no
   navegador e mostrar ao editor. → `mark --etapa html --status done`.

### Etapa E — PR, deploy e probe

1. **PR** com os 8 arquivos (+ capas) do passo D2. `git add` só deles —
   nunca `-A` (`data/` não entra):

   ```bash
   gh pr create --title "Artigo Especial {AAMM}: {título curto}" --body "..."
   ```

   → `mark --etapa pr --status done --url {URL do PR}`. Review automatizado
   + merge seguem a regra geral de sessão interativa (#5251): review limpo
   + CI verde → mergear. Esta skill **nunca** roda `wrangler deploy` à mão.

2. **Deploy**: o merge dispara `.github/workflows/deploy-artigos.yml`
   (push em `workers/artigos/**`). Acompanhar:
   `gh run list --workflow deploy-artigos.yml -L 3`. O job pode sair verde
   tendo **pulado** o deploy (guard de KV placeholder) — por isso o passo 3
   não confia no status do job.

3. **Probe**:

   ```bash
   npx tsx scripts/probe-artigo-especial.ts --ano {ano} --slug {slug} --attempts 10 --interval 30 --mark
   ```

   Exige 200 + `og:url` deste artigo + o bloco do gate (`especial-gate-cta`)
   — prova de que é o teaser gerado que está no ar, não cache velho nem o
   artigo completo vazando (`lib/artigo-especial-probe.ts`). `--mark` grava
   a etapa `publicado` (`done`, ou `failed` com o motivo). Falhou → halt
   banner com o motivo; **não seguir para a divulgação** com o artigo fora
   do ar (o post do apoia.se publica na hora).

4. Produção concluída → seguir para o Passo 0 na mesma sessão, com o
   checkout em `master` atualizado (o Passo 0 lê
   `workers/artigos/public/{ano}/{slug}/index.html` do disco). O preflight
   relê o artigo publicado, então nada do que veio antes precisa ser
   repassado.

## Divulgação — Passos 0-6

Artigo no ar (Etapa E `done`, ou publicado por fora). Daqui em diante o
fluxo é o mesmo de antes do #9099.

## Passo 0 — preflight

1. **Capacidade de navegador** (#5209): `npx tsx scripts/lib/browser-capability.ts`.
   - `unavailable`/`unknown` → HALT (a menos que `--skip apoiase` cubra o
     único canal que precisa de Chrome):
     ```
     npx tsx scripts/render-halt-banner.ts \
       --stage "diaria-artigo-especial — Passo 0" \
       --reason "sem navegador utilizável nesta máquina (sem DISPLAY/WAYLAND_DISPLAY ou sem binário de browser)" \
       --action "esta skill precisa de navegador logado (Claude in Chrome) para o canal apoia.se; rode na máquina do editor, ou passe --skip apoiase"
     ```
     Aguardar resposta explícita antes de prosseguir (#738/#3938).
   - `available` → prosseguir.

2. **Metadados do artigo.** Resolver
   `workers/artigos/public/{ano}/{slug}/index.html` e extrair via
   `scripts/lib/artigo-especial-meta.ts::readArtigoMeta` — `{title,
   description, url, image, datePublished, h1, leadParagraphs}`. Arquivo
   ausente → erro claro: `"Artigo não encontrado em
   workers/artigos/public/{ano}/{slug}/index.html — produza o artigo pelas
   Etapas A-E (ou atualize o checkout pra master, se o PR já mergeou)."`

3. **Confirmar que o Worker está servindo o artigo ao vivo.**
   `npx tsx scripts/probe-artigo-especial.ts --ano {ano} --slug {slug} --attempts 1`
   (200 + `og:url` + bloco do gate, #9099). Quem veio da Etapa E já passou
   por ele; aqui ele cobre o artigo publicado por fora. Falha → halt, aponta
   pra Etapa E (run do `deploy-artigos.yml`).

4. **Mural do apoia.se ANTES de criar post (#6014 item 3).** O guard de
   idempotência abaixo só enxerga o que ESTA skill fez — um post publicado
   à mão pelo editor é invisível pra ela. Antes do Passo 3 (apoia.se),
   abrir a aba `Posts no Mural` da campanha e procurar o post do mês.
   Já existe? **Editar aquele** (preserva URL e timestamp) em vez de criar
   outro — mesma classe do "publicação manual exige refresh-dedup" da
   Beehiiv registrada no `CLAUDE.md`.

5. **Guard de idempotência.** State file
   `data/artigo-especial/{ano}-{slug}/published.json`
   (`scripts/lib/artigo-especial-state.ts` — `readArtigoEspecialState`,
   `decideChannelAction` por canal: `apoiase`, `linkedin_pagina`,
   `linkedin_perfil`, `box`, `email`). Canal já `done` sem `--force` é pulado
   nos Passos 3-5 (log, não erro). `--force` reexecuta.

6. **Resolver o `--at`.** Se `--at` foi passado, validar com
   `validateExplicitAt` (ISO parseável, futuro) — vale pros dois canais.
   Se omitido, resolver via `resolveArtigoEspecialScheduledAts(config)`
   (default #6014, revisto no #10305: página D+1 09:30 BRT, perfil D+2 09:30 BRT) e imprimir
   o banner dos defaults aplicados.

## Passo 1 — gerar os 4 textos (agente, 1 dispatch)

Dispatch de **1** subagente `adhoc-opus-low` (agent dedicado, `model: claude-opus-5-5` +
`effort: low` no frontmatter — o Agent tool não aceita `effort`, #9081; #2019/#8941 — subagente ad-hoc sempre com model
explícito), a partir dos metadados do Passo 0 (`title`, `description`,
`leadParagraphs`, `url`):

```
Agent(subagent_type="adhoc-opus-low", prompt=<
  Gere 4 textos a partir deste artigo especial (metadados abaixo). Nunca
  invente fatos além do que os metadados sustentam.

  Os 3 são CHAMADA, não recorte (editor, 23/08/2026 — ver tabela de
  decisões): despertam curiosidade e param antes do prêmio. Não copie nem
  parafraseie os leadParagraphs, e não entregue a tese/o mecanismo no
  próprio post — é isso que a pessoa vai buscar no artigo. Os títulos das
  seções (`<h3 class="sect">` do HTML) são ótimos ganchos de PROMESSA:
  citam o que o artigo responde sem revelar a resposta. Nada de clickbait
  vazio — o gancho é concreto, o interesse vem do fato real ser estranho.

  1. apoiase.md — chamada pública: título do artigo + 2 parágrafos curtos
     de chamada + URL.
  2. linkedin-pagina.md — voz institucional diar.ia.br (3ª pessoa), CTA
     pra apoia.se/diaria + link do artigo. Formato de post LinkedIn comum
     (ver context/publishers/linkedin.md seções 1-8 pro tom esperado).
  3. linkedin-perfil.md — 1ª pessoa (voz do Pixel), mesmo CTA, mais pessoal
     (mesmo espírito do post_pixel do Stage 6 diário).
  4. email.md — chamada pro e-mail que vai SÓ pra quem apoia R$10+ (#7659).
     Fale com quem JÁ apoia: sem CTA de conversão, sem "assine", sem
     explicar o que é a diar.ia.br. 2 parágrafos, mesmo espírito do
     apoiase.md — e NÃO repita o texto dele palavra por palavra: as duas
     superfícies alcançam a mesma pessoa no mesmo dia. Não termine com a
     URL: o e-mail tem botão próprio (o render descarta o parágrafo que for
     só a URL, e ficaria um e-mail com o link pedido duas vezes).

  Metadados: {title, description, url, image, leadParagraphs}
  Escreva os 4 arquivos em data/artigo-especial/{ano}-{slug}/.
>)
```

Depois, para os 4 arquivos:

```
Skill("humanizador", "Humanize este texto em português, mantendo o sentido: <texto>")
```

e:

```
mcp__clarice__correct_text(<texto humanizado>)
```

Aplicar todas as sugestões da Clarice incondicionalmente, após salvar as sugestões em `{S}.json` (array `[{from,to,...}]`), rodar `npx tsx scripts/clarice-filter.ts --suggestions {S}.json --out {S}-filtrado.json` e aplicar só o filtrado (ruído do MCP, #11798; exit ≠ 0 = não aplicar, avisar o editor) (mesma disciplina
do Stage 2 diário — #4514), exceto sugestão que corrompa marca/identificador
técnico. Gravar o texto final (humanizado + corrigido) de volta nos 4
arquivos.

**Isenção do `--skip`**: se `--skip apoiase` (ou `linkedin`, ou `email`),
ainda assim gerar o texto correspondente é opcional — pular a geração de um canal que já
será pulado nos Passos 3-4 evita trabalho descartado. `box` não usa nenhum
dos 4 arquivos (o gancho do box vem separado, ver Passo 5).

## Passo 2 — gate humano único

Mostrar ao editor de uma vez (critério 1 de "Perguntar é exceção",
`CLAUDE.md`): o post do apoia.se publica em conta pública **na hora**
(irreversível) — mesmo LinkedIn/box sendo reversíveis (agendamento 24h+,
arquivo local), os 3 saem do mesmo comando, então o gate cobre os 3 juntos.

```
📄 Artigo Especial — {title} ({url})

Apoia.se (teaser, publica AGORA se aprovado):
{apoiase.md}

LinkedIn página (agenda {--at resolvido}):
{linkedin-pagina.md}

LinkedIn perfil (agenda {--at resolvido}):
{linkedin-perfil.md}

Box (slot 2, pinado até --unpin — só aparece em edição de 3 destaques, #6748):
{preview do box com título/gancho}

E-mail (RASCUNHO no Kit, audiência = tag {kit_artigo_especial.audience_tag}, N membros):
{email.md}

Aprovar os 4? sim / ajustar {canal} / abortar
```

O e-mail entra no MESMO gate mesmo sendo reversível (o broadcast sai sempre
como rascunho, e o disparo é ação humana no painel): o texto é o que o
apoiador vai ler, e revisá-lo aqui evita uma 2ª passada de revisão no Kit.

`AskUserQuestion` falhando → halt banner (#3938), nunca prosseguir sem
resposta. `--dry-run` para aqui, sem publicar nada.

## Passo 3 — apoia.se (Claude in Chrome, top-level)

Canal `apoiase` — pulado se `--skip apoiase` ou já `done` sem `--force`.

Seguir `context/publishers/apoia-se.md` (fluxo mapeado ao vivo em 23/08 e
30/09/2026, #9258). Se a UI tiver mudado, atualizar o playbook na mesma
sessão.

**Gravar o resultado é SEMPRE via `scripts/mark-artigo-especial-channel.ts`
— nunca escrever `published.json` manualmente (achado #5988/type-design-
analyzer, PR #6000: sem um script determinístico, o guard deste canal
existia só como instrução em prosa, com zero enforcement — a mesma classe de
bug já corrigida pro canal `box` nesta mesma PR, mas com blast radius maior
aqui, porque `apoiase` posta numa conta PÚBLICA e irreversível).**

Falha aqui:
```bash
npx tsx scripts/mark-artigo-especial-channel.ts --ano {ano} --slug {slug} \
  --channel apoiase --status failed --reason "{motivo — ex: DOM do painel mudou, ver X}"
```
**continua** pros outros canais (fail-soft por canal, mesma disciplina do
Stage 5 diário) — nunca aborta a skill inteira por causa de um canal.

Sucesso:
```bash
npx tsx scripts/mark-artigo-especial-channel.ts --ano {ano} --slug {slug} \
  --channel apoiase --status done --url "{URL do post publicado}"
```

## Passo 4 — LinkedIn

**PÁGINA via script; PERFIL à mão (#6014 item 2).** O Worker REJEITA
`webhook_target=pixel` + `action=post` (`workers/linkedin-cron/src/index.ts`,
"supports only action='comment'") — o cenário Make do editor só faz comment,
então o post standalone no perfil pessoal NUNCA foi executável por script.
Não tente despachar o perfil pelo script: vai falhar sempre.

1. **Página (script determinístico):**

```bash
npx tsx scripts/publish-artigo-especial-linkedin.ts \
  --dir data/artigo-especial/{ano}-{slug} \
  --only pagina \
  [--at {ISO}] [--force]
```

   `--at` omitido = horário planejado da página (#10819), usando D+1
   09:30 BRT como preferência; mostrar o banner e as premissas no gate.

2. **Perfil (manual, composer do LinkedIn):** agendar o texto de
   `data/artigo-especial/{ano}-{slug}/linkedin-perfil.md` para **o horário do perfil calculado pelo planner
   no dry-run** (preferência D+2 09:30 BRT) no composer nativo (funcionou bem na 1ª execução, 23/08). Depois,
   marcar o canal como feito:
   `npx tsx scripts/mark-artigo-especial-channel.ts --ano {ano} --slug {slug}
   --channel linkedin_perfil` (ou equivalente do state file).

   Alternativa futura a decidir (#6014): virar **comment** no post da página
   (o Worker suporta hoje) em vez de post standalone — decisão de produto,
   não implementar por conta própria.

Canal `linkedin_pagina`/`linkedin_perfil` é pulado individualmente se
`--skip linkedin` ou já `done` sem `--force` (guard por canal).

Reusa `dispatchEntry` (`scripts/publish-linkedin.ts`, sem modificação) — 2
chamadas, `webhookTarget: "diaria"`/`"pixel"`, `action: "post"`, `subtype:
"main"`, `imageUrl` = `og:image` do artigo (derivado automaticamente via
`scripts/lib/artigo-especial-meta.ts`, sem precisar passar `--image-url`).
**Fail-fast**: se o Worker LinkedIn (`DIARIA_LINKEDIN_CRON_URL`/`_TOKEN`)
não estiver configurado, o script aborta os **2** dispatches antes de
despachar qualquer um — `webhook_target=pixel` (perfil) não tem fallback
Make, e publicar só a página sem o perfil (metade do anúncio) sem o editor
perceber é pior que abortar os 2 (ver docstring do script).

Grava o detalhe de cada dispatch (`worker_queue_key`, `route`,
`scheduled_at`) em `data/artigo-especial/{ano}-{slug}/linkedin-published.json`
(formato `SocialPublished`, mesmo de `06-social-published.json` — reconciliado
automaticamente contra o Worker via `verify-social-worker-dispatch.ts`
depois do dispatch) e o status agregado por canal em `published.json`.

## Passo 4b — e-mail pros apoiadores R$10+ (Kit, rascunho)

Canal `email` (#7659) — pulado se `--skip email` ou já `done` sem `--force`.

Fecha o buraco que a issue nomeia: o Artigo Especial é vendido na apoia.se
como recompensa do tier **Apoiador (R$10/mês)** com "entrega por e-mail", e
até aqui e-mail nenhum existia — quem apoiava descobria o artigo pelo post no
apoia.se ou pelo box da diária, ou não descobria.

**Audiência.** Tag `kit_artigo_especial.audience_tag` (`platform.config.json`),
projeção do custom field `apoio_nivel` pros níveis de R$10+ — o MESMO
conjunto que o gate da web usa (`ARTIGOS_ESPECIAIS_APOIO_THRESHOLD`), nunca
uma 2ª lista. Tag **separada** da `apoio-retrospectiva` (Retrospectiva do
Mês, renomeada de `apoio-mensal` no #7867 item 4; R$10+ desde o #12613, era
R$25+): os conjuntos hoje coincidem, mas cada recompensa pode mudar de nível
sozinha, e colapsar as duas tags amarraria uma à outra em silêncio.

Antes do 1º envio de cada mês (ou sempre que houver dúvida de que a
audiência está fresca), na ordem:

```bash
npx tsx scripts/sync-apoio-nivel-kit.ts --push          # apoia.se → apoio_nivel
npx tsx scripts/sync-apoio-especial-tag-kit.ts          # dry-run: confira o diff
npx tsx scripts/sync-apoio-especial-tag-kit.ts --push   # apoio_nivel → tag
```

Rodar o 2º antes do 1º numa virada de mês projeta o estado velho. O sync é
dry-run por padrão, verifica cada mutação por releitura (nunca confia no 2xx
do Kit) e recusa o push inteiro se as remoções passarem de 30% da tag
(`--force-blast-radius` é a decisão consciente).

**Criar o rascunho:**

```bash
npx tsx scripts/publish-artigo-especial-kit.ts --ano {ano} --slug {slug} --dry-run
npx tsx scripts/publish-artigo-especial-kit.ts --ano {ano} --slug {slug}
```

O broadcast sai **sempre como rascunho** (`send_at: null`) e `public: false`
— test email, conferência visual e disparo continuam sendo ação humana no
painel do Kit (Broadcasts → Drafts). O script recusa criar qualquer coisa se
a tag não resolver ou estiver vazia (filtro ausente no Kit significa a base
INTEIRA, #6126) e **relê o broadcast pra conferir o `subscriber_filter`
aplicado** — o 2xx da criação não é prova de que o filtro pegou.

**A conferência de audiência tem 3 desfechos, e 2 deles param o canal:**

| `audienceVerification.status` | O que significa | O que o script faz |
|---|---|---|
| `confirmed` | a API ecoou exatamente o filtro enviado | canal `email` vira `done` |
| `diverged` | ecoou OUTRO filtro — no pior caso a base inteira | erro, canal `failed` |
| `unconfirmed` | a releitura não respondeu (1 retentativa) ou não trouxe o campo | erro, canal `failed` |

`unconfirmed` também para de propósito: este passo é o único do fluxo sem
gate humano depois, e tratar "não sei" como "confirmado" aqui seria aceitar
em silêncio uma audiência não conferida. Nos dois casos o rascunho **existe**
e o id fica gravado — o que falta é olho humano no painel antes de disparar,
e uma reexecução é bloqueada pelo guard de duplicata.

Grava `email-published.json` (id do broadcast, tag, nº de membros e a
verificação COM a razão) e o status do canal `email` em `published.json` —
`done` no sucesso, `failed` com o motivo em qualquer falha, como os canais
irmãos já fazem. Exit 2 = guard (config/audiência/idempotência), exit 1 =
falha real. Falha aqui **continua** pros outros canais.

**O e-mail leva chamada + link, não o artigo inteiro** — e isso é mecânico,
não preferência: os Artigos Especiais são documentos web de 43–52 KB com
`<style>` próprio, CSS grid, infográficos e barra de progresso; nada disso
sobrevive a um cliente de e-mail, e acima de ~102 KB o Gmail corta a
mensagem (justamente no fim, onde fica o pixel de abertura). Reabrir isso não
é mexer no render — é decidir se vale escrever uma 2ª versão do artigo, feita
pra e-mail.

## Passo 5 — box (script + PR)

Canal `box` — pulado se `--skip box` ou já `done` sem `--force`.

```bash
npx tsx scripts/update-artigo-especial-box.ts \
  --titulo "{title do artigo}" \
  --gancho "{1 frase de gancho, derivada da description ou 1º leadParagraph}" \
  --mes "{Mês por extenso, ex: Setembro}" \
  --ano {ano} --slug {slug} \
  [--expires AAAA-MM-DD] [--no-pin] [--force]
```

**Validade do box (#13894):** o script grava `expires:` no header do snippet,
por padrão o último dia do mês corrente (BRT) em que o Passo 5 roda; depois
dessa data o box sai da seleção sozinho. Se o artigo for divulgado fora do mês
do rótulo `--mes` (ex.: artigo "de Setembro" divulgado em 02/10), passar
`--expires` com o fim do mês certo.

**`--ano`/`--slug` não são cosméticos — são o que ativa o guard de
idempotência do canal `box`** (`decideChannelAction` em
`scripts/lib/artigo-especial-state.ts`, mesmo state file
`published.json` dos Passos 3-4): sem eles o script roda sempre, sem checar
nem gravar o canal (é o modo usado só pelo `--unpin` standalone, ver
abaixo). Rodando com `--ano`/`--slug` (o caso normal desta skill), a 2ª
chamada pro mesmo artigo sem `--force` é pulada (log, exit 0) em vez de
reabrir a branch/PR à toa.

Reescreve **só o corpo** de `data/snippets/artigo-especial-apoiadores.md`
(preserva header de comentário + parágrafo do tier + CTA — edição cirúrgica,
#495; `ArtigoEspecialBoxFormatError` se o formato divergiu — ajustar
manualmente 1x antes de rodar de novo, nunca adivinhar — e propaga: o canal
`box` grava `failed` em `published.json`, retentável sem `--force` na
próxima chamada) e — por padrão — pina o slot 2 em `platform.config.json`
(`boxes_divulgacao.slot2="artigo-especial-apoiadores.md"` +
`boxes_divulgacao_auto.pinned_slots` ganha `2`, idempotente. Era slot 3 até
o #6748 eliminar esse slot da rotação — ver "Decisões já tomadas" acima).

**`platform.config.json` é git — abrir PR:**

```bash
git checkout -b artigo-especial/{ano}-{slug}
git add platform.config.json
git commit -m "chore(#5979): pin box Artigo Especial slot 2 — {ano}-{slug}"
gh pr create --title "chore(#5979): pin box Artigo Especial — {título curto}" \
  --body "Pin do box \"Artigo Especial\" no slot 2 para o artigo {ano}/{slug}. Skill /diaria-artigo-especial."
```

(`data/snippets/artigo-especial-apoiadores.md` **não** entra no commit — é
OneDrive, gitignored, já sincroniza sozinho.) Review automatizado dispara
via hook (`pr-create-review.mjs`, `CLAUDE.md` "Effort do review
automatizado") e o merge segue a regra geral de sessão interativa (#5251,
`CLAUDE.md`): review limpo + CI verde → mergear direto, sem pausar pra
confirmação. Diff de config de 1 linha deve cair no branch `low` effort
automaticamente (abaixo do limiar de 500 linhas).

`--unpin` invocado standalone (sem `--slug`) roda só este passo, com `--pin`
implícito `false` — mesmo fluxo de branch/PR, sem tocar em
`published.json`/apoiase/LinkedIn.

## Passo 6 — resumo + registro

- `logEvent` (`scripts/lib/run-log.ts`) por canal, `edition: "{ano}-{slug}"`.
- Resumo no terminal: URL do post apoia.se (se saiu), as 2
  `worker_queue_key` do LinkedIn + horário agendado, diff do box, número do
  PR.
- Sem confirmação pós-sucesso (regra geral "Perguntar é exceção"); sem
  encadear nada — esta skill não é um stage de `/diaria-edicao`, termina
  aqui.

## Atualizações pós-1ª execução ao vivo (23/08/2026, #6014)

- **Horário real confirmado:** a 1ª execução usou `D+1 17:30 BRT` (default antigo, hoje SUBSTITUÍDO pelo par D+1 09:00 × D+2 09:30 do #6014 — justamente por ter colidido com o d3); o agendamento em si foi confirmado ao vivo (status `done` para `apoiase` 02:06, `linkedin_pagina` 02:46, `box` 02:17 — todos no mesmo dia, 23/08).
- **Visibilidade apoia.se:** confirmada como `restrito a apoiadores R$10+` (não público). Nenhuma alteração no texto do `apoiase.md`; o post não contém CTA de conversão, apenas acesso direto ao artigo para quem já apoia.
- **Perfil pessoal (`linkedin_perfil`):** falhou na 1ª execução (`failed`, `reason: "reconciliação pós-dispatch: Worker reportou falha (DLQ)."`). A falha ocorreu APÓS o dispatch — não é um erro do script `publish-artigo-especial-linkedin.ts` (o `dispatchEntry` executou sem 4xx), mas sim um erro do Worker no momento de conciliar a entrega. Isso confirma a necessidade do fix #6015: se o Worker retornar 4xx durante o dispatch, o fallback não deve ser permitido; se a falha for posterior (DLQ), o estado `failed` no `linkedin-published.json` já é a resposta correta.
- **Box (`slot3` na 1ª execução, migrado pra `slot2` no #6748 — 29/08/2026):** `done` — `platform.config.json` atualizado, PR criada automaticamente (`pr-create-review.mjs`). Nenhuma mudança adicional necessária.
- **Nenhuma alteração no conteúdo das chamadas:** a 1ª execução confirmou que o texto gerado por `subagent` (`sonnet`) segue a regra de CHAMADA, e a humanização (`humanizador`) e a correção (`mcp__clarice__correct_text`) mantêm a integridade. Nenhuma edição manual foi feita nos textos após a geração — o editor aprovou diretamente no gate (Passo 2).

## Casos de borda

- **Votação aberta/empatada/sem voto** → Etapa A para com a mensagem do
  `artigo-especial-producao.ts tema` (fechar/forçar vencedor é do
  `/diaria-voto-tema`), ou o editor passa `--tema`.
- **Editor pede ajuste no texto depois do HTML/PR** → refazer a Etapa C
  (`mark --etapa rascunho --status done` de novo invalida `html`/`pr`),
  rodar de novo o `render-artigo-especial-html.ts` (idempotente: só reescreve
  o que mudou) e dar push no MESMO PR.
- **Ajuste com o PR ainda ABERTO** → refazer a Etapa C, rodar o render de
  novo na mesma branch (substitui o item do índice e avança o `lastmod`),
  `git push` no mesmo PR e regravar `mark --etapa html` e
  `mark --etapa pr --status done --url {mesma URL}`.
- **Ajuste depois do PR MERGEADO** (artigo já no ar) → refazer a Etapa C
  com `atualizado:` no frontmatter, branch nova a partir de `origin/master`,
  render, **PR novo** (`mark --etapa pr` com a URL nova) e probe de novo.
  Canal de divulgação já `done` não é refeito.
- **Probe falha** (deploy pulado pelo guard de KV, job vermelho, edge com
  404 antigo) → etapa `publicado` fica `failed` com o motivo; nenhum canal
  de divulgação roda. Resume depois do conserto: só o probe de novo.
- **Artigo não deployado** (`index.html` ausente ou `og:url` não responde
  200) → erro no Passo 0, aponta pras Etapas D-E — não segue pro
  Passo 1.
- **Canal individual falha** (apoia.se DOM mudou, Worker LinkedIn fora do
  ar) → grava `failed` naquele canal, segue pros outros (fail-soft por
  canal). Resume (`--force` não necessário — falha é sempre retentável, ver
  `decideChannelAction`) reexecuta só o(s) canal(is) `pending`/`failed`.
- **Canal já `done`** → pulado no resume, sem `--force`.
- **`--unpin`** → não gera nenhum dos 4 textos, não toca no state file de
  apoiase/LinkedIn — só o Passo 5 roda (`applyBoxPin` com `pin: false`),
  removendo `2` de `pinned_slots` sem tocar `boxes_divulgacao.slot2` (ver
  docstring de `applyBoxPin`) — o slot volta a ser candidato do auto-select
  por cliques (#4626) em vez de ficar travado no artigo antigo.
- **Formato do snippet divergiu** (`data/snippets/artigo-especial-apoiadores.md`
  foi editado manualmente fora da convenção `**Artigo Especial de {Mês}**` /
  `O Artigo Especial desse/deste mês é: ...`) → `update-artigo-especial-box.ts`
  aborta com `ArtigoEspecialBoxFormatError` em vez de adivinhar onde inserir
  — ajustar manualmente 1x (ver `context/snippets/README.md`), depois rodar
  de novo.

## Outputs

```
data/artigo-especial/{ano}-{slug}/
  briefing.md                 tese, estrutura, fontes (Etapa B)
  draft.md                    rascunho aprovado, já humanizado (Etapa C)
  capa-prompt.md              prompt da capa 2:1 (Etapa C/D)
  04-d1-2x1.jpg               capa gerada, copiada pro Worker (Etapa D; a quadrada é recortada dela)
  apoiase.md                  chamada publica (Passo 1)
  linkedin-pagina.md          post pagina diar.ia.br (Passo 1)
  linkedin-perfil.md          post perfil pessoal (Passo 1)
  email.md                    chamada do e-mail pros apoiadores R$10+ (Passo 1)
  published.json              status agregado por canal — apoiase/linkedin_pagina/linkedin_perfil/box/email (Passo 0 guard, atualizado nos Passos 3-5) + bloco `producao` (Etapas A-E)
  linkedin-published.json     detalhe do dispatch LinkedIn (worker_queue_key, route, scheduled_at — Passo 4)
  email-published.json        detalhe do broadcast Kit (broadcastId, tag + nº de membros, audienceVerification com a razão — Passo 4b)
```

`platform.config.json` (`boxes_divulgacao.slot2` + `pinned_slots` — desde
#6748; era `slot3`) e `data/snippets/artigo-especial-apoiadores.md` — ver
Passo 5.

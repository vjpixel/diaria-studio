# context/snippets/ — biblioteca de blocos reutilizáveis (spec do formato)

**#5227 (14/08/2026): o CONTEÚDO desses blocos migrou pra `data/snippets/`**
(link para o Google Drive da diaria.editor desde a #12359, gitignored, sincroniza sozinha entre as máquinas do
projeto). Este README — a spec do formato, não conteúdo editorial — continua
aqui, em `context/snippets/`, git-tracked. Os arquivos que este README
cataloga (todos exceto ele mesmo) vivem agora em `data/snippets/`; todo path
`context/snippets/{arquivo}.md` abaixo deve ser lido como
`data/snippets/{arquivo}.md`. Motivo da migração: caixa criada/editada
localmente (chat ou pelo painel Caixas do Studio) ficava invisível no
checkout remoto que serve o Studio até alguém commitar+dar push — problema
bidirecional (o Studio também ESCREVE nesse diretório). `data/` já sincroniza
sozinho, então o passo commit+push manual deixou de existir — ao custo de
perder `git log`/review do conteúdo (aceito pelo editor, ver #5227).

Índice dos blocos de divulgação/CTA reutilizáveis entre edições. Cada arquivo
tem seu próprio comentário-cabeçalho `<!-- ... -->` (fonte primária —
consulte-o para a convenção completa daquele bloco específico); este README é
o mapa de qual bloco existe, onde ele entra na edição, que formato de render
ele produz, e quando o editor deve escolher cada um.

**Isto é sobre catalogar os modelos de conteúdo — a escolha de qual box
entra em qual slot 1/2/3 numa edição específica.** Até o #4626 essa escolha
era 100% manual (config em `platform.config.json` ou paste direto no draft
pelo editor); desde o #4626, os slots 1/2/3 são preenchidos por padrão por
`scripts/select-boxes-by-clicks.ts` — seleção automática por nota (#16310) +
tendência de queda + anti-repetição vs. a edição anterior, controlada por
`platform.config.json` → `boxes_divulgacao_auto` (`enabled`, e
`pinned_slots` pra fixar manualmente 1 ou mais slots, que aí voltam a ler
`boxes_divulgacao.slotN` como sempre). Slot 0 (topo) fica de fora dessa
automação — continua manual/opt-in raro, decisão do #4274. Ver a docstring
de `select-boxes-by-clicks.ts` pra precedência completa.

**Caixa de um dia só (#14334): `boxes_divulgacao_auto.scheduled_pins`.**
Cada entrada `{ "slot": 1|2, "file": "X.md", "from": "AAAA-MM-DD",
"until": "AAAA-MM-DD", "exclude_files": [...] }` ocupa o slot só nas edições
cuja DATA cai na janela (inclusive); `exclude_files` (oferta concorrente)
não sai em nenhum outro slot nessas edições. Fora da janela a entrada não
tem efeito, sem reverter nada depois, e as edições produzidas antes do dia
não recebem a caixa (o `pinned_slots` comum entra no ar no merge e fica
preso até alguém despinar, #10303). O `expires:` do header continua valendo
por cima. Registro: `mode: "scheduled-pin"` em `_internal/box-selection.json`.

**Rodízio de livros (#16243, #16310):
`boxes_divulgacao_auto.rodizio_livros.min_boxes`.** Cada livro da curadoria
(`seed/books/livros-ia.json`) tem um box próprio em `data/snippets/`. O box se
liga ao livro pelo campo `livro_id:` do header (o `id` da curadoria; não use
`livro:`, que as notas dos boxes já escrevem). Formato que entra no rodízio:

```markdown
<!--
livro_id: ia-do-zero-a-superpoderes
nome: Inteligência Artificial - do Zero a Superpoderes
categoria: Recomendação de Leitura
titulo: false
-->

[**Título**](https://www.amazon.com.br/dp/{ASIN}?tag=diaria-20), de Autor.

Parágrafo sobre quem escreveu.

Parágrafo sobre o livro.
```

O ASIN tem de ser o da curadoria, sem o rótulo "Recomendação de Leitura" no
corpo, e valem os checks de caixa de sempre (HTML cru, marcador de template,
audiência, `expires:`). Livro em inglês avisa o idioma no texto. Capa é
opcional. Box fora do formato não entra e aparece no aviso.

Com pelo menos `min_boxes` livros válidos, só o livro há mais tempo sem sair
concorre (quem nunca saiu vem antes; empate segue a ordem da curadoria),
lido do `_internal/box-selection.json` das edições anteriores; troca manual por
`apply-box-slot.ts` conta. Os livros entram na mesma disputa das outras caixas,
nos dois slots. Abaixo do mínimo cada box de livro concorre sozinho. O Stage 2
(stderr do stitch) e o gate 4 (`box-livro-sem-box`) avisam livro sem box e box
quebrado.

**Nota de cada caixa (#16310).** A seleção automática dá a cada candidata a nota
`cliques por mil x valor por clique x tempo x novidade x prazo x tema`
(`scripts/lib/diaria/box-score.ts`) e escolhe as duas maiores:

- **cliques por mil** destinatários nas edições anteriores, puxados para a média
  geral quando há pouco dado; queda recente vale a média recente;
- **valor por clique (R$)** = conversão estimada x valor líquido, numa tabela só:
  `seed/boxes/valor-por-clique.json` (com fonte e data de revisão). Venda real
  serve para revisar a conversão de todas as linhas na mesma data, nunca entra
  na nota. Caixa sem linha usa a mediana e avisa no gate 4;
- **tempo**: edições desde a última aparição, ao quadrado (nunca saiu = 10);
- **novidade**: 2 enquanto a caixa tem menos de 3 aparições;
- **prazo**: de 1 a 2 nos 7 dias antes do `expires:`;
- **tema**: 1,1 com um termo do `tema:` do header nos títulos dos destaques da
  edição, 1,2 (teto) com dois ou mais; nunca rebaixa. Campo opcional, ex.:
  `tema: regulação, regulation, TSE`: termos separados por vírgula, palavra ou
  expressão inteira, sem caixa nem acento. O campo ocupa uma linha só, com os
  termos separados por vírgula (ponto e vírgula não separa); plural entra como
  termo à parte e termo de 1 caractere (inclusive "C++" e "C#", que viram "c")
  é ignorado. Os destaques são lidos pelo título da
  fonte (`01-approved-capped.json`), muitas vezes em inglês: vale pôr os dois
  idiomas. Sem `tema:` o fator é 1. Evitar termo genérico ("IA", "modelo").
  Numa caixa que concorre em grupo (livros, níveis de apoio), vale o `tema:`
  do membro da vez.

Candidatas: caixas da diária com histórico ou com
`categoria:` de Divulgação, Apoio, Recomendação de Leitura, Retrospectiva ou
Manual de Bolso; ficam de fora as fixas, as do Núcleo e as da mensal. As caixas com
`evento: apoio-niveis` (os quatro níveis e o box geral de apoio) concorrem
como uma só (sai a há mais tempo sem aparecer), assim como os livros. Nada tem slot nem data fixa;
`scheduled_pins` é só para oferta com data certa.

**Produto nosso na diária (#16296, pedido do editor de 22/12/2026):** caixa
de produto nosso nunca leva cupom aberto e sempre cita o desconto de quem
apoia (mesmo valor da contribuição; texto do benefício em
`scripts/lib/shared/apoiador-beneficios.ts`, `desconto-curso`, que cobre
cursos e aulas, inclusive o Delegue ao Claude). O cupom individual que o apoiador pede por
e-mail continua. Cupom de produto de terceiro (ex.: Clarice.ai) não muda.

**Box de produto da mensal (#14703): `monthly_produto_box.snippet`.** O
espaço entre o D2 e o D3 da edição mensal é sempre um box `**DIVULGAÇÃO**`
de produto nosso, lido do snippet que essa chave aponta e posto no draft por
`scripts/monthly-produto-box.ts`. No header: `expires: AAAA-MM-DD` (último
dia do cupom/oferta, obrigatório quando há cupom), `cupom:` e `preco:`
opcionais. Cupom que vence antes da data de envio do ciclo vira aviso no
gate 4; link sem destino reprova o lint da mensal.

**Caixa que saiu numa edição não sai em nenhum slot da seguinte (#16293,
regra do editor de 22/12/2026; substitui o #9217).** Vale para escolha
automática, fixada (`pinned_slots`), agendada (`scheduled_pins`), fallback,
automação desligada e troca manual no gate. A comparação é com o
`02-reviewed.md` da edição anterior (sexta conta para segunda), não com o
`box-selection.json`. Sem outra caixa elegível, o slot sai vazio. Na prática:

- caixa fixada que acabou de sair dá lugar à seleção automática, e volta na
  edição seguinte (a Retrospectiva fixada alterna, de 1 a 15);
- `scheduled_pins` com dias seguidos para a mesma caixa: a segunda edição não
  a leva (aviso no Stage 2);
- evento repetido também barra candidato automático e fallback, não um pin;
- troca manual é acusada no gate 4 (`box-repetida-da-edicao-anterior`).

"A mesma caixa" é o mesmo arquivo ou o mesmo destino: as URLs do corpo sem
query, fora as páginas que caixas diferentes compartilham (home, apoia.se,
preços da Clarice; lista em `GENERIC_DESTINATIONS`, `scripts/lib/box-usage.ts`).

`boxes_fixos` ("Convide um amigo") e PARA ENCERRAR não ocupam slot e ficam
de fora.

**Duas caixas com a mesma URL completa** (ex.: `workshop-x.md` e
`workshop-x-copia.md`, `utm_content` incluído) disputam os mesmos cliques no
ranking. O Stage 2 (`stitch-newsletter.ts`) avisa com warn, sem bloquear
(#9218, `findDuplicateSnippetUrls` em `box-click-report.ts`); arquive a cópia
em `data/snippets/_arquivo/`.

## Onde um box pode entrar

`scripts/stitch-newsletter.ts` monta a edição diária com 5 pontos de encaixe
para conteúdo de divulgação/CTA: 4 slots dinâmicos (topo, D1/D2, D2/D3,
pós-último-destaque) mais 1 posição fixa (PARA ENCERRAR, sempre a mesma
fonte). O parse (`scripts/lib/newsletter-parse.ts`) e o render
(`scripts/lib/newsletter-render-html.ts`) identificam os 4 slots dinâmicos
por **posição + estrutura**, não pelo emoji que abre o texto (marcador-
agnóstico desde #3204/#3232, estendido pro slot 3 em #3476 — um emoji novo,
ou nenhum emoji, ainda funciona; o emoji é só decorativo/cosmético no título
renderizado).

| Slot | Onde fica | Mecanismo | Config |
|---|---|---|---|
| **Topo** (intro callout) | Antes do DESTAQUE 1 | `extractIntroCallout`/`renderIntroCallout` — bloco `**...**` inteiro na região de intro | Auto-gerado (campeões/sorteio) ou colado manualmente pelo editor |
| **Slot 1** (D1/D2) | Lacuna entre DESTAQUE 1 e DESTAQUE 2 | `boxes_divulgacao.slot1` em `platform.config.json` | Auto-injetado por `stitchNewsletter` se o snippet configurado carregar (ver tabela abaixo) |
| **Slot 2** (D2/D3) | Lacuna entre DESTAQUE 2 e DESTAQUE 3 (só existe em edição de 3 destaques) | `boxes_divulgacao.slot2` em `platform.config.json` | Idem slot 1 |
| ~~**Slot 3** (pós-último-destaque, #3476)~~ **ELIMINADO (#6748, 29/08/2026)** | ~~Região entre o ÚLTIMO destaque (D3 em edições de 3, D2 em edições de 2) e USE MELHOR — existia em QUALQUER contagem de destaques, diferente do slot 2~~ | `boxes_divulgacao.slot3` continua no schema (back-compat/reversibilidade — decisão do PR #6748), mas `stitch-newsletter.ts` nunca mais lê esse valor e `select-boxes-by-clicks.ts` nunca mais o ranqueia/pina. `extractBoxDivulgacao3`/`locateBoxAfterLastDestaque` seguem existindo só para ler edições ARQUIVADAS de antes do #6748. | Ignorado — qualquer valor gravado ali não tem efeito. |
| **PARA ENCERRAR** | Seção final da edição (diário e mensal) | `buildParaEncerrar` (diário) / `writer-monthly` (mensal) — sempre lê `encerramento-social-apoio.md` | Fixo, não configurável por snippet |

**#6748 (29/08/2026): a edição volta a ter no máximo 2 boxes de divulgação
(slot1+slot2), revertendo a decisão do #3476/#3824 abaixo que tornou o slot
3 permanente.** O texto histórico desta seção (default "3 boxes permanentes",
"apoio-divulgacao.md é o default de slot3") descreve o estado ENTRE #3824 e
#6748 — hoje `boxes_divulgacao.slot3` está `null` em `platform.config.json`
e `apoio-divulgacao.md` saiu da rotação (não migrou pro slot2, que já tinha
outro box ativo). Reintroduzir `apoio-divulgacao.md` num slot exige decisão
editorial nova.

Default atual de `platform.config.json` → `boxes_divulgacao`: `slot1:
"recomendacao-leitura.md"` (recomendação de leitura específica), `slot2:
"livros-divulgacao.md"` (curadoria geral de livros — rotaciona por cliques,
`boxes_divulgacao_auto`), `slot3: null` (eliminado, #6748).
Se a chave `boxes_divulgacao` estiver ausente do config inteiro,
`stitchNewsletter` cai no default legado pré-#2978 (livros no slot 1, nada
no slot 2 — back-compat; slot 3 nunca entra nesse fallback, #6748).

**#6323: É IA? renderiza DEPOIS da seção LANÇAMENTOS** (substitui a posição
#3476 "depois de USE MELHOR"; antes disso ficava fixo logo após o último
destaque, #2546). Se a edição não tiver LANÇAMENTOS, cai no fallback
anterior (depois de USE MELHOR); sem nenhuma das duas, É IA? cai logo após
o último destaque (D3 ou D2 — nunca desaparece, #1085; antes do #6748 o
fallback citava "o slot 3", que não existe mais) — ver `renderHTML` em
`scripts/lib/newsletter-render-html.ts`.

**Idempotência:** se a lacuna/região do slot já tiver um box colado
manualmente pelo editor (`boxAlreadyPresentInGap`/
`boxAlreadyPresentAfterLastDestaque`), `stitchNewsletter` pula a
auto-injeção nesse slot — não duplica. `--no-sponsor` (`sponsor: false`)
suprime os 3 slots de uma vez (kill-switch pontual).

## Formato: famílias de render

O formato de render de um box de slot 1/2/3 é decidido pela **estrutura do
próprio conteúdo** (`shouldForceCtaPill` em `newsletter-render-html.ts`), não
pelo slot nem pelo emoji:

- **bold-line / mid-callout** (`renderMidCallout`) — bloco `**Título …
  [link](url)**` compacto, título + corpo + 1 link, tudo dentro do mesmo
  `**...**`. Formato de `clarice-divulgacao.md` e `livros-divulgacao.md`.
- **carrinho / CTA pill** (`renderIntroCallout` com `forceCtaPill=true`) —
  multi-parágrafo SEM bold-wrap, acionado quando (a) tem 2+ links no total,
  ou (b) algum parágrafo é SÓ um link (`[label](url)`; a forma legada com
  seta na frente ainda é aceita, mas a seta é removida no load e o check
  `scripts/check-no-arrow-glyph.ts` a acusa: escreva sem ela, #9721) —
  o último link vira botão pill centralizado no HTML (legado #3204: um
  marcador `🛒` de abertura também acionava este formato; removido em #3475
  por ser redundante com o sinal (b) em todo conteúdo real observado).
  Formato de `_arquivo/alexa-plus-divulgacao.md`.
- **multi-parágrafo com lista** — mesma família estrutural do carrinho (texto
  plano, sem bold-wrap), mas com um bloco de lista `- item` no meio que vira
  `<ul><li>` real no HTML. Formato de `apoio-divulgacao.md`.
- **disclosure "● DIVULGAÇÃO"** — não é um formato de LAYOUT, é um kicker
  acima do box. Comportamento **diferente por slot** (atenção, não confundir):
  - **Slot 1, Slot 2 e Slot 3**: o kicker é emitido **sempre**,
    incondicionalmente, para QUALQUER box nesses slots — decisão editorial
    260611 (estendida ao slot 3 em #3476), independe de o conteúdo ter link
    de afiliado ou não (`renderDivulgacaoSeparator` é chamado
    incondicionalmente em
    `content.boxDivulgacao1`/`boxDivulgacao2`/`boxDivulgacao3`). Todo box de
    slot 1/2/3 (livros, clarice, alexa-plus, apoio, recomendação de leitura,
    indicação de ferramenta) sai com "Divulgação" acima, mesmo os
    não-patrocinados.
  - **Topo (intro callout)**: aí sim é condicional — só ganha o kicker
    quando o texto contém link de afiliado (`?via=` ou `tag=` na URL —
    `isSponsoredCallout`). `intro-campeoes-sorteio.md`, por exemplo, NÃO
    tem link de afiliado → sobe sem "Divulgação".
  `clarice-divulgacao.md` é o único com link de afiliado de fato (`?via=diaria`)
  — nos outros slots isso não muda nada (kicker já sairia de qualquer forma),
  mas importa se um dia esse conteúdo for usado no topo.

## Os 11 arquivos

| Arquivo | Slot(s) | Formato | Auto-injetável via `boxes_divulgacao`? | Quando usar |
|---|---|---|---|---|
| `livros-divulgacao.md` | Slot 1, 2 (default) ou 3 | bold-line/mid-callout | **Sim** — é o default de `slot2` (#3212) | Curadoria própria (`livros.diar.ia.br`), roda sem intervenção na maioria das edições (#2527). |
| `clarice-divulgacao.md` | Slot 1, 2 ou 3 | bold-line/mid-callout, link de afiliado (`?via=diaria`) | **Sim** | Trocar o config quando quiser rodar a campanha Clarice no lugar de livros (era o default pré-#2527). Também reusado no mensal como seção própria. |
| `_arquivo/alexa-plus-divulgacao.md` | Slot 1, 2 ou 3 (quando ativo) | carrinho/CTA pill, com disclosure de comissão no próprio corpo | Arquivado (260726) — movido pra `_arquivo/`, fora de `boxes_divulgacao` | Campanha de afiliado Alexa+ encerrada/pausada. Mantido só como referência de formato; mover de volta pra `data/snippets/` e reconfigurar `boxes_divulgacao` se a campanha reativar. |
| `recomendacao-leitura.md` | Slot 1 (default) ou qualquer outro | bold-line/mid-callout genérico (só 1 link no bloco, nenhum parágrafo CTA-only → não vira carrinho) | **Sim** (#3306) — `loadDivulgacaoSnippet` tem um 3º fallback genérico: quando o conteúdo não bate bold-line nem carrinho, devolve o texto cru em vez de `null`. É o default de `slot1` desde #3212. | Default automático — não precisa fazer nada. Recomendação de leitura pessoal (livro/artigo) com link afiliado; título+autor em negrito-com-link, 1 comentário pessoal em 1ª pessoa, sem CTA pill. Editor substitui o conteúdo a cada reuso (troca manual do arquivo/edição pontual). |
| `indicacao-ferramenta.md` | Slot 1, 2 ou 3 | bold-line/mid-callout genérico (mesmo fallback do #3306) | **Sim** — era o default de `slot3` (#3476), substituído por `apoio-divulgacao.md` em #3824 (260722). Segue disponível pra reuso pontual — trocar o config quando quiser rodar essa campanha em vez da de apoio. | Indicação pessoal de ferramenta que o editor usa/recomenda, SEM comissão — disclaimer em itálico no próprio corpo. Editor substitui nome/link/comentário a cada reuso. |
| `apoio-divulgacao.md` | Era slot 3 (default, #3824) — hoje **fora da rotação** (#6748, 29/08/2026: slot 3 eliminado; não migrado pro slot2, que já tem outro box ativo) — colável manualmente em slot 1/2 | multi-parágrafo com lista + CTA pill | Reintroduzir num slot exige decisão editorial nova. Colar manualmente no draft (`02-d1-draft.md`/`02-d2-draft.md`/`02-d3-draft.md`) continua funcionando pra rodar pontualmente — o parse do lado do render é marcador-agnóstico e não depende de `loadDivulgacaoSnippet`. | Programa de apoio (apoia.se/diaria) com lista de recompensas em bullets. |
| `artigo-especial-apoiadores.md` | **Fora de uso desde #14533 (01/12/2026)**: o Artigo Especial saiu dos níveis de apoio e o arquivo vai para `_arquivo/`. O script que o gravava e pinava no slot 2 foi apagado no #16524. | multi-parágrafo, sem CTA pill (mesmo fallback do #3306) | Não | Não reativar. |
| `retrospectiva-apoiadores.md` | Slot 2 quando pinado por `/diaria-mensal-apoiadores` (#9474) — mesmo slot que o extinto `artigo-especial-apoiadores.md` | multi-parágrafo, sem CTA pill (mesmo fallback do #3306) | Não é default estático: o Passo 7 da skill (`scripts/update-retrospectiva-box.ts`) escreve `boxes_divulgacao.slot2` + `2` em `pinned_slots` a cada ciclo. Pin é last-writer-wins (quem publica por último ocupa o slot); `--unpin` só solta o slot se ele ainda aponta pro arquivo da Retrospectiva (`scripts/lib/box-slot-pin.ts`). Trade-off do #6748 igual: em edição de 2 destaques não aparece. | Automático via `/diaria-mensal-apoiadores`. Formato fixo (#9845, texto aprovado pelo editor na edição 261008 — o script troca só 3 linhas e aborta com `RetrospectivaBoxFormatError` se não as achar — header e bloco do tier ficam intocados, #495; arquivo no formato anterior, `A Retrospectiva de {Mês} é: **"{título}"**. {gancho}.` + tier de uma linha, é migrado sozinho): (1) `**Retrospectiva de {Mês}**` — mês de CONTEÚDO do ciclo; (2) `Três temas marcaram o mês: {tema 1}, {tema 2} e {tema 3}. A Retrospectiva liga esses pontos e mostra as tendências por trás deles.` — os 3 temas vêm de `--temas "a|b|c"` (títulos de D1/D2/D3 do draft reescritos como frases curtas minúsculas); o título da Retrospectiva NÃO entra; (3) bloco do tier — parágrafo geral sem valor nem lista de benefícios (desde 261101, #11796; desde o #12613 diz que a Retrospectiva vai a partir do Clube — texto exato em `TIER_BLOCK` no script), NÃO tocado pelo script fora do seed/migração (a frase literal anterior ao #12613, de Conselho e Núcleo, é trocada pela atual); (4) `[Ler a Retrospectiva](https://retrospectiva.diar.ia.br/{AAMM})` — leva à página com trecho + paywall (mesma escolha do CTA do box do Artigo Especial, 30/09/2026). Desde o #13924 o script também grava `expires:` no header: último dia do mês de ENVIO do ciclo (`2610-11` → `2026-11-30`; o mês de conteúdo faria o box nascer vencido, já que a Retrospectiva sai no 1º sábado do mês de envio), `--expires AAAA-MM-DD` sobrepõe; passada a data, a seleção e o stitch pulam o box e o slot 2 volta à seleção por cliques sem ele. |
| `intro-campeoes-sorteio.md` | **Topo** (intro callout, não slot 1/2/3) | bold-line com sub-cabeçalho (`titleStyle="body"`) | Não é usado via `boxes_divulgacao` na prática (o slot dele é o topo, não uma das 3 lacunas/região) | **Não editar/colar manualmente** — é template de REFERÊNCIA para o gerador `scripts/lib/build-champions-callout.ts` + `scripts/inject-champions-callout.ts` (Stage 3), que preenche os placeholders (`{data}`, `{hora_inicio}`/`{hora_fim}`, `{meet_url}`) e injeta automaticamente na 1ª edição de cada mês. **Desde #9236 o callout é SÓ o Sorteio** — os campeões do É IA? (`{mes}`, `{1o}`/`{2o}`/`{3o}`) saíram daqui e são renderizados dentro do box do É IA? (`renderLeaderboardTop1Row`) nas 3 primeiras edições do mês; a cópia local em `data/snippets/` pode ainda trazer o bloco antigo e não tem efeito em runtime. Consultar este arquivo só para revisar o texto/formato esperado. |
| `encerramento-social-apoio.md` | **PARA ENCERRAR** (seção final, não slot 1/2/3) | multi-parágrafo, sem CTA pill | Não passa por `boxes_divulgacao` — é lido direto por `buildParaEncerrar` (diário) e `writer-monthly` (mensal) via `scripts/lib/shared/encerramento-snippet.ts` | Fonte única do encerramento — convite social (LinkedIn/Facebook) + parágrafo de apoio (Apoia.se). Editar aqui propaga pro diário E pro mensal (mesmo texto, placeholder `{{OPENING}}` diferencia a abertura). |
| `hub-divulgacao-rotativo.md` | Nenhum | bold-line/mid-callout | **NÃO SAI COMO BOX** (#10832, decisão do editor na 261022) — o stitch não regenera mais o arquivo e `NON_BOX_SNIPPET_FILES` (`scripts/select-boxes-by-clicks.ts`) o recusa em qualquer slot, mesmo presente em disco. O texto ainda pode ser gerado à mão (`scripts/build-hub-divulgacao-box.ts --edition AAMMDD`). | "A cobertura completa de {tema} desde {mês/ano}: {N} edições, cronologia e fontes → arquivo.diar.ia.br/temas/{slug}" — números derivados de `HubContent.sourceEditions`, nunca digitados. Ver docstring de `scripts/lib/shared/hub-divulgacao-box.ts` pro racional completo (inclusive por que a rotação usa dias corridos, não dia-da-semana). |

Coluna "Formato" cobre só o LAYOUT (bold-line vs carrinho vs lista) — o
disclosure "Divulgação" é tratado à parte na seção anterior (regra diferente
por slot).

## Convenções comuns a todos os arquivos

- **Comentário-cabeçalho `<!-- ... -->`** no topo de cada arquivo explica a
  convenção específica daquele bloco (formato exato, slot, decisões
  editoriais, issues relacionadas). `readSnippetFile`
  (`scripts/lib/shared/snippet-loader.ts`) remove esse comentário
  automaticamente antes do conteúdo entrar no render — o comentário é só
  documentação, nunca vaza pro e-mail final.
- **Campos de header dedicados: `nome:`, `categoria:`, `alt:`, `runtime:`.**
  Além do texto livre de notas, o header aceita linhas `{key}: {valor}`
  reconhecidas por `parseBoxHeaderField` (`scripts/lib/shared/snippet-header.ts`),
  mesmo padrão editável no Studio (`scripts/studio-ui/studio-boxes.ts`):
  - `nome:` (#3933) — nome interno do box, exibido no Studio (nunca vaza
    pro e-mail).
  - `categoria:` (#3981) — rótulo do kicker acima do box na newsletter
    (ex: "Recomendação de Livro"), substitui o default "Divulgação"/
    "Agradecimento" (ver `readBoxDivulgacaoCategoriaForSlot`).
  - `alt:` (#4086) — texto alternativo da imagem do box, quando o slot tem
    imagem (`box_slot{N}_image` explícito, ou `livros_promo` no box de
    livros). Lido por `readBoxDivulgacaoAltForSlot` e passado como
    `altOverride` pra `renderMidCallout`/`renderBoxDivulgacao`, vencendo o
    default (anchor text do 1º link do box). **Regra editorial: descreva o
    CONTEÚDO da imagem, nunca o rótulo do botão/CTA** — ex:
    `alt: Capa do livro "Título", de Autor`, não `alt: Quero apoiar` (o
    rótulo do botão já é redundante com o link, e não descreve nada pra
    quem não vê a imagem — leitor de tela, ou cliente de e-mail com
    imagens bloqueadas por padrão, como Outlook desktop). Ausente → o
    render cai no anchor text do 1º link (comportamento legado,
    retrocompatível) — `check-invariants.ts --stage 4` sinaliza (warning,
    não bloqueia) quando um slot tem imagem sem `alt:` declarado (#4086).
  - `runtime: false` (#4500) — sinaliza que o arquivo é documentação/
    referência, não uma caixa de verdade (ex: `intro-campeoes-sorteio.md`,
    ver "Nem todo arquivo é 'vivo' em runtime" abaixo). `listBoxes`
    (`scripts/studio-ui/studio-boxes.ts`) filtra qualquer `.md` com esse
    campo — o painel Caixas nunca oferece esses arquivos como opção pros
    slots 0-3. Ausente ou qualquer valor diferente de `false` (case-
    insensitive) → arquivo continua listado normalmente.
  - `audiencia:` (#9104) — audiência da caixa (`diaria`, `clarice`,
    `brevo`…). Só caixas `diaria` entram na seleção automática dos slots
    (`select-boxes-by-clicks.ts`); pin manual continua valendo pra qualquer
    uma. Ausente → inferido pelo `utm_source` dos links do corpo (só
    `clarice`/`brevo`, `FOREIGN_AUDIENCE_UTM_SOURCES` em
    `scripts/lib/shared/snippet-header.ts`; nunca pelo nome do arquivo), e
    sem esse sinal o default é `diaria`. Declare-o em caixa feita pra outra
    base (ex.: `clarice-imersao1010.md`), pra não depender da inferência.
  - `evento:` (#9104) — chave do evento/campanha. Duas caixas com a mesma
    chave nunca saem juntas na seleção automática (ex.: a imersão no slot 1
    e outra versão dela no slot 2). Ausente → os `utm_campaign` dos links do
    corpo servem de chave; sem nenhum dos dois, a caixa não colide com nada.
  - `expires:` (#10174) — validade da caixa, `AAAA-MM-DD`: o ÚLTIMO dia em
    que ela ainda pode sair, inclusive, comparado com a data da EDIÇÃO (não
    com o relógio). Evento no sábado 17/10 → `expires: 2026-10-17`: a caixa
    sai na edição de 17/10 e some a partir da de 18/10. Vencida, o stitch
    (`resolveBoxesForEdition`) nunca a publica: slot pinado vai pra seleção
    automática, e sem candidato (ou com a automação desligada) o slot sai
    vazio; ela também sai do ranking. O `platform.config.json` não é
    alterado. O invariante `box-divulgacao-expiry` (Stage 2 e 4, warning)
    avisa quando a caixa de um slot venceu, vence em até 3 dias ou tem data
    malformada (data malformada é ignorada, a caixa segue saindo), e o
    painel Caixas mostra o mesmo aviso no card.
  Todos os campos são opcionais e independentes — declarar um não exige
  os outros.
- **O comentário-cabeçalho tem de abrir o arquivo (#10178).** Os campos só
  são lidos se o `<!--` estiver no topo (espaço em branco antes é ok).
  Qualquer outra coisa antes dele (ex.: um `---`) faz os campos serem
  ignorados e o que vem antes vazar pra edição. O stitch emite warn e o
  painel Caixas mostra um aviso no card quando há `<!--` fora do topo.
- **Imagem irmã do snippet (#8990).** Uma caixa pode ter uma imagem com o
  MESMO basename do `.md`, no mesmo diretório: `data/snippets/X.md` →
  `data/snippets/X.jpg` (aceitos, nesta ordem: `.jpg`, `.jpeg`, `.png`).
  Ao trocar o box de um slot numa edição já montada
  (`npx tsx scripts/apply-box-slot.ts --edition AAMMDD --slot 1|2 --file X.md`,
  ou o botão "aplicar na edição" do painel Caixas), a imagem irmã é copiada
  pra `04-box-slot{N}.jpg` da edição (PNG convertido pra JPEG) e, se a edição
  já tem `06-public-images.json`, sobe via `upload-images-public.ts --mode
  newsletter` (o mesmo upload do pipeline; md5 novo → re-upload) com
  validação do md5 da entry `box_slot{N}_image`. Imagem irmã inválida →
  nada é alterado (nem o texto). Sem imagem irmã → o slot fica SEM imagem:
  a `04-box-slot{N}.jpg` do box anterior vai pra `_internal/` e a entry
  `box_slot{N}_image` sai de `06-public-images.json` (backup em
  `_internal/`), senão a imagem antiga acompanharia o box novo. Edição com
  rascunho no ESP → re-rodar `/diaria-5-publicacao newsletter`. Declare
  `alt:` no header quando a caixa tiver imagem.
- **Sem marcador emoji (#3475).** O parse/render decide formato e posição
  100% por estrutura (posição no texto, presença de `---`, contagem de
  links, parágrafo CTA-only) e por sinal de conteúdo (link de afiliado pra
  `isSponsoredCallout`, link `livros.diar.ia.br` pra
  `isBoxDivulgacaoLivros`) — nunca por qual emoji abre o bloco (#3204/#3232).
  O sistema antigo de marcadores (`stripCalloutMarker`, que reconhecia
  `📣`/`📚`/`📖`/`🎉` só pra fins cosméticos) foi removido — os 4 arquivos
  que usavam marcador (`recomendacao-leitura.md`, `livros-divulgacao.md`,
  `clarice-divulgacao.md`, `alexa-plus-divulgacao.md`) não abrem mais com
  emoji. Efeito colateral aceito em `recomendacao-leitura.md`: era o único
  box cuja distinção "título vs. corpo comum" dependia do marcador (não de
  sponsored/CTA-only) — sem ele, os parágrafos renderizam uniformemente,
  sem o título serif 26px destacado (ver comentário do próprio arquivo).
- **Link de afiliado Amazon dentro de um box: sempre link LONGO de produto,
  sempre com `tag=diaria-20` no arquivo-fonte (#8059).** Nunca `amzn.to`/
  `link.amazon` (o encurtador embute o ID de afiliado e não aceita override
  de `tag=` por query string — a tag do encurtador vale pra sempre,
  independente de quem renderiza o box). Um box como o de livro de
  monge-iogue-faquir/livros pode sair TANTO na diária/mensal quanto num
  envio Clarice (mesmo `cloudflare-preview.html` mensal reusado nos dois
  canais) — a tag correta pra Clarice (`claricenews-20`) é aplicada por
  REESCRITA no render, não editando o snippet: ver
  `rewriteAmazonAffiliateTagsInText` (reescreve) +
  `assertNoAmazonAffiliateTagIssues` (guard — aborta se sobrar link com tag
  errada/ausente após a reescrita) em `scripts/lib/amazon-affiliate.ts`,
  chamados em sequência nos 5 scripts que reusam `cloudflare-preview.html`
  como conteúdo Clarice (`clarice-schedule-group.ts`, `-sends.ts`, `-ramp.ts`,
  `clarice-reapply-scheduled-html.ts`, `clarice-cta-ab-setup.ts`), antes de
  qualquer create/schedule/sendNow/PUT. Autorar/editar o box sempre com
  `diaria-20` — o pipeline cuida do resto.
- **Nem todo arquivo é "vivo" em runtime.** `intro-campeoes-sorteio.md` é
  puramente um template de referência (o gerador é a fonte de verdade
  executável) — declara `runtime: false` no header (#4500) pra sumir do
  painel Caixas do Studio, já que atribuí-lo a um slot não teria efeito
  nenhum no render real (o box de campeões é hardcoded pra intro por
  `inject-champions-callout.ts`, nunca lê `boxes_divulgacao`). Os demais 7
  são lidos de fato — seja via `boxes_divulgacao`
  (livros/clarice/alexa-plus/apoio/recomendação de leitura/indicação de
  ferramenta), ou via leitura fixa fora do slot config
  (encerramento-social-apoio).

## Boxes de recompensa de apoio (#16279)

Toda recompensa de apoio criada com edição própria gera um box para a
diar.ia.br e/ou a Clarice News. A skill que produz a recompensa grava o box,
mostra a prévia no gate que já tem e avisa no fim se terminou sem ele. As
recompensas sem edição própria (nome na página, desconto, caneca) ficam no
box geral `apoio-divulgacao.md`.

- **Conteúdo:** o mês, o tema, o que a pessoa leva, o nível mínimo (sem valor
  em reais) e um CTA sem seta. O link vai ao apoia.se ou à página com gate,
  nunca ao conteúdo fechado.
- **Header obrigatório:** `audiencia:` (`diaria` ou `clarice`, um arquivo por
  destino, com UTM do canal), `ciclo:` e `expires:`.
- **Arquivos:** Ligando os Tokens usa `retrospectiva-apoiadores.md`
  (`update-retrospectiva-box.ts`). Manual de Bolso e Hora Prática usam
  `manual-de-bolso-{apoiadores,clarice}.md` e
  `hora-pratica-{apoiadores,clarice}.md` (`update-recompensa-box.ts`,
  `/diaria-manual-bolso`). O Manual vence no fim do mês de entrega; a Hora
  Prática, na data do evento.
- **Entrada na edição:** na diária, `scheduled_pins` no slot 1, a partir do dia
  16, em dias úteis alternados, pulando data em que o slot já é de outra caixa
  (agendada, ou fixada e não vencida). Na Clarice News, só por
  `monthly_produto_box.schedule`, se o editor trocar o produto configurado.

## Boxes de nível de apoio (#16281)

Um box permanente por nível: `apoio-nivel-{comunidade,clube,conselho,nucleo}.md`.
Convidam quem ainda não apoia: nome do nível e valor, para quem é, o que o
nível acrescenta, "Inclui tudo dos níveis anteriores" (do Clube para cima) e
CTA para o apoia.se com `utm_campaign=apoio-nivel-{nivel}`.

- **Header:** `evento: apoio-niveis` (mesma chave para os quatro níveis e, depois
  que o header dele for atualizado, para o `apoio-divulgacao.md`) e `nivel_apoio:` (`amigo`,
  `apoiador`, `mantenedor`, `patrono`).
- **Lista:** um item por benefício, começando pelo `titulo` da tabela em
  `scripts/lib/shared/apoiador-beneficios.ts`. O gate 4
  (`box-apoio-nivel-defasado`) avisa item faltando, sobrando ou renomeado.

Efeito da chave `apoio-niveis` na seleção automática: no máximo um box dela por
edição, e a anti-repetição também vale por evento (#9131), então um box dela na
edição anterior bloqueia todos os outros da chave na edição seguinte (não saem
em edições consecutivas). Box pinado à mão não passa por essa regra.

## Rascunhos para aprovação

Box novo escrito por rodada autônoma leva `runtime: false`: fica fora de
qualquer slot, do ranking e do rodízio. Aprovar é apagar essa linha.

Slot ou pin apontando para um rascunho é erro no stitch e no `apply-box-slot`.

## Relação com #3212/#3476

`#3212` resolveu o gap original: os 2 primeiros boxes (recomendação de
leitura no slot 1, curadoria de livros no slot 2) são permanentes, sempre
presentes em toda edição — `boxes_divulgacao` default aponta pros 2. `#3476`
estendeu pra 3 boxes permanentes (slot 3 = indicação de ferramenta, entre o
último destaque e USE MELHOR) e reposicionou É IA? pra depois de USE MELHOR.

Este índice cataloga **o que existe**. A pergunta "qual CONTEÚDO específico
entra em cada slot nesta edição" é resolvida de duas formas, dependendo do
slot: slot 0 (topo) e qualquer slot 1/2/3 listado em
`boxes_divulgacao_auto.pinned_slots` continuam manuais — o editor substitui
o conteúdo do snippet a cada reuso, ou troca `boxes_divulgacao` em
`platform.config.json` (ou cola direto no draft, pros que não são
auto-injetáveis); slots 1/2/3 não-pinados são resolvidos automaticamente por
`scripts/select-boxes-by-clicks.ts` (**#4626**, rotação por cliques +
tendência + anti-repetição — ver seção acima).

**Slot 0 sem kicker (#10638):** pra tirar o rótulo ("Divulgação"/categoria)
de cima do box do topo, coloque `<!-- box0-sem-rotulo -->` dentro do bloco
do box no `02-reviewed.md` (logo após o `<!-- box0 -->`, antes do `---` que
fecha o box). O marcador nunca entra no conteúdo do box nem no HTML.
Desde #10696 ele também vale na linha logo ACIMA do `<!-- box0 -->`, desde
que no mesmo bloco (sem `---` entre os dois); fora desse bloco o lint
`orphan-box-in-gap` avisa que ele seria ignorado.

**Rótulo e título só pra uma edição (#14550):** num box escrito direto no
`02-reviewed.md` (qualquer slot), `<!-- categoria: Apoio -->` numa linha do
bloco do box troca o rótulo de cima (vence o `categoria:` do snippet ligado
ao slot), e `<!-- titulo: Campeões de novembro -->` põe esse texto como título
serifado no topo do box, com ou sem botão CTA ou imagem; o 1º parágrafo do box
continua como corpo. Os marcadores ficam entre os `---` que delimitam o box (no
slot 0, depois do `<!-- box0 -->`) e nunca entram no HTML. Não precisa criar
snippet nem mexer em `platform.config.json`. Valor vazio é ignorado;
`<!-- box0-sem-rotulo -->` continua tirando o rótulo do slot 0.

**Limites do slot 0 (#10696):** o box0 termina no primeiro `---` depois do
`<!-- box0 -->`, então o conteúdo do box não pode ter `---` interno (o que
sobrar depois dele é apontado pelo `orphan-box-in-gap`). E qualquer bloco
entre a cobertura e o `<!-- box0 -->` que não seja callout nem trailer dele
não é renderizado; o mesmo lint avisa em vez de deixar sumir.

**Colagem manual no slot 0 (#11481):** o marcador `<!-- box0 -->` é
obrigatório, imediatamente antes do título. Use o formato abaixo em
`02-reviewed.md`, depois da abertura e antes de `**DESTAQUE 1**`:

```markdown
---

<!-- box0 -->
**Título do box**

Parágrafo do box.

[CTA](https://example.com)

---
```

O stitch inclui o marcador automaticamente. Sem ele, o renderer não
reconhece o slot 0; o Stage 4 apenas avisa quando encontra um padrão
provável (título + parágrafo + CTA isolado), sem bloquear ou alterar o
conteúdo. Callouts de abertura comuns continuam sem esse marcador.

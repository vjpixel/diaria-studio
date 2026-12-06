/**
 * newsletter-styles.ts (#2635) — fonte única do CSS de email diar.ia.br: o bloco
 * <style> de cada renderer (diário e mensal) é construído por funções deste módulo.
 *
 * Arquitetura de três níveis (3º nível adicionado em #3104):
 *   1. BASE (emailBaseRules) — reset body/img/table. Hoje consumido pelo renderer
 *      DIÁRIO (tratado como canônico pela issue). Ver nota de escopo abaixo.
 *   2. OVERRIDES por renderer — consumidos incondicionalmente pelo `<style>`
 *      principal de cada um:
 *      - Diária: a.headline:hover + @media .container/.pad/.hero
 *      - Mensal:  @media .mob-stack (imagens A/B do É IA? em telas estreitas, #1918)
 *   3. STANDALONE, invocado condicionalmente por UM call site específico (não
 *      por um `<style>` principal inteiro): `darkCanvasMediaRule` (a regra crua
 *      `@media (prefers-color-scheme: dark)`, fonte única compartilhada entre
 *      `buildMensalStyleBlock` — que a embute no seu `<style>` principal — e
 *      `buildDarkCanvasStyleBlock` — um `<style>` À PARTE que só o caminho
 *      `fullDocument` da diária injeta, #3104). Este nível existe porque a
 *      diária tem 2 saídas (fragmento pro Beehiiv vs documento completo) e só
 *      uma delas deve ganhar a regra — dobrá-la em `buildDiariaStyleBlock`
 *      vazaria pro fragmento também. Ver o docstring de `buildDarkCanvasStyleBlock`
 *      abaixo para o raciocínio completo.
 *
 * Design-tokens (cores/fontes) já são compartilhados via ./design-tokens.ts — ambos
 * os renderers importam COLORS/FONTS de lá (fonte única de tokens). Este módulo NÃO
 * redefine valores visuais: as cores entram como ARGUMENTOS (pageBg, brandColor)
 * passados pelos callers, que os derivam de COLORS. Clientes de email não suportam
 * var() CSS; os valores são inline.
 *
 * ESCOPO CONSERVADOR (#2635): o objetivo deste PR é a INFRAESTRUTURA compartilhada
 * (uma fonte única para os blocos <style> + a base extraível) SEM mudar o que cada
 * renderer renderiza hoje. A base (emailBaseRules) é byte-idêntica ao bloco original
 * da diária e por isso já é consumida por ela. O renderer MENSAL hoje NÃO emite o
 * reset body/img/table — só a media query .mob-stack — então buildMensalStyleBlock
 * preserva exatamente esse output. Migrar a mensal para a base compartilhada MUDA o
 * render: o reset inclui `table { border-collapse:collapse; }`, e as tabelas de canto
 * arredondado da mensal (renderClariceBox, renderEncerramento, renderEia) não têm o
 * guard inline `border-collapse:separate;border-spacing:0` que a diária usa em TODA
 * tabela arredondada — sem o guard, `collapse` quadra os cantos em clientes que
 * honram o <style> (Apple Mail/iOS). Adotar a base na mensal (com os guards inline
 * correspondentes) é a decisão editorial de FOLLOW-UP que a própria issue antecipa
 * ("Confirmar quais diferenças são intencionais antes de unificar").
 */

/**
 * Regras CSS base de email diar.ia.br: reset de body/img/table.
 *
 * Retorna as regras SEM a tag <style> envolvente; o caller embute no seu bloco.
 *
 * Nota de indentação: a primeira linha NÃO carrega espaço líder — o caller adiciona
 * via `  ${emailBaseRules(...)}` na template literal. As linhas seguintes já têm
 * 2 espaços de indent para alinhamento ao padrão do bloco <style>. Mantenha o caller
 * a 2 espaços de indent (ver buildDiariaStyleBlock).
 *
 * @param pageBg — cor de fundo da página (caller passa COLORS-derived, "#FFFFFF" hoje).
 */
export function emailBaseRules(pageBg: string): string {
  return `body { margin:0; padding:0; width:100% !important; background:${pageBg}; }
  img { border:0; outline:none; text-decoration:none; -ms-interpolation-mode:bicubic; }
  table { border-collapse:collapse; }`;
}

/**
 * Bloco <style> completo do renderer DIÁRIO (newsletter-render-html.ts).
 *
 * Combina emailBaseRules + overrides específicos da diária:
 *   - a.headline:hover { color:brand } — progressive enhancement (hover de manchete)
 *   - @media max-width:480px: .container (width), .pad (padding lateral), .hero (height)
 *
 * #5176 (260813): `.pad` do media query agora emite o MESMO valor do padding
 * lateral inline (`sidePad`) em vez de um valor mobile-específico menor
 * (12px, #2514). Motivo: o Beehiiv remove este `<style>` do e-mail entregue
 * — a media query nunca roda nesse canal, só no Brevo — então um valor
 * diferente do inline criava uma assimetria de recuo lateral mobile entre
 * os dois canais (Beehiiv ficava com o inline "cheio", Brevo com o 12px
 * reduzido). Emitir o MESMO valor nos dois lugares elimina a assimetria
 * independente de a media query rodar ou não — decisão do editor "igualar
 * via inline", não depender da media query.
 *
 * @param pageBg     — cor de fundo da página (#FFFFFF canonical após #1943).
 * @param brandColor — cor de acento do hover (#00A0A0 = COLORS.brand). Passado pelo
 *   caller; o módulo não importa COLORS para não virar segundo lugar-de-verdade.
 * @param sidePad    — padding lateral (px) das seções `<td class="pad">`, o
 *   mesmo valor emitido inline pelo caller (LAYOUT.sidePad). Passado como
 *   argumento pelo mesmo motivo de pageBg/brandColor — este módulo não
 *   importa design-tokens.
 */
export function buildDiariaStyleBlock(pageBg: string, brandColor: string, sidePad: number): string {
  return `<style>
  ${emailBaseRules(pageBg)}
  a.headline:hover { color:${brandColor} !important; }
  @media only screen and (max-width:480px) {
    .container { width:100% !important; }
    .pad { padding-left:${sidePad}px !important; padding-right:${sidePad}px !important; }
    .hero { height:auto !important; }
  }
</style>`;
}

/**
 * Regra `@media (prefers-color-scheme: dark)` de dark-canvas (#2645/#3104) —
 * extraída como fonte única porque o mesmo texto (mesma indentação, mesmos
 * seletores) aparecia duplicado à mão em buildMensalStyleBlock e no novo
 * buildDarkCanvasStyleBlock. Não inclui a tag `<style>` envolvente nem o
 * comentário — cada caller decide se quer um comentário próprio antes da regra.
 *
 * Nota de indentação (mesma convenção de emailBaseRules): a primeira linha NÃO
 * carrega espaço líder — o caller adiciona via `  ${darkCanvasMediaRule(...)}`.
 *
 * @param darkCanvasBg — cor do canvas em dark mode (INK do DS, #171411).
 */
export function darkCanvasMediaRule(darkCanvasBg: string): string {
  return `@media (prefers-color-scheme: dark) {
    body, .ds-canvas { background:${darkCanvasBg} !important; }
  }`;
}

/**
 * Bloco <style> STANDALONE de dark-canvas (#3104) — paridade com a regra que
 * buildMensalStyleBlock já emite (#2645), mas isolado num <style> à parte em
 * vez de embutido no bloco principal. Motivo: a diária tem 2 caminhos de
 * saída — o fragmento colado no Beehiiv (`fullDocument: false`, usa só
 * buildDiariaStyleBlock) e o documento completo Worker-hosted
 * (`fullDocument: true`, preview/test-email). A issue #3104 pede a paridade
 * só no caminho fullDocument: no fragmento não vale o esforço (o Beehiiv às
 * vezes remove o `<style>` do htmlSnippet, #260629 — qualquer media query
 * ali já é best-effort de qualquer jeito) e mexer no bloco compartilhado
 * arriscaria um side-effect ali por nada. Por isso esta função fica separada
 * de buildDiariaStyleBlock (que o fragmento também usa) — só o caller do
 * fullDocument invoca esta.
 *
 * ESCOPO: a regra escurece só o CANVAS externo ao container (classe
 * `.ds-canvas`, aplicada pelo caller no wrapper mais externo do fullDocument)
 * — o conteúdo do container (cores INK/SURFACE/TEAL fixas dos outros render*)
 * permanece inalterado, mesma decisão de escopo do #2645 mensal.
 *
 * #13525: esse escopo só de canvas deixou a mensal ilegível no Mail do iOS em
 * modo escuro (card escurecido, texto continuando escuro). O conteúdo agora
 * ganha modo escuro próprio: o caller passa `contentDarkRules`
 * (`darkModeMediaRules()` de `email-dark-mode.ts`) e marca o HTML com
 * `applyDarkModeClasses`. Sem o argumento, o output é o de antes.
 *
 * @param darkCanvasBg — cor do canvas em dark mode (INK do DS, #171411 — o
 *   caller passa TEXT_COLOR, que já É esse valor; módulo não importa
 *   design-tokens por princípio arquitetural, ver nota de topo do arquivo).
 */
export function buildDarkCanvasStyleBlock(darkCanvasBg: string, contentDarkRules: string = ""): string {
  const content = contentDarkRules ? `\n  /* #13525: dark mode do conteúdo (card, texto, boxes). */\n  ${contentDarkRules}` : "";
  return `<style>
  ${darkCanvasMediaRule(darkCanvasBg)}${content}
</style>`;
}

/**
 * Bloco <style> completo do renderer MENSAL (monthly-render.ts wrapEmail).
 *
 * Preserva EXATAMENTE o output atual da mensal: apenas a media query .mob-stack
 * (#1918, empilha imagens A/B do É IA? em telas estreitas). NÃO inclui o reset
 * body/img/table de emailBaseRules — ver nota de escopo conservador no topo do
 * arquivo (a mensal hoje não emite o reset; adotá-lo mudaria o render por causa do
 * `table { border-collapse:collapse; }` em tabelas arredondadas sem guard). A
 * adoção da base compartilhada na mensal é follow-up editorial (#2635).
 *
 * #2645: também emite o suporte a dark theme (`@media (prefers-color-scheme: dark)`)
 * pedido pela issue — o Brevo (ao contrário do Beehiiv, que envolve a diária no seu
 * próprio shell configurável) não fornece dark mode automaticamente pro digest mensal.
 * ESCOPO DELIBERADO: a regra escurece só o CANVAS externo ao card (classe `.ds-canvas`,
 * aplicada por wrapEmail no `<body>`/tabela mais externa) — o card em si e todo o
 * conteúdo renderizado (títulos/parágrafos/boxes com INK/BEGE/TEAL fixos dos outros
 * render* da mensal) permanecem inalterados. Invert completo do conteúdo exigiria
 * retocar a cor de cada elemento (fora do escopo desta issue) e arrisca contraste
 * quebrado nos boxes internos já bege (fio condutor, É IA?, Clarice/Laboratório) —
 * que já são claros e não devem escurecer. O canvas escuro ao redor do card claro é
 * sinal real de dark mode sem esse risco.
 *
 * #13525: na prática o card NÃO ficou claro (Mail do iOS escureceu o fundo e
 * manteve o texto escuro: conteúdo sumiu). `contentDarkRules` leva as regras de
 * `darkModeMediaRules()` (`email-dark-mode.ts`), com fundos, texto e boxes
 * remapeados para a paleta escura; wrapEmail marca o corpo com
 * `applyDarkModeClasses`.
 *
 * @param _reservedPageBg — reservado para a futura adoção da base (paridade de
 *   assinatura com buildDiariaStyleBlock, #2709 decide se/quando a mensal adota
 *   emailBaseRules). Deliberadamente ignorado hoje pra preservar o output atual;
 *   o fundo da mensal já é setado inline no <body> por wrapEmail. Renomeado de
 *   `_pageBg` (#2716 item 2) — o prefixo `_` sozinho não deixava claro que é
 *   reservado para uso futuro vs. um parâmetro genuinamente morto.
 * @param darkCanvasBg — cor do canvas em dark mode (#2645). Módulo não importa
 *   design-tokens por princípio arquitetural (valores entram via argumento do
 *   caller) — default espelha COLORS.ink (#171411) pra callers que não passam
 *   explicitamente (ex: chamadas diretas em teste).
 *   `null` (#14834) tira a regra do canvas: o e-mail declara `light only` e
 *   não emite nenhum `@media (prefers-color-scheme: dark)`.
 * @param contentDarkRules — regras de dark mode do conteúdo (#13525), vazias
 *   por default (output idêntico ao de antes).
 */
export function buildMensalStyleBlock(_reservedPageBg: string, darkCanvasBg: string | null = "#171411", contentDarkRules: string = ""): string {
  const content = contentDarkRules ? `\n  /* #13525: dark mode do conteúdo (card, texto, boxes). */\n  ${contentDarkRules}` : "";
  // #14834: `darkCanvasBg: null` = e-mail só claro, sem nenhuma regra de dark mode.
  const dark = darkCanvasBg === null
    ? content
    : `
  /* #2645: dark theme — escurece o canvas externo ao card; conteúdo interno preservado. */
  ${darkCanvasMediaRule(darkCanvasBg)}${content}`;
  return `<style>
  /* #1918: empilha as imagens A/B do É IA? em telas estreitas, como na diária. */
  @media only screen and (max-width: 480px) {
    .mob-stack { display:block !important; width:100% !important; padding:0 0 12px 0 !important; }
  }${dark}
</style>`;
}

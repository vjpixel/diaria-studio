/**
 * scripts/lib/shared/utm-registry.ts (#4041)
 *
 * Registry declarativo ÚNICO dos UTMs que o projeto emite. Antes desta fatia
 * os literais (`newsletter`/`eia-arquivo`, `eia-standalone`/`jogar`, …) viviam
 * espalhados por 5+ arquivos, alguns duplicados de propósito (#3524) e sem
 * nenhuma superfície que respondesse "esse UTM ainda existe?" / "quanto ele
 * converteu?". A página `/utms` do Studio renderiza ESTE arquivo e cruza com o
 * que o Beehiiv/Brevo devolvem.
 *
 * **Fronteira `lib/shared/` (#2747, lint-enforced por `test/lib-boundary.test.ts`):**
 * este módulo é consumido por diária, mensal E Workers — não importa NADA de
 * `lib/diaria/` nem de `lib/mensal/`. Só tipos e literais puros aqui (zero I/O,
 * zero dependência de runtime Node) justamente pra poder ser espelhado dentro
 * do bundle do Worker (ver `workers/poll/src/utm-registry.ts`).
 *
 * **O registry é a fonte da verdade dos VALORES.** Os emissores importam daqui;
 * a UI só edita METADADOS (descrição/status) — nunca os valores, que sem uma
 * mudança correspondente no código do emissor sairiam do ar dessincronizados.
 *
 * **LEMBRETE (#5514): todo link novo de campanha PRECISA de `utm_source` +
 * `utm_campaign`.** A #5514 mediu 45% da coorte de lançamento (21/07–02/08)
 * entrando sem NENHUMA atribuição — 3× a taxa do resto da base — porque
 * links de divulgação saíram sem UTM em superfícies que apagam referrer
 * (navegador in-app, WhatsApp, e-mail). O dado perdido é IRRECUPERÁVEL (a
 * API Beehiiv não guarda log de eventos por assinante). Antes de publicar
 * copy nova com um link `diar.ia.br` — post ad-hoc, mensagem de divulgação,
 * campo de bio de plataforma — (1) monte o link usando um perfil DESTE
 * arquivo (`UTM_EMITTERS`/`EXTERNAL_UTM_SURFACES`/`buildExternalSurfaceUrl`
 * conforme o caso) em vez de colar a URL crua, e (2) rode
 * `npx tsx scripts/check-utm-coverage.ts --text "..."` (ou `--file`) —
 * lint puro em `scripts/lib/shared/utm-link-check.ts` que aponta qualquer
 * link `diar.ia.br` sem `utm_source`/`utm_campaign` ANTES de sair pro ar.
 */

/** Ciclo de vida de um emissor, do ponto de vista editorial. */
export type UtmEmitterStatus = "ativo" | "aposentado";

/**
 * Vocabulário FECHADO de posições de link da mensal (#4040). Slug estável e
 * sem acento — precisa comparar mês a mês, então renomear uma entrada aqui
 * quebra a série histórica (preferir adicionar).
 */
export const MENSAL_POSICOES = [
  "wordmark", // wordmark automático `diar.ia`/`diar.ia.br` — sufixado com a seção corrente
  "inline",   // link markdown `[texto](url)` no meio do parágrafo
  "cta",      // botão CTA `→ [texto](url)`
  "box-cadastro", // botão do box CADASTRO (#12040)
  "titulo",   // título de destaque linkado
  "pill",     // pill link (Radar / Use Melhor / Outras notícias)
] as const;

/** `utm_source` fixo de toda a superfície mensal (base da Clarice). */
export const MENSAL_UTM_SOURCE = "clarice";
/** `utm_medium` fixo de toda a superfície mensal. */
export const MENSAL_UTM_MEDIUM = "email";

/**
 * `utm_source`/`utm_medium` da variante BEEHIIV do digest mensal (#4482) —
 * envio EXTRA pra apoiadores Conselho/Núcleo via Beehiiv (mesma
 * plataforma da diária), distinto do envio Clarice/Brevo acima. Nunca
 * reusar `MENSAL_UTM_SOURCE` ("clarice") nesta variante: os dois envios têm
 * audiência e plataforma diferentes, e misturar a atribuição refaria o
 * mesmo problema que o #2975 original corrigiu (só que na direção oposta —
 * cliques do canal Beehiiv contaminando a medição do canal Clarice).
 * Consumido por `CLARICE_UTM_PROFILE`/`draftToEmail(..., utmProfile)` em
 * `scripts/lib/mensal/monthly-render.ts`. `BEEHIIV_UTM_PROFILE`
 * (`scripts/lib/mensal/monthly-draft-filter.ts`), o outro consumidor
 * histórico, foi removido por #7121 (sem consumidor de runtime) — estas
 * duas constantes sobrevivem por serem citadas em teste de regressão
 * (garante que `utm_source=mensal-beehiiv` nunca vaza na variante Brevo
 * apoiadores).
 */
export const MENSAL_BEEHIIV_UTM_SOURCE = "mensal-beehiiv";
export const MENSAL_BEEHIIV_UTM_MEDIUM = "email";

/**
 * `utm_source`/`utm_medium` da variante BREVO do envio extra pra apoiadores
 * (#4593, follow-up do #4572/#4482). O envio extra migrou de canal — Beehiiv
 * bloqueia "Include and exclude segments" (audiência multi-segmento) atrás do
 * plano Scale, workspace é Launch/free (confirmado ao vivo 260804, #4572) —
 * mas a audiência (só Conselho/Núcleo) e o conteúdo (mesmo `draft.md`)
 * continuam os mesmos do #4482, só a plataforma de envio muda de Beehiiv pra
 * Brevo. UTM PRÓPRIO, nunca `MENSAL_UTM_SOURCE` ("clarice") nem
 * `MENSAL_BEEHIIV_UTM_SOURCE` ("mensal-beehiiv", que nunca chegou a ser usado
 * ao vivo — o envio Beehiiv nunca saiu do estágio de draft órfão, #4572): os
 * 3 são audiência/canal distintos e misturar a atribuição refaria o mesmo
 * problema que o #2975 original corrigiu.
 * Consumido por `APOIADORES_BREVO_UTM_PROFILE` abaixo (neste arquivo desde o
 * #14049, quando o render Brevo dos apoiadores foi apagado).
 */
export const MENSAL_APOIADORES_BREVO_UTM_SOURCE = "mensal-apoiadores-brevo";
export const MENSAL_APOIADORES_BREVO_UTM_MEDIUM = "email";

/**
 * `utm_source`/`utm_medium` da variante KIT do envio extra pra apoiadores
 * (#7633) — 3º canal da MESMA audiência (Conselho/Núcleo) e do MESMO
 * conteúdo (`draft.md` do ciclo). Beehiiv (`mensal-beehiiv`) e Brevo
 * (`mensal-apoiadores-brevo`) precederam este. O Beehiiv nunca enviou
 * (bloqueio de plano, #4572); **o Brevo enviou uma vez** — ciclo 2607-08 em
 * 04/08/2026, 10 entregues, 2 cliques únicos (correção do #7655; até então
 * este comentário afirmava o contrário, com base num state local que só
 * registra o que os scripts fizeram). O motivo da troca aqui é
 * outro: `publishing.newsletter.backend` virou `"kit"` (#7388) e a base
 * inteira migrou (#7386), então manter um 2º ESP vivo só pro envio de
 * apoiadores é manutenção sem contrapartida.
 *
 * `utm_source` PRÓPRIO pelos mesmos 2 motivos das variantes anteriores: não
 * misturar atribuição com `mensal-clarice` (assinantes Clarice/Brevo reais,
 * outra audiência) e manter a série histórica de cada canal separável. Nunca
 * reusar `MENSAL_UTM_SOURCE` nem os dois sources aposentados acima.
 * Consumido por `APOIADORES_KIT_UTM_PROFILE` em
 * `scripts/lib/mensal/monthly-apoiadores-kit-render.ts`.
 */
export const MENSAL_APOIADORES_KIT_UTM_SOURCE = "mensal-apoiadores-kit";
export const MENSAL_APOIADORES_KIT_UTM_MEDIUM = "email";

/**
 * Slug de seção usado no sufixo do wordmark (`wordmark-{secao}`): minúsculo,
 * sem acento, `[a-z0-9-]`, ≤32 chars. Nunca lança — entrada vazia/ilegível cai
 * em `geral`, que mantém o funil mensurável em vez de emitir um campaign quebrado.
 *
 * @pure
 */
export function slugifySecao(raw: string | null | undefined): string {
  if (!raw) return "geral";
  const slug = raw
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // tira acentos (combining marks do NFD)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return slug || "geral";
}

/**
 * Compõe o `utm_campaign` da mensal: `clarice-{ciclo}-{posicao}` (#4040).
 *
 * O sufixo de posição nasce AQUI, no render — o A/B de CTA
 * (`scripts/clarice-cta-ab-setup.ts`) compõe o braço EM CIMA dele
 * (`-{posicao}-cta-{arm}`), nunca no lugar dele.
 *
 * @pure
 */
export function buildMensalCampaign(ciclo: string, posicao: string): string {
  const p = slugifySecao(posicao);
  return `${MENSAL_UTM_SOURCE}-${ciclo}-${p}`;
}

/**
 * Acrescenta o sufixo de CÉLULA do teste de HORÁRIO (`H06`/`H10`, #5140) a
 * todo `utm_campaign=clarice-...` já embutido num HTML renderizado (#5154).
 *
 * O HTML enviado por cada braço do teste é o MESMO conteúdo pré-renderizado
 * 1x por ciclo (`_internal/cloudflare-preview.html`, gerado ANTES de
 * qualquer onda existir — ver Etapa 4 do `/diaria-mensal`), reusado por
 * todos os dias/horas da rampa `ramp-warm`. Sem este pós-processamento, um
 * cadastro/clique atribuído a `utm_campaign=clarice-{ciclo}-{posicao}` é
 * indistinguível entre os dois horários testados — a leitura do teste vira
 * "que horário clica mais", nunca "que horário CONVERTE mais" (achado da
 * issue #5154, item 1).
 *
 * Espelha `tagVariantUtms` (`clarice-cta-ab-setup.ts`, one-off do
 * experimento CTA-01 encerrado) — mesma técnica (regex sobre HTML já
 * renderizado, sufixo composto EM CIMA do `utm_campaign` existente, nunca no
 * lugar dele), generalizada aqui pra reuso pelo teste de horário. `[\w-]+`
 * greedy consome o valor INTEIRO (`{ciclo}-{posicao}`, já com hífens) até o
 * próximo caractere que não seja letra/dígito/`_`/`-` (tipicamente `&` ou
 * `"` fechando o atributo) — nunca cruza pro parâmetro seguinte.
 *
 * Só toca `utm_campaign=clarice-...` (prefixo de `MENSAL_UTM_SOURCE`) —
 * nunca `mensal-beehiiv-...`/`mensal-apoiadores-brevo-...` (variantes de
 * OUTRA audiência, que o teste de horário nunca alcança) nem
 * `eia-vote-clarice-signup` (UTM fixo do voto, prefixo `eia-`, não
 * `clarice-`). Idempotência é responsabilidade do CALLER — chamar 2x sobre o
 * mesmo HTML duplica o sufixo.
 *
 * @pure
 */
export function tagHourCellUtm(html: string, hourCell: string): string {
  return html.replace(/utm_campaign=clarice-[\w-]+/g, (match) => `${match}-${hourCell}`);
}

/**
 * Aplica `tagHourCellUtm` quando a `key` da campanha é célula do teste de
 * horário (`-H{HH}`); demais keys devolvem o HTML intacto. Usada por quem grava
 * o `htmlContent` (`clarice-schedule-group.ts`) e por quem calcula o esperado
 * (`clarice-reapply-scheduled-html.ts`, #15077).
 *
 * @pure
 */
export function applyHourCellUtm(html: string, key: string): string {
  const suffix = /-([Hh]\d{2})$/.exec(key)?.[1];
  return suffix ? tagHourCellUtm(html, suffix.toUpperCase()) : html;
}

/**
 * Compõe o `utm_campaign` da variante Brevo do envio extra pra apoiadores
 * (#4593): `mensal-apoiadores-brevo-{ciclo}-{posicao}` — mesmo padrão de
 * `buildMensalCampaign`, `utm_source` distinto. (`buildMensalBeehiivCampaign`,
 * a versão Beehiiv que motivou este padrão, foi removida por #7121 — sem
 * consumidor de runtime, já que `BEEHIIV_UTM_PROFILE` também foi removido.)
 *
 * @pure
 */
export function buildMensalApoiadoresBrevoCampaign(ciclo: string, posicao: string): string {
  const p = slugifySecao(posicao);
  return `${MENSAL_APOIADORES_BREVO_UTM_SOURCE}-${ciclo}-${p}`;
}

/**
 * Perfil de UTM da variante Brevo do envio apoiadores (#4593), canal
 * aposentado: o render que o usava (`monthly-apoiadores-brevo-render.ts`) foi
 * apagado no #14049 e o perfil desceu pra cá, ao lado da entrada
 * `mensal-apoiadores-brevo` de `UTM_EMITTERS`, que fica pelos cliques e votos
 * históricos do envio de 04/08/2026 (`docs/brevo-apoiadores-registro.md`).
 * Os testes de isolamento entre perfis mensais e do contrato com o
 * `BRAND_INFO` do worker poll ainda o leem, porque o brand
 * `mensal-apoiadores-brevo` segue no leaderboard.
 *
 * Mesma forma de `MonthlyUtmProfile` (`lib/mensal/monthly-render.ts`), sem
 * importar o tipo: `lib/shared/` não importa de `lib/mensal/`
 * (`test/lib-boundary.test.ts`). Merge tag Brevo `{{ contact.EMAIL }}` no
 * voto, `pollBrand` isolado da audiência Clarice.
 */
export const APOIADORES_BREVO_UTM_PROFILE = {
  source: MENSAL_APOIADORES_BREVO_UTM_SOURCE,
  medium: MENSAL_APOIADORES_BREVO_UTM_MEDIUM,
  buildCampaign: buildMensalApoiadoresBrevoCampaign,
  pollMergeTag: "{{ contact.EMAIL }}",
  pollBrand: "mensal-apoiadores-brevo",
} as const;

/**
 * Compõe o `utm_campaign` da variante Kit do envio extra pra apoiadores
 * (#7633): `mensal-apoiadores-kit-{ciclo}-{posicao}` — mesmo padrão das
 * variantes anteriores, só o `utm_source` muda.
 *
 * @pure
 */
export function buildMensalApoiadoresKitCampaign(ciclo: string, posicao: string): string {
  const p = slugifySecao(posicao);
  return `${MENSAL_APOIADORES_KIT_UTM_SOURCE}-${ciclo}-${p}`;
}

// ---------------------------------------------------------------------------
// VALORES — fonte única. Todo emissor importa daqui; nenhum call site declara
// literal próprio. As entradas de `UTM_EMITTERS` abaixo DERIVAM destes valores
// (não os repetem), então inventário e emissão não têm como divergir.
// ---------------------------------------------------------------------------

/**
 * `utm_source`/`utm_medium` do e-mail do Artigo Especial (#7659). Aposentado
 * (emissor apagado no #16524); os valores ficam para ler cliques dos envios
 * já feitos (audiência de apoio R$10+ no Kit).
 */
export const ARTIGO_ESPECIAL_EMAIL_UTM_SOURCE = "artigo-especial-email";
export const ARTIGO_ESPECIAL_EMAIL_UTM_MEDIUM = "email";

/**
 * `utm_source`/`utm_medium` do e-mail do post semanal da Stack aos apoiadores
 * Núcleo (#12538) — o mesmo post do Radar de Notícias Stack, enviado pelo Kit.
 * Fonte própria para não misturar com o Circle (`stack`/`circle`) nem com a
 * diária (`kit`). `utm_campaign` reusa `stack-{cycle}` do Circle: é o mesmo
 * conteúdo, e o source já separa o canal. Consumido por
 * `scripts/lib/circle-stack-email-render.ts`.
 */
export const STACK_EMAIL_UTM_SOURCE = "stack-email";
export const STACK_EMAIL_UTM_MEDIUM = "email";

/**
 * `utm_source`/`utm_medium` dos e-mails de EVENTO (#10315) — comunicação com
 * quem comprou ingresso de imersão/evento ao vivo, enviada à mão pelo Gmail.
 * Fora do pipeline: o link vive no texto do e-mail, montado à mão com
 * `buildEventoEmailCampaign` abaixo — por isso a entrada `evento-email` de
 * `UTM_EMITTERS` aponta `originFile` pra este arquivo (sem ela, o `/utms`
 * acusaria `nao_catalogado` no 1º cadastro, #5205). 1º uso: P.S. do e-mail de pré-requisitos da imersão de
 * 17/10/2026 (`diar.ia.br/evento/agente-ia`), convidando pra assinar a diária.
 *
 * Fonte própria, no padrão `{superfície}-email` do Artigo Especial acima:
 * audiência (compradores do evento) e canal (Gmail manual) distintos de todo
 * envio pelo ESP. Liberada no apex via `CLIENT_UTM_INTERNAL_ORGANIC_SOURCES`
 * (`client-utm-allowlist.ts`) — sem isso o cadastro cai em `diaria-apex`.
 */
export const EVENTO_EMAIL_UTM_SOURCE = "evento-email";
/** #12031: emitido pelo repo externo vjpixel/dossiemaster (site/build_prod.mjs); mediums `topo`/`rodape`. */
export const DOSSIEMASTER_UTM_SOURCE = "dossiemaster";
export const EVENTO_EMAIL_UTM_MEDIUM = "email";

/**
 * `utm_campaign` dos e-mails de evento — `evento-email-{ano}-{slug}`, com o
 * slug de `diar.ia.br/evento/{slug}`. Por EVENTO, nunca por e-mail da
 * sequência: um campaign por mensagem fatiaria a série em linhas que não somam.
 *
 * @pure
 */
export function buildEventoEmailCampaign(ano: string, slug: string): string {
  return `${EVENTO_EMAIL_UTM_SOURCE}-${ano}-${slug}`;
}

/**
 * UTM do redirect `diar.ia.br/apoiar/ir` → `apoia.se/diaria` (#8498). O item
 * "Apoiar" do menu global e o rodapé apontam pra `/apoiar/ir` (não pra URL
 * crua do Apoia.se) pra manter o contador de clique do #7915 e pra que o
 * Apoia.se distinga apoio vindo do menu de apoio vindo do gate de Artigo
 * Especial (`apoia.se/diaria` cru). O Worker `workers/site` só ACRESCENTA estes
 * 3 parâmetros quando o request não os traz (UTM explícito do chamador vence).
 * `/apoiar` (301 permanente, path antigo) usa os mesmos valores.
 */
export const APOIAR_REDIRECT_UTM_SOURCE = "diaria";
export const APOIAR_REDIRECT_UTM_MEDIUM = "site";
export const APOIAR_REDIRECT_UTM_CAMPAIGN = "apoiar";

/**
 * UTM de navegação interna emitida pelo menu global (`scripts/lib/shared/site-nav.ts`,
 * #8497 item 9) em todo link que atravessa host dentro do próprio projeto —
 * apex → `especial`/`livros`/`cursos`/`eia` (e, quando consumido por um host
 * IRMÃO via `apexBase`, o caminho inverso: `edicoes`/`apoiar`/CTA `Assinar`
 * de volta pro apex). Sem isso, clicar de uma página do projeto pra outra
 * entraria como tráfego DIRETO na atribuição — indistinguível de alguém
 * digitando a URL. `campaign` fixo `"global-nav"` (não por item/host): o que
 * importa medir aqui é "veio da nav", não de qual item — granularidade por
 * item viria de um `utm_content`, não pedido pela issue.
 */
export const SITE_NAV_UTM = {
  source: "diaria-nav",
  medium: "nav",
  campaign: "global-nav",
} as const;

/** #17333: link de volta nas páginas de resposta da pergunta de frequência. */
export const FREQUENCIA_VOLTAR_UTM = {
  source: "diaria-frequencia",
  medium: "site",
  campaign: "voltar-edicao",
} as const;

/**
 * #13321: UTM dos ícones de rede do rodapé social global do site
 * (`scripts/lib/shared/site-social.ts`) — home, `/p/`, arquivo, hubs,
 * curadorias e demais páginas que recebem o menu global. Os links saem do
 * projeto (perfil da diar.ia.br em cada rede), então a UTM serve pra quem
 * lê a origem do outro lado (YouTube Studio, painel do TikTok etc.), não pra
 * conversão no cadastro — por isso `noSignupExpected` no inventário.
 */
export const SITE_SOCIAL_UTM = {
  source: "diar.ia.br",
  medium: "site",
  campaign: "rodape-social",
} as const;

/**
 * `utm_source`/`utm_medium` da Retrospectiva do Mês (`retrospectiva.diar.ia.br/AAMM`,
 * gate de apoio Conselho R$25+, #7715). Link de saída = CTA "Apoiar a diar.ia.br"
 * (apoia.se) no bloco de conversão do trecho e no paywall seco — os dois pontos
 * onde quem NÃO passou no gate pode converter.
 *
 * Fonte PRÓPRIA (não `kit`/`mensal-apoiadores-kit`/nenhum outro emissor acima):
 * esta página é uma superfície de conversão nova, com público (não-apoiador
 * batendo num link de e-mail/busca) e objetivo (converter em apoio) distintos
 * dos e-mails — ver a decisão do editor na #7715. `utm_medium="web"` porque a
 * superfície é uma página, não um envio.
 *
 * Consumido por `workers/retrospectiva/src/render-mensal.ts`.
 */
export const RETROSPECTIVA_MENSAL_UTM_SOURCE = "retrospectiva-mensal";
export const RETROSPECTIVA_MENSAL_UTM_MEDIUM = "web";

/**
 * `utm_campaign` da Retrospectiva do Mês — `retrospectiva-mensal-{path}`, onde
 * `path` é o path da própria página (`AAMM`, ex: `2607`). Mesmo padrão de
 * o e-mail do Artigo Especial (#7659): por EDIÇÃO, não por ciclo
 * genérico — cada mês publicado vira uma linha própria no funil.
 *
 * @pure
 */
export function buildRetrospectivaMensalCampaign(path: string): string {
  return `${RETROSPECTIVA_MENSAL_UTM_SOURCE}-${path}`;
}

/**
 * `utm_content` do CTA de cadastro gratuito na diária do bloco de conversão do
 * trecho (#9499) — mesmo source/medium/campaign do CTA de apoio, distinguido só
 * por este `utm_content` (o CTA de apoio não leva `utm_content`). Visível na
 * analytics de `diar.ia.br/assinar`; não chega ao registro do assinante no ESP
 * (ver `assinarUrlComUtm` em `workers/retrospectiva/src/render-mensal.ts`).
 */
export const RETROSPECTIVA_MENSAL_CADASTRO_UTM_CONTENT = "cadastro-diaria";

/**
 * `utm_source`/`utm_medium` da retrospectiva anual/aniversário
 * (`retrospectiva.diar.ia.br/AAAA` ou `/aniversarioAAAA`, gate de cadastro
 * grátis, #7715). Link de saída = CTA de cadastro (form + submit por fetch)
 * no bloco de conversão do trecho e na página de paywall seco.
 *
 * Fonte PRÓPRIA — não `retrospectiva-mensal` acima: misturar as duas apagaria
 * justamente a distinção que motivou a #7715 (dois produtos, dois públicos —
 * apoiador do Conselho × leitor qualquer —, duas métricas de conversão).
 *
 * Consumido por `workers/retrospectiva/src/render-anual.ts`.
 */
export const RETROSPECTIVA_ANUAL_UTM_SOURCE = "retrospectiva-anual";
export const RETROSPECTIVA_ANUAL_UTM_MEDIUM = "web";
/** #18127: links da página anual para as edições diárias (`campaign` = `anual-{slug}`, igual ao e-mail). */
export const RETROSPECTIVA_ANUAL_EDICOES_UTM_SOURCE = "retrospectiva-anual-edicoes";

/**
 * `utm_campaign` da retrospectiva anual/aniversário —
 * `retrospectiva-anual-{path}`, onde `path` é o path da própria página
 * (`AAAA` ou `aniversarioAAAA`, ex: `2026`/`aniversario2026`). Mesmo padrão de
 * `buildRetrospectivaMensalCampaign` acima.
 *
 * @pure
 */
export function buildRetrospectivaAnualCampaign(path: string): string {
  return `${RETROSPECTIVA_ANUAL_UTM_SOURCE}-${path}`;
}

/** `utm_source` de tudo que nasce no jogo standalone "É IA?" (#3518). */
export const EIA_STANDALONE_SOURCE = "eia-standalone";

/** Ponte e-mail diário → arquivo jogável no site (#3524). Duplicado de
 * propósito entre `newsletter-render-html.ts` e `workers/poll/src/lib.ts`. */
export const EIA_ARCHIVE_UTM = {
  source: "newsletter",
  medium: "email",
  campaign: "eia-arquivo",
} as const;

/** CTA de assinatura pós-voto do par único (#3518). */
export const JOGAR_POSVOTO_UTM = {
  source: EIA_STANDALONE_SOURCE,
  medium: "jogar",
  campaign: "eia-jogar-posvoto",
} as const;

/** CTA de assinatura no resultado do quiz relâmpago (#3579). */
export const QUIZ_POSVOTO_UTM = {
  source: EIA_STANDALONE_SOURCE,
  medium: "quiz",
  campaign: "eia-quiz-posvoto",
} as const;

/** Form de cadastro inline na própria página do jogo (#3580). */
export const JOGAR_INLINE_UTM = {
  source: EIA_STANDALONE_SOURCE,
  medium: "jogar-inline",
  campaign: "eia-jogar-inline-signup",
} as const;

/** Funil do embed em site parceiro (#3521) — `campaign` = slug do parceiro. */
export const EMBED_UTM = {
  source: "embed",
  medium: "widget",
  /** Slug default quando `?partner=` está ausente/inválido. */
  defaultPartner: "generico",
} as const;

/** Cartões de compartilhamento (#3978/#3679) — `medium` é dinâmico por canal. */
export const SHARE_UTM_CAMPAIGN = "eia-share";
export const QUIZ_SHARE_UTM_CAMPAIGN = "eia-quiz-share";

/** Cadastro inline nas páginas de livros (#4051) — medium por posição. */
export const LIVROS_INLINE_UTM = {
  source: "livros",
  campaign: "livros-inline-signup",
  hero: { medium: "inline-hero" },
  footer: { medium: "inline-footer" },
} as const;

/** Link "diar.ia.br" no rodapé de navegação cruzada da página de arquivo
 * (`workers/arquivo/src/render-archive.ts`, #4265 item 9) — só source+medium,
 * SEM `utm_campaign` (mesmo padrão do link footer-nav de livros em
 * `build-livros-page.ts:360`, que reusa o `utm_source` de `LIVROS_INLINE_UTM`
 * acima mas nunca ganhou entrada própria no registry — não mexido aqui, fora
 * do escopo do #4312, mas é o mesmo tipo de link). */
export const ARQUIVO_FOOTER_NAV_UTM = {
  source: "arquivo",
  medium: "footer-nav",
} as const;

/** Cadastro inline na tela de resultado do voto do brand clarice (#4065). */
export const VOTE_CLARICE_INLINE_UTM = {
  source: "clarice-email",
  medium: "vote-inline",
  campaign: "eia-vote-clarice-signup",
} as const;

/** Cadastro inline na tela de gate de `/jogar` (#4054) — visitante de fora
 * que cruza o nudge periódico de rodadas (#4253 item 3) e cadastra pra
 * entrar no ranking. UTM próprio (não o `eia-jogar-inline-signup` do #3580)
 * pra medir esta conversão separada do cadastro inline do fim de página do jogo. */
export const JOGAR_GATE_INLINE_UTM = {
  source: EIA_STANDALONE_SOURCE,
  medium: "jogar-gate",
  campaign: "eia-jogar-gate-signup",
} as const;

/** Caixa unificada do gate revelada no pós-voto do caminho `from=post-web`
 * (#4578) — visitante que clicou no botão de voto do "É IA?" na versão WEB
 * de um post (merge tag `{{email}}`/`{{poll_token}}` nunca resolvida fora do
 * envio real, guard #2262 em `vote.ts`) é redirecionado pro jogo anônimo em
 * `/jogar?edition=...&from=post-web` em vez de um dead end 400. UTM PRÓPRIO
 * (não `JOGAR_GATE_INLINE_UTM` acima) porque é um funil de entrada distinto:
 * aquele chega de DENTRO do jogo (nudge periódico por rodada, #4054/#4253);
 * este chega de FORA (link de e-mail/web que não resolveu), mesmo form/
 * wiring (verify→subscribe→identify, `web-gate.ts::renderJogarGateBoxBlock`)
 * mas atribuição não pode se misturar entre os dois pontos de entrada. */
export const JOGAR_POSTWEB_UTM = {
  source: EIA_STANDALONE_SOURCE,
  medium: "jogar-postweb",
  campaign: "eia-jogar-postweb-signup",
} as const;

/** Cadastro inline no topo de `arquivo.diar.ia.br` (#5167 item 1) — substitui
 * o antigo `<a href="https://diar.ia.br/subscribe">` (form hospedado na
 * Beehiiv, sujeito ao double opt-in desde #5095) pelo mesmo mecanismo cross-
 * origin de `LIVROS_INLINE_UTM` acima: `POST /jogar/subscribe` no Worker
 * `poll`, cadastro `active` na hora. `utm_source` PRÓPRIO (não
 * `ARQUIVO_FOOTER_NAV_UTM`, que é o link de nav de VOLTA pro diar.ia.br, um
 * funil completamente diferente) — precisa distinguir esta conversão do
 * resto. */
export const ARQUIVO_INLINE_UTM = {
  source: "arquivo",
  medium: "inline",
  campaign: "arquivo-inline-signup",
} as const;

/** `utm_source` do triplo DEFAULT do cadastro do apex (#6427,
 *  `workers/poll/src/subscribe.ts` → `SUBSCRIBE_UTM_BY_SOURCE.apex`) — antes
 *  um literal solto no call site (#8244). Constante própria (não um objeto
 *  `{source,medium,campaign}` como os demais desta seção) porque `medium`/
 *  `campaign` do triplo `apex` já vivem só no Worker e não têm outro
 *  consumidor fora dele; o classificador de aquisição (#8244) só precisa do
 *  `source`. */
export const DIARIA_APEX_SOURCE = "diaria-apex";

/** Cadastro inline no topo de cada hub temático (#5167 item 2,
 * `arquivo.diar.ia.br/temas/{slug}`) — mesmo mecanismo/motivação de
 * `ARQUIVO_INLINE_UTM` acima. `utm_source` PRÓPRIO (não `"arquivo"`): os hubs
 * são a landing page de SEO/GEO mais citada por assistente — medir essa
 * conversão separada da página de arquivo em si é o ponto da issue #5167
 * ("o tráfego roteado pra lá é o pior perfil possível pra confirmar"). Um
 * `utm_source` por SUPERFÍCIE, não por slug de hub individual — granularidade
 * suficiente sem multiplicar entradas de UTM a cada hub novo. */
export const HUB_INLINE_UTM = {
  source: "arquivo-hub",
  medium: "inline",
  campaign: "hub-inline-signup",
} as const;

/** CTA de e-mail injetado em todo post de Facebook no publish (#3991, valor
 * UTM adicionado no #4295) — `injectChannelLine` monta a linha a partir daqui
 * via `scripts/lib/social-cta-lines.ts`. */
export const FACEBOOK_CTA_UTM = {
  source: "facebook",
  medium: "organic_social",
  campaign: "post-cta",
} as const;

/** #12038: preparação do teste D1 de quatro semanas. Campanha separada
 * do post-cta histórico do Facebook para não contaminar a medição. */
export const SOCIAL_SIGNUP_TEST_UTM = {
  medium: "organic_social",
  campaign: "post-cta-12038",
} as const;

/**
 * #12735/#12786: link fixo da bio `diar.ia.br/video` (TikTok, Instagram,
 * Threads), que redireciona ao horizontal mais recente no YouTube. Montado por
 * `latestVideoBioLink` (`scripts/lib/shared/latest-video-redirect.ts`), um
 * `utm_source` por rede. `medium` igual ao `EXTERNAL_SURFACE_MEDIUM` (link
 * parado no perfil), escrito como literal porque este bloco é avaliado antes
 * daquela constante; `campaign` próprio, fora do `perfil-{source}` das bios
 * que apontam para a home, para as duas não colapsarem na mesma linha.
 */
export const LATEST_VIDEO_BIO_UTM = {
  medium: "bio",
  campaign: "video-horizontal",
} as const;

/** Redes cujo link da bio é o `diar.ia.br/video` (o `utm_source` de cada uma). */
export const LATEST_VIDEO_BIO_UTM_SOURCES = ["tiktok", "instagram", "threads"] as const;

/**
 * #13709: link por edição `diar.ia.br/video/{AAMMDD}` até o horizontal DA
 * edição, no 1º comentário do Reels (Instagram) e na resposta ao próprio post
 * (Threads). Montado por `editionVideoLink`
 * (`scripts/lib/shared/latest-video-redirect.ts`). `medium` próprio, fora do
 * `bio`, para o clique do comentário não colapsar com o do link da bio.
 */
export const EDITION_VIDEO_UTM = {
  medium: "comentario",
  campaign: "video-horizontal",
} as const;

/** Redes que levam o link por edição (o `utm_source` de cada uma). */
export const EDITION_VIDEO_UTM_SOURCES = ["instagram", "threads"] as const;

/**
 * #14918: chatbot da NexTags AI no Instagram (comentário com palavra-chave →
 * DM). `source`/`medium` decididos pelo editor na issue
 * (`utm_source=instagram&utm_medium=nextags`); o `medium` fixo é o que separa
 * os cadastros do chatbot dos do resto do Instagram na medição de CAC até
 * 30/12/2026. Dois links, duas `campaign`: o de cadastro que a DM entrega
 * (`NEXTAGS_CAPTACAO_UTM`) e o `/edicao` que a mensagem pronta "edição" entrega
 * (`NEXTAGS_EDICAO_UTM`; a rota mora em
 * `scripts/lib/shared/latest-edition-redirect.ts`).
 * Os links foram colados no painel da NexTags, cancelada em 28/12/2026
 * (#17594); o registro fica por causa das mensagens já enviadas (#17785).
 */
export const NEXTAGS_CAPTACAO_UTM = {
  source: "instagram",
  medium: "nextags",
  campaign: "captacao-comentario",
} as const;

export const NEXTAGS_EDICAO_UTM = {
  source: "instagram",
  medium: "nextags",
  campaign: "edicao-chatbot",
} as const;

/**
 * #15001: palavra-chave (`QUIZ`, `AULA`) vira DM da NexTags com o link do quiz
 * ou da aula. No Instagram (@vjpixel) vale por comentário num post ou por DM;
 * no TikTok (@diar.ia.br) só por DM, porque o painel não automatiza comentário
 * do TikTok (#15049). Desde 10/12/2026 (#15217) os fluxos "QUIZ por canal" e
 * "AULA por canal" do AI Hub escolhem o link pela condição `Canal atual É
 * TikTok`: ramo TikTok com `utm_source=tiktok`, ramo "senão" (Instagram,
 * webchat e demais) com `utm_source=instagram`. Um emissor por
 * palavra e por rede: `utm_source` é a rede, `utm_medium` o mesmo `nextags` do
 * #14918 e `utm_campaign` a palavra, para o clique não colapsar com a captação
 * nem com a mensagem "edição". O link mora no painel da NexTags: o editor cola o
 * que `nextagsKeywordLink` (`latest-edition-redirect.ts`) imprime.
 *
 * Origem MISTA (#15460, decisão do editor de 13/12/2026): os comentários com a
 * palavra-chave (`AULA`, `QUIZ`) que disparam a DM vêm tanto de post orgânico
 * da @vjpixel quanto de anúncio pago da Meta, e o link da DM é o mesmo nos dois
 * casos. Pela UTM não dá para separar um do outro. Ver `NEXTAGS_ATRIBUICAO`.
 */
export const NEXTAGS_KEYWORD_MEDIUM = "nextags" as const;

/**
 * Como a medição trata o clique/cadastro que chega com `utm_medium=nextags`
 * (#15460). A origem é `mista` (post orgânico + anúncio, docblock acima), e a
 * convenção decidida pelo editor é contar como ANÚNCIO: com `utm_source` da
 * Meta, o painel de anúncios (`origemDaInscricao`,
 * `scripts/lib/anuncios-coleta.ts`, que deixa `nextags` fora de
 * `MEDIUMS_ORGANICOS`) e a coleta da aula (`ehMediumPago`,
 * `scripts/lib/aula-delegue.ts`) põem esse inscrito no lado pago. Efeito
 * conhecido e aceito: o inscrito vindo do post orgânico entra no denominador do
 * custo por inscrição, que fica um pouco abaixo do real. Mudar a convenção é
 * decisão do editor, não ajuste de código.
 */
export const NEXTAGS_ATRIBUICAO = { origem: "mista", contaComo: "anuncio" } as const;

/** Nota da origem mista (#15460) que fecha a descrição dos emissores da NexTags disparados por comentário no Instagram. */
export const NEXTAGS_ORIGEM_MISTA_NOTA =
  "Origem mista (#15460): o comentário vem de post orgânico da @vjpixel ou de anúncio da Meta, e a UTM não separa os dois; com utm_source da Meta o painel de anúncios conta como anúncio (`NEXTAGS_ATRIBUICAO`).";

/** Redes onde a DM por palavra-chave pode rodar (o `utm_source` de cada uma). */
export const NEXTAGS_KEYWORD_SOURCES = ["instagram", "tiktok"] as const;
export type NextagsKeywordSource = (typeof NEXTAGS_KEYWORD_SOURCES)[number];

/**
 * Path do quiz "Qual seu nível no uso de chatbots de IA?" (#14820), porta de
 * entrada da aula gratuita do Delegue ao Claude. Fonte única do path para os
 * links que apontam pra ele: DM da NexTags (#15001), bloco da home e bios do
 * YouTube/Linktree (#15179).
 */
export const QUIZ_NIVEL_IA_PATH = "/quiz/nivel-ia";

/** URL absoluta do quiz, base das superfícies externas que apontam pra ele (#15179). */
export const QUIZ_NIVEL_IA_URL = `https://diar.ia.br${QUIZ_NIVEL_IA_PATH}`;

/** Path da página de inscrição da aula gratuita do Delegue ao Claude (14/01/2027). */
export const DELEGUECLAUDE_AULA_PATH = "/evento/delegueclaude";

/** URL absoluta da aula, base do link "Aula Delegue ao Claude" do canal do YouTube (#15179). */
export const DELEGUECLAUDE_AULA_URL = `https://diar.ia.br${DELEGUECLAUDE_AULA_PATH}`;

/** Palavra-chave → página e `utm_campaign`. Chave em minúscula; o painel casa sem diferenciar caixa. */
export const NEXTAGS_KEYWORD_LINKS = {
  quiz: { path: QUIZ_NIVEL_IA_PATH, campaign: "quiz-nivel-ia" },
  aula: { path: DELEGUECLAUDE_AULA_PATH, campaign: "aula-delegueclaude" },
} as const;
export type NextagsKeyword = keyof typeof NEXTAGS_KEYWORD_LINKS;

/**
 * #13323: links pro YouTube da seção "Vídeos" da home e da página
 * `diar.ia.br/videos` ("Ver no YouTube" de cada card e o botão "Inscreva-se
 * no canal"). `source`/`medium` iguais aos da página da edição
 * (`site-page-video.ts`, #12080: `utm_source=site&utm_medium=web`);
 * `campaign` próprio para separar o clique da grade do clique no player da
 * edição. Montado por `siteVideoYouTubeUrl` (`scripts/lib/site-home-page.ts`).
 */
export const SITE_VIDEOS_UTM = {
  source: "site",
  medium: "web",
  campaign: "site-videos",
} as const;

/**
 * #15179: bloco fixo da home (`diar.ia.br`) que leva ao quiz de nível
 * (`QUIZ_NIVEL_IA_PATH`). Triplo decidido na issue: `source` próprio do site,
 * `medium` da posição (home) e o mesmo `campaign` da DM da NexTags
 * (`NEXTAGS_KEYWORD_LINKS.quiz`), que o `source` separa. Montado por
 * `homeQuizUrl` (`scripts/lib/site-home-page.ts`).
 */
export const HOME_QUIZ_UTM = {
  source: "diaria-site",
  medium: "home",
  campaign: "quiz-nivel-ia",
} as const;

/** `utm_campaign` compartilhado por X e Threads no CTA de `{edition_url}` da
 * seção `# Curto` (#4295) — mesmo texto/link, só `utm_source` difere por canal. */
const EDICAO_DIARIA_UTM_CAMPAIGN = "edicao-diaria";

/** X/Twitter — CTA de `{edition_url}` em `# Curto` (#4295, tag aplicada em
 * `scripts/prep-twitter-posts.ts` DEPOIS que `resolve-edition-url.ts` já
 * substituiu o placeholder pela URL base, sem UTM, em 03-social.md). */
export const TWITTER_EDITION_UTM = {
  source: "twitter",
  medium: "organic_social",
  campaign: EDICAO_DIARIA_UTM_CAMPAIGN,
} as const;

/** Threads — mesmo CTA/campanha do X acima, `utm_source` distinto (#4295,
 * tag aplicada em `scripts/publish-threads.ts`). */
export const THREADS_EDITION_UTM = {
  source: "threads",
  medium: "organic_social",
  campaign: EDICAO_DIARIA_UTM_CAMPAIGN,
} as const;

/** Facebook — permalink da edição na linha de canal do 4º post (`## um`,
 * USE MELHOR, #11724) no lugar do CTA de assinatura. Mesma campanha do X/
 * Threads (`edicao-diaria`); o `utm_content=usemelhor` entra depois, no
 * `finalizeUseMelhorTextChannelPostText`. Montado em
 * `scripts/lib/social-cta-lines.ts` (`facebookUseMelhorEditionLine`). */
export const FACEBOOK_EDITION_UTM = {
  source: "facebook",
  medium: "organic_social",
  campaign: EDICAO_DIARIA_UTM_CAMPAIGN,
} as const;

/** Instagram — permalink da edição no comentário que o publish deixa no 4º
 * post (`## um`, #11724; não fixado: a Graph API não fixa comentário). Montado
 * em `scripts/lib/social-cta-lines.ts` (`instagramUseMelhorEditionComment`). */
export const INSTAGRAM_EDITION_UTM = {
  source: "instagram",
  medium: "organic_social",
  campaign: EDICAO_DIARIA_UTM_CAMPAIGN,
} as const;

/** `utm_content` próprio do 4º post (`## um`, USE MELHOR) — mede separado dos
 * destaques. Mora aqui desde o #13998: antes vivia em `use-melhor-post.ts`
 * (que segue reexportando), e `social-cta-lines.ts` importar de lá puxava
 * `newsletter-parse.ts` e 10 módulos de `lib/diaria/` para dentro do fecho de
 * imports da retrospectiva mensal (`lib/mensal/retrospectiva-*.ts`). */
export const USE_MELHOR_UTM_CONTENT = "usemelhor";

/** LinkedIn — CTA de `{edition_url}` no `## post_pixel` (post pessoal do
 * Pixel, #1690) — distinto do post principal do LinkedIn, que não leva
 * link/UTM no corpo por decisão preservada em #595/#3627 (ver
 * `LINKEDIN_CTA_LINE = null` acima). Tag aplicada em
 * `scripts/resolve-post-pixel.ts` (#4295). */
export const LINKEDIN_POST_PIXEL_UTM = {
  source: "linkedin",
  medium: "organic_social",
  campaign: "post-pixel",
} as const;

/** Rodapé de navegação cruzada da página de Cursos (#4295) — mesmo padrão de
 * `ARQUIVO_FOOTER_NAV_UTM`/`LIVROS_INLINE_UTM` (só source+medium, sem
 * campaign de verdade — link de nav, não funil de conversão). Cursos ficou
 * de fora quando Livros ganhou o parâmetro em #4051 — assimetria pura, não
 * decisão editorial (issue #4295). */
export const CURSOS_FOOTER_NAV_UTM = {
  source: "cursos",
  medium: "footer-nav",
} as const;

/** Card em DESTAQUE da página de Cursos (#10497) — `featured: true` no seed,
 * hoje a aula paga Conteúdo Autêntico com IA (`diar.ia.br/produto/
 * conteudo-autentico`, #10403). Link cross-host cursos → apex: sem UTM, a
 * venda vinda da vitrine de cursos chegaria como tráfego direto. Montado por
 * `featuredCourseUrl` em `scripts/build-cursos-page.ts`. */
export const CURSOS_FEATURED_CARD_UTM = {
  source: "cursos",
  medium: "featured-card",
  campaign: "cursos-destaque",
} as const;

/**
 * Pills de curadoria do bloco PARA ENCERRAR (`CURADORIA_PILLS`,
 * `scripts/lib/shared/encerramento-snippet.ts`) — direção NEWSLETTER →
 * curadoria (#4536/#4553), oposta a `CURSOS_FOOTER_NAV_UTM`/
 * `ARQUIVO_FOOTER_NAV_UTM` acima (curadoria → `diar.ia.br`). Antes desta
 * fatia as 3 pills saíam cruas, sem UTM — impossível medir quantos cliques
 * cada uma gera a partir do e-mail diário (~548 leitores/dia, #4553). Mesmo
 * `source`/`medium` nas pills (o leitor clicou dentro do e-mail da
 * newsletter), `campaign` único por pill. A pill "Equipamentos" (Amazon,
 * `DIARIA_AMAZON_LOJA_URL`) ficou de fora até o #4968 — o clique já era
 * mensurável pela Beehiiv via URL completo, mas colapsava com qualquer outra
 * colocação do mesmo storefront (mensal, post social); `EQUIPAMENTOS_RODAPE_UTM`
 * abaixo fecha essa desambiguação sem depender do destino (a Amazon não
 * devolve analytics pra gente).
 */
export const CURSOS_RODAPE_UTM = {
  source: "newsletter",
  medium: "email",
  campaign: "cursos-rodape",
} as const;

/** Pill "Livros" do PARA ENCERRAR — ver `CURSOS_RODAPE_UTM` acima. */
export const LIVROS_RODAPE_UTM = {
  source: "newsletter",
  medium: "email",
  campaign: "livros-rodape",
} as const;

/** Pill "Equipamentos" do PARA ENCERRAR (#4968) — ver `CURSOS_RODAPE_UTM` acima. */
export const EQUIPAMENTOS_RODAPE_UTM = {
  source: "newsletter",
  medium: "email",
  campaign: "equipamentos-rodape",
} as const;

/** Pill "Edições anteriores" do PARA ENCERRAR (renomeada de "Arquivo" no #4968; #4536, pill original) — ver `CURSOS_RODAPE_UTM` acima. */
export const ARQUIVO_RODAPE_UTM = {
  source: "newsletter",
  medium: "email",
  campaign: "arquivo-rodape",
} as const;

/**
 * Pill "Jogar É IA?" do PARA ENCERRAR (renomeada de "É IA?" no #4968; #4550,
 * pill original, 1ª das 3 superfícies de distribuição própria do jogo) —
 * mesmo padrão de `CURSOS_RODAPE_UTM`/
 * `LIVROS_RODAPE_UTM`/`ARQUIVO_RODAPE_UTM` acima (direção newsletter →
 * `/jogar`). Decisão do editor (comentários do #4550, 260804): o "É IA?" tem
 * o motor de divulgação inteiro construído (card assinado, ranking público,
 * cadastro inline) mas ~8 votos/edição e 2 cadastros na vida do mecanismo —
 * "ninguém chega na porta". Overnight instrumenta a medição (este UTM +
 * `JOGAR_POST_DEDICADO_UTM`/`buildJogarBioCampaign` abaixo); publicar em
 * qualquer superfície (frequência, texto final, escolha de plataforma pro
 * post/bio) continua 100% editorial.
 */
export const JOGAR_RODAPE_UTM = {
  source: "newsletter",
  medium: "email",
  campaign: "jogar-rodape",
} as const;

/**
 * #16329: links do crédito de ferramentas (Clarice) e do convite social
 * (YouTube) no rodapé da diária. Sem campanha própria eles eram idênticos aos
 * das caixas, o ESP somava os cliques e o ranking das caixas contava o rodapé.
 * O sufixo `-rodape` é o que `box-click-report.ts` descarta.
 */
export const CLARICE_RODAPE_UTM = {
  source: "newsletter",
  medium: "email",
  campaign: "clarice-rodape",
} as const;

/** Ícone do YouTube no convite social — ver `CLARICE_RODAPE_UTM` acima. */
export const YOUTUBE_RODAPE_UTM = {
  source: "newsletter",
  medium: "email",
  campaign: "youtube-rodape",
} as const;

/**
 * Short do vídeo do destaque (#16582). A campanha NÃO é o AAMMDD puro (marca do
 * horizontal): é por ela que `matchEditionVideo` separa os três vídeos do canal.
 */
export const YOUTUBE_DESTAQUE_SHORT_UTM = {
  source: "youtube",
  medium: "video",
  campaignPrefix: "destaque-",
} as const;

/**
 * Post de imagens do @diariabr (#16839, teste de 10 edições), publicado à mão pelo Chrome.
 * Campanha `post-{AAMMDD}-{peca}`, com `peca` = `d1`, `d2`, `d3` ou `um`.
 */
export const YOUTUBE_POST_UTM = {
  source: "youtube",
  medium: "post",
  campaignPattern: "post-{AAMMDD}-{peca}",
} as const;

/**
 * Link contextual do hub temático DENTRO do corpo do destaque (#4907) —
 * direção newsletter → hub, emitido só quando as manchetes do dia casam
 * `HUB_KEYWORD_PATTERNS` de um dos hubs existentes
 * (`scripts/lib/hub-match.ts::matchEditionHub`). Distinto de dois emissores
 * já existentes com quem seria fácil confundir:
 *   - `HUB_*_FOOTER_NAV_UTM` acima (`hub-anthropic-claude`/etc.) é a direção
 *     OPOSTA — link "diar.ia.br" no rodapé do PRÓPRIO hub, não link pro hub
 *     saindo da newsletter;
 *   - `ARQUIVO_RODAPE_UTM` é a pill fixa "Arquivo" do PARA ENCERRAR, sempre
 *     pra RAIZ do arquivo — este UTM aqui aponta pro hub temático
 *     específico do dia, nunca pra pill (issue #4907: "não colocar isso em
 *     CURADORIA_PILLS" — a pill é bloco fixo, #4413, o link de hub é
 *     variável por edição).
 * `campaign` varia por hub (`hub-{slug}-contextual`) — `{slug}` é o único
 * placeholder desta entry, mesmo padrão de `WHATSAPP_SHARE_UTM.campaignPattern`
 * (`"{edition}"`) acima: o valor literal só existe no call site
 * (`buildHubContextualUrl`), o registry guarda o PADRÃO pra `/utms`
 * reconhecer qualquer campanha `hub-*-contextual` que chegar da Beehiiv.
 */
export const HUB_CONTEXTUAL_UTM = {
  source: "newsletter",
  medium: "email",
  campaignPattern: "hub-{slug}-contextual",
} as const;

/**
 * Post/story dedicado de divulgação do "/jogar" fora da edição (#4550, 2ª das
 * 3 superfícies) — conteúdo publicado manualmente pelo editor em qualquer
 * rede social; QUAL plataforma e QUANDO publicar são decisão 100% editorial,
 * fora do escopo desta instrumentação (comentário do #4550, 260804: "Overnight
 * prepara as peças; a publicação fica com o editor"). `utm_source="social"`
 * genérico — diferente de `FACEBOOK_CTA_UTM`/`TWITTER_EDITION_UTM`/
 * `LINKEDIN_POST_PIXEL_UTM` acima (1 emissor por plataforma, porque cada um é
 * injetado automaticamente num canal FIXO), este post não tem plataforma fixa:
 * o editor escolhe onde publicar a cada vez, então um único `utm_campaign`
 * mede a divulgação como UM funil, independente de canal. `medium=
 * "organic_social"` segue a mesma convenção dos emissores de post acima.
 * Resolvida em `scripts/lib/jogar-promo-urls.ts::buildJogarPostDedicadoUrl`.
 */
export const JOGAR_POST_DEDICADO_UTM = {
  source: "social",
  medium: "organic_social",
  campaign: "jogar-post-dedicado",
} as const;

/** Rodapé de navegação cruzada da página de Livros (#4537 item 2) — mesmo
 * padrão de `CURSOS_FOOTER_NAV_UTM`/`ARQUIVO_FOOTER_NAV_UTM` (só source+medium,
 * sem campaign de verdade — link de nav, não funil de conversão). Livros
 * emitia o literal solto `"utm_source=livros&utm_medium=footer-nav"` direto
 * em `build-livros-page.ts:360` desde #4051 — último dos três fora do
 * registry (Cursos/Arquivo já tinham migrado, #4295/#4312). */
export const LIVROS_FOOTER_NAV_UTM = {
  source: "livros",
  medium: "footer-nav",
} as const;

/** Rodapé de navegação cruzada de um hub temático (#4558 Parte A,
 * `scripts/lib/hubs/{slug}.ts`) — mesmo padrão de
 * `CURSOS_FOOTER_NAV_UTM`/`ARQUIVO_FOOTER_NAV_UTM`/`LIVROS_FOOTER_NAV_UTM`
 * (só source+medium, sem campaign de verdade — link de nav, não funil de
 * conversão). `source` é prefixado `hub-` (não `arquivo`) porque o hub é uma
 * sub-rota de `arquivo.diar.ia.br` mas mede uma superfície distinta da
 * listagem de edições — misturar o source com `ARQUIVO_FOOTER_NAV_UTM`
 * esconderia qual das duas páginas gerou o clique.
 *
 * Antes do #8005 esta era 1 constante `HUB_{SLUG}_FOOTER_NAV_UTM` por hub
 * publicado (7 no total: anthropic-claude, openai-chatgpt, google-gemini,
 * meta-ai, brasil-regulacao, mercado-trabalho, medicina-saude — histórico
 * completo em `git log` deste arquivo). Todas eram idênticas em forma, só
 * `source` variando por uma regra mecânica (`hub-{slug}`); a factory
 * substitui as 15 sem mudar nenhum valor emitido. Um hub novo (mais temas
 * virão, decisão do editor 260804: hubs de empresa e temáticos coexistem)
 * chama esta função com o próprio slug — não precisa mais de constante
 * dedicada. */
export type HubSlug =
  | "anthropic-claude"
  | "openai-chatgpt"
  | "google-gemini"
  | "meta-ai"
  | "brasil-regulacao"
  | "mercado-trabalho"
  | "medicina-saude"
  | "deepfake";

export function hubFooterNavUtm(slug: HubSlug) {
  return {
    source: `hub-${slug}`,
    medium: "footer-nav",
  } as const;
}

/** Box rotativo de divulgação dos hubs temáticos na newsletter (#5263,
 * `scripts/lib/shared/hub-divulgacao-box.ts`) — 1 hub por edição, escolhido
 * por rotação determinística. `medium` distinto de `HUB_*_FOOTER_NAV_UTM`
 * (aqueles são "footer-nav", link de saída no rodapé do PRÓPRIO hub; este é
 * "newsletter-box", clique VINDO da newsletter pro hub) — as duas origens
 * nunca podem colapsar no mesmo par source+medium, ou o clique perderia a
 * informação de QUAL superfície gerou. `campaign` é o slug do hub em rotação
 * naquela edição (varia por dia — nunca um literal fixo). */
export const HUB_DIVULGACAO_BOX_UTM = {
  source: "diaria-newsletter",
  medium: "hub-divulgacao-box",
} as const;

/** Rodapé de navegação cruzada da página-índice `/temas/` (#5256,
 * `scripts/lib/shared/hub-index-page.ts`) — mesmo padrão `HUB_*_FOOTER_NAV_UTM`
 * acima, source próprio (`hub-index`, não `arquivo`) porque o índice é uma
 * superfície distinta da listagem de edições E de qualquer hub individual —
 * mede quem clicou "voltar" a partir da PÁGINA-ÍNDICE especificamente. */
export const HUB_INDEX_FOOTER_NAV_UTM = {
  source: "hub-index",
  medium: "footer-nav",
} as const;

/** Rodapé de navegação cruzada de uma página de entidade (#5125,
 * `scripts/lib/entities/{slug}.ts`) — mesmo padrão de `HUB_*_FOOTER_NAV_UTM`/
 * `hubFooterNavUtm` acima (só source+medium, link de nav, não funil de
 * conversão), prefixo `entity-` (não `hub-`) porque é um formato distinto
 * (índice cronológico de menções, publicado em `especial.diar.ia.br`, não
 * `arquivo.diar.ia.br/temas/*`).
 *
 * Antes do #8005 esta era 1 constante `ENTITY_{SLUG}_FOOTER_NAV_UTM` por
 * entidade publicada (8 no total: perplexity, xai, amazon, samsung, apple,
 * deepseek, oracle, alibaba — histórico completo em `git log` deste
 * arquivo). Mesmo racional de `hubFooterNavUtm` — todas idênticas em forma,
 * só `source` variando por uma regra mecânica (`entity-{slug}`). Uma página
 * de entidade nova chama esta função com o próprio slug — não precisa mais
 * de constante dedicada. */
export type EntitySlug =
  | "perplexity"
  | "xai"
  | "amazon"
  | "samsung"
  | "apple"
  | "deepseek"
  | "oracle"
  | "alibaba"
  | "tse"
  | "pl-2338"
  | "nubank"
  | "maritaca-ai";

export function entityFooterNavUtm(slug: EntitySlug) {
  return {
    source: `entity-${slug}`,
    medium: "footer-nav",
  } as const;
}

/** Link "Arquivo completo em {url}" do post semanal do Instagram
 * (`scripts/lib/format-weekly-social.ts`, #4537 item 1) — o #4295 cobriu os
 * links que a pipeline DIÁRIA publica; o post semanal ficou fora do escopo
 * daquela issue e nunca ganhou UTM. Volume baixo (~1 link/semana, e o
 * Instagram não linka no corpo — o app suprime o Referer mesmo se o leitor
 * copiar o texto), mas mantém o inventário completo e sem literal solto.
 * #10038: a caption deixou de emitir este link (entrada `aposentado` em
 * `UTM_EMITTERS`); o triplo fica pelo histórico e como baseline dos testes
 * de atribuição dos siblings abaixo. */
export const INSTAGRAM_WEEKLY_ARCHIVE_UTM = {
  source: "instagram",
  medium: "organic_social",
  campaign: "weekly-archive",
} as const;

/** MESMO link "Arquivo completo em {url}", mas no post semanal do FACEBOOK
 * (`formatFacebookWeekly`, #5348) — sibling de `INSTAGRAM_WEEKLY_ARCHIVE_UTM`
 * com `source` PRÓPRIO. Reusar o triplo do Instagram aqui atribuiria cliques
 * vindos do Facebook ao Instagram nas métricas — o link é clicável no corpo
 * do post do Facebook (diferente do Instagram, que suprime o link no corpo e
 * usa "link na bio"), então o volume de clique real tende a ser bem maior
 * que o do Instagram; misturar as duas fontes mascararia qual canal está de
 * fato convertendo. */
export const FACEBOOK_WEEKLY_ARCHIVE_UTM = {
  source: "facebook",
  medium: "organic_social",
  campaign: "weekly-archive",
} as const;

/** MESMO link "Arquivo completo em {url}", mas no post semanal do THREADS
 * (`formatThreadsWeekly`, #5348 — unidade dedicada de carrossel de imagem
 * pro Threads) — sibling de `INSTAGRAM_WEEKLY_ARCHIVE_UTM`/
 * `FACEBOOK_WEEKLY_ARCHIVE_UTM` com `source` PRÓPRIO. Reusar o triplo de
 * outro canal aqui misturaria a atribuição de cliques — mesmo racional que
 * já motivou o triplo próprio do Facebook (o Threads também linka
 * clicável no corpo, diferente do Instagram). */
export const THREADS_WEEKLY_ARCHIVE_UTM = {
  source: "threads",
  medium: "organic_social",
  campaign: "weekly-archive",
} as const;

/** MESMO link "Arquivo completo em {url}", mas no post semanal do X/TWITTER
 * (`formatTwitterWeekly`, #8056) — sibling de `INSTAGRAM_WEEKLY_ARCHIVE_UTM`/
 * `FACEBOOK_WEEKLY_ARCHIVE_UTM`/`THREADS_WEEKLY_ARCHIVE_UTM` com `source`
 * PRÓPRIO. Mesmo racional de atribuição — o X linka clicável no corpo do
 * tweet (diferente do Instagram), então reusar outro `source` misturaria a
 * atribuição de cliques entre canais. */
export const TWITTER_WEEKLY_ARCHIVE_UTM = {
  source: "twitter",
  medium: "organic_social",
  campaign: "weekly-archive",
} as const;

/** MESMO link de arquivo do post semanal, mas no LINKEDIN (#14846). O post
 * do LinkedIn reusa o texto do Facebook (`fbCaption`, decisão do #8052), e
 * até aqui levava junto o `utm_source=facebook` — clique vindo do LinkedIn
 * caía na conta do Facebook. `toLinkedInWeeklyCaption`
 * (`scripts/lib/format-weekly-social.ts`) troca só a URL do arquivo pela
 * deste triplo; o resto do texto segue o do Facebook. `medium`/`campaign`
 * iguais aos dos siblings: só o `source` separa o canal. */
export const LINKEDIN_WEEKLY_ARCHIVE_UTM = {
  source: "linkedin",
  medium: "organic_social",
  campaign: "weekly-archive",
} as const;

/** Cadastro no gate inline do worker `cursos` (`workers/cursos/src/subscribe.ts`,
 * #4052) — fold-in do drift pré-existente apontado pelo #4295: o worker já
 * emitia este triplo com literais locais, ausente do registry/`/utms`. Move
 * pra cá sem mudar o valor emitido (mesmo `source`/`medium`/`campaign`). */
export const CURSOS_GATE_INLINE_UTM = {
  source: "cursos",
  medium: "gate-inline",
  campaign: "cursos-gate-signup",
} as const;

/** Opt-in de newsletter embutido no form de IDENTIDADE (#3975 — nome/e-mail
 * pra entrar no leaderboard, `renderIdentityFormBlock`/`identityFormScript`
 * em `workers/poll/src/jogar.ts`, `POST /jogar/identify`). #4125 (item 4):
 * antes deste UTM, `identify.ts` chamava `subscribeToBeehiiv` sem 4º
 * argumento e caía no default `JOGAR_INLINE_UTM` — colidindo com o form
 * standalone do #3580 (que só sobrevive em `/jogar/quiz` desde o #3975
 * substituir sua contraparte em `/jogar`/sequência por ESTE form de
 * identidade), tornando as duas conversões indistinguíveis na atribuição. */
export const JOGAR_IDENTIFY_INLINE_UTM = {
  source: EIA_STANDALONE_SOURCE,
  medium: "jogar-identify",
  campaign: "eia-jogar-identify-signup",
} as const;

/** Bloco encaminhável por WhatsApp, dentro do D1 de cada edição diária
 * (#4486, posição/conteúdo revisados em #4570, #5152) — `utm_campaign` traz o
 * AAMMDD da edição que gerou o encaminhamento. Desde #4570 a URL aponta pra
 * PÁGINA DA EDIÇÃO (`diar.ia.br/p/{seoSlug(D1)}`), não mais direto pra home —
 * a UTM foi mantida por decisão explícita (#4570): preserva a atribuição de
 * assinante novo a quem se cadastrar pelo formulário embutido na própria
 * página da edição, mesmo o bloco tendo deixado de ser um CTA de assinatura
 * direto. Fonte dos valores:
 * `scripts/lib/newsletter-render-html.ts::buildWhatsappEditionUrl`. */
export const WHATSAPP_SHARE_UTM = {
  source: "whatsapp",
  medium: "share",
  campaignPattern: "{edition}",
} as const;

/** Bloco fixo "Convide um amigo a assinar" (#5794, pedido de leitor) — botão
 * WhatsApp DISTINTO do `WHATSAPP_SHARE_UTM` acima: aquele compartilha a
 * NOTÍCIA (D1, `utm_campaign` = AAMMDD da edição); este compartilha o
 * CONVITE DE ASSINATURA em si, apontando pra HOME (`diar.ia.br/`), com
 * `utm_campaign` FIXO (`convite-leitor`) — não varia por edição, porque o
 * texto/link em si não muda de uma edição pra outra (mesmo padrão de campanha
 * fixa de `hub-index-footer-nav`). Fonte dos valores:
 * `scripts/lib/newsletter-render-html.ts::buildConviteAmigoLink`. */
export const CONVITE_AMIGO_UTM = {
  source: "whatsapp",
  medium: "referral",
  campaign: "convite-leitor",
} as const;

/** Newsletter semanal do LinkedIn (#4456) — `utm_campaign` traz o ciclo `{YY}w{WW}`
 * (ex: `ln-26w31`), `utm_content` varia por posição (`mencao-abertura`/`cta-abertura`/
 * `lista`/`cta-fim` — `item-01`/`02`/`03` SAÍRAM quando o link por
 * destaque foi removido, comentário 260802 3º do #4456; `cta-abertura` e
 * `mencao-abertura` ENTRARAM em 260803, o 1º com o 3º CTA de assinatura, o 2º ao
 * descobrir ao vivo que o LinkedIn auto-linka o wordmark em prosa pra home CRUA
 * e come a UTM — pré-linkar com âncora estendida além do domínio recupera esse
 * clique, ver `linkifyWordmark`; `cta-usemelhor` SAIU em #8025, decisão do editor
 * de remover o CTA de assinatura do bloco Use Melhor).
 * Fonte dos valores: `scripts/lib/weekly-linkedin-render.ts`. */
export const LINKEDIN_WEEKLY_UTM = {
  source: "linkedin",
  medium: "newsletter",
  campaignPattern: "ln-{cycle}",
} as const;

/**
 * Clique no link de confirmação de 1-clique do Worker `reativar` (#4530,
 * decisão do editor 260803) — o LEITOR confirma ativamente o cadastro Pending
 * clicando no CTA do bloco de intro do canal Brevo próprio
 * (`data/snippets/brevo-diaria-pending-intro.md`). `referringSite` distinto
 * do triplo UTM porque `workers/reativar/src/index.ts` chama a MESMA API
 * Beehiiv (`POST /subscriptions`) que aceita `referring_site` além dos 3 UTMs
 * — ver `BREVO_DIARIA_PROMOCAO_SCORE_UTM` abaixo pro segundo caminho, que
 * NUNCA deve compartilhar este `utm_campaign`: a métrica que interessa ao
 * #4476 é justamente "o leitor clicou" vs. "o sistema promoveu por score", e
 * misturar os dois no mesmo campaign perderia essa comparação. */
export const BREVO_DIARIA_REATIVAR_CLIQUE_UTM = {
  source: "brevo-diaria",
  medium: "reativacao-pending",
  campaign: "pending-reativar-clique",
  referringSite: "brevo-diaria-reativar",
} as const;

/** Promoção AUTOMÁTICA por score de engajamento (#4530) —
 * `scripts/evaluate-brevo-diaria.ts::promoteBeehiivSubscription`, via
 * `runEvaluation` quando `classifyBrevoDiariaAction` decide promover pela
 * taxa de abertura, sem clique do leitor. Mesmo `source`/`medium` de
 * `BREVO_DIARIA_REATIVAR_CLIQUE_UTM` (ambos são o canal Brevo Pending), mas
 * `campaign`/`referringSite` PRÓPRIOS — nunca reusar os do clique acima. */
export const BREVO_DIARIA_PROMOCAO_SCORE_UTM = {
  source: "brevo-diaria",
  medium: "reativacao-pending",
  campaign: "pending-promocao-score",
  referringSite: "brevo-diaria-evaluate",
} as const;

/** Uma entrada do inventário: um ponto do código que emite UTM. */
export interface UtmEmitter {
  /** Identificador estável — chave de join com os metadados editáveis da UI. */
  id: string;
  /** Rótulo humano curto (aparece na tabela do Studio). */
  label: string;
  /** `utm_source` literal emitido. */
  source: string;
  /** `utm_medium` literal, ou o padrão quando é dinâmico (ex: `{medium}`). */
  medium: string;
  /**
   * Padrão do `utm_campaign`. Placeholders entre chaves marcam a parte
   * dinâmica: `{ciclo}`, `{posicao}`, `{partner}`, `{arm}`.
   */
  campaignPattern: string;
  /** Arquivo (path relativo à raiz do repo) onde o UTM é montado. */
  originFile: string;
  /** Descrição humana da POSIÇÃO do link — onde o leitor clica. */
  description: string;
  /** Status editorial default (a UI pode sobrescrever via metadados). */
  status: UtmEmitterStatus;
  /**
   * #12786: `true` quando o link leva para fora do cadastro (ex.: o
   * `diar.ia.br/video` da bio, que redireciona ao YouTube). Não converter em
   * assinante é o esperado, então o `/utms` não acusa `sem_conversao`.
   * Ausente = o link leva ao cadastro e a falta de conversão é drift.
   */
  noSignupExpected?: true;
}

/**
 * Inventário completo (levantado no #4041, atualizado no #4040/#4059).
 *
 * Regra de manutenção: emissor novo entra AQUI e importa daqui — nunca um
 * literal solto no call site. `test/utm-registry.test.ts` trava a coerência
 * entre este arquivo e os valores realmente exportados pelos emissores.
 */
export const UTM_EMITTERS: readonly UtmEmitter[] = [
  ...(["linkedin", "facebook", "instagram"] as const).map((source) => ({
    id: `${source}-signup-test-12038`,
    label: `${source} — teste de assinatura D1`,
    source,
    medium: SOCIAL_SIGNUP_TEST_UTM.medium,
    campaignPattern: SOCIAL_SIGNUP_TEST_UTM.campaign,
    originFile: "scripts/lib/social-signup-preparation.ts",
    description: "Preparação local do teste de quatro semanas (#12038); Instagram: comentário e bio. Não publica.",
    status: "ativo" as const,
  })),
  ...LATEST_VIDEO_BIO_UTM_SOURCES.map((source) => ({
    id: `${source}-bio-video-horizontal-12735`,
    label: `${source} — link da bio para o vídeo horizontal`,
    source,
    medium: LATEST_VIDEO_BIO_UTM.medium,
    campaignPattern: LATEST_VIDEO_BIO_UTM.campaign,
    originFile: "scripts/lib/shared/latest-video-redirect.ts",
    description:
      "Link fixo da bio (diar.ia.br/video, #12735): redireciona ao horizontal mais recente no YouTube; o editor cola o link na bio da rede. Leva ao YouTube, não ao cadastro.",
    status: "ativo" as const,
    noSignupExpected: true as const,
  })),
  ...EDITION_VIDEO_UTM_SOURCES.map((source) => ({
    id: `${source}-comentario-video-horizontal-13709`,
    label: `${source} — link por edição para o vídeo horizontal`,
    source,
    medium: EDITION_VIDEO_UTM.medium,
    campaignPattern: EDITION_VIDEO_UTM.campaign,
    originFile: "scripts/lib/shared/latest-video-redirect.ts",
    description:
      "Link por edição (diar.ia.br/video/{AAMMDD}, #13709) no 1º comentário do Reels (Instagram) ou na resposta ao próprio post (Threads): redireciona ao horizontal DA edição no YouTube. Leva ao YouTube, não ao cadastro.",
    status: "ativo" as const,
    noSignupExpected: true as const,
  })),
  {
    id: "instagram-nextags-captacao-14918",
    label: "instagram — DM do chatbot NexTags com o link de cadastro",
    source: NEXTAGS_CAPTACAO_UTM.source,
    medium: NEXTAGS_CAPTACAO_UTM.medium,
    campaignPattern: NEXTAGS_CAPTACAO_UTM.campaign,
    originFile: "scripts/lib/shared/utm-registry.ts",
    description:
      "Link de cadastro que a automação de comentário da NexTags AI mandava por DM (#14918): o lead toca o link e se cadastra no formulário de sempre. NexTags cancelada em 28/12/2026 (#17594); DMs já enviadas seguem com o link. " +
      NEXTAGS_ORIGEM_MISTA_NOTA,
    status: "ativo" as const,
  },
  {
    id: "instagram-nextags-edicao-14918",
    label: "instagram — mensagem 'edição' do chatbot NexTags (/edicao)",
    source: NEXTAGS_EDICAO_UTM.source,
    medium: NEXTAGS_EDICAO_UTM.medium,
    campaignPattern: NEXTAGS_EDICAO_UTM.campaign,
    originFile: "scripts/lib/shared/latest-edition-redirect.ts",
    description:
      "Link fixo diar.ia.br/edicao (#14918) na mensagem pronta do chatbot: redireciona à página da edição mais recente. Leva à edição, não ao cadastro. O link direto /p/{slug} gravado no campo de conta da NexTags até 28/12/2026 (#14980, #17594) leva a mesma UTM.",
    status: "ativo" as const,
    noSignupExpected: true as const,
  },
  ...NEXTAGS_KEYWORD_SOURCES.flatMap((source) =>
    (Object.keys(NEXTAGS_KEYWORD_LINKS) as NextagsKeyword[]).map((keyword) => ({
      id: `${source}-nextags-${keyword}-15001`,
      label: `${source} — DM da NexTags à palavra-chave ${keyword.toUpperCase()} (${NEXTAGS_KEYWORD_LINKS[keyword].path})`,
      source,
      medium: NEXTAGS_KEYWORD_MEDIUM,
      campaignPattern: NEXTAGS_KEYWORD_LINKS[keyword].campaign,
      originFile: "scripts/lib/shared/latest-edition-redirect.ts",
      description:
        (source === "tiktok"
          ? `Link que o fluxo "${keyword.toUpperCase()} por canal" da NexTags (ramo TikTok) manda por DM a quem envia ${keyword.toUpperCase()} na DM do @diar.ia.br no TikTok (#15001, #15217): `
          : `Link que a NexTags manda por DM a quem comenta ${keyword.toUpperCase()} num post ou envia a palavra na DM (#15001; ramo "senão" do fluxo "${keyword.toUpperCase()} por canal", #15217): `) +
        `diar.ia.br${NEXTAGS_KEYWORD_LINKS[keyword].path}. O link mora no painel da NexTags; \`nextagsKeywordLink\` monta a URL. ` +
        (keyword === "quiz"
          ? "Leva ao quiz, não ao cadastro da diária; o quiz repassa as UTMs ao link da aula."
          : "Leva à inscrição da aula (formulário do Kit dos cursos, que recebe a URL com as UTMs no referrer), não ao cadastro da diária.") +
        (source === "tiktok"
          ? " Sem automação de comentário do TikTok no painel (#15049): o post pede a palavra na DM. Ramo TikTok ainda sem teste com DM real (#15217)."
          : ` ${NEXTAGS_ORIGEM_MISTA_NOTA}`),
      status: "ativo" as const,
      noSignupExpected: true as const,
    })),
  ),
  {
    id: "site-videos-13323",
    label: "Home e /videos — links pro YouTube (cards e inscrição no canal)",
    source: SITE_VIDEOS_UTM.source,
    medium: SITE_VIDEOS_UTM.medium,
    campaignPattern: SITE_VIDEOS_UTM.campaign,
    originFile: "scripts/lib/site-home-page.ts",
    description:
      "Seção \"Vídeos\" da home e página diar.ia.br/videos (#13323): link \"Ver no YouTube\" de cada card e " +
      "botão \"Inscreva-se no canal\". O card em si leva à página da edição (/p/{slug}); só estes links saem pro YouTube.",
    status: "ativo" as const,
    noSignupExpected: true as const,
  },
  {
    id: "home-quiz-nivel-ia-15179",
    label: "Home — bloco do quiz de nível no uso de IA",
    source: HOME_QUIZ_UTM.source,
    medium: HOME_QUIZ_UTM.medium,
    campaignPattern: HOME_QUIZ_UTM.campaign,
    originFile: "scripts/lib/site-home-page.ts",
    description:
      "Bloco fixo da home diar.ia.br, depois do destaque do dia e dos vídeos, antes dos cadernos especiais (#15179): botão " +
      "\"Fazer o quiz\" para diar.ia.br/quiz/nivel-ia. Leva ao quiz, não ao cadastro da diária; o quiz repassa " +
      "as UTMs ao link da aula.",
    status: "ativo" as const,
    noSignupExpected: true as const,
  },
  {
    id: "site-apoiar-redirect",
    label: "Menu/rodapé 'Apoiar' do site → Apoia.se (redirect /apoiar/ir)",
    source: APOIAR_REDIRECT_UTM_SOURCE,
    medium: APOIAR_REDIRECT_UTM_MEDIUM,
    campaignPattern: APOIAR_REDIRECT_UTM_CAMPAIGN,
    originFile: "workers/site/src/index.ts",
    description:
      "Item 'Apoiar' do menu global e do rodapé (diar.ia.br) — passa por /apoiar/ir, que " +
      "conta o clique (#7915) e redireciona pro Apoia.se com este UTM (#8498). Também " +
      "cobre o path antigo /apoiar (301). Distingue apoio vindo do site de apoio vindo do " +
      "gate de Artigo Especial/Retrospectiva.",
    status: "ativo",
  },
  {
    id: "site-nav",
    label: "Menu global do site — links cross-host",
    source: SITE_NAV_UTM.source,
    medium: SITE_NAV_UTM.medium,
    campaignPattern: SITE_NAV_UTM.campaign,
    originFile: "scripts/lib/shared/site-nav.ts",
    description:
      "Itens do menu global (#8497) que saem do host atual pra outro host do projeto — " +
      "Especiais/Livros/Cursos/É IA? a partir do apex, e (quando um host IRMÃO consome " +
      "`renderSiteNav`/`renderSiteFooterLinks` com `apexBase`) Edições/Vídeos/Apoiar/CTA Assinar " +
      "de volta pro apex. Sem UTM aqui, navegação interna entraria como tráfego direto.",
    status: "ativo",
  },
  {
    id: "site-frequencia-voltar",
    label: "Páginas de resposta da pergunta de frequência: volta para a edição",
    source: FREQUENCIA_VOLTAR_UTM.source,
    medium: FREQUENCIA_VOLTAR_UTM.medium,
    campaignPattern: FREQUENCIA_VOLTAR_UTM.campaign,
    originFile: "scripts/lib/shared/frequencia-voltar.ts",
    description:
      "Link das páginas diar.ia.br/frequencia/{opção} (#17333) para a edição em que a pessoa " +
      "clicou, ou para a home. Quem chega ali já assina.",
    status: "ativo",
    noSignupExpected: true,
  },
  {
    id: "site-rodape-social",
    label: "Rodapé social do site — ícones das redes",
    source: SITE_SOCIAL_UTM.source,
    medium: SITE_SOCIAL_UTM.medium,
    campaignPattern: SITE_SOCIAL_UTM.campaign,
    originFile: "scripts/lib/shared/site-social.ts",
    description:
      "Ícones de YouTube, TikTok, Instagram, LinkedIn, Threads, Facebook e X no rodapé " +
      "global do site (#13321): home, /p/, arquivo, hubs, curadorias e especial. O link " +
      "leva ao perfil da diar.ia.br na rede, fora do cadastro.",
    status: "ativo",
    noSignupExpected: true,
  },
  {
    id: "mensal-clarice",
    label: "Digest mensal (Clarice)",
    source: MENSAL_UTM_SOURCE,
    medium: MENSAL_UTM_MEDIUM,
    campaignPattern: `${MENSAL_UTM_SOURCE}-{ciclo}-{posicao}`,
    originFile: "scripts/lib/mensal/monthly-render.ts",
    description:
      "Todo link pro host de marca no e-mail mensal enviado pela Brevo. " +
      `O sufixo {posicao} vem do vocabulário fechado ${MENSAL_POSICOES.join(" / ")} ` +
      "— `wordmark` ainda ganha a seção corrente como sufixo (#4040).",
    status: "ativo",
  },
  {
    id: "mensal-beehiiv",
    label: "Digest mensal (Beehiiv, apoiadores)",
    source: MENSAL_BEEHIIV_UTM_SOURCE,
    medium: MENSAL_BEEHIIV_UTM_MEDIUM,
    campaignPattern: `${MENSAL_BEEHIIV_UTM_SOURCE}-{ciclo}-{posicao}`,
    originFile: "scripts/lib/mensal/monthly-draft-filter.ts",
    description:
      "Envio EXTRA do digest mensal pra apoiadores Conselho/Núcleo via Beehiiv (#4482) — " +
      "mesmo conteúdo/posições da entrada 'mensal-clarice' acima, `utm_source` distinto pra " +
      "não misturar a atribuição dos 2 canais (audiência e plataforma diferentes). " +
      "SUPERSEDIDO pelo canal Brevo ('mensal-apoiadores-brevo' abaixo, #4572/#4593) — este " +
      "envio nunca saiu do estágio de draft órfão na Beehiiv (plano Launch/free bloqueia " +
      "\"Include and exclude segments\"), mantido no registry só por histórico/rastreabilidade.",
    status: "aposentado",
  },
  {
    id: "mensal-apoiadores-brevo",
    label: "Digest mensal (Brevo, apoiadores)",
    source: MENSAL_APOIADORES_BREVO_UTM_SOURCE,
    medium: MENSAL_APOIADORES_BREVO_UTM_MEDIUM,
    campaignPattern: `${MENSAL_APOIADORES_BREVO_UTM_SOURCE}-{ciclo}-{posicao}`,
    originFile: "scripts/lib/shared/utm-registry.ts", // #14049: o render Brevo foi apagado; o perfil mora aqui
    description:
      "Envio EXTRA do digest mensal pra apoiadores Conselho/Núcleo via Brevo (#4572/#4593) — " +
      "sucessor do canal Beehiiv ('mensal-beehiiv' acima, aposentado sem nunca ter enviado ao " +
      "vivo): mesmo conteúdo/posições/audiência do #4482, canal trocado por bloqueio de plano da " +
      "Beehiiv. `utm_source` próprio pra não misturar atribuição com 'mensal-clarice' " +
      "(assinantes Clarice reais) nem com o 'mensal-beehiiv' aposentado. " +
      "SUPERSEDIDO pelo canal Kit ('mensal-apoiadores-kit' abaixo, #7633). Diferente do " +
      "'mensal-beehiiv', este canal ENVIOU ao vivo: 1 edição (ciclo 2607-08, 04/08/2026, " +
      "campanha Brevo 12, lista 8 — 10 entregues, 4 aberturas únicas, 2 cliques únicos, medido " +
      "na API em 08/09/2026, #7655). HÁ série histórica sob este utm_source, ainda que de uma " +
      "edição só — aposentado significa 'não recebe envio novo', nunca 'não tem dado'.",
    status: "aposentado",
  },
  {
    id: "mensal-apoiadores-kit",
    label: "Digest mensal (Kit, apoiadores)",
    source: MENSAL_APOIADORES_KIT_UTM_SOURCE,
    medium: MENSAL_APOIADORES_KIT_UTM_MEDIUM,
    campaignPattern: `${MENSAL_APOIADORES_KIT_UTM_SOURCE}-{ciclo}-{posicao}`,
    originFile: "scripts/lib/mensal/monthly-apoiadores-kit-render.ts",
    description:
      "Envio EXTRA do digest mensal pra apoiadores Conselho/Núcleo via Kit (#7633) — 3º canal " +
      "da mesma audiência/conteúdo, sucessor de 'mensal-apoiadores-brevo' (e este, do " +
      "'mensal-beehiiv'). Motivo da troca, diferente das anteriores: o backend da newsletter " +
      "virou \"kit\" (#7388) e a base inteira migrou (#7386) — manter um 2º ESP vivo só pra este " +
      "envio virou manutenção sem contrapartida. `utm_source` próprio pelo mesmo motivo de sempre.",
    status: "ativo",
  },
  {
    id: "artigo-especial-email",
    label: "Artigo Especial (e-mail, apoio R$10+)",
    source: ARTIGO_ESPECIAL_EMAIL_UTM_SOURCE,
    medium: ARTIGO_ESPECIAL_EMAIL_UTM_MEDIUM,
    campaignPattern: `${ARTIGO_ESPECIAL_EMAIL_UTM_SOURCE}-{ano}-{slug}`,
    originFile: "scripts/lib/shared/utm-registry.ts",
    description:
      "E-mail do Artigo Especial pros apoiadores a partir de R$10/mês, via Kit (#7659) — o canal que " +
      "faltava: a recompensa era vendida como 'entrega por e-mail' e só existia como post no apoia.se e " +
      "box da diária. Campaign por {ano}-{slug} e não por ciclo mensal porque os Artigos Especiais não " +
      "são garantidamente mensais. `utm_source` próprio pra separar a série de cliques deste envio da " +
      "diária ('kit') e do digest mensal de apoiadores ('mensal-apoiadores-kit'), que têm audiência e " +
      "cadência distintas.",
    status: "aposentado",
  },
  {
    id: "stack-email",
    label: "Post semanal da Stack (e-mail, apoio Clube+)",
    source: STACK_EMAIL_UTM_SOURCE,
    medium: STACK_EMAIL_UTM_MEDIUM,
    campaignPattern: "stack-{cycle}",
    originFile: "scripts/lib/circle-stack-email-render.ts",
    description:
      "O post semanal do Radar de Notícias Stack enviado também por e-mail, via Kit, aos apoiadores " +
      "Núcleo (#12538). Mesmo conteúdo e mesmo campaign do Circle (`stack-{cycle}`); o `utm_source` " +
      "próprio separa os cliques do e-mail dos do Circle e da diária.",
    status: "ativo",
  },
  {
    id: "evento-email",
    label: "E-mails de evento (Gmail manual, compradores de ingresso)",
    source: EVENTO_EMAIL_UTM_SOURCE,
    medium: EVENTO_EMAIL_UTM_MEDIUM,
    campaignPattern: `${EVENTO_EMAIL_UTM_SOURCE}-{ano}-{slug}`,
    originFile: "scripts/lib/shared/utm-registry.ts",
    description:
      "Link manual de cadastro na diária (P.S.) nos e-mails pra quem comprou ingresso de evento ao vivo, " +
      "enviados à mão pelo Gmail (#10315). Sem render no repo: o valor é montado com " +
      "`buildEventoEmailCampaign` e colado no texto, por isso o `originFile` é o próprio registry. " +
      "Campaign por evento ({slug} de diar.ia.br/evento/{slug}), nunca por e-mail da sequência. " +
      "1º uso: imersão de 17/10/2026 (`evento-email-2026-agente-ia`).",
    status: "ativo",
  },
  {
    id: "dossiemaster",
    label: "Dossiê Master (box de cadastro, topo e rodapé)",
    source: DOSSIEMASTER_UTM_SOURCE,
    medium: "{medium}",
    campaignPattern: "cadastro",
    originFile: "scripts/lib/shared/utm-registry.ts",
    description:
      "Box 'Site feito com IA... se cadastre em diar.ia.br' das páginas de diar.ia.br/dossiemaster, " +
      "servidas pelo repo privado vjpixel/dossiemaster (site/build_prod.mjs; deploy manual do Worker). " +
      "Dois mediums comparam a posição do box: `rodape` (original) e `topo` (#12031). Sem render neste repo, " +
      "por isso o `originFile` é o próprio registry. O `/utms` corta assinantes por `utm_medium` sob o total (#12066), o que permite comparar topo x rodapé.",
    status: "ativo",
  },
  {
    id: "retrospectiva-mensal",
    label: "Retrospectiva do Mês (apoia.se, web)",
    source: RETROSPECTIVA_MENSAL_UTM_SOURCE,
    medium: RETROSPECTIVA_MENSAL_UTM_MEDIUM,
    campaignPattern: `${RETROSPECTIVA_MENSAL_UTM_SOURCE}-{path}`,
    originFile: "workers/retrospectiva/src/render-mensal.ts",
    description:
      "CTA \"Apoiar a diar.ia.br\" (apoia.se) no bloco de conversão do trecho e no paywall seco de " +
      "`retrospectiva.diar.ia.br/AAMM` (#7715) — quem não passou no gate de apoio Clube R$10+ (#12613). " +
      "`utm_source` próprio, distinto de todo canal de e-mail: audiência e objetivo diferentes " +
      "(converter em apoio, não em leitura). Desde o #9499, o mesmo triplo marca também o CTA de " +
      "cadastro gratuito na diária (diar.ia.br/assinar) do bloco do trecho, com " +
      "`utm_content=cadastro-diaria` (atribuição só na analytics de /assinar, não no ESP).",
    status: "ativo",
  },
  {
    id: "retrospectiva-anual",
    label: "Retrospectiva anual/aniversário (cadastro, web)",
    source: RETROSPECTIVA_ANUAL_UTM_SOURCE,
    medium: RETROSPECTIVA_ANUAL_UTM_MEDIUM,
    campaignPattern: `${RETROSPECTIVA_ANUAL_UTM_SOURCE}-{path}`,
    originFile: "workers/retrospectiva/src/render-anual.ts",
    description:
      "CTA de cadastro (form + submit por fetch) no bloco de conversão do trecho e na página de " +
      "paywall seco de `retrospectiva.diar.ia.br/AAAA`|`/aniversarioAAAA` (#7715) — quem não passou no " +
      "gate de cadastro grátis. `utm_source` próprio, distinto de `retrospectiva-mensal` acima (mesmo " +
      "domínio, outro produto/público/objetivo — não misturar as duas séries). A anual só de " +
      "apoiadores (`/2026`, #18119) emite o mesmo triplo nos CTAs de apoio e de /assinar, por " +
      "`render-mensal.ts`.",
    status: "ativo",
  },
  {
    id: "retrospectiva-anual-edicoes",
    label: "Retrospectiva anual (links para as edições, web)",
    source: RETROSPECTIVA_ANUAL_EDICOES_UTM_SOURCE,
    medium: RETROSPECTIVA_ANUAL_UTM_MEDIUM,
    campaignPattern: "anual-{slug}",
    originFile: "scripts/build-annual-page.ts",
    description: "Links da página web da retrospectiva anual para as edições diárias (#18127).",
    status: "ativo",
  },
  {
    id: "eia-arquivo-newsletter",
    label: "É IA? — arquivo (e-mail diário)",
    source: EIA_ARCHIVE_UTM.source,
    medium: EIA_ARCHIVE_UTM.medium,
    campaignPattern: EIA_ARCHIVE_UTM.campaign,
    originFile: "scripts/lib/newsletter-render-html.ts",
    description: "Ponte e-mail diário → arquivo jogável do 'É IA?' no site (#3524).",
    status: "ativo",
  },
  {
    id: "eia-arquivo-worker",
    label: "É IA? — arquivo (Worker)",
    source: EIA_ARCHIVE_UTM.source,
    medium: EIA_ARCHIVE_UTM.medium,
    campaignPattern: EIA_ARCHIVE_UTM.campaign,
    originFile: "workers/poll/src/lib.ts",
    description:
      "Duplicata DELIBERADA da entrada acima (#3524): o Worker precisa do mesmo " +
      "triplo pra manter a coerência do funil e não pode importar o render do e-mail.",
    status: "ativo",
  },
  {
    id: "eia-jogar-posvoto",
    label: "É IA? — CTA pós-voto",
    source: JOGAR_POSVOTO_UTM.source,
    medium: JOGAR_POSVOTO_UTM.medium,
    campaignPattern: JOGAR_POSVOTO_UTM.campaign,
    originFile: "workers/poll/src/jogar.ts",
    description: "Botão 'Assinar a diar.ia.br' do CTA pós-voto do jogo standalone (#3518).",
    status: "ativo",
  },
  {
    id: "eia-quiz-posvoto",
    label: "É IA? — CTA do quiz relâmpago",
    source: QUIZ_POSVOTO_UTM.source,
    medium: QUIZ_POSVOTO_UTM.medium,
    campaignPattern: QUIZ_POSVOTO_UTM.campaign,
    originFile: "workers/poll/src/jogar.ts",
    description: "CTA de assinatura no resultado final do quiz relâmpago (#3579).",
    status: "ativo",
  },
  {
    id: "eia-jogar-inline",
    label: "É IA? — cadastro inline (quiz)",
    source: JOGAR_INLINE_UTM.source,
    medium: JOGAR_INLINE_UTM.medium,
    campaignPattern: JOGAR_INLINE_UTM.campaign,
    originFile: "workers/poll/src/subscribe.ts",
    description:
      "Form de cadastro standalone do #3580 (`renderInlineSignupFormBlock`/" +
      "`inlineSignupScript`) — hoje só em `/jogar/quiz`; `/jogar` e a sequência " +
      "usam o form de IDENTIDADE (#3975, ver `jogar-identify-inline` abaixo) desde " +
      "que o #4125 (item 4) parou de deixar as duas conversões colidirem no default.",
    status: "ativo",
  },
  {
    id: "jogar-identify-inline",
    label: "É IA? — cadastro via form de identidade",
    source: JOGAR_IDENTIFY_INLINE_UTM.source,
    medium: JOGAR_IDENTIFY_INLINE_UTM.medium,
    campaignPattern: JOGAR_IDENTIFY_INLINE_UTM.campaign,
    originFile: "workers/poll/src/identify.ts",
    description:
      "Opt-in de newsletter embutido no form de identidade (#3975, nome+e-mail pra " +
      "entrar no leaderboard) de `/jogar` e da sequência — UTM próprio desde o #4125 " +
      "(item 4), antes colidia com `eia-jogar-inline` (form standalone do #3580).",
    status: "ativo",
  },
  {
    id: "vote-clarice-inline",
    label: "Voto (brand clarice) — cadastro inline",
    source: VOTE_CLARICE_INLINE_UTM.source,
    medium: VOTE_CLARICE_INLINE_UTM.medium,
    campaignPattern: VOTE_CLARICE_INLINE_UTM.campaign,
    originFile: "workers/poll/src/subscribe.ts",
    description:
      "Cadastro na tela de resultado do voto em /vote?brand=clarice (#4065) — " +
      "utm_source próprio pra não poluir o funil web com conversões vindas do e-mail mensal.",
    status: "ativo",
  },
  {
    id: "jogar-gate-inline",
    label: "É IA? — cadastro na tela de gate",
    source: JOGAR_GATE_INLINE_UTM.source,
    medium: JOGAR_GATE_INLINE_UTM.medium,
    campaignPattern: JOGAR_GATE_INLINE_UTM.campaign,
    originFile: "workers/poll/src/web-gate.ts",
    description:
      "Cadastro na tela de gate de /jogar (#4054) — visitante de fora que " +
      "cruzou o nudge periódico de rodadas (#4253 item 3) e se identifica/cadastra.",
    status: "ativo",
  },
  {
    id: "jogar-postweb-gate",
    label: "É IA? — cadastro pós-voto vindo da versão web do post",
    source: JOGAR_POSTWEB_UTM.source,
    medium: JOGAR_POSTWEB_UTM.medium,
    campaignPattern: JOGAR_POSTWEB_UTM.campaign,
    originFile: "workers/poll/src/web-gate.ts",
    description:
      "Caixa unificada do gate revelada no pós-voto de /jogar?from=post-web (#4578) — " +
      "visitante que clicou no botão de voto na versão WEB de um post (merge tag nunca " +
      "resolvida ali) foi redirecionado pro jogo anônimo em vez de um 400 dead end.",
    status: "ativo",
  },
  {
    id: "arquivo-inline",
    label: "Arquivo — cadastro inline (topo)",
    source: ARQUIVO_INLINE_UTM.source,
    medium: ARQUIVO_INLINE_UTM.medium,
    campaignPattern: ARQUIVO_INLINE_UTM.campaign,
    originFile: "workers/arquivo/src/render-archive.ts",
    description:
      "CTA de cadastro no topo de arquivo.diar.ia.br (#5167 item 1) — substitui o link " +
      "puro pro form hospedado na Beehiiv (sujeito ao double opt-in desde #5095) pelo " +
      "mesmo mecanismo inline de livros-inline-hero, isento por design.",
    status: "ativo",
  },
  {
    id: "hub-inline",
    label: "Hub temático — cadastro inline (topo)",
    source: HUB_INLINE_UTM.source,
    medium: HUB_INLINE_UTM.medium,
    campaignPattern: HUB_INLINE_UTM.campaign,
    originFile: "scripts/lib/shared/hub-page.ts",
    description:
      "CTA de cadastro no topo de cada hub temático em arquivo.diar.ia.br/temas/{slug} " +
      "(#5167 item 2) — mesma motivação/mecanismo de arquivo-inline acima; utm_source " +
      "próprio porque os hubs são a landing page de SEO/GEO mais citada por assistente, " +
      "o pior perfil de tráfego pra confirmar double opt-in por e-mail (issue #5167).",
    status: "ativo",
  },
  {
    id: "livros-inline-hero",
    label: "Livros — cadastro inline (hero)",
    source: LIVROS_INLINE_UTM.source,
    medium: LIVROS_INLINE_UTM.hero.medium,
    campaignPattern: LIVROS_INLINE_UTM.campaign,
    originFile: "workers/poll/src/subscribe.ts",
    description: "CTA de cadastro no topo de livros.diar.ia.br (#4051).",
    status: "ativo",
  },
  {
    id: "livros-inline-footer",
    label: "Livros — cadastro inline (fim da lista)",
    source: LIVROS_INLINE_UTM.source,
    medium: LIVROS_INLINE_UTM.footer.medium,
    campaignPattern: LIVROS_INLINE_UTM.campaign,
    originFile: "workers/poll/src/subscribe.ts",
    description: "CTA de cadastro no fim da lista de cards de livros.diar.ia.br (#4051).",
    status: "ativo",
  },
  {
    id: "arquivo-footer-nav",
    label: "Arquivo — link de rodapé pra diar.ia.br",
    source: ARQUIVO_FOOTER_NAV_UTM.source,
    medium: ARQUIVO_FOOTER_NAV_UTM.medium,
    // #4312: sem utm_campaign de verdade (link de nav, só source+medium) —
    // padrão-placeholder que nunca casa contra dado real, só pra satisfazer o
    // schema (campaignPattern não-vazio, `test/utm-registry-4041.test.ts`).
    campaignPattern: "arquivo-footer-nav",
    originFile: "workers/arquivo/src/render-archive.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de arquivo — ' +
      "sem utm_campaign, só source+medium (#4265 item 9, gap fechado no #4312).",
    status: "ativo",
  },
  {
    id: "livros-footer-nav",
    label: "Livros — link de rodapé pra diar.ia.br",
    source: LIVROS_FOOTER_NAV_UTM.source,
    medium: LIVROS_FOOTER_NAV_UTM.medium,
    // #4537 item 2: sem utm_campaign de verdade (link de nav, só source+medium) —
    // mesmo padrão-placeholder de cursos-footer-nav/arquivo-footer-nav acima.
    campaignPattern: "livros-footer-nav",
    originFile: "scripts/build-livros-page.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de Livros — ' +
      "último dos três (Cursos/Livros/Arquivo) a sair do literal solto " +
      "`utm_source=livros&utm_medium=footer-nav` direto no call site (#4051/#4295/#4537).",
    status: "ativo",
  },
  {
    id: "embed-widget",
    label: "Embed do jogo (parceiros)",
    source: EMBED_UTM.source,
    medium: EMBED_UTM.medium,
    campaignPattern: "{partner}",
    originFile: "workers/poll/src/embed.ts",
    description:
      "CTA do widget embutido em site parceiro — `utm_campaign` = slug do parceiro " +
      `(\`${EMBED_UTM.defaultPartner}\` quando \`?partner=\` está ausente/inválido) (#3521).`,
    status: "ativo",
  },
  {
    id: "share-eia",
    label: "Compartilhamento do 'É IA?'",
    source: EIA_STANDALONE_SOURCE,
    medium: "{medium}",
    campaignPattern: SHARE_UTM_CAMPAIGN,
    originFile: "workers/poll/src/share.ts",
    description:
      "Cartão de compartilhamento do resultado — `utm_medium` dinâmico por canal " +
      "(social / whatsapp / copy / link) (#3978/#3679).",
    status: "ativo",
  },
  {
    id: "share-quiz",
    label: "Compartilhamento do quiz",
    source: EIA_STANDALONE_SOURCE,
    medium: "{medium}",
    campaignPattern: QUIZ_SHARE_UTM_CAMPAIGN,
    originFile: "workers/poll/src/share.ts",
    description: "Cartão de compartilhamento do quiz relâmpago / sequência mensal (#3978).",
    status: "ativo",
  },
  {
    id: "facebook-post-cta",
    label: "Facebook — CTA de e-mail em todo post",
    source: FACEBOOK_CTA_UTM.source,
    medium: FACEBOOK_CTA_UTM.medium,
    campaignPattern: FACEBOOK_CTA_UTM.campaign,
    originFile: "scripts/lib/social-cta-lines.ts",
    description:
      "Linha de CTA (e-mail + link) injetada em TODO post de Facebook no publish " +
      "(~3 posts/dia) — antes sem UTM, virava `direct` no Beehiiv (#4295).",
    status: "ativo",
  },
  {
    id: "twitter-edicao",
    label: "X — CTA da edição em '# Curto'",
    source: TWITTER_EDITION_UTM.source,
    medium: TWITTER_EDITION_UTM.medium,
    campaignPattern: TWITTER_EDITION_UTM.campaign,
    originFile: "scripts/prep-twitter-posts.ts",
    description:
      "`{edition_url}` do texto curto compartilhado X/Threads — tag aplicada por " +
      "canal no publish, depois que resolve-edition-url.ts já gravou a URL base " +
      "sem UTM em 03-social.md (#4295).",
    status: "ativo",
  },
  {
    id: "threads-edicao",
    label: "Threads — CTA da edição em '# Curto'",
    source: THREADS_EDITION_UTM.source,
    medium: THREADS_EDITION_UTM.medium,
    campaignPattern: THREADS_EDITION_UTM.campaign,
    originFile: "scripts/publish-threads.ts",
    description: "Mesmo CTA do X acima (twitter-edicao) — só `utm_source` distinto (#4295).",
    status: "ativo",
  },
  {
    id: "facebook-edicao-use-melhor",
    label: "Facebook — permalink da edição no 4º post (USE MELHOR)",
    source: FACEBOOK_EDITION_UTM.source,
    medium: FACEBOOK_EDITION_UTM.medium,
    campaignPattern: FACEBOOK_EDITION_UTM.campaign,
    originFile: "scripts/lib/social-cta-lines.ts",
    description:
      "Linha de canal do `## um` no Facebook: o permalink da edição no lugar do CTA de " +
      "assinatura (#11724). Sai com `utm_content=usemelhor`.",
    status: "ativo",
  },
  {
    id: "instagram-edicao-use-melhor",
    label: "Instagram — comentário com o permalink da edição no 4º post",
    source: INSTAGRAM_EDITION_UTM.source,
    medium: INSTAGRAM_EDITION_UTM.medium,
    campaignPattern: INSTAGRAM_EDITION_UTM.campaign,
    originFile: "scripts/lib/social-cta-lines.ts",
    description:
      "Comentário (não fixado) que o publish deixa no post do `## um` logo depois do " +
      "`media_publish` (#11724). Sai com `utm_content=usemelhor`.",
    status: "ativo",
  },
  {
    id: "linkedin-post-pixel",
    label: "LinkedIn — CTA do post pessoal (post_pixel)",
    source: LINKEDIN_POST_PIXEL_UTM.source,
    medium: LINKEDIN_POST_PIXEL_UTM.medium,
    campaignPattern: LINKEDIN_POST_PIXEL_UTM.campaign,
    originFile: "scripts/resolve-post-pixel.ts",
    description:
      "`{edition_url}` do `## post_pixel` (post pessoal do Pixel, #1690) — " +
      "publicado 100% manual (Claude in Chrome), tag aplicada na resolução que " +
      "alimenta o copy-paste do editor (#4295). Distinto do post PRINCIPAL do " +
      "LinkedIn, que não leva link no corpo (#595/#3627, ver LINKEDIN_CTA_LINE).",
    status: "ativo",
  },
  {
    id: "cursos-rodape",
    label: "Pill 'Cursos' do PARA ENCERRAR (e-mail diário)",
    source: CURSOS_RODAPE_UTM.source,
    medium: CURSOS_RODAPE_UTM.medium,
    campaignPattern: CURSOS_RODAPE_UTM.campaign,
    originFile: "scripts/lib/shared/encerramento-snippet.ts",
    description:
      "Pill 'Cursos' da lista 'Acesse nossas curadorias' no bloco PARA ENCERRAR — " +
      "direção newsletter → curadoria (#4553), oposta a 'cursos-footer-nav' abaixo. " +
      "Antes saía crua, sem UTM — impossível medir cliques a partir do e-mail (~548 leitores/dia).",
    status: "ativo",
  },
  {
    id: "livros-rodape",
    label: "Pill 'Livros' do PARA ENCERRAR (e-mail diário)",
    source: LIVROS_RODAPE_UTM.source,
    medium: LIVROS_RODAPE_UTM.medium,
    campaignPattern: LIVROS_RODAPE_UTM.campaign,
    originFile: "scripts/lib/shared/encerramento-snippet.ts",
    description: "Pill 'Livros' do PARA ENCERRAR — mesmo padrão de 'cursos-rodape' acima (#4553).",
    status: "ativo",
  },
  {
    id: "equipamentos-rodape",
    label: "Pill 'Equipamentos' do PARA ENCERRAR (e-mail diário)",
    source: EQUIPAMENTOS_RODAPE_UTM.source,
    medium: EQUIPAMENTOS_RODAPE_UTM.medium,
    campaignPattern: EQUIPAMENTOS_RODAPE_UTM.campaign,
    originFile: "scripts/lib/shared/encerramento-snippet.ts",
    description:
      "Pill 'Equipamentos' (link de afiliado Amazon) do PARA ENCERRAR — ficou de fora do " +
      "UTM até o #4968. O clique já era mensurável pela Beehiiv via URL completo; o campaign " +
      "próprio desambigua esta colocação de qualquer outra do mesmo storefront (mensal, post social).",
    status: "ativo",
  },
  {
    id: "arquivo-rodape",
    label: "Pill 'Edições anteriores' do PARA ENCERRAR (e-mail diário, renomeada de 'Arquivo' no #4968)",
    source: ARQUIVO_RODAPE_UTM.source,
    medium: ARQUIVO_RODAPE_UTM.medium,
    campaignPattern: ARQUIVO_RODAPE_UTM.campaign,
    originFile: "scripts/lib/shared/encerramento-snippet.ts",
    description:
      "Pill 'Edições anteriores' (4ª pill, nova — #4536) do PARA ENCERRAR — antes desta issue " +
      "o arquivo.diar.ia.br não tinha NENHUM link de entrada a partir da newsletter.",
    status: "ativo",
  },
  {
    id: "jogar-rodape",
    label: "Pill 'Jogar É IA?' do PARA ENCERRAR (e-mail diário, renomeada de 'É IA?' no #4968)",
    source: JOGAR_RODAPE_UTM.source,
    medium: JOGAR_RODAPE_UTM.medium,
    campaignPattern: JOGAR_RODAPE_UTM.campaign,
    originFile: "scripts/lib/shared/encerramento-snippet.ts",
    description:
      "Pill 'Jogar É IA?' (5ª pill, nova — #4550) do PARA ENCERRAR — mesmo padrão de " +
      "'cursos-rodape'/'livros-rodape'/'equipamentos-rodape'/'arquivo-rodape' acima. Antes desta issue o " +
      "jogo não tinha NENHUM link de entrada a partir do rodapé da newsletter " +
      "(a única menção, o link de arquivo do gabarito, mora em 'eia-arquivo-newsletter').",
    status: "ativo",
  },
  {
    id: "clarice-rodape",
    label: "Link da Clarice no PARA ENCERRAR (e-mail diário)",
    source: CLARICE_RODAPE_UTM.source,
    medium: CLARICE_RODAPE_UTM.medium,
    campaignPattern: CLARICE_RODAPE_UTM.campaign,
    originFile: "scripts/lib/shared/encerramento-snippet.ts",
    description:
      "Crédito de ferramentas do rodapé, aplicado no render (mantém via=diaria). Separa o clique do rodapé do clique das caixas da Clarice (#16329).",
    status: "ativo",
  },
  {
    id: "youtube-rodape",
    label: "Ícone do YouTube no PARA ENCERRAR (e-mail diário)",
    source: YOUTUBE_RODAPE_UTM.source,
    medium: YOUTUBE_RODAPE_UTM.medium,
    campaignPattern: YOUTUBE_RODAPE_UTM.campaign,
    originFile: "scripts/lib/shared/encerramento-snippet.ts",
    description:
      "Convite social do rodapé, aplicado no render (mantém sub_confirmation=1). Separa o clique do rodapé do clique das caixas do YouTube (#16329).",
    status: "ativo",
  },
  {
    id: "youtube-destaque-short",
    label: "Link da edição na descrição do Short do destaque",
    source: YOUTUBE_DESTAQUE_SHORT_UTM.source,
    medium: YOUTUBE_DESTAQUE_SHORT_UTM.medium,
    campaignPattern: `${YOUTUBE_DESTAQUE_SHORT_UTM.campaignPrefix}{AAMMDD}`,
    originFile: "scripts/publish-destaque-short.ts",
    description:
      "Short com o vídeo do destaque do dia (#16582). Separa o clique dele do horizontal (utm_campaign={AAMMDD}).",
    status: "ativo",
  },
  {
    id: "youtube-post-imagens",
    label: "Post de imagens do YouTube (@diariabr)",
    source: YOUTUBE_POST_UTM.source,
    medium: YOUTUBE_POST_UTM.medium,
    campaignPattern: YOUTUBE_POST_UTM.campaignPattern,
    originFile: "scripts/lib/shared/utm-registry.ts",
    description:
      "Link da edição na legenda do post de imagens do @diariabr (#16839), montado e publicado à mão pelo Chrome: utm_campaign=post-{AAMMDD}-{d1|d2|d3|um}.",
    status: "ativo",
  },
  {
    id: "hub-contextual-newsletter",
    label: "Link contextual do hub temático (corpo do destaque)",
    source: HUB_CONTEXTUAL_UTM.source,
    medium: HUB_CONTEXTUAL_UTM.medium,
    campaignPattern: HUB_CONTEXTUAL_UTM.campaignPattern,
    originFile: "scripts/lib/hub-match.ts",
    description:
      "Link pro hub temático (`arquivo.diar.ia.br/temas/{slug}`) injetado no corpo do " +
      "destaque cujas manchetes casaram `HUB_KEYWORD_PATTERNS` de um hub existente " +
      "(#4907 — antes desta issue nenhuma edição linkava um hub, só o índice do " +
      "próprio arquivo linkava os hubs). Emitido só quando exatamente 1 hub casa; " +
      "ambíguo (0 ou 2+) sai sem link, mesmo comportamento de hoje.",
    status: "ativo",
  },
  {
    id: "jogar-post-dedicado",
    label: "É IA? — post/story dedicado de divulgação",
    source: JOGAR_POST_DEDICADO_UTM.source,
    medium: JOGAR_POST_DEDICADO_UTM.medium,
    campaignPattern: JOGAR_POST_DEDICADO_UTM.campaign,
    originFile: "scripts/lib/jogar-promo-urls.ts",
    description:
      "Link do post/story dedicado que o editor publica manualmente em qualquer rede " +
      "social pra divulgar o jogo fora da edição (#4550, distribuição própria — decisão " +
      "do editor 260804 de dar ao /jogar tratamento de produto, não de anexo da edição). " +
      "Nunca automatizado: `buildJogarPostDedicadoUrl` só resolve a URL pronta pro " +
      "copy-paste, publicação/frequência/plataforma são 100% editoriais.",
    status: "ativo",
  },
  {
    id: "cursos-footer-nav",
    label: "Cursos — link de rodapé pra diar.ia.br",
    source: CURSOS_FOOTER_NAV_UTM.source,
    medium: CURSOS_FOOTER_NAV_UTM.medium,
    campaignPattern: "cursos-footer-nav",
    originFile: "scripts/build-cursos-page.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de Cursos — ' +
      "faltava o 2º parâmetro de renderCuradoriaFooter que Livros já tinha desde " +
      "#4051 (assimetria pura, fechada no #4295). Sem utm_campaign de verdade " +
      "(mesmo padrão de arquivo-footer-nav), placeholder só pra satisfazer o schema.",
    status: "ativo",
  },
  {
    id: "cursos-featured-card",
    label: "Cursos — card em destaque (1º da grade)",
    source: CURSOS_FEATURED_CARD_UTM.source,
    medium: CURSOS_FEATURED_CARD_UTM.medium,
    campaignPattern: CURSOS_FEATURED_CARD_UTM.campaign,
    originFile: "scripts/build-cursos-page.ts",
    description:
      "Título e CTA 'Saiba mais' do card em destaque da página de Cursos (#10497), " +
      "sempre o 1º da grade e aberto também no teaser. Hoje aponta pra página de " +
      "vendas da aula Conteúdo Autêntico com IA (diar.ia.br/produto/conteudo-autentico).",
    status: "ativo",
  },
  {
    id: "cursos-gate-inline",
    label: "Cursos — cadastro no gate inline",
    source: CURSOS_GATE_INLINE_UTM.source,
    medium: CURSOS_GATE_INLINE_UTM.medium,
    campaignPattern: CURSOS_GATE_INLINE_UTM.campaign,
    originFile: "workers/cursos/src/subscribe.ts",
    description:
      "Cadastro no banner de gate inline da página de Cursos (#4052) — fold-in " +
      "do drift pré-existente apontado pelo #4295 (literais locais, ausente do " +
      "registry/`/utms` antes desta entry).",
    status: "ativo",
  },
  {
    id: "whatsapp-share-block",
    label: "Bloco encaminhável por WhatsApp (e-mail diário)",
    source: WHATSAPP_SHARE_UTM.source,
    medium: WHATSAPP_SHARE_UTM.medium,
    campaignPattern: WHATSAPP_SHARE_UTM.campaignPattern,
    originFile: "scripts/lib/newsletter-render-html.ts",
    description:
      "Link pra página da edição (diar.ia.br/p/{seoSlug(D1)}) dentro do bloco " +
      "fixo pensado pra colar/encaminhar no WhatsApp — dentro do D1 desde " +
      "#5152, era entre D1 e D2 (#4486, posição/conteúdo revisados em " +
      "#4570) — utm_campaign = AAMMDD da edição que gerou o encaminhamento.",
    status: "ativo",
  },
  {
    id: "convite-amigo-whatsapp",
    label: "Bloco 'Convide um amigo a assinar' (e-mail diário)",
    source: CONVITE_AMIGO_UTM.source,
    medium: CONVITE_AMIGO_UTM.medium,
    campaignPattern: CONVITE_AMIGO_UTM.campaign,
    originFile: "scripts/lib/newsletter-render-html.ts",
    description:
      "Botão WhatsApp fixo no fim da newsletter (#5794, pedido de leitor) — DISTINTO " +
      "do whatsapp-share-block acima: aquele compartilha a notícia D1, este convida " +
      "a ASSINAR (link pra home diar.ia.br/, texto pré-preenchido de convite). " +
      "utm_campaign fixo (convite-leitor), não varia por edição.",
    status: "ativo",
  },
  {
    id: "instagram-weekly-archive",
    label: "Instagram — link de arquivo no post semanal",
    source: INSTAGRAM_WEEKLY_ARCHIVE_UTM.source,
    medium: INSTAGRAM_WEEKLY_ARCHIVE_UTM.medium,
    campaignPattern: INSTAGRAM_WEEKLY_ARCHIVE_UTM.campaign,
    originFile: "scripts/lib/format-weekly-social.ts",
    description:
      "\"Arquivo completo em {url}\" no post semanal do Instagram (#4101/#4483) — " +
      "saía cru, sem UTM (resíduo do #4295, fechado no #4537 item 1). Volume baixo " +
      "(~1/semana) e o Instagram não linka no corpo, mas fecha o inventário. " +
      "APOSENTADO no #10038 (261011, decisão do editor): a frase saiu da caption " +
      "justamente porque o Instagram não linka no corpo — a URL era texto morto. " +
      "Mantido no registry só por histórico/rastreabilidade da série.",
    status: "aposentado",
  },
  {
    id: "facebook-weekly-archive",
    label: "Facebook — link de arquivo no post semanal",
    source: FACEBOOK_WEEKLY_ARCHIVE_UTM.source,
    medium: FACEBOOK_WEEKLY_ARCHIVE_UTM.medium,
    campaignPattern: FACEBOOK_WEEKLY_ARCHIVE_UTM.campaign,
    originFile: "scripts/lib/format-weekly-social.ts",
    description:
      "MESMO link \"Arquivo completo em {url}\" do post semanal, agora também no " +
      "Facebook (#5348) — source PRÓPRIO (nunca reusa o do Instagram), porque o " +
      "link é clicável no corpo do post do Facebook (diferente do Instagram, " +
      "'link na bio') e misturar as 2 fontes mascararia qual canal converte.",
    status: "ativo",
  },
  {
    id: "threads-weekly-archive",
    label: "Threads — link de arquivo no post semanal",
    source: THREADS_WEEKLY_ARCHIVE_UTM.source,
    medium: THREADS_WEEKLY_ARCHIVE_UTM.medium,
    campaignPattern: THREADS_WEEKLY_ARCHIVE_UTM.campaign,
    originFile: "scripts/lib/format-weekly-social.ts",
    description:
      "MESMO link \"Arquivo completo em {url}\" do post semanal, agora também no " +
      "Threads (#5348, unidade dedicada de carrossel de imagem) — source PRÓPRIO " +
      "(nunca reusa o do Instagram/Facebook), mesmo racional de atribuição do " +
      "triplo do Facebook.",
    status: "ativo",
  },
  {
    id: "twitter-weekly-archive",
    label: "X/Twitter — link de arquivo no post semanal",
    source: TWITTER_WEEKLY_ARCHIVE_UTM.source,
    medium: TWITTER_WEEKLY_ARCHIVE_UTM.medium,
    campaignPattern: TWITTER_WEEKLY_ARCHIVE_UTM.campaign,
    originFile: "scripts/lib/format-weekly-social.ts",
    description:
      "MESMO link de arquivo do post semanal, agora também no X/Twitter (#8056) — " +
      "aqui a URL sai NUA no fim do tweet (sem o prefixo \"Arquivo completo em\" " +
      "dos outros 3 canais, orçamento de caracteres bem mais apertado) — source " +
      "PRÓPRIO (nunca reusa outro canal), mesmo racional de atribuição do Facebook/Threads.",
    status: "ativo",
  },
  {
    id: "linkedin-weekly-archive",
    label: "LinkedIn — link de arquivo no post semanal",
    source: LINKEDIN_WEEKLY_ARCHIVE_UTM.source,
    medium: LINKEDIN_WEEKLY_ARCHIVE_UTM.medium,
    campaignPattern: LINKEDIN_WEEKLY_ARCHIVE_UTM.campaign,
    originFile: "scripts/lib/format-weekly-social.ts",
    description:
      "MESMO link \"arquivo completo\" do post semanal, no LinkedIn (#14846). O " +
      "post reusa o texto do Facebook (#8052) e saía com utm_source=facebook; " +
      "`toLinkedInWeeklyCaption` troca só a URL do arquivo por este triplo, " +
      "source PRÓPRIO, mesmo racional de atribuição do Facebook/Threads/X.",
    status: "ativo",
  },
  {
    id: "linkedin-weekly-newsletter",
    label: "LinkedIn — newsletter semanal",
    source: LINKEDIN_WEEKLY_UTM.source,
    medium: LINKEDIN_WEEKLY_UTM.medium,
    campaignPattern: LINKEDIN_WEEKLY_UTM.campaignPattern,
    originFile: "scripts/lib/weekly-linkedin-render.ts",
    description:
      "Lista de Edições da semana + os 2 CTAs de assinatura (abertura/fim) da " +
      "newsletter semanal do LinkedIn (`/diaria-linkedin-semanal`, #4456) — artigo " +
      "colável manualmente, sem API de publicação. `utm_content` = " +
      "cta-abertura/lista/cta-fim/video, um por posição, para " +
      "dar pra medir qual posição converte (`video` = link do vídeo da semana, #12081). " +
      "`mencao-abertura` (clique no nome da marca em prosa) saiu no #13049: até o " +
      "ciclo 26w46 ia para a home com UTM; desde então a marca aponta para a página " +
      "da diar.ia.br no LinkedIn, sem UTM. " +
      "O bloco Use Melhor não leva mais CTA de assinatura desde #8025 (decisão do editor).",
    status: "ativo",
  },
  {
    id: "brevo-diaria-reativar-clique",
    label: "Brevo diária — clique no link de reativação",
    source: BREVO_DIARIA_REATIVAR_CLIQUE_UTM.source,
    medium: BREVO_DIARIA_REATIVAR_CLIQUE_UTM.medium,
    campaignPattern: BREVO_DIARIA_REATIVAR_CLIQUE_UTM.campaign,
    originFile: "workers/reativar/src/index.ts",
    description:
      "Clique do LEITOR no CTA de 1-clique do bloco de intro do canal Brevo Pending " +
      "(#4530/#4476) — cria/ativa a assinatura Beehiiv via activateSubscription. " +
      "Distinto de 'brevo-diaria-promocao-score' (mesmo source/medium, campaign " +
      "próprio) — nunca colapsar os dois, é a comparação clique×score que justifica " +
      "o canário do #4476.",
    status: "ativo",
  },
  {
    id: "brevo-diaria-promocao-score",
    label: "Brevo diária — promoção automática por score",
    source: BREVO_DIARIA_PROMOCAO_SCORE_UTM.source,
    medium: BREVO_DIARIA_PROMOCAO_SCORE_UTM.medium,
    campaignPattern: BREVO_DIARIA_PROMOCAO_SCORE_UTM.campaign,
    originFile: "scripts/evaluate-brevo-diaria.ts",
    description:
      "Promoção AUTOMÁTICA pra Beehiiv por taxa de abertura (#4530/#4476, via " +
      "promoteBeehiivSubscription/runEvaluation) — sem clique do leitor. Distinto " +
      "de 'brevo-diaria-reativar-clique' (mesmo source/medium, campaign próprio).",
    status: "ativo",
  },
  {
    id: "hub-anthropic-claude-footer-nav",
    label: "Hub Anthropic/Claude — link de rodapé pra diar.ia.br",
    source: hubFooterNavUtm("anthropic-claude").source,
    medium: hubFooterNavUtm("anthropic-claude").medium,
    // sem utm_campaign de verdade (link de nav, só source+medium) — mesmo
    // padrão-placeholder de arquivo-footer-nav/livros-footer-nav acima.
    campaignPattern: "hub-anthropic-claude-footer-nav",
    originFile: "scripts/lib/hubs/anthropic-claude.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada do hub temático Anthropic/Claude ' +
      "(#4558 Parte A) — 1º hub publicado; mais temas virão como novas entradas " +
      "seguindo o mesmo padrão.",
    status: "ativo",
  },
  {
    id: "hub-openai-chatgpt-footer-nav",
    label: "Hub OpenAI/ChatGPT — link de rodapé pra diar.ia.br",
    source: hubFooterNavUtm("openai-chatgpt").source,
    medium: hubFooterNavUtm("openai-chatgpt").medium,
    campaignPattern: "hub-openai-chatgpt-footer-nav",
    originFile: "scripts/lib/hubs/openai-chatgpt.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada do hub temático OpenAI/ChatGPT ' +
      "(#4558, leva de hubs de empresa — decisão do editor 260808).",
    status: "ativo",
  },
  {
    id: "hub-google-gemini-footer-nav",
    label: "Hub Google/Gemini — link de rodapé pra diar.ia.br",
    source: hubFooterNavUtm("google-gemini").source,
    medium: hubFooterNavUtm("google-gemini").medium,
    campaignPattern: "hub-google-gemini-footer-nav",
    originFile: "scripts/lib/hubs/google-gemini.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada do hub temático Google/Gemini ' +
      "(#4558, leva de hubs de empresa — decisão do editor 260808).",
    status: "ativo",
  },
  {
    id: "hub-meta-ai-footer-nav",
    label: "Hub Meta/Meta AI — link de rodapé pra diar.ia.br",
    source: hubFooterNavUtm("meta-ai").source,
    medium: hubFooterNavUtm("meta-ai").medium,
    campaignPattern: "hub-meta-ai-footer-nav",
    originFile: "scripts/lib/hubs/meta-ai.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada do hub temático Meta/Meta AI ' +
      "(#4558, 4º hub temático — sessão develop 260810).",
    status: "ativo",
  },
  {
    id: "hub-brasil-regulacao-footer-nav",
    label: "Hub Regulação de IA no Brasil — link de rodapé pra diar.ia.br",
    source: hubFooterNavUtm("brasil-regulacao").source,
    medium: hubFooterNavUtm("brasil-regulacao").medium,
    campaignPattern: "hub-brasil-regulacao-footer-nav",
    originFile: "scripts/lib/hubs/brasil-regulacao.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada do hub temático Regulação de IA ' +
      "no Brasil (#4558, 5º hub temático — 1º TEMÁTICO transversal, sessão develop 260811).",
    status: "ativo",
  },
  {
    id: "hub-mercado-trabalho-footer-nav",
    label: "Hub Mercado de trabalho e IA — link de rodapé pra diar.ia.br",
    source: hubFooterNavUtm("mercado-trabalho").source,
    medium: hubFooterNavUtm("mercado-trabalho").medium,
    campaignPattern: "hub-mercado-trabalho-footer-nav",
    originFile: "scripts/lib/hubs/mercado-trabalho.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada do hub temático Mercado de trabalho ' +
      "e IA (#4558, 6º hub temático — 2º TEMÁTICO transversal, sessão develop 260812).",
    status: "ativo",
  },
  {
    id: "hub-medicina-saude-footer-nav",
    label: "Hub Medicina e saúde — link de rodapé pra diar.ia.br",
    source: hubFooterNavUtm("medicina-saude").source,
    medium: hubFooterNavUtm("medicina-saude").medium,
    campaignPattern: "hub-medicina-saude-footer-nav",
    originFile: "scripts/lib/hubs/medicina-saude.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada do hub temático Medicina e saúde ' +
      "(#5741, 7º hub temático — 1º hub por SETOR DE APLICAÇÃO).",
    status: "ativo",
  },
  {
    id: "hub-deepfake-footer-nav",
    label: "Hub Deepfake — link de rodapé pra diar.ia.br",
    source: hubFooterNavUtm("deepfake").source,
    medium: hubFooterNavUtm("deepfake").medium,
    campaignPattern: "hub-deepfake-footer-nav",
    originFile: "scripts/lib/hubs/deepfake.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada do hub temático Deepfake ' +
      "(#8391, 8º hub temático — exceção ÚNICA à pausa de produção de hub novo de 18/09/2026, " +
      "aberta por dado de DEMANDA de busca; ver docs/geo-hub-experiment.md).",
    status: "ativo",
  },
  {
    id: "hub-divulgacao-box",
    label: "Box rotativo de divulgação dos hubs na newsletter",
    source: HUB_DIVULGACAO_BOX_UTM.source,
    medium: HUB_DIVULGACAO_BOX_UTM.medium,
    // campaign varia por dia (slug do hub em rotação) — sem um valor único
    // pra travar, ver knownUtmSources/knownUtmMediums abaixo (a checagem de
    // catalogo cobre source+medium, campaign dinâmico é esperado aqui, mesmo
    // padrão de qualquer UTM cujo campaign carregue um identificador
    // variável por natureza).
    // Sem chaves de propósito: a campanha é o slug nu, e um curinga sozinho casaria TODA campanha.
    campaignPattern: "(slug do hub em rotação)",
    originFile: "scripts/lib/shared/hub-divulgacao-box.ts",
    description:
      "Clique no box de divulgacao dos hubs tematicos (#5263) - aparece na newsletter " +
      "diaria, 1 hub por edicao, escolhido por rotacao deterministica entre os hubs de " +
      "HUB_META. AINDA NAO ligado ao stitch da newsletter em producao (ver PR #5263 " +
      "para o estado do wiring) - registrado aqui desde ja pra nao repetir o achado do " +
      "#5205 (drift 'nao_catalogado' no 1o clique real).",
    status: "ativo",
  },
  {
    id: "hub-index-footer-nav",
    label: "Índice de temas /temas/ — link de rodapé pra diar.ia.br",
    source: HUB_INDEX_FOOTER_NAV_UTM.source,
    medium: HUB_INDEX_FOOTER_NAV_UTM.medium,
    campaignPattern: "hub-index-footer-nav",
    originFile: "scripts/lib/shared/hub-index-page.ts",
    description:
      'Link "diar.ia.br" no rodape da pagina-indice /temas/ (#5256) - mesmo padrao dos ' +
      "HUB_*_FOOTER_NAV_UTM acima, source proprio pra distinguir clique vindo do INDICE " +
      "de clique vindo de um hub individual.",
    status: "ativo",
  },
  {
    id: "entity-perplexity-footer-nav",
    label: "Página de entidade Perplexity — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("perplexity").source,
    medium: entityFooterNavUtm("perplexity").medium,
    campaignPattern: "entity-perplexity-footer-nav",
    originFile: "scripts/lib/entities/perplexity.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade Perplexity ' +
      "(#5125, mesmo padrão dos HUB_*_FOOTER_NAV_UTM acima). Achado #5205: ficou fora do array " +
      "no PR original, causando falso-positivo no detector de drift (`nao_catalogado`) assim que " +
      "a página receber o 1º clique real.",
    status: "ativo",
  },
  {
    id: "entity-xai-footer-nav",
    label: "Página de entidade xAI — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("xai").source,
    medium: entityFooterNavUtm("xai").medium,
    campaignPattern: "entity-xai-footer-nav",
    originFile: "scripts/lib/entities/xai.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade xAI (#5125 item 4, ' +
      "escala reduzida — 2ª de ~20 entidades planejadas). Cadastrado desde já pra não repetir o " +
      "achado #5205 (drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
  {
    id: "entity-amazon-footer-nav",
    label: "Página de entidade Amazon — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("amazon").source,
    medium: entityFooterNavUtm("amazon").medium,
    campaignPattern: "entity-amazon-footer-nav",
    originFile: "scripts/lib/entities/amazon.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade Amazon (#5125 item 4, ' +
      "escala reduzida — 3ª de ~20 entidades planejadas). Cadastrado desde já pra não repetir o " +
      "achado #5205 (drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
  {
    id: "entity-samsung-footer-nav",
    label: "Página de entidade Samsung — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("samsung").source,
    medium: entityFooterNavUtm("samsung").medium,
    campaignPattern: "entity-samsung-footer-nav",
    originFile: "scripts/lib/entities/samsung.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade Samsung (#5125 item 4, ' +
      "escala reduzida — 4ª de ~20 entidades planejadas). Cadastrado desde já pra não repetir o " +
      "achado #5205 (drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
  {
    id: "entity-apple-footer-nav",
    label: "Página de entidade Apple — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("apple").source,
    medium: entityFooterNavUtm("apple").medium,
    campaignPattern: "entity-apple-footer-nav",
    originFile: "scripts/lib/entities/apple.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade Apple (#5125, ' +
      "condição do editor 14/08/2026 — publicada só com regeneração automática, ver " +
      "`scripts/regenerate-entity-pages.ts`). Cadastrado desde já pra não repetir o " +
      "achado #5205 (drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
  {
    id: "entity-deepseek-footer-nav",
    label: "Página de entidade DeepSeek — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("deepseek").source,
    medium: entityFooterNavUtm("deepseek").medium,
    campaignPattern: "entity-deepseek-footer-nav",
    originFile: "scripts/lib/entities/deepseek.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade DeepSeek (#5125 item 4, ' +
      "6ª entidade publicada). Cadastrado desde já pra não repetir o achado #5205 " +
      "(drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
  {
    id: "entity-oracle-footer-nav",
    label: "Página de entidade Oracle — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("oracle").source,
    medium: entityFooterNavUtm("oracle").medium,
    campaignPattern: "entity-oracle-footer-nav",
    originFile: "scripts/lib/entities/oracle.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade Oracle (#5125 item 4, ' +
      "7ª entidade publicada). Cadastrado desde já pra não repetir o achado #5205 " +
      "(drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
  {
    id: "entity-alibaba-footer-nav",
    label: "Página de entidade Alibaba — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("alibaba").source,
    medium: entityFooterNavUtm("alibaba").medium,
    campaignPattern: "entity-alibaba-footer-nav",
    originFile: "scripts/lib/entities/alibaba.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade Alibaba (#5125 item 4, ' +
      "8ª entidade publicada). Cadastrado desde já pra não repetir o achado #5205 " +
      "(drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
  {
    id: "entity-tse-footer-nav",
    label: "Página de entidade TSE — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("tse").source,
    medium: entityFooterNavUtm("tse").medium,
    campaignPattern: "entity-tse-footer-nav",
    originFile: "scripts/lib/entities/tse.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade TSE (#8350, 1º lote de ' +
      "entidades brasileiras). Cadastrado desde já pra não repetir o achado #5205 " +
      "(drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
  {
    id: "entity-pl-2338-footer-nav",
    label: "Página de entidade Marco Legal da IA (PL 2338) — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("pl-2338").source,
    medium: entityFooterNavUtm("pl-2338").medium,
    campaignPattern: "entity-pl-2338-footer-nav",
    originFile: "scripts/lib/entities/pl-2338.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade Marco Legal da IA (PL 2338) (#8350, 1º lote de ' +
      "entidades brasileiras). Cadastrado desde já pra não repetir o achado #5205 " +
      "(drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
  {
    id: "entity-nubank-footer-nav",
    label: "Página de entidade Nubank — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("nubank").source,
    medium: entityFooterNavUtm("nubank").medium,
    campaignPattern: "entity-nubank-footer-nav",
    originFile: "scripts/lib/entities/nubank.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade Nubank (#8350, 1º lote de ' +
      "entidades brasileiras). Cadastrado desde já pra não repetir o achado #5205 " +
      "(drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
  {
    id: "entity-maritaca-ai-footer-nav",
    label: "Página de entidade Maritaca AI — link de rodapé pra diar.ia.br",
    source: entityFooterNavUtm("maritaca-ai").source,
    medium: entityFooterNavUtm("maritaca-ai").medium,
    campaignPattern: "entity-maritaca-ai-footer-nav",
    originFile: "scripts/lib/entities/maritaca-ai.ts",
    description:
      'Link "diar.ia.br" no rodapé de navegação cruzada da página de entidade Maritaca AI (#8350, 1º lote de ' +
      "entidades brasileiras). Cadastrado desde já pra não repetir o achado #5205 " +
      "(drift `nao_catalogado` no 1º clique real).",
    status: "ativo",
  },
] as const;

/** Busca uma entrada do inventário por id. `undefined` se não existe. @pure */
export function findUtmEmitter(id: string): UtmEmitter | undefined {
  return UTM_EMITTERS.find((e) => e.id === id);
}

/**
 * Grupos de emissores que COMPARTILHAM DE PROPÓSITO o mesmo triplo
 * `(source, medium, campaignPattern)` — hoje só o par do arquivo É IA?
 * (#3524): o Worker precisa emitir o MESMO valor que o e-mail, sem poder
 * importar de `scripts/**`. Qualquer OUTRA colisão é acidente (literal
 * copiado sem querer, o padrão que motivou esta issue — #4530 Parte C) e deve
 * travar `findUtmEmitterCollisions()`/o teste que a consome.
 */
export const DELIBERATE_UTM_EMITTER_DUPLICATES: readonly (readonly string[])[] = [
  ["eia-arquivo-newsletter", "eia-arquivo-worker"],
];

/**
 * Detecta colisões de `(source, medium, campaignPattern)` entre emissores do
 * inventário — sinal de literal duplicado sem querer, sem depender de quem
 * lembrar de checar manualmente (#4530 Parte C). Ignora os grupos declarados
 * em `DELIBERATE_UTM_EMITTER_DUPLICATES` (duplicidade intencional e
 * documentada). Retorna os grupos de `id`s que colidem e NÃO são
 * deliberados — array vazio significa "nenhuma colisão inesperada".
 *
 * `emitters` é injetável (default `UTM_EMITTERS`) só pra permitir teste com
 * dados sintéticos sem mexer no inventário real — o uso normal nunca passa
 * o argumento.
 *
 * @pure
 */
export function findUtmEmitterCollisions(emitters: readonly UtmEmitter[] = UTM_EMITTERS): string[][] {
  const bySignature = new Map<string, string[]>();
  for (const e of emitters) {
    const signature = `${e.source}|${e.medium}|${e.campaignPattern}`;
    const ids = bySignature.get(signature) ?? [];
    ids.push(e.id);
    bySignature.set(signature, ids);
  }
  const deliberate = new Set(
    DELIBERATE_UTM_EMITTER_DUPLICATES.map((group) => [...group].sort().join(",")),
  );
  const unexpected: string[][] = [];
  for (const ids of bySignature.values()) {
    if (ids.length < 2) continue;
    if (deliberate.has([...ids].sort().join(","))) continue;
    unexpected.push(ids);
  }
  return unexpected;
}

// ---------------------------------------------------------------------------
// SUPERFÍCIES EXTERNAS (#4525) — o link não nasce de código, nasce de um campo
// de perfil que uma pessoa preenche no painel da plataforma.
// ---------------------------------------------------------------------------

/**
 * `utm_medium` de toda superfície externa. Existe pra separar o link PARADO no
 * perfil (permanente) do CTA do post do dia, que usa `organic_social` com o
 * MESMO `utm_source` — sem essa distinção as duas conversões colapsam na mesma
 * linha do `/utms`, que é a classe de erro do #4125 item 4.
 */
export const EXTERNAL_SURFACE_MEDIUM = "bio";

/**
 * Prefixo do `utm_campaign` das superfícies externas. O valor final é
 * `perfil-{source}` — **um por superfície**, via `buildExternalSurfaceCampaign`.
 *
 * A 1ª versão desta fatia usava um `utm_campaign` ÚNICO (`perfil`) pras cinco,
 * argumentando que a pergunta respondida é a mesma em todas. Estava errado, e
 * de um jeito silencioso: o drift de superfície externa é checado por campaign
 * (ver `computeDrift`), e o Beehiiv só devolve duas agregações PLANAS —
 * `counts` por `utm_source` e `campaignCounts` por `utm_campaign`, sem
 * dimensão de `utm_medium` e sem cruzamento (`aggregateByUtmSource` /
 * `aggregateByUtmCampaign` em `scripts/count-subscriptions-by-utm.ts`). Com o
 * campaign compartilhado, bastava UMA das cinco converter pra que
 * `campaignCounts["perfil"] > 0` mascarasse as outras quatro pra sempre — um
 * link de bio que a plataforma quebrasse depois de aplicado nunca mais seria
 * flagrado. Achado no review do PR #4526.
 *
 * O `utm_source` sozinho também não resolve: `facebook`/`twitter`/`threads` são
 * compartilhados com o CTA dos posts (`FACEBOOK_CTA_UTM`, `TWITTER_EDITION_UTM`,
 * `THREADS_EDITION_UTM`), então o sinal por source vem positivo pelo tráfego do
 * post mesmo com a bio morta. Sobra o campaign — daí a redundância aparente
 * entre `utm_source=instagram` e `utm_campaign=perfil-instagram` ser deliberada,
 * não descuido.
 */
export const EXTERNAL_SURFACE_CAMPAIGN_PREFIX = "perfil";

/**
 * `utm_campaign` de uma superfície externa: `perfil-{source}[-{variant}]`.
 * Derivado, nunca digitado — é o que garante a unicidade de que o drift depende.
 *
 * `variant` existe pra quando a MESMA plataforma hospeda mais de uma superfície
 * (os dois repositórios no GitHub; o perfil da marca e o pessoal no Instagram).
 * Sem ele, essas superfícies voltariam a compartilhar campaign e a primeira a
 * converter mascararia as outras — o bug que o review do PR #4526 pegou.
 *
 * @pure
 */
export function buildExternalSurfaceCampaign(source: string, variant?: string): string {
  const base = `${EXTERNAL_SURFACE_CAMPAIGN_PREFIX}-${source.toLowerCase()}`;
  return variant ? `${base}-${variant.toLowerCase()}` : base;
}

/**
 * `utm_campaign` do link de bio dedicado ao "É IA?"/`/jogar` (#4550, 3ª das 3
 * superfícies de distribuição própria do jogo — ver `JOGAR_RODAPE_UTM`/
 * `JOGAR_POST_DEDICADO_UTM` acima). Reusa `buildExternalSurfaceCampaign` com o
 * mecanismo de VARIANTE que `EXTERNAL_UTM_SURFACES` já usa pra "mesma
 * plataforma, duas superfícies" (os 2 repositórios do GitHub, #4525) —
 * necessário porque `perfil-{source}` sozinho JÁ está em uso pelo slot de bio
 * ATUAL de cada plataforma (apontando pra home, `EXTERNAL_SURFACE_BASE_URL`);
 * reusar o campaign puro colidiria e mascararia as duas conversões — o mesmo
 * bug de atribuição que o review do #4526 corrigiu, agora na direção /jogar.
 *
 * Deliberadamente NÃO existe uma entrada correspondente em
 * `EXTERNAL_UTM_SURFACES`: aquele array modela um slot de bio JÁ APLICADO
 * (`panelUrl`/`field`/`appliedAt`) — e cada plataforma listada lá só tem 1
 * slot de bio, hoje ocupado pela home. Repontar esse slot único pro jogo (e
 * QUAL plataforma, se alguma) é decisão editorial genuína, fora do escopo
 * desta instrumentação (comentário do #4550, 260804). Esta função só deixa o
 * VALOR pronto — quando o editor decidir a superfície, `buildJogarBioUrl`
 * (`scripts/lib/jogar-promo-urls.ts`) monta a URL e uma entrada nova em
 * `EXTERNAL_UTM_SURFACES` fica pra essa próxima unidade de trabalho.
 *
 * @pure
 */
export function buildJogarBioCampaign(source: string): string {
  return buildExternalSurfaceCampaign(source, "jogar");
}

/** URL base que toda superfície externa aponta. */
export const EXTERNAL_SURFACE_BASE_URL = "https://diar.ia.br/";

/**
 * Bases dos 2 botões do Linktree pessoal do editor (`perfil-linktree-pixel`,
 * #13020) — a única superfície do inventário que aponta pra páginas que não
 * são a home. As URLs vivas saem de `buildExternalSurfaceUrl(surface, base)`.
 */
export const LINKTREE_PIXEL_URL_BASES = {
  newsletter: "https://diar.ia.br/assinar",
  conteudoAutentico: "https://diar.ia.br/produto/conteudo-autentico",
} as const;

/**
 * Uma superfície EXTERNA: campo de bio/site num painel de terceiro, preenchido
 * à mão. Deliberadamente NÃO é um `UtmEmitter` — aquele tipo exige
 * `originFile` (path do repo, travado por `test/utm-registry-4041.test.ts`), e
 * aqui não existe arquivo de origem. Forçar a entrada lá faria o inventário
 * mentir sobre onde o valor nasce.
 */
export interface ExternalUtmSurface {
  /** Identificador estável — mesma função do `id` de `UtmEmitter`. */
  id: string;
  /** Rótulo humano curto. */
  label: string;
  /** `utm_source` — nome NU da plataforma (ver nota de `instagram-diaria` abaixo). */
  source: string;
  /** `utm_medium` — sempre `EXTERNAL_SURFACE_MEDIUM`. */
  medium: string;
  /** `utm_campaign` — `perfil-{source}`, sempre via `buildExternalSurfaceCampaign`.
   * ÚNICO por superfície: é a única dimensão que o Beehiiv devolve capaz de
   * isolar esta bio (ver o comentário de `EXTERNAL_SURFACE_CAMPAIGN_PREFIX`). */
  campaign: string;
  /** URL do painel onde ESTE campo se edita (o runbook da Fase 3/reconferência). */
  panelUrl: string;
  /** Onde exatamente no painel — o campo tem nome diferente em cada plataforma. */
  field: string;
  /** Descrição da posição do link do ponto de vista do leitor. */
  description: string;
  status: UtmEmitterStatus;
  /**
   * Data (YYYY-MM-DD) em que o valor foi de fato aplicado no painel. AUSENTE =
   * declarado aqui mas ainda não aplicado ao vivo — e nesse estado a ausência
   * de conversão é ESPERADA, não drift (ver `computeDrift`).
   */
  appliedAt?: string;
  /**
   * Qual dimensão o drift observa. `campaign` (default) é a correta em quase
   * tudo: isola esta superfície mesmo quando o `utm_source` é compartilhado com
   * o CTA dos posts.
   *
   * `source` existe pra plataforma que TRUNCA a URL e só deixa passar um
   * parâmetro (Apoia.se). Só é legítimo quando o `utm_source` é EXCLUSIVO desta
   * superfície — se fosse compartilhado, o check viria positivo pelo tráfego
   * alheio e não mediria nada. `test/utm-externas-4525.test.ts` trava essa
   * exclusividade.
   */
  driftKey?: "campaign" | "source";
  /**
   * #15179: página para onde o link aponta, quando não é a home
   * (`EXTERNAL_SURFACE_BASE_URL`). `buildExternalSurfaceUrl(s)` usa esta base
   * quando o chamador não passa outra, para o `/utms` mostrar a URL que de
   * fato vai no painel.
   */
  baseUrl?: string;
  /**
   * #15179: `true` quando o link leva para fora do cadastro da diária (o quiz
   * de nível). Mesmo papel do `noSignupExpected` de `UtmEmitter` (#12786): o
   * `/utms` não acusa `sem_conversao` para uma superfície que não converte
   * por definição.
   */
  noSignupExpected?: true;
  /**
   * #15179: último dia (YYYY-MM-DD) em que o link fica no ar. Superfície
   * TEMPORÁRIA: troca o link principal de uma bio (ou mantém um link da
   * aula) por um tempo e, no dia seguinte, a bio volta à superfície
   * permanente da mesma plataforma (que segue no inventário, intacta).
   * Depois desta data, passar `status` para `aposentado`; enquanto isso não
   * acontece, o `/utms` acusa drift `vencida` (`computeDrift`). A reversão
   * de 18/12/2026 está na #15201. Ausente = permanente.
   */
  validUntil?: string;
}

/** #15179: último dia das superfícies temporárias do quiz e da aula (aula de 17/12/2026). */
export const QUIZ_BIO_SWAP_UNTIL = "2026-12-17";

/**
 * #15201: data em que as entradas temporárias do quiz foram aposentadas no
 * registry (decisão do editor de 20/12/2026; X, link da aula do YouTube e
 * botão do LinkedIn revertidos no painel, TikTok, Apoia.se e Instagram nunca
 * aplicados). Os links ADICIONAIS do quiz (YouTube, Threads, Facebook,
 * Linktree) seguem ativos.
 */
export const REVERSAO_QUIZ_BIO_EM = "2026-12-21";

/**
 * #15179: superfície do quiz de nível numa bio de rede social (decisões do
 * editor de 10/12/2026 na issue). Dois modos:
 *
 * - `adicional`: a rede aceita mais de um link no perfil (Threads, Facebook;
 *   o Instagram também aceita, mas a decisão de 20/12 foi não aplicar o quiz
 *   lá), e o quiz entra como link EXTRA e PERMANENTE, ao lado do link de
 *   assinatura (`perfil-{source}`), que continua no ar. Regra do editor:
 *   "sempre que for possível deixar mais de um link, pode deixar".
 * - `troca`: a rede tem campo único (X, TikTok, LinkedIn, Apoia.se). O
 *   desenho previa o link principal no quiz até `QUIZ_BIO_SWAP_UNTIL`, com
 *   volta à superfície permanente em 18/12; a decisão de 20/12 (#15201)
 *   cancelou a troca, e hoje todas as entradas deste modo estão
 *   `aposentado` (o link principal ficou, ou voltou, na assinatura).
 *
 * Campaign `perfil-{source}-quiz`, para o quiz não colapsar com a série da bio.
 */
function quizBioSurface(o: {
  modo: "adicional" | "troca";
  source: string;
  label: string;
  panelUrl: string;
  field: string;
  permanentId: string;
  note?: string;
  driftKey?: "campaign" | "source";
  /** Data (YYYY-MM-DD) em que o link foi conferido no ar. */
  appliedAt?: string;
  /**
   * #15201: data (YYYY-MM-DD) em que a troca foi desfeita (ou desistida) e a
   * entrada passou a `aposentado`. A entrada NÃO sai do inventário: os cliques
   * já feitos seguem atribuídos ao `utm_campaign` (mesma semântica de
   * `mensal-apoiadores-brevo`).
   */
  aposentadoEm?: string;
}): ExternalUtmSurface {
  // `apoiase-quiz` já traz o sufixo no source (Apoia.se só deixa passar o
  // `utm_source`); as demais ganham a variante `-quiz` no campaign. O id é o
  // próprio campaign: `perfil-{rede}-quiz` nos dois casos.
  const campaign = buildExternalSurfaceCampaign(o.source, o.source.endsWith("-quiz") ? undefined : "quiz");
  const troca = o.modo === "troca";
  const aposentada = o.aposentadoEm !== undefined;
  return {
    id: campaign,
    label: aposentada
      ? `${o.label} — quiz de nível (aposentado em ${o.aposentadoEm})`
      : troca
        ? `${o.label} — quiz de nível (temporário, até 17/12/2026)`
        : `${o.label} — link adicional do quiz de nível`,
    source: o.source,
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign,
    panelUrl: o.panelUrl,
    field: o.field,
    description:
      (aposentada
        ? `APOSENTADA em ${o.aposentadoEm} (#15201): o editor decidiu manter na bio o valor de ` +
          `\`${o.permanentId}\` (troca revertida no painel ou nunca aplicada), e só os links ADICIONAIS ` +
          `do quiz ficam. A entrada segue no inventário só para os cliques já feitos continuarem ` +
          `atribuídos. `
        : "") +
      (aposentada
        ? ""
        : troca
          ? `Troca TEMPORÁRIA do link principal da bio para o quiz de nível no uso de IA ` +
          `(diar.ia.br/quiz/nivel-ia, #15179), até a aula de 17/12/2026: a rede tem um campo de link só. ` +
          `Em 18/12 a bio volta ao valor de \`${o.permanentId}\` (que segue neste inventário) e esta ` +
          `entrada vira \`aposentado\` (#15201). `
        : `Link ADICIONAL e permanente do perfil para o quiz de nível no uso de IA ` +
          `(diar.ia.br/quiz/nivel-ia, #15179), ao lado do link de assinatura \`${o.permanentId}\`, que ` +
          `continua no ar: a rede aceita mais de um link. `) +
      `Leva ao quiz, não ao cadastro da diária (\`noSignupExpected\`).` +
      (o.note ? ` ${o.note}` : ""),
    status: aposentada ? "aposentado" : "ativo",
    baseUrl: QUIZ_NIVEL_IA_URL,
    noSignupExpected: true,
    ...(troca ? { validUntil: QUIZ_BIO_SWAP_UNTIL } : {}),
    ...(o.driftKey ? { driftKey: o.driftKey } : {}),
    ...(o.appliedAt ? { appliedAt: o.appliedAt } : {}),
  };
}

/**
 * Inventário das superfícies externas (varredura ao vivo de 260803, #4525).
 *
 * Antes desta lista, as 5 estavam invisíveis pro `/utms` e para o detector de
 * drift — e a varredura achou três convenções incompatíveis vivas ao mesmo
 * tempo: `utm_source=instagram-diaria`/`facebook-diaria` (sufixo que fatia o
 * mesmo canal em duas linhas que nunca somam), `utm_campaign=lancamento-2607`
 * (campanha encerrada em ago/2026, atribuindo cadastro novo a ela pra sempre) e
 * `utm_campaign=profile` só no X. A unificação aqui é o que torna as 5
 * comparáveis entre si e contra os emissores de código.
 */
export const EXTERNAL_UTM_SURFACES: readonly ExternalUtmSurface[] = [
  {
    id: "perfil-instagram",
    label: "Instagram — link da bio",
    source: "instagram",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("instagram"),
    panelUrl: "https://www.instagram.com/diar.ia.br",
    field: "app mobile → Editar perfil → Site (NÃO editável na web)",
    description:
      "Link da bio do perfil — a única saída clicável do Instagram, onde o app " +
      "suprime o Referer. Substitui `instagram-diaria`/`lancamento-2607` (#4525). " +
      "BLOQUEADO na web: o campo Website de `instagram.com/accounts/edit/` vem " +
      "desabilitado com o aviso 'Editing your links is only available on mobile' " +
      "(verificado ao vivo em 260803) — só o editor aplica, pelo app, e foi assim " +
      "que entrou. Conferido pelo href da bio depois.",
    status: "ativo",
    appliedAt: "2026-08-03",
  },
  {
    id: "perfil-facebook",
    label: "Facebook — campo Site da página",
    source: "facebook",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("facebook"),
    panelUrl: "https://www.facebook.com/diar.ia.br",
    field: "Trocar agora (identidade → Página) → Sobre → Links",
    description:
      "Campo Site da página, exibido na seção Links do perfil. O #4295 supunha " +
      "vazio; a varredura do #4525 achou preenchido com `facebook-diaria`/" +
      "`lancamento-2607`. Editar exige TROCAR a identidade da sessão pra Página " +
      "— pelo perfil pessoal a seção Links é read-only.",
    status: "ativo",
    appliedAt: "2026-08-03",
  },
  {
    id: "perfil-threads",
    label: "Threads — link da bio",
    source: "threads",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("threads"),
    panelUrl: "https://www.threads.com/@diar.ia.br",
    field: "Edit profile → Links → Add link",
    description:
      "Único link clicável do perfil do Threads. Estava VAZIO na varredura do " +
      "#4525 — aqui a ação não foi taggear, foi criar. O Threads ACRESCENTA " +
      "`utm_content=link_in_bio` + um `utm_id` próprio ao redirecionar; os 3 " +
      "parâmetros nossos sobrevivem intactos (verificado ao vivo).",
    status: "ativo",
    appliedAt: "2026-08-03",
  },
  {
    id: "perfil-tiktok",
    label: "TikTok — campo Site do perfil",
    source: "tiktok",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("tiktok"),
    panelUrl: "https://www.tiktok.com/@diar.ia.br",
    field: "app → Editar perfil → Site (só em conta Empresa)",
    description:
      "Único link clicável do TikTok: a legenda do vídeo não tem link (#11515). " +
      "O campo Site só aparece depois de virar conta Empresa no app — pendente " +
      "do editor em 02/11/2026, por isso sem `appliedAt` (ausência de conversão " +
      "é esperada até aplicar). Valor: " +
      "`https://diar.ia.br/?utm_source=tiktok&utm_medium=bio&utm_campaign=perfil-tiktok`.",
    status: "ativo",
  },
  {
    id: "perfil-twitter",
    label: "X — campo Website do perfil",
    source: "twitter",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("twitter"),
    panelUrl: "https://x.com/settings/profile",
    field: "Edit profile → Website",
    description:
      "Campo Website do perfil. Já tinha UTM antes do #4525 " +
      "(`medium=social`/`campaign=profile`) — normalizado pra convenção única; " +
      "a série perdida tinha 4 seguidores de audiência.",
    status: "ativo",
    appliedAt: "2026-08-03",
  },
  {
    id: "perfil-apoiase",
    label: "Apoia.se — site da campanha",
    source: "apoiase",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("apoiase"),
    panelUrl: "https://apoia.se/diaria",
    field: "Editar campanha → Identificação → Redes sociais → 1º campo",
    description:
      "Ícone de globo da seção 'Redes Sociais' da página de apoio — era " +
      "`https://diar.ia.br` cru (#4525). Único `utm_source` novo do lote, e " +
      "portanto o que exigia a união em `knownUtmSources()`. A plataforma TRUNCA " +
      "no `&`: a URL de 3 parâmetros é descartada em silêncio (o link some da " +
      "página em vez de dar erro), mas `?utm_source=apoiase` sozinho salva e " +
      "persiste. Por isso `driftKey: 'source'` — só o `utm_source` chega, e ele " +
      "é exclusivo desta superfície, então mede sozinho. Valor ao vivo: " +
      "`https://diar.ia.br/?utm_source=apoiase`.",
    status: "ativo",
    appliedAt: "2026-08-03",
    driftKey: "source",
  },
  {
    id: "perfil-linkedin",
    label: "LinkedIn — CTA e site da company page",
    source: "linkedin",
    // EXCEÇÃO DELIBERADA à convenção `bio`/`perfil-{source}`: esta superfície já
    // estava taggeada antes de a convenção existir (é dela que o #4295 tirou o
    // padrão), o LinkedIn é canal com conversão real, e o `campaign` já é único.
    // Renomear só custaria a série histórica sem ganhar medição nenhuma. O
    // `medium` fora de `EXTERNAL_SURFACE_MEDIUM` é o marcador visível de que a
    // entrada é exceção — `test/utm-externas-4525.test.ts` só cobra derivação de
    // campaign das superfícies que usam o medium da convenção.
    medium: "organic_social",
    campaign: "company_page_cta",
    panelUrl: "https://www.linkedin.com/company/110742958/admin/dashboard/",
    field: "Editar página → Botão personalizado + Site",
    description:
      "O MESMO valor cobre dois pontos da company page: o botão de CTA ('Sign " +
      "up') e o campo Site da aba Sobre — confirmado ao vivo em 260803, os dois " +
      "hrefs idênticos. Não foi tocado nesta rodada: já estava correto.",
    status: "ativo",
    appliedAt: "2026-07-31",
  },
  {
    id: "perfil-youtube",
    label: "YouTube — link do canal",
    source: "youtube",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("youtube"),
    panelUrl: "https://studio.youtube.com",
    field: "Personalização → Perfil → Links → URL",
    description:
      "Link 'Newsletter' do cabeçalho do canal e da aba Sobre. Apontava pro " +
      "domínio ANTIGO (`diaria.beehiiv.com`) até 260803 — a varredura do #4059 " +
      "cobriu o repo, não superfície de plataforma. Salvar exige blur do campo " +
      "antes do Publicar, senão o botão fica inerte e a edição se perde.",
    status: "ativo",
    appliedAt: "2026-08-03",
  },
  {
    id: "perfil-youtube-podcast",
    label: "YouTube — descrição do podcast",
    source: "youtube",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("youtube", "podcast"),
    panelUrl: "https://www.youtube.com/playlist?list=PLzBGkwuI2T1qXSt21z_Bk6OVziHQRuTDs",
    field: "Studio → Conteúdo → Podcasts → descrição (ou `playlists.update` pela API)",
    description:
      "Link da descrição do podcast \"diar.ia.br: notícias de IA\" (#12067; até " +
      "16/11/2026, \"diar.ia.br comentada\", #13317). Estava sem " +
      "UTM até 261103, quando a descrição foi atualizada pela API (#12088). " +
      "Compartilha `utm_source=youtube` com `perfil-youtube` (link do canal): é " +
      "a variante `-podcast` do `utm_campaign` que separa as duas, como nos 2 " +
      "repos do GitHub.",
    status: "ativo",
    appliedAt: "2026-11-03",
  },
  {
    id: "perfil-github-studio",
    label: "GitHub — repo diaria-studio",
    source: "github",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("github", "studio"),
    panelUrl: "https://github.com/vjpixel/diaria-studio",
    field: "gh repo edit --homepage (ou Settings → Website)",
    description:
      "Campo Website do repositório público, exibido no topo da sidebar. Estava " +
      "VAZIO (#4525). Aplicável por CLI — não precisa de browser.",
    status: "ativo",
    appliedAt: "2026-08-03",
  },
  {
    id: "perfil-github-design",
    label: "GitHub — repo diaria-design",
    source: "github",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("github", "design"),
    panelUrl: "https://github.com/vjpixel/diaria-design",
    field: "gh repo edit --homepage (ou Settings → Website)",
    description:
      "Idem `perfil-github-studio`, outro repositório. Os dois compartilham " +
      "`utm_source=github`, e é o sufixo de variante do `utm_campaign` que os " +
      "mantém mensuráveis em separado.",
    status: "ativo",
    appliedAt: "2026-08-03",
  },
  {
    id: "perfil-linktree-pixel",
    label: "Linktree pessoal do editor (linktr.ee/vjpixel)",
    source: "linktree",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("linktree", "pixel"),
    panelUrl: "https://linktr.ee/admin",
    field: "Links → botão de cada link → URL",
    description:
      "Linktree PESSOAL do editor (`linktr.ee/vjpixel`), reorganizado em " +
      "13/11/2026 (#13020). A variante `-pixel` do `utm_campaign` separa este " +
      "Linktree de um eventual Linktree da marca, como nos 2 repos do GitHub. " +
      "Dois botões, MESMO trio de UTM, paths diferentes — monte cada um com " +
      "`buildExternalSurfaceUrl(s, base)` passando a base do botão: newsletter " +
      "em `https://diar.ia.br/assinar` (`LINKTREE_PIXEL_URL_BASES.newsletter`) e " +
      "aula Conteúdo Autêntico em `https://diar.ia.br/produto/conteudo-autentico` " +
      "(`LINKTREE_PIXEL_URL_BASES.conteudoAutentico`). Os 2 compartilham o " +
      "campaign de propósito: são botões da mesma superfície, e o Beehiiv só " +
      "agrega plano por campaign.",
    status: "ativo",
    appliedAt: "2026-11-13",
  },
  {
    id: "perfil-nexo",
    label: "Nexo Jornal — bio do artigo assinado",
    source: "nexo",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("nexo"),
    // Artigo ainda não publicado (reunião 24/08/2026) — não existe URL de artigo
    // pra apontar sem inventar. Aponta pra home do veículo como placeholder REAL
    // (não uma URL fabricada) até o artigo sair; trocar por `panelUrl` do artigo
    // específico assim que publicado, junto com o `appliedAt`.
    panelUrl: "https://www.nexojornal.com.br/",
    field: "bio do autor ao pé do artigo",
    description:
      "Pré-registrada ANTES da publicação (#5917) — decisão deliberada, não " +
      "descuido: a bio de um artigo publicado CONGELA (diferente dos 8 slots de " +
      "bio de painel acima, editáveis pra sempre), então errar o UTM no primeiro " +
      "artigo é irreversível pra aquele artigo. `appliedAt` ausente é o sinal " +
      "correto de 'ainda não aplicado' — `computeDrift` já trata isso como " +
      "ausência de conversão ESPERADA, não drift (mesmo mecanismo usado por toda " +
      "superfície nova desta lista antes de ser aplicada). " +
      "Convenção de parâmetro (#5917, precedente Apoia.se): nasce com os 3 " +
      "parâmetros completos (driftKey 'campaign', o default) — não com o " +
      "fallback de 1 parâmetro que `perfil-apoiase` usa. O fallback do Apoia.se " +
      "existe porque a plataforma foi CONFIRMADA ao vivo truncando a URL no " +
      "`&`; não há evidência equivalente pra Nexo/Outras Palavras, e presumir " +
      "truncamento sem confirmação trocaria uma exceção reativa por um default " +
      "preventivo sem base. Se o veículo truncar a query string (ou o editor do " +
      "veículo simplesmente limpar a URL) na publicação, migrar pra " +
      "`driftKey: 'source'` então — mesmo caminho que o Apoia.se percorreu. " +
      "Campaign é por VEÍCULO, nunca por artigo: se virar coluna recorrente " +
      "(~1×/mês), o mesmo `perfil-nexo` cobre todos os artigos — um campaign " +
      "por artigo fatiaria a série em linhas que o Beehiiv nunca soma (`counts` " +
      "por source e `campaignCounts` por campaign são agregações PLANAS, sem " +
      "cruzamento), o mesmo bug que o #4525 corrigiu ao unificar " +
      "`instagram-diaria` em `instagram`. NÃO criar `perfil-nexo-artigo-2` " +
      "nem variante por artigo.",
    status: "ativo",
  },
  {
    id: "perfil-outraspalavras",
    label: "Outras Palavras — bio do artigo assinado",
    source: "outraspalavras",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("outraspalavras"),
    // Mesma ressalva de `perfil-nexo`: artigo ainda não enviado ao veículo, sem
    // URL de artigo real pra registrar. Home como placeholder até publicar.
    panelUrl: "https://outraspalavras.net/",
    field: "bio do autor ao pé do artigo",
    description:
      "Pré-registrada ANTES da publicação (#5917) — mesmo racional de " +
      "`perfil-nexo` (ler a descrição de lá): bio de artigo publicado CONGELA, " +
      "então a instrumentação precisa estar pronta antes do envio, não depois. " +
      "`appliedAt` ausente = ainda não aplicado, tratado por `computeDrift` " +
      "como ausência de conversão ESPERADA. Nasce com os 3 parâmetros " +
      "completos (driftKey 'campaign', default) pelo mesmo motivo de " +
      "`perfil-nexo` — sem evidência de truncamento de query string por este " +
      "veículo, não presumir o fallback de 1 parâmetro do Apoia.se " +
      "preventivamente; migrar pra `driftKey: 'source'` só se confirmado ao " +
      "vivo. Campaign é por VEÍCULO, nunca por artigo — mesmo racional do " +
      "#4525 (Beehiiv só agrega PLANO por source/campaign, sem cruzamento): se " +
      "virar coluna recorrente, `perfil-outraspalavras` cobre todos os " +
      "artigos; nunca criar `perfil-outraspalavras-artigo-2`.",
    status: "ativo",
  },
  {
    id: "diretorio-manualdousuario",
    label: "Manual do Usuário — diretório de newsletters brasileiras",
    source: "manualdousuario",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("manualdousuario"),
    panelUrl: "https://manualdousuario.net/newsletters-brasileiras/",
    field: "Formulário de submissão de newsletter (campo Site/URL)",
    description:
      "Primeira ação concreta do #4547 (backlinks/diretórios) — decisão do " +
      "editor 260808: submeter ao diretório via Claude in Chrome, mostrando o " +
      "conteúdo preenchido ao editor antes de confirmar o envio. Diferente das " +
      "demais entradas (campo de bio de plataforma própria), este é um " +
      "formulário de terceiro que gera uma página de listagem estática — não " +
      "editável depois sem re-contato. Submissão confirmada 260808b (editor " +
      "enviou o formulário depois da revisão do conteúdo preenchido).",
    status: "ativo",
    appliedAt: "2026-08-09",
  },
  {
    id: "ads-google-2608",
    label: "Google Ads — teste de 3 canais pagos (2608)",
    source: "google-ads",
    // EXCEÇÃO DELIBERADA à convenção `bio` (mesmo padrão de `perfil-linkedin`
    // acima): não é campo de bio de perfil, é o sufixo de URL final de uma
    // campanha PAGA (#5861/#5845, teste de 3 canais §8.2). `medium=cpc` é o
    // valor que `scripts/lib/cac.ts` (`CHANNEL_KEY_SPECS`) já espera casar em
    // `utm_source="google-ads"` — mudar aqui sem mudar lá quebraria a medição.
    medium: "cpc",
    campaign: "ads-google-2608",
    panelUrl: "https://ads.google.com",
    field: "Configurações da campanha → Opções de URL → Sufixo de URL final",
    description:
      "Sufixo de URL final aplicado na campanha do teste de 3 canais pagos " +
      "(#5845/#5838, D0=26/08/2026). `utm_source=google-ads` é EXCLUSIVO deste " +
      "teste — não confundir com as chaves de referrer legadas de Google Ads " +
      "(`android.googlequicksearchbox`/`googlesyndication`/`googleadservices`, " +
      "sub-canal PMax) já cadastradas em `CHANNEL_KEY_SPECS`.",
    status: "ativo",
    // Data de aplicação real no painel não confirmada por esta unidade (só o
    // registro do valor cadastrado foi feito aqui, #5861) — usar a data em
    // que a campanha de fato começou a rodar (D0, §7.1 do protocolo) quando
    // confirmada ao vivo, não a data desta edição do arquivo.
    appliedAt: "2026-08-21",
  },
  {
    id: "ads-microsoft-2608",
    label: "Microsoft Advertising — teste de 3 canais pagos (2608), campanha PMax",
    source: "microsoft-ads",
    // Mesma exceção de medium que `ads-google-2608` acima, mesmo motivo.
    medium: "cpc",
    campaign: "ads-microsoft-2608",
    panelUrl: "https://ads.microsoft.com",
    // Corrigido em 18/09/2026 (#8256): NÃO é o campo "Final URL suffix" da
    // campanha nem do grupo de anúncio — os dois estão vazios, confirmado ao
    // vivo. O UTM está embutido direto no Final URL do asset group da PMax
    // (único asset group, "diar.ia.br - 4 conceitos").
    field: "Asset group (PMax) → Final URL",
    description:
      "UTM aplicado direto no Final URL do asset group da campanha PMax do " +
      "teste de 3 canais pagos (#5845/#5838, D0=26/08/2026). `utm_source=" +
      "microsoft-ads` é COMPARTILHADO com a campanha Search irmã (`ads-" +
      "microsoft-2608-search`, abaixo) — as duas casam no mesmo braço em " +
      "`CHANNEL_KEY_SPECS` (que agrega por `utm_source`, não por `campaign`); " +
      "é o `campaign` que as distingue por asset group/anúncio (nomes " +
      "canônicos reservados desde #5493 — RESERVED_CHANNEL_NAMES usa " +
      "\"Microsoft Advertising\" como nome de CANAL em spend.csv, distinto " +
      "deste `utm_source`).",
    status: "ativo",
    // Confirmado ao vivo em 18/09/2026 (#8256): Final URL do asset group lido
    // via Chrome logado, valor bate. Data de aplicação original (26/08) não
    // reconfirmada por esta unidade, só o estado atual.
    appliedAt: "2026-08-21",
  },
  {
    id: "ads-microsoft-2608-search",
    label: "Microsoft Advertising — teste de 3 canais pagos (2608), campanha Search",
    source: "microsoft-ads",
    // Mesma exceção de medium que `ads-microsoft-2608` acima, mesmo motivo.
    medium: "cpc",
    campaign: "ads-microsoft-2608-search",
    panelUrl: "https://ads.microsoft.com",
    field: "Ad (Search) → Final URL",
    description:
      "2ª campanha do braço Microsoft (#8256): Search 571615527, criada em " +
      "06/09/2026 pra medir intenção de uso separada da PMax. UTM embutido " +
      "direto no Final URL do único ad do único grupo (AG1 - intencao de " +
      "uso), não no campo Final URL suffix (vazio em campanha e grupo, " +
      "confirmado ao vivo). `utm_source=microsoft-ads` compartilhado com a " +
      "PMax (`ads-microsoft-2608` acima) — o braço soma as duas no relatório " +
      "de gasto e no `CHANNEL_KEY_SPECS`; só o `campaign` distingue qual " +
      "anúncio gerou o cadastro. " +
      "PAUSADA no painel em 19/09/2026 (campanha 571615527 → `Paused` via " +
      "UpdateCampaigns, confirmado por releitura): R$ 656,34 gastos, 77 " +
      "cliques a CPC R$ 8,52, ZERO cadastros. A atribuição foi verificada ao " +
      "vivo antes da pausa e está INTACTA — o Final URL do ad traz o " +
      "`utm_campaign` acima e o braço casa por `utm_source`, então um " +
      "cadastro da Search teria entrado; o zero é real, não UTM dropado. " +
      "`aposentado` aqui significa só 'não emite tráfego novo' (mesma " +
      "semântica de `mensal-apoiadores-brevo`): os 77 cliques históricos " +
      "seguem válidos sob este `utm_campaign`, e despausar a campanha no " +
      "painel é o gatilho pra voltar este campo a `ativo`.",
    // `aposentado` e não `ativo` porque a campanha está pausada: manter
    // `ativo` faria `computeDrift` acusar `sem_conversao` ("link quebrado,
    // posição morta, ou UTM dropado") toda rodada — justamente a hipótese
    // que a verificação ao vivo de 19/09 descartou. Vocabulário é fechado
    // (`ativo` | `aposentado`), não há valor "pausado".
    status: "aposentado",
    // edicoes.jsonl linha 3 (2026-09-06T20:07:58Z / 17:07:58 BRT): criação da
    // campanha já com este utm_campaign. Confirmado ao vivo em 18/09/2026
    // (#8256) que o valor segue live no Final URL do ad.
    appliedAt: "2026-09-06",
  },
  {
    id: "ads-meta-2608",
    label: "Meta Ads — teste de 3 canais pagos (2608)",
    source: "meta-ads",
    // Mesma exceção de medium que as duas acima — aqui `paid_social`, o
    // medium convencional pra Facebook/Instagram Ads (distinto do
    // `organic_social` de `perfil-linkedin`, que é orgânico).
    medium: "paid_social",
    campaign: "ads-meta-2608",
    panelUrl: "https://business.facebook.com/adsmanager",
    field: "Configurações do anúncio → Rastreamento → Parâmetros de URL",
    description:
      "Parâmetros de URL aplicados no anúncio do teste de 3 canais pagos " +
      "(#5845/#5838, D0=26/08/2026). `utm_source=meta-ads` é EXCLUSIVO deste " +
      "teste — o navegador embutido da Meta corta query string com frequência " +
      "em cliques orgânicos (`l.facebook.com`/`lm.facebook.com`), então este " +
      "`utm_source` (escrito por NÓS na URL do anúncio) é o único sinal " +
      "confiável, nunca um domínio de referrer (#5493).",
    status: "ativo",
    // Mesma ressalva de `ads-google-2608`: data de aplicação real no painel
    // não confirmada por esta unidade.
    appliedAt: "2026-08-21",
  },
  {
    id: "perfil-workshop-agente-ia",
    label: "Página do workshop 'Crie seu primeiro agente de IA sem programar'",
    source: "workshop-agente-ia",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("workshop-agente-ia"),
    // #8940 review (28/09/2026): a página antiga (agente.vjpixel.chatgpt.site)
    // foi substituída por diar.ia.br/evento/agente-ia em 27/09/2026 (ver
    // data/snippets/workshop-agente-ia-outubro.md) — apontar pra ela aqui
    // mandaria quem consultasse este registro pra uma URL já aposentada.
    panelUrl: "https://diar.ia.br/evento/agente-ia",
    field: "Link para a diar.ia.br na página de inscrição do workshop",
    description:
      "Pré-registrada ANTES de o editor colar o link (mesmo racional de " +
      "`perfil-nexo`/`perfil-outraspalavras`: melhor a instrumentação pronta " +
      "antes do link ir ao ar do que taggear depois e perder a série inicial). " +
      "`appliedAt` ausente = ainda não aplicado — `computeDrift` trata isso " +
      "como ausência de conversão ESPERADA, não drift.",
    status: "ativo",
  },
  {
    id: "perfil-youtube-quiz",
    label: "YouTube — link do quiz de nível no canal",
    source: "youtube",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("youtube", "quiz"),
    panelUrl: "https://studio.youtube.com",
    field: "Personalização → Perfil → Links → Adicionar link (2º link, ao lado do 'Newsletter')",
    description:
      "Link adicional do canal para o quiz de nível no uso de IA (diar.ia.br/quiz/nivel-ia, #15179), " +
      "porta de entrada da aula gratuita do Delegue ao Claude. Compartilha `utm_source=youtube` com " +
      "`perfil-youtube` e `perfil-youtube-podcast`: a variante `-quiz` do `utm_campaign` separa as três. " +
      "Leva ao quiz, não ao cadastro da diária (`noSignupExpected`). Aplicado no Studio em 09/12/2026 (mesma " +
      "armadilha do `perfil-youtube`: blur do campo antes do Publicar).",
    appliedAt: "2026-12-09",
    status: "ativo",
    baseUrl: QUIZ_NIVEL_IA_URL,
    noSignupExpected: true,
  },
  {
    id: "perfil-youtube-aula",
    label: "YouTube — link 'Aula Delegue ao Claude' do canal (aposentado em 2026-12-21)",
    source: "youtube",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("youtube", "aula"),
    panelUrl: "https://studio.youtube.com",
    field: "Personalização → Perfil → Links → link 'Aula Delegue ao Claude' → URL",
    description:
      "Link adicional do canal para a inscrição da aula gratuita do Delegue ao Claude " +
      "(diar.ia.br/evento/delegueclaude), que estava sem UTM (#15179, pedido do editor de pôr UTM em tudo). " +
      "O link continua no perfil, mas perdeu o UTM em 21/12/2026 (revertido pelo coordenador no Studio, " +
      "#15201), e a superfície foi aposentada nessa data; a entrada fica só para os cliques já feitos. Leva à inscrição da aula (formulário do Kit dos cursos), não ao cadastro da diária " +
      "(`noSignupExpected`). Compartilha `utm_source=youtube` com as outras superfícies do canal: a " +
      "variante `-aula` do `utm_campaign` separa. Aplicado em 09/12/2026.",
    status: "aposentado",
    appliedAt: "2026-12-09",
    baseUrl: DELEGUECLAUDE_AULA_URL,
    noSignupExpected: true,
    validUntil: QUIZ_BIO_SWAP_UNTIL,
  },
  {
    id: "perfil-linktree-pixel-quiz",
    label: "Linktree pessoal do editor — botão do quiz de nível",
    source: "linktree",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: buildExternalSurfaceCampaign("linktree", "pixel-quiz"),
    panelUrl: "https://linktr.ee/admin",
    field: "Links → Adicionar → URL do botão novo",
    description:
      "Botão novo do Linktree pessoal (`linktr.ee/vjpixel`) para o quiz de nível no uso de IA " +
      "(diar.ia.br/quiz/nivel-ia, #15179). Campaign próprio, fora do `perfil-linktree-pixel` dos 2 botões " +
      "da newsletter e da aula Conteúdo Autêntico: aqueles levam ao cadastro, este leva ao quiz " +
      "(`noSignupExpected`), e no mesmo campaign o drift deles mascararia este. Botão no ar, aplicado em " +
      "09/12/2026.",
    status: "ativo",
    appliedAt: "2026-12-09",
    baseUrl: QUIZ_NIVEL_IA_URL,
    noSignupExpected: true,
  },
  quizBioSurface({
    modo: "adicional",
    source: "instagram",
    label: "Instagram — link da bio",
    panelUrl: "https://www.instagram.com/diar.ia.br",
    field: "app mobile → Editar perfil → Links → Adicionar link externo (até 5 links)",
    aposentadoEm: REVERSAO_QUIZ_BIO_EM,
    permanentId: "perfil-instagram",
  }),
  quizBioSurface({
    modo: "adicional",
    source: "facebook",
    label: "Facebook — campo Site da página",
    panelUrl: "https://www.facebook.com/diar.ia.br",
    field: "Trocar agora (identidade → Página) → Sobre → Links → Adicionar site",
    permanentId: "perfil-facebook",
    appliedAt: "2026-12-09",
  }),
  quizBioSurface({
    modo: "adicional",
    source: "facebook-vjpixel",
    label: "Facebook — perfil pessoal do editor (VJ pixel)",
    panelUrl: "https://www.facebook.com/vjpixel",
    field: "Perfil pessoal → Editar detalhes → Links → Adicionar site",
    permanentId: "perfil-facebook",
    note:
      "Perfil PESSOAL do editor, não a Página: `utm_source=facebook-vjpixel` separa os dois (o sufixo aqui " +
      "é outra conta, não o fatiamento do mesmo canal que o #4525 desfez). Não tem par de assinatura neste " +
      "inventário; o `permanentId` acima aponta para a superfície da Página só como referência.",
    appliedAt: "2026-12-09",
  }),
  quizBioSurface({
    modo: "adicional",
    source: "threads",
    label: "Threads — link da bio",
    panelUrl: "https://www.threads.com/@diar.ia.br",
    field: "Edit profile → Links → Add link",
    permanentId: "perfil-threads",
    appliedAt: "2026-12-09",
  }),
  quizBioSurface({
    modo: "troca",
    source: "twitter",
    label: "X — campo Website do perfil",
    panelUrl: "https://x.com/settings/profile",
    field: "Edit profile → Website",
    aposentadoEm: REVERSAO_QUIZ_BIO_EM,
    permanentId: "perfil-twitter",
    appliedAt: "2026-12-09",
  }),
  quizBioSurface({
    modo: "troca",
    source: "linkedin",
    label: "LinkedIn — CTA e site da company page",
    panelUrl: "https://www.linkedin.com/company/110742958/admin/dashboard/",
    field: "Editar página → Botão personalizado + Site",
    aposentadoEm: REVERSAO_QUIZ_BIO_EM,
    permanentId: "perfil-linkedin",
    note:
      "Segue a convenção `bio`/`perfil-linkedin-quiz`, não a exceção `organic_social`/`company_page_cta` da " +
      "superfície permanente: a exceção existe para preservar uma série histórica, e esta superfície nasce agora. " +
      "Cobre os mesmos dois pontos da página (botão de CTA e campo Site). Campo Site conferido ao vivo em " +
      "21/12/2026: já no link de assinatura.",
    appliedAt: "2026-12-09",
  }),
  quizBioSurface({
    modo: "troca",
    source: "tiktok",
    label: "TikTok — campo Site do perfil",
    panelUrl: "https://www.tiktok.com/@diar.ia.br",
    field: "app → Editar perfil → Site (só em conta Empresa)",
    aposentadoEm: REVERSAO_QUIZ_BIO_EM,
    permanentId: "perfil-tiktok",
    note:
      "Nunca aplicada: o editor decidiu manter o Linktree como link principal da bio (o quiz entra como " +
      "botão do Linktree, `perfil-linktree-pixel-quiz`). O campo Site só existe em conta Empresa.",
  }),
  quizBioSurface({
    modo: "troca",
    source: "apoiase-quiz",
    label: "Apoia.se — site da campanha",
    panelUrl: "https://apoia.se/diaria",
    field: "Editar campanha → Identificação → Redes sociais → 1º campo",
    aposentadoEm: REVERSAO_QUIZ_BIO_EM,
    permanentId: "perfil-apoiase",
    driftKey: "source",
    note:
      "O Apoia.se trunca no `&` (ver `perfil-apoiase`): só `utm_source` sobrevive, então o valor ao vivo é " +
      "`https://diar.ia.br/quiz/nivel-ia?utm_source=apoiase-quiz`, com source EXCLUSIVO desta superfície " +
      "(`driftKey: 'source'`), para não somar com o `apoiase` da bio permanente.",
  }),
] as const;

/** Busca uma superfície externa por id. `undefined` se não existe. @pure */
export function findExternalUtmSurface(id: string): ExternalUtmSurface | undefined {
  return EXTERNAL_UTM_SURFACES.find((s) => s.id === id);
}

/**
 * Monta a URL exata a colar no painel da plataforma. `new URL` +
 * `searchParams.set` (nunca concatenação) pela mesma razão documentada em
 * `buildBrandSiteUrl` (`workers/poll/src/lib.ts`) e exigida pelo #4295.
 *
 * É esta função — não um valor copiado à mão — que a Fase 3 do #4525 usa e que
 * `docs/utm-superficies-externas.md` reproduz, pra que painel e registry não
 * possam divergir por erro de digitação.
 *
 * @pure
 */
export function buildExternalSurfaceUrl(
  surface: ExternalUtmSurface,
  baseUrl?: string,
): string {
  // #15179: sem base explícita, a da própria superfície (quiz), senão a home.
  const url = new URL(baseUrl ?? surface.baseUrl ?? EXTERNAL_SURFACE_BASE_URL);
  url.searchParams.set("utm_source", surface.source);
  url.searchParams.set("utm_medium", surface.medium);
  url.searchParams.set("utm_campaign", surface.campaign);
  return url.toString();
}

/**
 * #15179: a URL que de fato vai no painel. Igual a `buildExternalSurfaceUrl`,
 * exceto em `driftKey: "source"` (Apoia.se): a plataforma trunca no `&`, então
 * o valor colado leva só o `utm_source`. É a que o `/utms` mostra.
 *
 * @pure
 */
export function buildExternalSurfaceLiveUrl(surface: ExternalUtmSurface, baseUrl?: string): string {
  if (surface.driftKey !== "source") return buildExternalSurfaceUrl(surface, baseUrl);
  const url = new URL(baseUrl ?? surface.baseUrl ?? EXTERNAL_SURFACE_BASE_URL);
  url.searchParams.set("utm_source", surface.source);
  return url.toString();
}

/**
 * `utm_source` distintos que o projeto emite hoje, normalizados (lowercase) —
 * pelo CÓDIGO (`UTM_EMITTERS`) **e** pelas superfícies externas preenchidas à
 * mão (`EXTERNAL_UTM_SURFACES`, #4525). Usado pelo detector de drift da página
 * `/utms`: um `utm_source` que aparece no Beehiiv e NÃO está aqui é origem não
 * catalogada ou auto-tag de plataforma (`sendinblue`, o problema original do
 * #2975).
 *
 * As duas listas entram juntas de propósito: `apoiase` só existe do lado
 * externo, e sem a união ele seria acusado de "não catalogado" no exato momento
 * em que passasse a converter — o mesmo falso positivo que o #4312 corrigiu, na
 * direção oposta.
 *
 * @pure
 */
export function knownUtmSources(): string[] {
  return [
    ...new Set([
      ...UTM_EMITTERS.map((e) => e.source.toLowerCase()),
      ...EXTERNAL_UTM_SURFACES.map((s) => s.source.toLowerCase()),
    ]),
  ].sort();
}

/**
 * Converte o padrão de campanha num RegExp que casa os valores concretos —
 * cada `{placeholder}` (letras, qualquer caixa) vira `[a-z0-9_-]+`. Usado pra cruzar o inventário com
 * as campanhas que de fato chegaram do Beehiiv/Brevo.
 *
 * @pure
 */
export function campaignPatternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `\{` / `\}` porque o escape acima já escapou as chaves do placeholder.
  const body = escaped.replace(/\\\{[a-z]+\\\}/gi, "[a-z0-9_-]+");
  return new RegExp(`^${body}$`, "i");
}

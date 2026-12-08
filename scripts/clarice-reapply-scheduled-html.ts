#!/usr/bin/env node
/**
 * clarice-reapply-scheduled-html.ts (#2940, corrigido em #4082)
 *
 * Near-miss real em 2026-07-03/04: o editor pediu pra "atualizar a newsletter
 * na Brevo" após correções de branding na edição 2606-07. As campanhas A/B/C
 * daquele ciclo foram montadas MANUALMENTE na Brevo — então
 * `data/monthly/{ciclo}/sends/cells/campaigns-summary.json` não existia, e
 * `clarice-schedule-sends --update-html` só sabe ler esse arquivo. A
 * atualização virou um one-off manual (GET/diff/PUT via brevo-client.ts), com
 * risco real de: (1) sobrescrever a campanha errada — o handoff
 * `ab-test-plan.md` estava desatualizado; (2) tocar campanha `sent` (envio já
 * saiu, update vira ruído); (3) perder subject/scheduledAt/lista num PUT amplo.
 *
 * Este script formaliza esse one-off: descobre as campanhas QUEUED do ciclo
 * direto na Brevo API (nunca via campaigns-summary.json, que pode nem
 * existir), filtra por status pré-envio (`queued`/`scheduled`, nunca toca
 * `sent`/`in_process`), e reaplica o HTML preservando subject/scheduledAt/lista.
 *
 * #4082 — near-miss real em 260727 (campanha #99, faltando 5h pro disparo):
 * este script NÃO SERVIU, por dois defeitos independentes, e um terceiro
 * defeito de design descoberto na investigação:
 *
 *   1. `fetchQueuedCampaigns` pedia `limit=1000` — a Brevo passou a recusar
 *      (`{"code":"out_of_range","message":"Limit exceeds max value"}`). O
 *      script morria antes de descobrir campanha nenhuma, inclusive no
 *      dry-run. Corrigido: paginação `limit=100` + `offset` (mesmo padrão de
 *      `brevoListAllLists`/`fetchCampaignListIdsByStatus` em brevo-client.ts).
 *
 *   2. O matching por nome só reconhecia `Clarice News {yymm}` (fluxo
 *      antigo de `clarice-schedule-sends.ts`). Campanhas criadas por
 *      `clarice-schedule-group.ts` se chamam `Clarice {yymm} grupo:{key}`
 *      (ex: "Clarice 2606 grupo:envio10") e nunca casavam. Corrigido:
 *      `cycleNamePrefixes()` reconhece os dois prefixos, e `--campaign-id N`
 *      permite pular a descoberta por nome inteiramente (o operador quase
 *      sempre sabe qual campanha quer corrigir — o matching por nome é a
 *      parte frágil).
 *
 *   3. O caminho de escrita fazia só `PUT htmlContent` direto — a Brevo
 *      RECUSA esse PUT numa campanha `queued` (só aceita update de conteúdo
 *      em `draft`/`suspended`). Não há evidência de que este script alguma
 *      vez tenha sido exercitado contra uma campanha realmente agendada
 *      (nenhum teste cobria isso, e o incidente #4082 é o primeiro uso real
 *      documentado). Corrigido: fluxo suspend → update html (GET-verify) →
 *      reschedule (mesmo scheduledAt exato de antes), replicando a sequência
 *      validada manualmente no incidente (ver corpo da issue #4082) e o
 *      padrão já usado em `clarice-cta-ab-setup.ts` (`setStatus` +
 *      suspend-antes-de-editar).
 *
 * Nota de audiência (documentada no #4082, não resolvida — só verificada):
 * suspender e reagendar uma campanha **re-tira o snapshot de destinatários**
 * (a Brevo congela a lista no momento do agendamento, não no envio — ver
 * memória `brevo-recipients-snapshot`). Se a lista tiver mudado entre o
 * agendamento original e o reapply, o público muda sem aviso. Por isso o
 * script agora soma `totalSubscribers` das listas ANTES do suspend e DEPOIS
 * do reschedule e falha alto (banner + exit 1) se divergir.
 *
 * Nota de UTM (documentada, não resolvida): o GA tracking da Brevo reescreve
 * `utm_source`/`utm_medium`/`utm_campaign` no save do `htmlContent` — inclusive
 * via API — preservando só `utm_term` (ver memória
 * `brevo-ga-tracking-rewrites-utms-on-save`). Se esse toggle estiver ligado
 * na campanha, o PUT de htmlContent deste script pode reescrever UTMs sem
 * aviso. Este script não desliga/religa o toggle — só alerta aqui.
 *
 * #10189: o HTML não é mais o mesmo para todas as campanhas — cada uma
 * recebe a regra do "quero" (#10179) do envio dela (`queroHtmlForCampaign`),
 * posicionado por `segments/group-campaigns.json`. Sem isso, reaplicar sobre
 * o 1º envio ainda agendado devolvia a frase a ele.
 *
 * Modo de falha mais sério (#4082 item 5): se qualquer passo entre o suspend
 * e o reschedule bem-sucedido falhar, a campanha fica PRESA em "suspended" —
 * o pior estado possível é ela sair da fila em silêncio e o envio
 * simplesmente não acontecer. Esse caminho SEMPRE termina em
 * `emitLoudBanner()` (banner vermelho estilo halt-banner, #737) nomeando a
 * campanha e o que fazer pra recolocá-la na fila, nunca em erro silencioso.
 *
 * #12053 — o GET-verify pós-PUT comparava o HTML por igualdade exata, e a
 * Brevo grava o HTML normalizado (`&amp;` dentro de `href` volta como `&`).
 * Como o render sempre escreve `&amp;` nos links com UTM, a checagem falhava
 * em TODA reaplicação real e a campanha ficava presa em `suspended` (#395,
 * 03/11/2026). Agora a comparação passa os dois lados por
 * `normalizeHtmlForVerify` (só a equivalência `&amp;`/`&#38;`/`&#x26;` ↔ `&`;
 * qualquer outra diferença continua reprovando). E a recuperação de uma
 * campanha presa tem caminho próprio, sempre manual e explícito:
 * `--reschedule-suspended --campaign-id N --scheduled-at ISO --apply` só
 * reagenda (nunca toca HTML), e só uma campanha que esteja `suspended` e
 * cujo nome seja do `--cycle` informado (#12056: aqui o mismatch recusa) — o
 * banner de "presa" imprime o comando pronto. Nunca reagenda sozinho depois
 * de um GET-verify falho: o operador confere o HTML antes.
 *
 * Fases:
 *   (default, sem --apply) dry-run: lista o que faria, NÃO escreve nada.
 *   --apply                 executa: revalida status ao vivo campanha-a-campanha
 *                            imediatamente antes de suspender (evita corrida
 *                            queued->sent entre a descoberta e a escrita),
 *                            suspend → PUT htmlContent (GET-verify) →
 *                            PUT scheduledAt (mesmo valor de antes), depois
 *                            GET final comparando status/scheduledAt/subject/
 *                            listas/totalSubscribers contra o capturado antes
 *                            do suspend.
 *
 * Troca persistente de um box por campanha (#12249):
 *   --campaign-id N --swap-box <posição|título> --with <snippet.md> [--apply]
 * Posição 1-based entre TODOS os boxes; título exato deve ser único.
 * Snapshot por ID em segments/campaign-box-swaps/; dry-run não grava.
 * Detalhes: docs/clarice-campaign-box-swap.md.
 *
 * Uso:
 *   npx tsx scripts/clarice-reapply-scheduled-html.ts --cycle 2606-07                          # dry-run (default)
 *   npx tsx scripts/clarice-reapply-scheduled-html.ts --cycle 2606-07 --apply                   # descoberta por nome, escreve
 *   npx tsx scripts/clarice-reapply-scheduled-html.ts --cycle 2606-07 --campaign-id 99 --apply  # pula a descoberta por nome (#4082)
 *   npx tsx scripts/clarice-reapply-scheduled-html.ts --cycle 2606-07 --campaign-id 99 \
 *     --reschedule-suspended --scheduled-at 2026-07-27T14:00:00.000Z --apply                  # recupera campanha presa (#12053)
 *   npx tsx scripts/clarice-reapply-scheduled-html.ts --cycle 2606-07 --check-drift            # só leitura: HTML da fila diverge do atual? (#15077)
 *
 * `--check-drift` (#15077): compara o `htmlContent` de cada campanha do ciclo
 * na fila com o HTML que o reapply gravaria nela (`buildExpectedHtmlByCampaign`)
 * e imprime JSON (`QueuedHtmlDriftReport`) no stdout. Exit 0 = sem divergência,
 * 2 = divergência, 1 = erro. Nunca escreve; `clarice-envio-run.ts` roda todo
 * dia e põe o resultado no relatório com o comando de reaplicar.
 *
 * ATENÇÃO: este script NUNCA deve ser rodado contra a Brevo real a partir de
 * uma sessão automatizada sem supervisão direta do editor — ele existe pra
 * formalizar um one-off que antes era manual, não pra rodar autonomamente.
 * Única exceção: `--check-drift`, que só lê (listagem + 1 GET por campanha
 * da fila) e é o que a rodada diária automatizada chama (#15077).
 */

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { brevoGet, brevoPut, brevoGetList, isTerminalSendStatus } from "./lib/brevo-client.ts";
import { parseCycleArg, clariceSegmentsDir } from "./lib/clarice-paths.ts";
import { applyQueroPhrase, buildContentEnvioHistory, describeQueroApplication, resolveEnvioIndex, type EnvioHistoryEntry } from "./lib/clarice-quero-phrase.ts"; // #10189, #10212
import { monthlyDir as resolveMonthlyDir, cycleToYymm } from "./lib/mensal/monthly-paths.ts";
import { assertNoAbTestForSingleHtmlPath } from "./lib/clarice-ab-test.ts";
import { isMainModule, getArg } from "./lib/cli-args.ts";
import { renderHaltBanner } from "./lib/gate-banner.ts";
import { rewriteAmazonAffiliateTagsInText, assertNoAmazonAffiliateTagIssues } from "./lib/amazon-affiliate.ts";
import { applyHourCellUtm } from "./lib/shared/utm-registry.ts";

import { prepareBoxSwap, applyBoxSwap, applyStoredBoxSwap, saveBoxSwap } from "./lib/clarice-campaign-box-swap.ts";

loadProjectEnv();

/** Shape mínimo de um item de `/emailCampaigns` (list ou detail). */
export interface BrevoCampaignListItem {
  id: number;
  name: string;
  status: string;
  subject?: string;
  scheduledAt?: string | null;
  /** #2994/#4082: campo real da Brevo API é `recipients.lists` (array de
   *  list_id), NÃO `recipients.listIds` — mesmo shape documentado em
   *  brevo-client.ts. Usado aqui pra somar totalSubscribers antes/depois. */
  recipients?: { lists?: number[] };
}

/** GET /emailCampaigns/{id} traz também htmlContent. */
export interface BrevoCampaignDetail extends BrevoCampaignListItem {
  htmlContent?: string;
}

/** Estados pré-envio seguros (agendada-não-enviada) — a Brevo reporta como
 *  "queued" OU "scheduled" dependendo da versão de API/timing (drift documentado
 *  em clarice-schedule-sends.ts). Nunca "sent"/"in_process". */
export function isSchedulableStatus(status: string | undefined): boolean {
  return status === "queued" || status === "scheduled";
}

/** #4082: a Brevo rejeita `limit=1000` (`out_of_range: Limit exceeds max
 *  value`). 100 é o valor já usado em outros paginadores deste repo
 *  (`fetchCampaignListIdsByStatus` em brevo-client.ts usa 50; usamos 100 aqui
 *  — dentro do teto aceito, menos páginas que 50). */
const DISCOVERY_PAGE_SIZE = 100;

/**
 * Descobre TODAS as campanhas (paginado) e filtra localmente por status
 * pré-envio (`queued`/`scheduled`).
 *
 * #2940 — o near-miss original escondeu as campanhas porque o código lia
 * `r.campaigns` em vez de `r.body.campaigns` (brevoGet retorna
 * `{status, body}`; o corpo HTTP mora em `.body`). Aqui o parsing correto é a
 * única forma suportada — falha alto (nunca retorna [] silenciosamente) se o
 * shape mudar.
 *
 * #4082 — antes pedia `limit=1000` numa chamada só; a Brevo passa a recusar
 * (400 `out_of_range`) e o script morria antes de achar campanha nenhuma,
 * inclusive em dry-run. Agora pagina em `DISCOVERY_PAGE_SIZE` (100) até a
 * página vir mais curta que o tamanho pedido (mesmo padrão de
 * `brevoListAllLists`).
 */
export async function fetchQueuedCampaigns(apiKey: string): Promise<BrevoCampaignListItem[]> {
  return (await fetchAllCampaigns(apiKey)).filter((c) => isSchedulableStatus(c.status));
}

/**
 * #10347: a listagem paginada INTEIRA (todos os status), da qual
 * `fetchQueuedCampaigns` filtra a fila. `main()` usa as duas visões da mesma
 * paginação: a fila (o que recebe PUT) e as já enviadas (`sent`/`inProcess`),
 * que contam como saída na regra do "quero" mesmo quando o registro local
 * ficou `draft` (GET-verify falho pré-#10211) — sem chamada extra à Brevo.
 */
export async function fetchAllCampaigns(apiKey: string): Promise<BrevoCampaignListItem[]> {
  const all: BrevoCampaignListItem[] = [];
  let offset = 0;
  for (;;) {
    const { status, body } = await brevoGet(
      apiKey,
      `/emailCampaigns?limit=${DISCOVERY_PAGE_SIZE}&offset=${offset}`,
    );
    if (status !== 200) {
      throw new Error(`Brevo GET /emailCampaigns falhou: HTTP ${status}`);
    }
    const campaigns = (body as { campaigns?: unknown } | undefined)?.campaigns;
    if (!Array.isArray(campaigns)) {
      throw new Error(
        `/emailCampaigns: shape inesperado — esperava body.campaigns[] ` +
        `(recebido: ${JSON.stringify(body).slice(0, 300)}). ` +
        `Bug do near-miss #2940 era ler r.campaigns em vez de r.body.campaigns.`,
      );
    }
    all.push(...(campaigns as BrevoCampaignListItem[]));
    if (campaigns.length < DISCOVERY_PAGE_SIZE) break;
    offset += DISCOVERY_PAGE_SIZE;
  }
  return all;
}

/**
 * Busca uma campanha específica por ID — usado por `--campaign-id N` (#4082)
 * pra pular a descoberta por nome inteiramente. O operador quase sempre sabe
 * qual campanha quer corrigir; o matching por nome é a parte frágil (só
 * reconhece campanhas que sigam uma das duas convenções de nome).
 */
export async function fetchCampaignById(apiKey: string, campaignId: number): Promise<BrevoCampaignDetail> {
  const { status, body } = await brevoGet(apiKey, `/emailCampaigns/${campaignId}`);
  if (status !== 200) {
    throw new Error(`Brevo GET /emailCampaigns/${campaignId} falhou: HTTP ${status}`);
  }
  return body as BrevoCampaignDetail;
}

/**
 * Prefixos de nome reconhecidos pras campanhas do ciclo (#4082 item 2):
 *   - "Clarice News {yymm}"       — fluxo antigo (clarice-schedule-sends.ts).
 *   - "Clarice {yymm} grupo:"     — fluxo --group (clarice-schedule-group.ts),
 *                                    ex: "Clarice 2606 grupo:envio10". Nunca
 *                                    casava antes do #4082 — near-miss real.
 */
export function cycleNamePrefixes(cycle: string): string[] {
  const yymm = cycleToYymm(cycle);
  return [`Clarice News ${yymm}`, `Clarice ${yymm} grupo:`];
}

/** Prefixo canônico primário (fluxo antigo) — mantido pra mensagens/logs que
 *  só precisam de UM prefixo de referência. O filtro real usa
 *  `cycleNamePrefixes()` (aceita os dois formatos, #4082). */
export function cycleNamePrefix(cycle: string): string {
  return cycleNamePrefixes(cycle)[0];
}

/** Filtra campanhas cujo nome bate com QUALQUER prefixo reconhecido do ciclo. Pure. */
export function filterCycleCampaigns(campaigns: BrevoCampaignListItem[], cycle: string): BrevoCampaignListItem[] {
  const prefixes = cycleNamePrefixes(cycle);
  return campaigns.filter((c) => typeof c.name === "string" && prefixes.some((p) => c.name.startsWith(p)));
}

/**
 * Cross-check WARNING-ONLY pra `--campaign-id N` (finding 2 do review #4142):
 * o operador pediu explicitamente pra pular toda a descoberta/matching por
 * nome (#4082 item 2) — isso continua valendo, o script NUNCA bloqueia aqui.
 * Mas nada avisava se o ID apontasse pra uma campanha de outro ciclo (dedo
 * gordo ao colar o ID). Retorna a mensagem de aviso (para o caller imprimir)
 * ou `undefined` se o nome bate com algum prefixo esperado. Pure.
 */
export function campaignCycleMismatchWarning(
  campaign: Pick<BrevoCampaignListItem, "id" | "name">,
  cycle: string,
): string | undefined {
  const prefixes = cycleNamePrefixes(cycle);
  const name = typeof campaign.name === "string" ? campaign.name : "";
  if (prefixes.some((p) => name.startsWith(p))) return undefined;
  return (
    `⚠ campanha #${campaign.id} se chama "${campaign.name}", que não bate com nenhum prefixo esperado do ` +
    `ciclo ${cycle} (${prefixes.map((p) => `"${p}"`).join(" ou ")}) — prosseguindo mesmo assim porque ` +
    `--campaign-id é explícito. Confirme que é a campanha certa antes de responder a qualquer prompt.`
  );
}

/**
 * Separa as campanhas do ciclo em queued/scheduled (elegíveis a update) vs.
 * não-elegíveis (puladas — NUNCA recebem PUT). Defensivo: mesmo que a query
 * já tenha filtrado do lado da Brevo, este segundo filtro local garante que
 * uma campanha `sent`/`in_process` que apareça no conjunto por qualquer
 * motivo (cache, corrida, mudança de shape da API) nunca é tocada.
 */
export function partitionByQueuedStatus(
  campaigns: BrevoCampaignListItem[],
): { toUpdate: BrevoCampaignListItem[]; skipped: BrevoCampaignListItem[] } {
  const toUpdate: BrevoCampaignListItem[] = [];
  const skipped: BrevoCampaignListItem[] = [];
  for (const c of campaigns) {
    if (isSchedulableStatus(c.status)) toUpdate.push(c); // queued OU scheduled — pré-envio seguro
    else skipped.push(c);
  }
  return { toUpdate, skipped };
}

/** Monta as linhas de plano impressas em dry-run e antes de --apply. Pure. */
export function buildPlanLines(toUpdate: BrevoCampaignListItem[], skipped: BrevoCampaignListItem[]): string[] {
  const lines: string[] = [];
  lines.push(`${toUpdate.length} campanha(s) elegível(is) a atualizar (suspend → update → reschedule):`);
  for (const c of toUpdate) {
    lines.push(`  #${c.id} ${c.name} — scheduledAt=${c.scheduledAt ?? "?"} subject="${c.subject ?? "?"}"`);
  }
  if (skipped.length > 0) {
    lines.push(`${skipped.length} campanha(s) casaram o critério mas NÃO estão queued/scheduled (puladas, nunca recebem PUT):`);
    for (const c of skipped) {
      lines.push(`  #${c.id} ${c.name} — status=${c.status}`);
    }
  }
  return lines;
}

/**
 * #12053: `&amp;` (e as formas numéricas `&#38;`/`&#x26;`) que NÃO iniciam
 * outra entidade. `&amp;utm_medium=` casa; `&amp;lt;` não — aquilo é o texto
 * literal "&lt;", e virar "<" seria mudança real de conteúdo.
 */
const ESCAPED_AMPERSAND_RE = /&(?:amp|#0*38|#x0*26);(?!(?:[a-z][a-z0-9]*|#[0-9]+|#x[0-9a-f]+);)/gi;

/**
 * Normalização usada SÓ na comparação do GET-verify (#12053) — o HTML que
 * vai no PUT nunca passa por aqui. A Brevo grava o `htmlContent` com `&amp;`
 * dentro de `href` desfeito em `&` (achado ao vivo na campanha #395, ciclo
 * 2610-11); o render (`cloudflare-preview.html`) sempre escreve `&amp;` nos
 * links com UTM. As duas formas são o mesmo HTML para o navegador.
 *
 * Deliberadamente mínima: só a equivalência do `&`. Espaço, quebra de linha,
 * aspas e qualquer outra entidade continuam contando como diferença — um
 * afrouxamento maior aceitaria HTML realmente diferente (link trocado,
 * parágrafo faltando) como "verificado". Pure.
 */
export function normalizeHtmlForVerify(html: string): string {
  return html.replace(ESCAPED_AMPERSAND_RE, "&");
}

export type HtmlVerifyResult =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * GET-verify do `htmlContent` (#12053): compara esperado × devolvido pela
 * Brevo após `normalizeHtmlForVerify` nos DOIS lados. No caso de falha, a
 * razão nomeia o 1º ponto divergente (offset + trecho dos dois lados), para o
 * operador decidir se o HTML gravado está certo antes de reagendar. Pure.
 */
export function verifyReappliedHtml(expected: string, actual: string | undefined): HtmlVerifyResult {
  if (typeof actual !== "string") {
    return { ok: false, reason: "GET-verify pós-PUT htmlContent: a Brevo não devolveu htmlContent." };
  }
  const divergence = describeHtmlDivergence(expected, actual);
  if (divergence === null) return { ok: true };
  return {
    ok: false,
    reason: `GET-verify pós-PUT htmlContent: corpo não bate com o esperado (mesmo normalizando &amp; ↔ &). ${divergence}`,
  };
}

/**
 * Compara dois HTMLs com a mesma normalização do GET-verify (#12053) e
 * descreve a 1ª divergência (offset + trecho dos dois lados), ou `null` se
 * forem equivalentes. Compartilhado pelo GET-verify pós-PUT e pela checagem
 * de divergência da fila (`--check-drift`, #15077). Pure.
 */
export function describeHtmlDivergence(expected: string, actual: string): string | null {
  const a = normalizeHtmlForVerify(expected);
  const b = normalizeHtmlForVerify(actual);
  if (a === b) return null;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const snippet = (s: string): string => JSON.stringify(s.slice(Math.max(0, i - 40), i + 80));
  return (
    `1ª divergência no offset ${i} (normalizado; esperado ${a.length} chars, Brevo ${b.length}): ` +
    `esperado ${snippet(a)} | Brevo ${snippet(b)}`
  );
}

/**
 * PUT só de `htmlContent` — nunca subject/scheduledAt/recipients. Único
 * callsite de escrita de conteúdo deste script. Chamado com a campanha já
 * SUSPENSA (a Brevo recusa este PUT numa campanha `queued` — #4082 item 3).
 */
export async function reapplyHtml(apiKey: string, campaignId: number, html: string): Promise<unknown> {
  return brevoPut(apiKey, `/emailCampaigns/${campaignId}`, { htmlContent: html });
}

/** PUT /emailCampaigns/{id}/status — usado pra suspender (pré-requisito da
 *  Brevo pra editar htmlContent de uma campanha `queued`).
 *
 * ⚠️  **#5939 — risco de envio imediato sem scheduledAt.** A Brevo trata a
 * ausência de `scheduledAt` no PUT de status como "enviar imediatamente":
 * chamar este PUT com `{status: "queued"}` (ou `"scheduled"`) sem ter fixado
 * `scheduledAt` previamente via `PUT /emailCampaigns/{id}` dispara o envio
 * ~8h antes do horário planejado, sem caminho de rollback (achado real em
 * 22/08/2026 — ~9010 contatos receberam 8h antes).
 *
 * Para REAGENDAR uma campanha suspensa, use [[restoreScheduledCampaign]]
 * em vez desta função — ela exige `scheduledAtIso` no tipo e faz o PUT
 * `scheduledAt` antes do PUT de status, tornando o erro irrepresentável no
 * compilador. Este wrapper só deve ser chamado com `"suspended"`. */
export async function setCampaignStatus(apiKey: string, campaignId: number, status: string): Promise<unknown> {
  return brevoPut(apiKey, `/emailCampaigns/${campaignId}/status`, { status });
}

/**
 * Reagendar uma campanha SUSPENSA para `queued` com horário explícito
 * (#5939). Exige `scheduledAtIso` no tipo — chamar sem ele é erro de
 * compilação, não runtime.
 *
 * Sequência (2 PUTs):
 *   1. `PUT /emailCampaigns/{id}` com `{scheduledAt}` — fixa o horário.
 *   2. `PUT /emailCampaigns/{id}/status` com `{status: "queued"}` — requeues.
 *
 * A ordem garante que `scheduledAt` esteja gravado antes do status mudar
 * para `queued`, fechando a janela onde a Brevo poderia interpretar a
 * ausência de `scheduledAt` como "enviar agora".
 *
 * **Nunca** usar `setCampaignStatus(id, "queued")` diretamente — use esta
 * função. O automated flow (`applyReapply`) já faz isso corretamente (ver
 * linha ~500: brevoPut com `scheduledAt` antes de qualquer requeue); esta
 * função formaliza o caminho ad-hoc manual que causou o incidente #5939. */
export async function restoreScheduledCampaign(
  apiKey: string,
  campaignId: number,
  scheduledAtIso: string,
): Promise<unknown> {
  await brevoPut(apiKey, `/emailCampaigns/${campaignId}`, { scheduledAt: scheduledAtIso });
  return brevoPut(apiKey, `/emailCampaigns/${campaignId}/status`, { status: "queued" });
}

/** Soma `totalSubscribers` das listas informadas — usado pra comparar
 *  audiência ANTES do suspend vs. DEPOIS do reschedule (#4082 item 4: a
 *  Brevo re-tira o snapshot de destinatários ao reagendar). */
export async function sumListSubscribers(apiKey: string, listIds: number[]): Promise<number> {
  let total = 0;
  for (const id of listIds) {
    const list = await brevoGetList(apiKey, id);
    total += list.totalSubscribers ?? 0;
  }
  return total;
}

/**
 * Detecta audiência anômala (finding 3 do review #4142): `totalSubscribers`
 * zero, ou `recipients.lists` ausente/vazio, NÃO é sucesso — é estado
 * anômalo. Antes desta função, uma campanha com `recipients.lists` ausente
 * somava 0 antes e 0 depois, e `detectPostRescheduleDivergence` (que só
 * compara antes==depois) deixava passar silenciosamente. Chamado nos dois
 * momentos (`"antes"` do suspend, `"depois"` do reschedule) — a Brevo re-tira
 * o snapshot de destinatários ao reagendar, então uma lista que ficou vazia
 * só se manifesta no momento "depois". Pure — retorna a mensagem de erro ou
 * `undefined` se a audiência for normal.
 */
export function detectZeroAudienceAnomaly(
  moment: "antes" | "depois",
  listIds: number[],
  totalSubscribers: number,
): string | undefined {
  if (!Array.isArray(listIds) || listIds.length === 0) {
    return (
      `recipients.lists ausente/vazio ${moment} do reapply — 0 lista(s) associada(s) à campanha ` +
      `(estado anômalo, não sucesso).`
    );
  }
  if (totalSubscribers === 0) {
    return (
      `totalSubscribers = 0 ${moment} do reapply (listas: [${listIds.join(",")}]) — audiência vazia é ` +
      `estado anômalo, não sucesso.`
    );
  }
  return undefined;
}

export interface FinalStateExpectation {
  scheduledAt?: string | null;
  subject?: string;
  listIds: number[];
  totalSubscribers: number;
}

export interface FinalStateActual {
  status: string;
  scheduledAt?: string | null;
  subject?: string;
  listIds: number[];
  totalSubscribers: number;
}

/**
 * Compara o estado esperado (capturado ANTES do suspend) contra o estado real
 * pós-reschedule. Pure — nenhuma chamada de rede, testável sem mock de fetch.
 * Detecta as divergências que #4082 pede: status, scheduledAt (precisa ser
 * BYTE-IDÊNTICO ao original — a Brevo não deve mudar o formato sozinha),
 * subject, e lista/totalSubscribers (a Brevo re-tira o snapshot de
 * destinatários ao reagendar — ver doc do módulo).
 */
export function detectPostRescheduleDivergence(
  expected: FinalStateExpectation,
  actual: FinalStateActual,
): string[] {
  const problems: string[] = [];
  if (!isSchedulableStatus(actual.status)) {
    problems.push(`status final é "${actual.status}" (esperava queued/scheduled)`);
  }
  if (actual.scheduledAt !== expected.scheduledAt) {
    problems.push(`scheduledAt final "${actual.scheduledAt}" difere do original "${expected.scheduledAt}"`);
  }
  if (actual.subject !== expected.subject) {
    problems.push(`subject mudou: "${expected.subject}" -> "${actual.subject}"`);
  }
  const expectedSorted = [...expected.listIds].sort((a, b) => a - b);
  const actualSorted = [...actual.listIds].sort((a, b) => a - b);
  if (JSON.stringify(actualSorted) !== JSON.stringify(expectedSorted)) {
    problems.push(`listas mudaram: [${expectedSorted.join(",")}] -> [${actualSorted.join(",")}]`);
  }
  if (actual.totalSubscribers !== expected.totalSubscribers) {
    problems.push(
      `totalSubscribers mudou: ${expected.totalSubscribers} -> ${actual.totalSubscribers} ` +
      `(a Brevo re-tira o snapshot de destinatários ao reagendar — a lista pode ter mudado ` +
      `desde o agendamento original)`,
    );
  }
  // Finding 3 (#4142): 0==0 passaria pelos checks acima sem soar alarme —
  // audiência zerada é anômala mesmo quando "antes" e "depois" concordam.
  const anomaly = detectZeroAudienceAnomaly("depois", actual.listIds, actual.totalSubscribers);
  if (anomaly) problems.push(anomaly);
  return problems;
}

const RED_BG_WHITE_FG = "\x1b[41m\x1b[97m";
const RESET = "\x1b[0m";

function shouldUseColor(): boolean {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return true;
  return Boolean(process.stdout.isTTY);
}

/**
 * Emite um banner "impossível de ignorar" (#4082 item 5) — reusa
 * `renderHaltBanner` (#737), o mesmo mecanismo do halt banner do
 * orchestrator, chamado aqui diretamente porque este script roda fora do
 * fluxo do orchestrator (ferramenta de emergência standalone, ver ATENÇÃO no
 * topo do arquivo). Único ponto do script que produz esse banner — chamado
 * sempre que uma campanha fica em estado divergente/preso após o suspend.
 */
export function emitLoudBanner(opts: { stage: string; reason: string; action: string }): void {
  const banner = renderHaltBanner(opts);
  const colored = shouldUseColor() ? `${RED_BG_WHITE_FG}${banner}${RESET}` : banner;
  console.error(colored);
  if (process.stdout.isTTY) process.stderr.write("\x07");
}

export interface ApplyResult {
  campaignId: number;
  finalScheduledAt?: string | null;
  totalSubscribersBefore: number;
  totalSubscribersAfter: number;
}

/**
 * Erro distinto (finding 1 do review #4142) pra sinalizar especificamente que
 * uma campanha ficou PRESA em "suspended" (falha na Fase A crítica, entre o
 * suspend bem-sucedido e o reschedule bem-sucedido) — o pior estado possível,
 * já coberto por `emitLoudBanner()` antes de chegar aqui. Distinto de um erro
 * genérico (ex: divergência pós-reschedule na Fase B, onde a campanha JÁ
 * voltou pra fila) pra permitir que o runner do lote (`runApplyBatch`) aborte
 * o processamento das próximas campanhas só neste caso específico.
 */
export class StuckSuspendedCampaignError extends Error {
  constructor(public readonly campaignId: number, message: string) {
    super(message);
    this.name = "StuckSuspendedCampaignError";
  }
}

/** Comando de recuperação impresso no banner de "presa" (#12053). Pure. */
export function rescheduleSuspendedCommand(cycle: string, campaignId: number, scheduledAt: string | null | undefined): string {
  return (
    `npx tsx scripts/clarice-reapply-scheduled-html.ts --cycle ${cycle} --campaign-id ${campaignId} ` +
    `--reschedule-suspended --scheduled-at ${scheduledAt ?? "<ISO original>"} --apply`
  );
}

/**
 * Texto de ação do banner de campanha presa em `suspended` (#12053). Nunca
 * reagenda sozinho — o operador confere o HTML gravado e roda o comando de
 * recuperação, que só reagenda (não toca HTML). Pure.
 */
export function stuckSuspendedAction(opts: {
  cycle: string;
  campaignId: number;
  scheduledAt: string | null | undefined;
  htmlPutAccepted: boolean;
}): string {
  const { cycle, campaignId, scheduledAt, htmlPutAccepted } = opts;
  const check = htmlPutAccepted
    ? `o PUT do HTML novo FOI aceito — confira o htmlContent da campanha #${campaignId} na Brevo (a divergência ` +
      `está no motivo acima) antes de reagendar`
    : `o HTML novo NÃO foi gravado (a campanha #${campaignId} segue com o HTML anterior) — decida se reagenda ` +
      `assim ou corrige o HTML antes`;
  return (
    `AÇÃO IMEDIATA: ${check}. Para reagendar no horário original (${scheduledAt}), sem tocar o HTML: ` +
    `${rescheduleSuspendedCommand(cycle, campaignId, scheduledAt)} ` +
    `(sem --apply, só mostra o estado). Alternativa manual: PUT /emailCampaigns/${campaignId} ` +
    `{"scheduledAt":"${scheduledAt}"} ou a UI "Schedule". Sem essa ação o envio NÃO VAI SAIR — ` +
    `a campanha fica presa em "suspended" indefinidamente.`
  );
}

/**
 * Margem mínima entre agora e o `scheduledAt` de um reagendamento manual
 * (#12053). Horário passado ou colado ao presente é como a Brevo pode
 * interpretar "enviar agora" (mesma classe de risco do #5939) — recusa.
 */
export const RESCHEDULE_MIN_LEAD_MS = 5 * 60 * 1000;

/**
 * Valida o `--scheduled-at` de um reagendamento manual (#12053): ISO
 * parseável e pelo menos `RESCHEDULE_MIN_LEAD_MS` no futuro. Retorna a
 * mensagem de erro ou `undefined`. Pure.
 */
export function validateRescheduleAt(scheduledAtIso: string, now: Date): string | undefined {
  const t = Date.parse(scheduledAtIso);
  if (!Number.isFinite(t)) return `--scheduled-at inválido: "${scheduledAtIso}" (esperado ISO 8601, ex: 2026-11-07T09:00:00.000Z).`;
  if (t - now.getTime() < RESCHEDULE_MIN_LEAD_MS) {
    return (
      `--scheduled-at ${scheduledAtIso} está no passado ou a menos de ${RESCHEDULE_MIN_LEAD_MS / 60000} min — ` +
      `reagendar assim pode disparar o envio na hora (#5939). Escolha um horário futuro.`
    );
  }
  return undefined;
}

export interface RescheduleSuspendedResult {
  campaignId: number;
  status: string;
  scheduledAt?: string | null;
  totalSubscribers: number;
}

/**
 * Recuperação de campanha presa em `suspended` (#12053): só reagenda — nunca
 * toca htmlContent/subject/listas. Mesmo PUT de reagendamento do fluxo de
 * `applyReapply` (`PUT /emailCampaigns/{id}` com `{scheduledAt}`, nunca
 * `PUT /status` sem horário, #5939).
 *
 * Recusa (sem escrever nada) se a campanha não estiver `suspended` — uma
 * campanha `queued`/`sent`/`draft` não é o caso de recuperação —, se o
 * horário não passar em `validateRescheduleAt`, ou se o nome da campanha não
 * bater com o ciclo informado (#12056). Ao contrário do reapply com
 * `--campaign-id`, onde o mismatch de ciclo só avisa, aqui ele RECUSA: um id
 * errado apontaria para uma campanha que o editor suspendeu de propósito, e
 * reagendá-la dispara um envio real para a lista inteira. A recusa vale
 * também no dry-run, para o operador ver antes do `--apply`. Depois do PUT,
 * GET-verify: status pré-envio e `scheduledAt` no mesmo instante pedido;
 * senão lança. Com `apply: false` só lê e descreve (nenhum PUT).
 */
export async function rescheduleSuspendedCampaign(
  apiKey: string,
  cycle: string,
  campaignId: number,
  scheduledAtIso: string,
  opts: { apply: boolean; now?: Date },
): Promise<RescheduleSuspendedResult | null> {
  const invalid = validateRescheduleAt(scheduledAtIso, opts.now ?? new Date());
  if (invalid) throw new Error(invalid);

  const before = await fetchCampaignById(apiKey, campaignId);
  // #12056: mesmo critério de ciclo do caminho `--campaign-id` (helper único),
  // mas aqui como recusa, antes de qualquer outra leitura ou escrita.
  if (campaignCycleMismatchWarning(before, cycle) !== undefined) {
    throw new Error(
      `Campanha #${campaignId} se chama "${before.name}", que não é do ciclo ${cycle} ` +
      `(esperado nome começando com ${cycleNamePrefixes(cycle).map((p) => `"${p}"`).join(" ou ")}) — ` +
      `--reschedule-suspended recusa reagendar campanha de outro ciclo. Confira o --campaign-id e o --cycle. ` +
      `Nada foi tocado.`,
    );
  }
  if (before.status !== "suspended") {
    throw new Error(
      `Campanha #${campaignId} está "${before.status}", não "suspended" — --reschedule-suspended só recupera ` +
      `campanha suspensa. Nada foi tocado.`,
    );
  }
  const listIds = [...(before.recipients?.lists ?? [])];
  const totalSubscribers = await sumListSubscribers(apiKey, listIds);
  const anomaly = detectZeroAudienceAnomaly("antes", listIds, totalSubscribers);
  if (anomaly) throw new Error(`Campanha #${campaignId}: ${anomaly} Nada foi tocado.`);

  console.error(
    `  #${campaignId} ${before.name} — status=suspended, listas [${listIds.join(",")}], ` +
    `${totalSubscribers} destinatários; reagendar para ${scheduledAtIso}.`,
  );
  if (!opts.apply) {
    console.error(`dry-run — use --apply para reagendar (só scheduledAt; o HTML não é tocado).`);
    return null;
  }

  await brevoPut(apiKey, `/emailCampaigns/${campaignId}`, { scheduledAt: scheduledAtIso });
  const after = await fetchCampaignById(apiKey, campaignId);
  const sameInstant = typeof after.scheduledAt === "string" && Date.parse(after.scheduledAt) === Date.parse(scheduledAtIso);
  if (!isSchedulableStatus(after.status) || !sameInstant) {
    throw new Error(
      `GET-verify pós-reagendamento da campanha #${campaignId}: status="${after.status}", ` +
      `scheduledAt="${after.scheduledAt}" (esperava queued/scheduled em ${scheduledAtIso}). Confira na Brevo AGORA.`,
    );
  }
  console.error(`✓ #${campaignId} reagendada: status=${after.status}, scheduledAt=${after.scheduledAt}.`);
  return { campaignId, status: after.status, scheduledAt: after.scheduledAt, totalSubscribers };
}

/**
 * Aplica o reapply numa única campanha: suspend → PUT htmlContent (GET-verify)
 * → PUT scheduledAt (mesmo valor exato de antes) → GET final comparando
 * status/scheduledAt/subject/listas/totalSubscribers contra o estado
 * capturado ANTES do suspend.
 *
 * #4082 item 5 (modo de falha mais sério): qualquer erro entre o suspend
 * bem-sucedido e o reschedule bem-sucedido deixa a campanha PRESA em
 * "suspended" — o pior estado possível (sai da fila em silêncio, o envio
 * nunca dispara). Esse caminho SEMPRE emite `emitLoudBanner()` nomeando a
 * campanha e a ação de recuperação antes de relançar o erro. Divergências
 * detectadas DEPOIS do reschedule bem-sucedido (campanha já de volta na
 * fila, mas conteúdo/audiência/horário divergentes) também emitem banner,
 * com texto diferente (não é mais "presa suspensa").
 *
 * Retorna `null` se a campanha não estava mais queued/scheduled na
 * revalidação ao vivo (corrida — pulada, nada foi tocado).
 */
export async function applyReapply(
  apiKey: string,
  cycle: string,
  candidate: BrevoCampaignListItem,
  html: string,
): Promise<ApplyResult | null> {
  // #573: revalida AO VIVO imediatamente antes de tocar em qualquer coisa —
  // a lista de candidatos veio de uma chamada anterior e pode ter ficado
  // stale (corrida queued -> sent entre a descoberta e agora).
  const fresh = await fetchCampaignById(apiKey, candidate.id);
  if (!isSchedulableStatus(fresh.status)) {
    console.error(`⚠ #${candidate.id} não está mais queued/scheduled (agora "${fresh.status}") — pulando, nada foi tocado.`);
    return null;
  }
  if (!fresh.scheduledAt) {
    throw new Error(`Campanha #${candidate.id} sem scheduledAt — abortando antes de suspender (nada foi tocado).`);
  }

  const originalListIds = [...(fresh.recipients?.lists ?? [])];
  const expected: FinalStateExpectation = {
    scheduledAt: fresh.scheduledAt,
    subject: fresh.subject,
    listIds: originalListIds,
    totalSubscribers: await sumListSubscribers(apiKey, originalListIds),
  };

  // Finding 3 (#4142): audiência já anômala ANTES de qualquer PUT — falha alto
  // e não toca nada (nem suspende), em vez de deixar o suspend/reschedule
  // rodar sobre uma campanha com 0 destinatários.
  const beforeAnomaly = detectZeroAudienceAnomaly("antes", originalListIds, expected.totalSubscribers);
  if (beforeAnomaly) {
    throw new Error(`Campanha #${candidate.id}: ${beforeAnomaly} Abortando antes de suspender (nada foi tocado).`);
  }

  // Fase A (crítica): suspend -> update html -> reschedule. Qualquer falha
  // daqui pra baixo deixa a campanha PRESA em "suspended" — banner obrigatório.
  await setCampaignStatus(apiKey, candidate.id, "suspended");
  console.error(`✓ #${candidate.id} suspensa (era "${fresh.status}") — reaplicando html...`);

  // #12053: o banner de "presa" muda conforme o PUT do HTML já tenha sido
  // aceito (conferir o HTML gravado antes de reagendar) ou não (o HTML antigo
  // continua lá).
  let htmlPutAccepted = false;
  try {
    await reapplyHtml(apiKey, candidate.id, html);
    htmlPutAccepted = true;

    const afterHtml = await fetchCampaignById(apiKey, candidate.id);
    // #12053: a Brevo normaliza `&amp;` → `&` no save — comparar exato
    // reprovava toda reaplicação real e deixava a campanha suspensa.
    const verify = verifyReappliedHtml(html, afterHtml.htmlContent);
    if (!verify.ok) throw new Error(verify.reason);

    await brevoPut(apiKey, `/emailCampaigns/${candidate.id}`, { scheduledAt: expected.scheduledAt });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    emitLoudBanner({
      stage: `clarice-reapply-scheduled-html --cycle ${cycle}`,
      reason: `campanha #${candidate.id} (${candidate.name}) ficou SUSPENSA e NÃO foi reagendada: ${message}`,
      action: stuckSuspendedAction({
        cycle,
        campaignId: candidate.id,
        scheduledAt: expected.scheduledAt,
        htmlPutAccepted,
      }),
    });
    // Finding 1 (#4142): erro distinto (não o `e` genérico) pra que
    // `runApplyBatch` consiga distinguir "presa suspensa" (abortar o lote)
    // de qualquer outra falha (ex: divergência pós-reschedule, Fase B).
    throw new StuckSuspendedCampaignError(candidate.id, message);
  }

  // Fase B: verificação pós-reschedule — a campanha JÁ voltou pra fila aqui;
  // divergências agora não são "presa suspensa", mas ainda são graves o
  // bastante pra falhar alto (#4082 item 4: totalSubscribers).
  const final = await fetchCampaignById(apiKey, candidate.id);
  const finalListIds = [...(final.recipients?.lists ?? [])];
  const totalAfter = await sumListSubscribers(apiKey, finalListIds);
  const problems = detectPostRescheduleDivergence(expected, {
    status: final.status,
    scheduledAt: final.scheduledAt,
    subject: final.subject,
    listIds: finalListIds,
    totalSubscribers: totalAfter,
  });

  if (problems.length > 0) {
    emitLoudBanner({
      stage: `clarice-reapply-scheduled-html --cycle ${cycle}`,
      reason: `campanha #${candidate.id} (${candidate.name}) foi reagendada mas o estado final diverge: ${problems.join(" | ")}`,
      action:
        `verifique a campanha #${candidate.id} na Brevo AGORA — o html foi trocado e ela está de volta na ` +
        `fila, mas ${problems.length === 1 ? "a divergência acima" : "as divergências acima"} pode(m) significar ` +
        `público/conteúdo/horário errado antes do disparo.`,
    });
    throw new Error(`Divergência pós-reschedule na campanha #${candidate.id}: ${problems.join(" | ")}`);
  }

  console.error(
    `✓ #${candidate.id} (${candidate.name}) reagendada: html reaplicado, scheduledAt=${final.scheduledAt} ` +
    `inalterado, ${totalAfter} destinatários (inalterado).`,
  );
  return {
    campaignId: candidate.id,
    finalScheduledAt: final.scheduledAt,
    totalSubscribersBefore: expected.totalSubscribers,
    totalSubscribersAfter: totalAfter,
  };
}

export interface BatchRunResult {
  /** Campanhas que passaram por `applyReapply` com sucesso. */
  succeeded: ApplyResult[];
  /** IDs de TODAS as campanhas que falharam (presas OU divergência pós-reschedule). */
  failedIds: number[];
  /** true se o lote foi interrompido por stuck-suspended (finding 1 #4142). */
  aborted: boolean;
  /** Campanhas do lote que NUNCA chegaram a ser tentadas por causa do abort. */
  notProcessed: BrevoCampaignListItem[];
}

/**
 * Roda `applyReapply` sequencialmente sobre `toUpdate`. Finding 1 (#4142):
 * na primeira campanha que fica PRESA em "suspended" (`StuckSuspendedCampaignError`),
 * aborta o lote inteiro em vez de seguir tentando as próximas — a atenção do
 * operador já foi consumida pelo banner de `applyReapply`, e continuar mexendo
 * noutras campanhas agendadas enquanto uma está presa multiplica o risco sem
 * supervisão. Emite um segundo banner nomeando quais campanhas NÃO chegaram a
 * ser processadas. Outras falhas (ex: divergência pós-reschedule na Fase B —
 * a campanha já está de volta na fila, não presa) NÃO abortam o lote, porque
 * não é o estado "sai da fila em silêncio" que motiva o abort.
 *
 * Extraído de `main()` pra ser testável sem depender do HTML em disco
 * (`html` já vem pronto como parâmetro).
 */
export async function runApplyBatch(
  apiKey: string,
  cycle: string,
  toUpdate: BrevoCampaignListItem[],
  /** HTML único, ou por campanha (#10189 — regra do "quero" por envio). */
  html: string | ((c: BrevoCampaignListItem) => string),
): Promise<BatchRunResult> {
  const succeeded: ApplyResult[] = [];
  const failedIds: number[] = [];
  for (let i = 0; i < toUpdate.length; i++) {
    const c = toUpdate[i];
    try {
      const result = await applyReapply(apiKey, cycle, c, typeof html === "function" ? html(c) : html);
      if (result) succeeded.push(result);
    } catch (e) {
      failedIds.push(c.id);
      if (e instanceof StuckSuspendedCampaignError) {
        const notProcessed = toUpdate.slice(i + 1);
        if (notProcessed.length > 0) {
          emitLoudBanner({
            stage: `clarice-reapply-scheduled-html --cycle ${cycle}`,
            reason:
              `lote INTERROMPIDO: campanha #${c.id} ficou SUSPENSA (ver banner acima). ` +
              `${notProcessed.length} campanha(s) do lote NÃO foram processadas — nada foi tocado nelas.`,
            action:
              `resolva a campanha #${c.id} presa em "suspended" primeiro (ver ação no banner acima), ` +
              `depois rode o script de novo pras campanhas que faltam: ` +
              `#${notProcessed.map((x) => x.id).join(", #")}.`,
          });
        }
        return { succeeded, failedIds, aborted: true, notProcessed };
      }
      // Falha não-stuck (ex: divergência pós-reschedule) já emitiu seu
      // próprio banner em applyReapply — segue pras próximas campanhas.
    }
  }
  return { succeeded, failedIds, aborted: false, notProcessed: [] };
}

/** Entrada de `group-campaigns.json` lida por este script (só o que a regra do "quero" usa). */
type GroupCampaignHistoryEntry = EnvioHistoryEntry & { envioIndex?: number };

/**
 * #10189: HTML de UMA campanha com a regra do "quero" (#10179) aplicada —
 * antes, este script reaplicava o mesmo HTML a todas as campanhas do ciclo e
 * devolvia a frase ao 1º envio se ele ainda estivesse agendado.
 *
 * - Nome `Clarice {yymm} grupo:{key}` → índice do envio: SEMPRE
 *   `resolveEnvioIndex` sobre o histórico, tratando a própria campanha como
 *   saída (ela está na fila da Brevo — é por isso que este script a toca).
 *   O `envioIndex` gravado em `group-campaigns.json` só gera aviso quando
 *   diverge (#10195: gravado antes do #10189, pode ter contado rascunho).
 * - `queuedKeys` (#10272): keys das demais campanhas do lote `toUpdate` — todas
 *   na fila da Brevo, logo também saídas, mesmo com registro local `draft`.
 *   Desde o #10347 inclui também as campanhas do ciclo já ENVIADAS na Brevo
 *   (`collectCycleOutKeys`): uma onda que disparou saiu da fila, e com
 *   registro local `draft` não contaria por nenhum dos dois lados.
 *   Em `--campaign-id` o lote é só a própria campanha e não há listagem
 *   (limite conhecido — o histórico local é a única fonte).
 * - Nome sem `grupo:` (fluxo antigo `Clarice News {yymm}`) → HTML intacto,
 *   com aviso: não há key para posicionar o envio no ciclo.
 */
export function queroHtmlForCampaign(
  html: string,
  campaignName: string,
  cycle: string,
  history: readonly GroupCampaignHistoryEntry[],
  queuedKeys: ReadonlySet<string> = new Set(),
): { html: string; line: string } {
  const prefix = `Clarice ${cycleToYymm(cycle)} grupo:`;
  if (!campaignName.startsWith(prefix)) {
    return {
      html,
      line: `⚠️ frase do "quero": regra não aplicada a "${campaignName}" (nome sem "grupo:{key}" — sem posição no ciclo); HTML vai como está no draft`,
    };
  }
  const key = campaignName.slice(prefix.length).trim();
  const stored = history.find((e) => e.key === key)?.envioIndex;
  // #10212: ondas deste ciclo que levaram o draft de OUTRO ciclo de conteúdo
  // (novos em fallback D3) não ocupam posição no envio deste conteúdo.
  const sameContent = buildContentEnvioHistory({ segmentsCycle: cycle, contentCycle: cycle, segmentsHistory: history });
  // #10272: toda campanha do lote `toUpdate` veio da fila da Brevo — é saída,
  // mesmo que o registro local diga `draft` (GET-verify falho pré-#10211).
  const isQueued = (k: string): boolean => k === key || queuedKeys.has(k);
  const asSent: EnvioHistoryEntry[] = sameContent.map((e) => (isQueued(e.key) ? { ...e, status: "scheduled" } : e));
  // Ordem estável (ordem do lote, própria por último) — não depende de qual
  // campanha está sendo processada. Chave já presente no histórico (inclusive
  // as excluídas por contentCycle diferente, #10212) nunca é re-adicionada.
  for (const k of new Set([...queuedKeys, key])) {
    if (!asSent.some((e) => e.key === k) && !history.some((e) => e.key === k)) asSent.push({ key: k, status: "scheduled" });
  }
  // #10195: o histórico decide, nunca o valor gravado — um `envioIndex`
  // gravado antes do #10189 pode ter contado um `novos-*` em rascunho que
  // nunca saiu. O gravado só serve para avisar quando diverge.
  const envioIndex = resolveEnvioIndex(asSent, key);
  const quero = applyQueroPhrase(html, envioIndex);
  const divergence =
    stored !== undefined && stored !== envioIndex
      ? ` ⚠️ envioIndex gravado (${stored}) diverge do recalculado pelo histórico (${envioIndex}) — vale o recalculado`
      : "";
  return { html: quero.html, line: `${key}: ${describeQueroApplication(quero)}${divergence}` };
}

/**
 * #10300: keys do lote em ordem de criação (id crescente). A API lista sem
 * `sort` (decrescente por criação); sem isso, a key ausente do histórico
 * recebe índice invertido e a d2 perde a frase do "quero".
 */
export function collectQueuedKeys(
  toUpdate: readonly { id: number; name?: unknown }[],
  keyPrefix: string,
): Set<string> {
  const keys = new Set<string>();
  for (const c of [...toUpdate].sort((a, b) => a.id - b.id)) {
    if (typeof c.name === "string" && c.name.startsWith(keyPrefix)) keys.add(c.name.slice(keyPrefix.length).trim());
  }
  return keys;
}

/**
 * #10347: keys que contam como SAÍDA vindas da Brevo — o lote `toUpdate` (na
 * fila, #10272) mais as campanhas do ciclo já enviadas (`sent`/`inProcess`)
 * da mesma listagem paginada `all`. Ordem de criação na união (#10300): a d1
 * enviada ontem vem antes da d2 agendada, mesmo que só a d2 esteja na fila.
 */
export function collectCycleOutKeys(
  toUpdate: readonly BrevoCampaignListItem[],
  all: readonly BrevoCampaignListItem[],
  cycle: string,
): Set<string> {
  const sent = filterCycleCampaigns([...all], cycle).filter((c) => typeof c.status === "string" && isTerminalSendStatus(c.status));
  const byId = new Map<number, BrevoCampaignListItem>();
  for (const c of [...toUpdate, ...sent]) byId.set(c.id, c);
  return collectQueuedKeys([...byId.values()], `Clarice ${cycleToYymm(cycle)} grupo:`);
}

/** Lê `segments/group-campaigns.json` do ciclo; ausente → histórico vazio. */
function readGroupCampaignsHistory(cycle: string): GroupCampaignHistoryEntry[] {
  const path = resolve(clariceSegmentsDir(cycle), "group-campaigns.json");
  if (!existsSync(path)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? (parsed as GroupCampaignHistoryEntry[]) : [];
  } catch (e) {
    throw new Error(`group-campaigns.json corrompido (JSON inválido): ${path}\n${String(e)}`);
  }
}

/**
 * HTML esperado de cada campanha da fila: o render atual do ciclo com a regra
 * do "quero" do envio dela (#10189) e a troca de box persistida por campanha
 * (#12249), ou a troca nova pedida em `--swap-box`. Extraído de `main()` para
 * que o reapply e a checagem de divergência (`--check-drift`, #15077) comparem
 * contra o MESMO HTML — se divergissem, a checagem acusaria (ou calaria) uma
 * diferença que o reapply não corrigiria.
 */
export function buildExpectedHtmlByCampaign(opts: {
  html: string;
  cycle: string;
  toUpdate: readonly BrevoCampaignListItem[];
  allListed: readonly BrevoCampaignListItem[];
  history: readonly GroupCampaignHistoryEntry[];
  segmentsDir: string;
  newSwap?: ReturnType<typeof prepareBoxSwap>;
}): { htmlByCampaign: Map<number, string>; lines: string[] } {
  const { cycle, toUpdate, allListed, history, segmentsDir, newSwap } = opts;
  // #8059: reescrita idempotente da tag Amazon antes do guard, para o HTML
  // esperado não depender de o chamador já ter reescrito.
  const html = rewriteAmazonAffiliateTagsInText(opts.html, "clarice");
  const htmlByCampaign = new Map<number, string>();
  const lines: string[] = [];
  // #10272 fila + #10347 já enviadas na Brevo.
  const queuedKeys = collectCycleOutKeys([...toUpdate], allListed, cycle);
  const keyPrefix = `Clarice ${cycleToYymm(cycle)} grupo:`;
  for (const c of toUpdate) {
    const name = typeof c.name === "string" ? c.name : "";
    // Mesmo sufixo de UTM do teste de horário que o `--create` grava (#5154).
    // Sem ele, a checagem acusaria toda célula -H{HH} e o reapply apagaria o UTM.
    const base = name.startsWith(keyPrefix) ? applyHourCellUtm(html, name.slice(keyPrefix.length).trim()) : html;
    const r = queroHtmlForCampaign(base, name, cycle, history, queuedKeys);
    const campaignHtml = newSwap ? applyBoxSwap(r.html, newSwap) : applyStoredBoxSwap(r.html, segmentsDir, c.id);
    assertNoAmazonAffiliateTagIssues(campaignHtml, "clarice");
    htmlByCampaign.set(c.id, campaignHtml);
    if (newSwap) lines.push(`#${c.id} troca box ${newSwap.position} (${newSwap.title}) por ${newSwap.snippet}; snapshot persistido apenas com --apply`);
    lines.push(`#${c.id} ${r.line}`);
  }
  return { htmlByCampaign, lines };
}

/** Campanha da fila cujo `htmlContent` na Brevo não bate com o HTML atual do ciclo (#15077). */
export interface QueuedHtmlDriftItem {
  id: number;
  name: string;
  scheduledAt: string | null;
  reason: string;
}

/** Saída JSON de `--check-drift` (#15077), lida por `clarice-envio-run.ts`. */
export interface QueuedHtmlDriftReport {
  cycle: string;
  /** IDs das campanhas do ciclo na fila cujo HTML foi comparado. */
  checkedIds: number[];
  drifted: QueuedHtmlDriftItem[];
  /** Não comparadas: saíram da fila entre a listagem e o GET (corrida, #573) ou levam conteúdo de outro ciclo. */
  skipped: Array<{ id: number; name: string; status: string }>;
}

/**
 * #15077 — checagem SÓ DE LEITURA: o `htmlContent` das campanhas `queued` do
 * ciclo ainda bate com o HTML atual do ciclo (o que o reapply gravaria)?
 *
 * A Brevo congela o HTML na criação da campanha. Trocar o box do draft e
 * re-renderizar o `cloudflare-preview.html` depois do agendamento deixava as
 * campanhas já na fila com o HTML antigo, sem nenhum sinal (2611-12: #454
 * saiu com a caixa antiga; #455/#456 foram corrigidas à mão). Esta função
 * nunca escreve: lista (paginado, a mesma listagem do reapply) + 1 GET por
 * campanha do ciclo na fila. Quem decide reaplicar é o editor (ver ATENÇÃO
 * no topo — o reapply suspende/reagenda e re-tira o snapshot de destinatários).
 *
 * Fetchers injetáveis para teste; nenhum PUT existe neste caminho.
 */
export async function checkQueuedHtmlDrift(opts: {
  cycle: string;
  html: string;
  history: readonly GroupCampaignHistoryEntry[];
  segmentsDir: string;
  listAll: () => Promise<BrevoCampaignListItem[]>;
  getById: (id: number) => Promise<BrevoCampaignDetail>;
}): Promise<QueuedHtmlDriftReport> {
  const { cycle, html, history, segmentsDir } = opts;
  const allListed = await opts.listAll();
  const matched = filterCycleCampaigns(allListed.filter((c) => isSchedulableStatus(c.status)), cycle);
  const { toUpdate } = partitionByQueuedStatus(matched);
  const { htmlByCampaign } = buildExpectedHtmlByCampaign({ html, cycle, toUpdate, allListed, history, segmentsDir });
  const report: QueuedHtmlDriftReport = { cycle, checkedIds: [], drifted: [], skipped: [] };
  for (const c of [...toUpdate].sort((a, b) => a.id - b.id)) {
    // Onda que levou o draft de OUTRO ciclo (`--content-cycle`, #10212): o
    // render deste ciclo não é o esperado dela.
    const other = history.find((e) => c.name === `Clarice ${cycleToYymm(cycle)} grupo:${e.key}`)?.contentCycle;
    if (other !== undefined && other !== cycle) {
      report.skipped.push({ id: c.id, name: c.name, status: `conteúdo do ciclo ${other}` });
      continue;
    }
    const detail = await opts.getById(c.id);
    if (!isSchedulableStatus(detail.status)) {
      report.skipped.push({ id: c.id, name: c.name, status: String(detail.status) });
      continue;
    }
    report.checkedIds.push(c.id);
    const expected = htmlByCampaign.get(c.id) ?? html;
    const reason =
      typeof detail.htmlContent === "string"
        ? describeHtmlDivergence(expected, detail.htmlContent)
        : "a Brevo não devolveu htmlContent para a campanha.";
    if (reason !== null) {
      report.drifted.push({ id: c.id, name: c.name, scheduledAt: detail.scheduledAt ?? c.scheduledAt ?? null, reason });
    }
  }
  return report;
}

/** Parseia --apply (default false = dry-run). */
export function parseApplyArg(argv: string[]): boolean {
  return argv.includes("--apply");
}

/**
 * Parseia --campaign-id N (#4082 item 2) — quando presente, pula a
 * descoberta/matching por nome inteiramente. Lança se o valor não for um
 * inteiro positivo (nunca segue silenciosamente com um ID inválido).
 */
export function parseCampaignIdArg(argv: string[]): number | undefined {
  const raw = getArg(argv, "campaign-id");
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`--campaign-id inválido: "${raw}" (esperado inteiro positivo).`);
  }
  return n;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const cycle = parseCycleArg(argv);
  if (!cycle) {
    console.error("--cycle {conteúdo}-{envio} é obrigatório (ex: --cycle 2605-06).");
    process.exit(1);
  }
  const apply = parseApplyArg(argv);

  let campaignIdArg: number | undefined;
  try {
    campaignIdArg = parseCampaignIdArg(argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }

  // #12053: modo de recuperação — só reagenda campanha presa em "suspended".
  const rescheduleOnly = argv.includes("--reschedule-suspended");
  const rescheduleAt = getArg(argv, "scheduled-at");
  if (rescheduleOnly && (campaignIdArg === undefined || !rescheduleAt)) {
    console.error("--reschedule-suspended exige --campaign-id N e --scheduled-at ISO (o horário original, impresso no banner).");
    process.exit(1);
  }

  const swapSelector = getArg(argv, "swap-box");
  const snippetPath = getArg(argv, "with");
  if (swapSelector || snippetPath || argv.includes("--swap-box") || argv.includes("--with")) {
    if (!swapSelector || !snippetPath || campaignIdArg === undefined || rescheduleOnly) {
      throw new Error("--swap-box <posição|título> exige --with <snippet.md> e --campaign-id N; incompatível com --reschedule-suspended.");
    }
  }
  // #15077: checagem só de leitura; nenhuma flag de escrita combina com ela.
  const checkDrift = argv.includes("--check-drift");
  if (checkDrift && (apply || campaignIdArg !== undefined || rescheduleOnly || swapSelector || snippetPath)) {
    console.error("--check-drift é só leitura: incompatível com --apply, --campaign-id, --reschedule-suspended e --swap-box.");
    process.exit(1);
  }
  const apiKey = process.env.BREVO_CLARICE_API_KEY;
  if (!apiKey) {
    console.error("BREVO_CLARICE_API_KEY não definida.");
    process.exit(1);
  }

  if (rescheduleOnly) {
    console.error(
      `\n📋 clarice-reapply-scheduled-html --cycle ${cycle} --campaign-id ${campaignIdArg} --reschedule-suspended ` +
      `(só reagenda; HTML não é tocado — #12053)`,
    );
    await rescheduleSuspendedCampaign(apiKey, cycle, campaignIdArg!, rescheduleAt, { apply });
    return;
  }

  assertNoAbTestForSingleHtmlPath(resolveMonthlyDir(cycle), "clarice-reapply-scheduled-html.ts"); // #9308
  const htmlPath = resolve(resolveMonthlyDir(cycle), "_internal", "cloudflare-preview.html");
  if (!existsSync(htmlPath)) throw new Error(`HTML render não existe: ${htmlPath}`);
  // #8059: mesma reescrita de `clarice-schedule-group.ts` — o HTML sempre
  // carrega links Amazon com a tag `diaria-20` (audiência de casa do render
  // mensal); este script reaplica conteúdo em campanhas CLARICE, então
  // reescreve pra `claricenews-20` antes do PUT. Guard logo em seguida
  // (achado do review do PR #8076): aborta se sobrar link Amazon com tag
  // errada/ausente após a reescrita.
  const html = rewriteAmazonAffiliateTagsInText(readFileSync(htmlPath, "utf8"), "clarice");
  assertNoAmazonAffiliateTagIssues(html, "clarice");
  const history = readGroupCampaignsHistory(cycle);

  if (checkDrift) {
    // #15077: só leitura — JSON no stdout (lido por clarice-envio-run.ts),
    // exit 0 sem divergência, 2 com divergência, 1 em erro.
    const driftReport = await checkQueuedHtmlDrift({
      cycle,
      html,
      history,
      segmentsDir: clariceSegmentsDir(cycle),
      listAll: () => fetchAllCampaigns(apiKey),
      getById: (id) => fetchCampaignById(apiKey, id),
    });
    console.log(JSON.stringify(driftReport));
    process.exitCode = driftReport.drifted.length > 0 ? 2 : 0;
    return;
  }

  let toUpdate: BrevoCampaignListItem[];
  let skipped: BrevoCampaignListItem[];
  // #10347: listagem inteira (todos os status) — só no modo por nome.
  let allListed: BrevoCampaignListItem[] = [];

  if (campaignIdArg !== undefined) {
    console.error(
      `\n📋 clarice-reapply-scheduled-html --cycle ${cycle} --campaign-id ${campaignIdArg} ` +
      `(descoberta por nome pulada — #4082)`,
    );
    const single = await fetchCampaignById(apiKey, campaignIdArg);
    const mismatchWarning = campaignCycleMismatchWarning(single, cycle);
    if (mismatchWarning && swapSelector) throw new Error(mismatchWarning);
    if (mismatchWarning) console.error(mismatchWarning);
    if (isSchedulableStatus(single.status)) {
      toUpdate = [single];
      skipped = [];
    } else {
      toUpdate = [];
      skipped = [single];
    }
  } else {
    console.error(
      `\n📋 clarice-reapply-scheduled-html --cycle ${cycle} ` +
      `(prefixos: ${cycleNamePrefixes(cycle).map((p) => `"${p}"`).join(", ")})`,
    );
    allListed = await fetchAllCampaigns(apiKey);
    const matched = filterCycleCampaigns(allListed.filter((c) => isSchedulableStatus(c.status)), cycle);
    ({ toUpdate, skipped } = partitionByQueuedStatus(matched));
  }

  for (const line of buildPlanLines(toUpdate, skipped)) console.error(`  ${line}`);

  // #10189: cada campanha recebe o HTML com a regra do "quero" do envio dela.
  const newSwap = swapSelector ? prepareBoxSwap(html, swapSelector, snippetPath) : undefined;
  const { htmlByCampaign, lines: htmlLines } = buildExpectedHtmlByCampaign({
    html,
    cycle,
    toUpdate,
    allListed,
    history,
    segmentsDir: clariceSegmentsDir(cycle),
    newSwap,
  });
  for (const line of htmlLines) console.error(`  ${line}`);

  if (!apply) {
    console.error(`\ndry-run (default) — use --apply para suspender/reaplicar/reagendar as campanhas acima.`);
    return;
  }

  if (toUpdate.length === 0) {
    console.error(`\nNenhuma campanha elegível encontrada — nada a fazer.`);
    return;
  }

  // Persist intent before the first remote write, including failures after suspend.
  if (newSwap) saveBoxSwap(clariceSegmentsDir(cycle), campaignIdArg!, newSwap);
  const { failedIds, aborted, notProcessed } = await runApplyBatch(apiKey, cycle, toUpdate, (c) => htmlByCampaign.get(c.id) ?? html);

  if (aborted) {
    console.error(
      `\n✗ lote abortado após stuck-suspended — ${notProcessed.length} campanha(s) NÃO processada(s): ` +
      `#${notProcessed.map((c) => c.id).join(", #")}.`,
    );
    process.exit(1);
  }

  if (failedIds.length > 0) {
    console.error(
      `\n✗ ${failedIds.length} campanha(s) com falha — ver banner(s) acima. IDs: #${failedIds.join(", #")}`,
    );
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(String(e?.stack || e));
    process.exit(1);
  });
}

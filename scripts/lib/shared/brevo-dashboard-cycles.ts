/**
 * #13994: helpers puros do painel Clarice (Worker `brevo-dashboard`) que o
 * núcleo `brevo-dashboard-api.ts` e o Studio (`dashboard-clarice.ts`) usam:
 * escape de HTML, ciclo mensal pelo nome da campanha (#4405) e volume enviado
 * na janela de cobrança (#2910). Moravam em
 * `workers/brevo-dashboard/src/sections-core.ts`, que agora só os reexporta.
 * Sem I/O, Workers-safe.
 */
import type { BrevoCampaign } from "./brevo-dashboard-types.ts";
import { classifyClariceAudience } from "./brevo-campaign-stats.ts";
import { isClariceAvulsaCampaign } from "./clarice-avulsa.ts"; // #14339
import { isInBillingWindow, type BillingCycleWindow } from "./brevo-billing-cycle.ts";
import { pickStats } from "./brevo-campaign-stats.ts";

/**
 * #4405: converte `YYMM` (mês de CONTEÚDO, 4 dígitos) pro ciclo `AAMM-MM`
 * (chave do KV `secao:{ciclo}`/`titulo:{ciclo}`) — mesma regra de
 * `yymmToCycle` (`scripts/lib/mensal/monthly-paths.ts`: envio = mês
 * IMEDIATAMENTE seguinte ao conteúdo). Replicada aqui (2 linhas) porque
 * `scripts/lib/shared/` não pode importar de `scripts/lib/mensal/` (fronteira
 * do projeto, ver CLAUDE.md) — `test/brevo-dashboard-link-secao-4405.test.ts` tem um teste
 * de paridade que garante que as duas nunca divergem. Deliberadamente NÃO
 * deriva do `sentDate` da campanha — uma onda que atravessa a virada do mês
 * erraria o mês de envio.
 */
function yymmToCycleLocal(yymm: string): string {
  const contentMonth = Number(yymm.slice(2, 4));
  const sendMonth = (contentMonth % 12) + 1;
  return `${yymm}-${String(sendMonth).padStart(2, "0")}`;
}

/**
 * #4405: candidato de ciclo mensal (`AAMM-MM`) extraído do NOME de uma
 * campanha — reconhece, além do `Clarice News {AAMM-MM} — {cell}` que
 * `parseClariceCampaignKey` já cobria, os outros 2 formatos reais
 * observados na API Brevo (260731): `Diar.ia Mensal {AAMM} — ...` (envio
 * inicial + ondas ramp-warm, `clarice-cta-ab-setup.ts`/`publish-monthly.ts`)
 * e `Clarice {AAMM} grupo:{key}` (ondas de grupo nomeado — engajados, novos
 * etc., `clarice-schedule-group.ts`). Função IRMÃ de `parseClariceCampaignKey`
 * — deliberadamente não estende aquela função, cujo shape de retorno
 * (dayNum/cell) serve o Resumo A/B/C, um propósito diferente; os 2 formatos
 * novos não têm dayNum/cell no mesmo sentido e misturar arriscaria os
 * agregadores que já dependem do shape atual.
 *
 * Só um CANDIDATO, nunca a palavra final — `Clarice {AAMM} grupo:` pode
 * mentir: achado #4405, um envio pro grupo `novos` saiu rotulado com o
 * ciclo CORRENTE carregando o conteúdo do ciclo ANTERIOR (o digest do mês
 * corrente ainda não estava pronto quando o grupo foi disparado).
 * `resolveCampaignCycle` (abaixo) usa este candidato só como ponto de
 * partida, desempatando pelo conteúdo quando há ambiguidade.
 */
export function extractMonthlyCycleCandidate(campaignName: string): string | null {
  const name = campaignName ?? "";
  const newsMatch = name.match(/Clarice News (\d{4}-\d{2})\s*[—–-]\s*[ABC]\b/i);
  if (newsMatch) return newsMatch[1];
  const mensalMatch = name.match(/Diar\.ia Mensal (\d{4})\b/i);
  if (mensalMatch) return yymmToCycleLocal(mensalMatch[1]);
  const grupoMatch = name.match(/Clarice (\d{4}) grupo:/i);
  if (grupoMatch) return yymmToCycleLocal(grupoMatch[1]);
  return null;
}

/**
 * #4184: ciclos mensais (`"AAMM-MM"`) distintos presentes numa lista de
 * campanhas — usado pra decidir quais chaves `secao:{ciclo}` buscar no KV
 * (Worker) ou quais `prioritized.md` ler em disco (Studio). #4405: usa
 * `extractMonthlyCycleCandidate` (não mais só `parseClariceCampaignKey`) —
 * reconhece também `Diar.ia Mensal {AAMM}` e `Clarice {AAMM} grupo:`.
 * Campanhas DIÁRIAS ou de naming desconhecido nunca têm `prioritized.md`
 * equivalente — não entram no resultado, e seu conteúdo cai no fallback
 * determinístico da coluna Seção (nunca mais "—", ver `link-section.ts`)
 * sem nenhuma checagem especial (não há chave pra elas em nenhum mapa).
 */
export function collectMonthlyLinkCycles(
  campaigns: ReadonlyArray<Pick<BrevoCampaign, "name">>,
): string[] {
  const cycles = new Set<string>();
  for (const c of campaigns) {
    const candidate = extractMonthlyCycleCandidate(c.name ?? "");
    if (candidate) cycles.add(candidate);
  }
  return [...cycles];
}

export function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * #2910: volume enviado cumulativo dentro da JANELA do ciclo de COBRANÇA
 * Brevo (`billingCycleWindow`) — soma "sent" de TODAS as campanhas Clarice
 * (diária + mensal + ABC + cold, `classifyClariceAudience` não-null) cujo
 * `sentDate` cai na janela. Filtra por DATA de envio, não por naming de
 * ciclo — diferente de `calcCumulativeSent` (que soma por `cycle` de
 * naming, ex: "2605", usado só pelo Resumo A/B/C). Sem isso, o envio de um
 * mês sem novo naming de ciclo diário (ex: digest mensal/ABC) ficava fora
 * da contagem e a seção Volume travava na última rampa.
 *
 * #3076: `classifyClariceAudience` (não `parseClariceCampaignKey`) é o
 * classificador certo aqui — este Brevo account só serve Clarice News
 * (premissa documentada em `weekly-plan.ts`), então toda campanha `sent`
 * é candidata, e isso inclui o naming `cold AAMM-MM — X` (oficial desde
 * #2976, com envios reais). `parseClariceCampaignKey` só reconhece o
 * naming "Clarice News ..." e por isso subcontava os cold, o que também
 * distorcia o denominador `planTotal` (planCredits + cumulativeSent, ver
 * `sections-kv.ts`) e divergia de `aggregateByMonth` (que soma sem filtro
 * de naming, só por `sentDate` — mesmo dado, duas histórias diferentes).
 * Exportado pra teste unitário.
 */
export function calcCumulativeSentInBillingWindow(
  campaigns: Array<BrevoCampaign & { listName?: string; listSize?: number }>,
  window: BillingCycleWindow,
): number {
  let total = 0;
  for (const c of campaigns) {
    // só campanhas Clarice (warm ou cold) — e as AVULSAS (#14339): fora dos
    // agregados de ciclo/onda, mas consomem crédito do plano como qualquer envio.
    if (!classifyClariceAudience(c.name) && !isClariceAvulsaCampaign(c)) continue;
    if (!isInBillingWindow(c.sentDate, window)) continue;
    const picked = pickStats(c); // #2254: fonte única (globalStats → campaignStats)
    if (!picked) continue;
    total += picked.stats.sent ?? 0;
  }
  return total;
}

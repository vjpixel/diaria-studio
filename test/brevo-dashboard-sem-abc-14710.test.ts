/**
 * test/brevo-dashboard-sem-abc-14710.test.ts (#14710)
 *
 * Regressão (#633): o editor parou o teste de assunto da Clarice em 03/12/2026
 * e o painel deixou de medir o teste A/B/C. Com campanhas de célula de todos
 * os formatos que já existiram (diário "dNN-X", mensal quente "— X:", mensal
 * frio "cold … — X:" e fluxo `--group` "grupo:…-X" com a célula na lista),
 * o painel não renderiza nenhuma seção "Resumo A/B/C" (diário, por audiência,
 * mensal por data) nem a nota de célula não reconhecida do `--group`, e o
 * Worker não exporta mais as funções que montavam essas seções. As campanhas
 * continuam classificadas (fora da nota "não classificadas") e na tabela de
 * envios. Os resultados dos ciclos testados estão em
 * `docs/clarice-teste-abc-assunto-historico.md`.
 *
 * Substitui o teste do #5140 Parte 2 (Resumo A/B/C só do ciclo atual), que
 * perdeu o objeto.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { renderDashboardHtml } from "../workers/brevo-dashboard/src/sections-core.ts";
import * as workerIndex from "../workers/brevo-dashboard/src/index.ts";
import type { BrevoCampaign } from "../workers/brevo-dashboard/src/types.ts";

function makeCampaign(id: number, name: string, sentDate: string, listName?: string): BrevoCampaign {
  return {
    id,
    name,
    subject: "s",
    status: "sent",
    sentDate,
    scheduledAt: sentDate,
    createdAt: sentDate,
    recipients: { lists: [id + 100] },
    ...(listName ? { listName } : {}),
    statistics: {
      globalStats: {
        sent: 1000, delivered: 990, hardBounces: 1, softBounces: 1,
        uniqueViews: 250, viewed: 250, trackableViews: 200,
        uniqueClicks: 40, clickers: 40, unsubscriptions: 5, complaints: 0, appleMppOpens: 10,
      },
    },
  } as unknown as BrevoCampaign;
}

/** Um teste A/B/C completo em cada naming que o painel já leu. */
function campanhasDeCelula(): BrevoCampaign[] {
  const out: BrevoCampaign[] = [];
  let id = 1;
  for (const cell of ["A", "B", "C"]) {
    out.push(makeCampaign(id++, `Clarice News 2605 d01-${cell} (qua)`, "2026-06-10T09:00:00Z"));
    out.push(makeCampaign(id++, `Clarice News 2606-07 — ${cell}: assunto ${cell}`, "2026-07-03T09:00:00Z"));
    out.push(makeCampaign(id++, `cold 2606-07 — ${cell}: assunto ${cell}`, "2026-07-05T09:00:00Z"));
    out.push(
      makeCampaign(
        id++,
        `Clarice 2608 grupo:d1-ter01-${cell}`,
        "2026-09-01T09:00:00Z",
        `Clarice 2608-09 d1-ter01-${cell} — célula ${cell}`,
      ),
    );
  }
  // célula no nome da campanha sem célula na lista: era a nota do #4449 item 2
  out.push(makeCampaign(id++, "Clarice 2608 grupo:d2-ter01-A", "2026-09-01T12:00:00Z", "lista sem célula"));
  return out;
}

test("#14710: o painel não renderiza nenhuma seção do teste A/B/C de assunto", () => {
  const html = renderDashboardHtml(campanhasDeCelula());
  assert.doesNotMatch(html, /Resumo A\/B\/C/, "título de qualquer Resumo A/B/C");
  assert.doesNotMatch(html, /id="abc-(summary|audience)/, "âncoras das seções A/B/C");
  assert.doesNotMatch(html, /abc-summary-monthly/, "bloco mensal por data");
  assert.doesNotMatch(html, /Vencedor (provisório )?por CLIQUE: <strong[^>]*>Célula/, "veredito por célula");
  assert.doesNotMatch(html, /parece[m]? ter célula A\/B\/C no nome/, "nota de célula não reconhecida do --group");
});

test("#14710: as campanhas de célula seguem classificadas e na tabela de envios", () => {
  const campaigns = campanhasDeCelula();
  const html = renderDashboardHtml(campaigns);
  assert.doesNotMatch(html, /não classificada/, "naming de célula continua reconhecido (volume do ciclo)");
  assert.match(html, /id="envios-table"/);
  for (const c of campaigns) {
    assert.ok(html.includes(`>${c.id}<`) || html.includes(`/${c.id}`), `campanha ${c.id} some da tabela de envios`);
  }
});

test("#14710: o Worker não exporta mais as funções do Resumo A/B/C", () => {
  for (const name of [
    "aggregateAbcSummary",
    "aggregateAbcByAudience",
    "groupMonthlyAbcTests",
    "parseAbcAudienceCampaign",
    "renderAbcSection",
    "renderAbcAudienceSection",
    "renderAbcAudienceAggregateSection",
    "renderAbcAudienceTable",
    "findGroupCampaignsMissingCell",
    "isPostAbcReset",
    "detectActiveCycle",
  ]) {
    assert.equal(name in workerIndex, false, `${name} ainda exportado`);
  }
  // o que o teste de horário e o experimento de CTA usam continua exportado
  for (const name of ["classifyClariceAudience", "twoProportionZTest", "minDetectableRelativeLift"]) {
    assert.equal(typeof (workerIndex as Record<string, unknown>)[name], "function", `${name} sumiu`);
  }
});

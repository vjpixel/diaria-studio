/**
 * test/alarm-acao-emissores-16116.test.ts (#16116, #16009)
 *
 * Três emissores de alarme abriam a issue só com `alarm`, que o
 * `classifyExecTrack` põe em `fora-de-rodada`, embora o conserto fosse código
 * (#16065, #16009, #16010). `alarm-acao` (#6772) leva a issue pro overnight.
 *
 * Cada emissor é testado pelo que ele de fato entrega ao `gh issue create`
 * (via `notifyEditor`/`ensureAlarmIssue` com `gh` injetado), e nunca por rede.
 * #16009: o canal `whatsapp` deixa de ser achado, um canal inventado não.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";
import { notifyEditor, type NotifyEditorFinding } from "../scripts/lib/editor-notify.ts";
import { ALARM_ACTION_LABEL } from "../scripts/lib/alarm-issues.ts";
import { classifyExecTrack } from "../scripts/lib/issue-exec-track.ts";
import {
  acquisitionAlarmLabels,
  detectAcquisitionHealthFindings,
  emptyAcquisitionHealthState,
  PRE_REGISTERED_KNOWN_CHANNELS,
  type AcquisitionHealthFinding,
  type AcquisitionHealthFindingType,
  type AcquisitionHealthState,
  type ChannelStats,
} from "../scripts/lib/acquisition-health.ts";
import { evaluateRobotsDrift, robotsDriftClosesWithCode } from "../scripts/lib/robots-txt-drift-check.ts";
import { toAlarmFinding, toAiCrawlerAlarmFindings, toZone403BlindFinding } from "../scripts/robots-txt-drift-check.ts";
import { buildEntityStalenessNotifyFinding } from "../scripts/regenerate-entity-pages.ts";
import { canonicalizeUtmSource } from "../scripts/lib/shared/utm-canonical.ts";
import { planRouteLabels, applyRouteLabelPlan } from "../scripts/lib/issue-route.ts";
import { classifyAcquisition } from "../scripts/lib/metrics/acquisition-class.ts";
import type { AiCrawlerProbeResult } from "../scripts/lib/ai-crawler-access-check.ts";

/** `gh` falso: nenhum achado prévio; captura os argumentos do `issue create`. */
function captureCreate(): { run: (args: string[]) => GhSpawnResult; created: string[][] } {
  const created: string[][] = [];
  return {
    created,
    run: (args: string[]): GhSpawnResult => {
      if (args[0] === "issue" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
      if (args[0] === "issue" && args[1] === "create") {
        created.push(args);
        return { status: 0, stdout: "https://github.com/vjpixel/diaria-studio/issues/99999\n", stderr: "" };
      }
      throw new Error(`chamada gh inesperada no teste: ${args.join(" ")}`);
    },
  };
}

async function labelsOnCreatedIssue(finding: NotifyEditorFinding): Promise<string[]> {
  const gh = captureCreate();
  await notifyEditor(finding, {
    ghRun: gh.run,
    emailPolicy: "urgent_only",
    sendPush: async () => ({ ok: true }),
    log: () => true,
  });
  assert.equal(gh.created.length, 1, "esperava exatamente 1 `gh issue create`");
  const idx = gh.created[0].indexOf("--label");
  assert.ok(idx >= 0, "issue criada sem --label");
  return gh.created[0][idx + 1].split(",");
}

// ---------------------------------------------------------------------------
// Emissor 1: saúde de aquisição
// ---------------------------------------------------------------------------

const finding = (type: AcquisitionHealthFindingType, channel = "x"): AcquisitionHealthFinding => ({
  type,
  channel,
  detail: "d",
});

describe("acquisitionAlarmLabels (#16116) — achado a achado", () => {
  it("canal_desconhecido fecha com código (declarar o canal): alarm-acao", () => {
    assert.deepEqual(acquisitionAlarmLabels([finding("canal_desconhecido")]), [ALARM_ACTION_LABEL]);
    assert.deepEqual(
      acquisitionAlarmLabels([finding("canal_desconhecido", "a"), finding("canal_desconhecido", "b")]),
      [ALARM_ACTION_LABEL],
    );
  });

  for (const type of ["canal_parou", "sobrevivencia_baixa", "sobrevivencia_queda", "ctr_abaixo_base"] as const) {
    it(`${type} é leitura de dado, sem conserto de código: nenhuma label`, () => {
      assert.deepEqual(acquisitionAlarmLabels([finding(type)]), []);
    });
  }

  it("conjunto misto não leva alarm-acao: a issue tem parte de dado, que código não fecha", () => {
    assert.deepEqual(acquisitionAlarmLabels([finding("canal_desconhecido"), finding("canal_parou")]), []);
  });

  it("sem achado, sem label", () => {
    assert.deepEqual(acquisitionAlarmLabels([]), []);
  });

  it("a issue criada para canal desconhecido carrega alarm-acao e cai em overnight; a de volume não", async () => {
    const base = { check: "check-acquisition-health", severity: "acao" as const, subject: "s", body: "b" };
    const code = await labelsOnCreatedIssue({
      ...base,
      fingerprint: "canal_desconhecido:whatsapp",
      labels: acquisitionAlarmLabels([finding("canal_desconhecido", "whatsapp")]),
    });
    assert.ok(code.includes("alarm") && code.includes(ALARM_ACTION_LABEL));
    assert.equal(classifyExecTrack({ labels: code, body: "", state: "OPEN" }), "overnight");

    const data = await labelsOnCreatedIssue({
      ...base,
      fingerprint: "canal_parou:meta-ads",
      labels: acquisitionAlarmLabels([finding("canal_parou", "meta-ads")]),
    });
    assert.ok(!data.includes(ALARM_ACTION_LABEL));
    assert.equal(classifyExecTrack({ labels: data, body: "", state: "OPEN" }), "fora-de-rodada");
  });
});

// ---------------------------------------------------------------------------
// Emissor 2: drift do robots.txt
// ---------------------------------------------------------------------------

const HOST = "apoiador.diar.ia.br";
const URL = `https://${HOST}/robots.txt`;
const robotsInput = (robotsTxt: string | null, httpStatus: number | null = 200, fetchError: string | null = null) => ({
  host: HOST,
  url: URL,
  robotsTxt,
  httpStatus,
  fetchError,
});

describe("toAlarmFinding do robots.txt (#16116) — motivo a motivo", () => {
  it("Sitemap: ausente (o caso da #16065) é diff no Worker: alarm-acao, e a issue vai pro overnight", async () => {
    const r = evaluateRobotsDrift(robotsInput("User-agent: *\nAllow: /\n"));
    assert.equal(r.status, "drift");
    assert.equal(robotsDriftClosesWithCode(r), true);
    const f = toAlarmFinding(r);
    assert.deepEqual(f.labels, ["bug", ALARM_ACTION_LABEL]);
    const labels = await labelsOnCreatedIssue({
      check: f.check,
      fingerprint: f.fingerprint,
      severity: "acao",
      subject: f.title,
      body: f.body,
      labels: f.labels,
    });
    assert.equal(classifyExecTrack({ labels, body: "", state: "OPEN" }), "overnight");
  });

  it("bot de recuperação barrado no próprio robots.txt também é diff no Worker", () => {
    const r = evaluateRobotsDrift(
      robotsInput("User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n\nSitemap: https://x.example/sitemap.xml\n"),
    );
    assert.equal(r.status, "drift");
    assert.deepEqual(toAlarmFinding(r).labels, ["bug", ALARM_ACTION_LABEL]);
  });

  it("bloco gerenciado da Cloudflare é config da zona, não código: só bug (mesmo com Sitemap: ausente junto)", () => {
    const r = evaluateRobotsDrift(robotsInput("# BEGIN Cloudflare Managed content\nUser-agent: *\nAllow: /\n"));
    assert.equal(r.status, "drift");
    assert.ok(r.reasons.length >= 2, "esperava bloco gerenciado + Sitemap: ausente");
    assert.equal(robotsDriftClosesWithCode(r), false);
    assert.deepEqual(toAlarmFinding(r).labels, ["bug"]);
  });

  it("falha de rede ou HTTP != 200 não é código: só bug", () => {
    const net = evaluateRobotsDrift(robotsInput(null, null, "ECONNRESET"));
    const http = evaluateRobotsDrift(robotsInput(null, 503));
    for (const r of [net, http]) {
      assert.equal(r.status, "error");
      assert.deepEqual(toAlarmFinding(r).labels, ["bug"]);
    }
  });

  it("os achados de Cloudflare (403 de crawler, sensor cego) seguem sem alarm-acao: são painel e token", () => {
    const probe: AiCrawlerProbeResult = {
      host: "diar.ia.br",
      bot: "GPTBot",
      url: "https://diar.ia.br/",
      status: "blocked",
      httpStatus: 403,
      fetchError: null,
    };
    const summary = { total: 3, intentionallyBlocked: 0, byHostBot: [{ host: "diar.ia.br", bot: "GPTBot", count: 3 }], truncated: false };
    for (const f of toAiCrawlerAlarmFindings([probe], summary)) assert.deepEqual(f.labels, ["bug"]);
    const blind = toZone403BlindFinding({
      consecutiveUnmeasured: 5,
      unmeasuredSince: "2026-12-01T00:00:00Z",
      lastStatus: "skipped",
      lastDetail: "sem token",
    });
    assert.ok(blind);
    assert.deepEqual(blind.labels, ["bug"]);
  });
});

// ---------------------------------------------------------------------------
// Emissor 3: defasagem das páginas de entidade
// ---------------------------------------------------------------------------

describe("buildEntityStalenessNotifyFinding (#16116)", () => {
  it("o achado só fecha com resumo novo ou ENTITY_EXCLUDED_EDITIONS: sempre alarm-acao, e a issue vai pro overnight", async () => {
    const f = buildEntityStalenessNotifyFinding("nubank:edicao-x", "assunto", "corpo");
    assert.equal(f.check, "regenerate-entity-pages");
    assert.equal(f.severity, "acao");
    assert.deepEqual(f.labels, [ALARM_ACTION_LABEL]);
    const labels = await labelsOnCreatedIssue(f);
    assert.ok(labels.includes("alarm") && labels.includes(ALARM_ACTION_LABEL));
    assert.equal(classifyExecTrack({ labels, body: "", state: "OPEN" }), "overnight");
  });
});

// ---------------------------------------------------------------------------
// #16009: canal whatsapp
// ---------------------------------------------------------------------------

function stats(overrides: Partial<ChannelStats> = {}): ChannelStats {
  return {
    channel: "canal-x",
    cadastros: 100,
    ativos: 80,
    sobrevivenciaPct: 80,
    amostraConsiderada: 50,
    amostraNova: false,
    amostraPequena: false,
    amostraVazia: false,
    ctrAgregadoPct: 5,
    novosNaJanela: 10,
    windowDays: 7,
    ...overrides,
  };
}

describe("canal whatsapp (#16009)", () => {
  // Cenário real da issue: store, 9 cadastros via whatsapp, state sem o canal.
  const state: AcquisitionHealthState = {
    ...emptyAcquisitionHealthState(),
    source: "store",
    knownChannels: ["google-ads"],
    lastCheckedSnapshotDate: "2026-12-13",
  };

  it("snapshot com whatsapp não gera achado de canal desconhecido; um canal inventado continua gerando", () => {
    const current = [
      stats({ channel: "google-ads" }),
      stats({ channel: "whatsapp", amostraNova: true, cadastros: 9 }),
      stats({ channel: "canal-inventado-zzz", amostraNova: true, cadastros: 9 }),
    ];
    const { findings } = detectAcquisitionHealthFindings(current, null, state);
    const unknown = findings.filter((f) => f.type === "canal_desconhecido").map((f) => f.channel);
    assert.deepEqual(unknown, ["canal-inventado-zzz"]);
  });

  it("o canal vem do registry de UTM (bloco encaminhável e convite), e linktree segue registrado", () => {
    assert.ok(PRE_REGISTERED_KNOWN_CHANNELS.includes("whatsapp"));
    assert.ok(PRE_REGISTERED_KNOWN_CHANNELS.includes("linktree"));
  });

  it("os demais sinais continuam valendo para o canal: só a novidade deixa de ser achado", () => {
    const current = [stats({ channel: "whatsapp", sobrevivenciaPct: 5, ativos: 5 })];
    const { findings } = detectAcquisitionHealthFindings(current, null, state);
    assert.ok(findings.some((f) => f.type === "sobrevivencia_baixa" && f.channel === "whatsapp"));
    assert.ok(!findings.some((f) => f.type === "canal_desconhecido"));
  });

  it("mapas de canal vizinhos concordam: utm-canonical resolve canal whatsapp e a classe é orgânica", () => {
    const c = canonicalizeUtmSource("WhatsApp");
    assert.equal(c.classe, "canal");
    assert.equal(c.canal, "whatsapp");
    assert.equal(
      classifyAcquisition({ utm_source: "whatsapp", utm_medium: "share", created: 1_700_000_000 }),
      "organico",
    );
  });
});

// ---------------------------------------------------------------------------
// /diaria-desbloqueia: `route-issue.ts --track overnight --motivo alarme-acao`
// ---------------------------------------------------------------------------

describe("route-issue --motivo alarme-acao (#16116)", () => {
  it("aplica alarm-acao e uma issue `alarm` fora-de-rodada passa a overnight", () => {
    const plan = planRouteLabels("overnight", "alarme-acao");
    assert.deepEqual(plan.add, [ALARM_ACTION_LABEL]);
    const before = ["alarm", "P2"];
    assert.equal(classifyExecTrack({ labels: before, body: "", state: "OPEN" }), "fora-de-rodada");
    const after = applyRouteLabelPlan(before, plan);
    assert.ok(after.includes("alarm") && after.includes(ALARM_ACTION_LABEL));
    assert.equal(classifyExecTrack({ labels: after, body: "", state: "OPEN" }), "overnight");
  });

  it("a label sobrevive a um roteamento posterior sem --motivo (proveniência, como alarm-evento)", () => {
    const plan = planRouteLabels("overnight");
    assert.ok(!plan.remove.includes(ALARM_ACTION_LABEL));
  });
});

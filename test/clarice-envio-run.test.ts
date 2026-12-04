/**
 * test/clarice-envio-run.test.ts (#5026)
 *
 * Cobre `scripts/clarice-envio-run.ts` — mesmo padrão de harness de
 * `test/clarice-novos-run.test.ts`: `exec` fake, sem spawn real, verificando
 * resultado (exit code, report) E a sequência/args exatos passados a cada
 * sub-script.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  runEnvio,
  normalizeTargetVolume,
  parseStepJson,
  resolveInheritedSubjects,
  detectMissedWaveToday,
  detectExistingWaveForSendDate,
  sendDateBrt,
  EnvioAbort,
  summarizeStderr,
  releaseWaveSelectionIn,
  describeEnabledProvenance,
  type EnvioRunDeps,
  type StepResult,
  type ExecFn,
} from "../scripts/clarice-envio-run.ts";
import { SCHEDULE_AT_WARNING_PREFIX } from "../scripts/clarice-schedule-group.ts"; // #7042 (achado 7 do silent-failure-hunter)
import type { WaveProposal, WaveState } from "../scripts/lib/clarice-wave-plan.ts";
import type { ResolveLatestMonthlyCycleResult } from "../scripts/lib/mensal/monthly-paths.ts";
import type { ClariceAbcStateRead } from "../scripts/lib/clarice-abc-state.ts";
import { acquireEnvioLock, lockPathForCycle } from "../scripts/lib/clarice-envio-lock.ts";
import { appendSentOrQueuedEmails, sentOrQueuedFilePath } from "../scripts/clarice-build-segment.ts"; // #9761
import { isWaveReleased } from "../scripts/lib/clarice-wave-released.ts"; // #9761
import { readClariceEnvioHalt, writeClariceEnvioHalt, type ClariceEnvioHalt } from "../scripts/lib/clarice-envio-halt.ts"; // #10096
import { readClariceEnvioEnabledState } from "../scripts/lib/clarice-envio-enabled.ts"; // #10117
import { classifyEnvioReportId } from "../scripts/lib/clarice-envio-alarm.ts"; // #10118
import { decisionDriftReportLines } from "../scripts/lib/decision-state-drift.ts"; // #10142
import { formatDecisionMarker } from "../scripts/lib/issue-decisions.ts"; // #10142
import {
  riskUtilization,
  type RiskMetrics,
  type SpamSignalLike,
} from "../scripts/lib/clarice-envio-policy.ts";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type Handler = StepResult | StepResult[] | ((args: string[], callIndex: number) => StepResult);

function jsonResult(obj: unknown, code = 0): StepResult {
  return { code, stdout: JSON.stringify(obj), stderr: "" };
}
function textResult(text: string, code = 0): StepResult {
  return { code, stdout: text, stderr: "" };
}

function makeFakeExec(handlers: Record<string, Handler>): { exec: ExecFn; calls: Array<{ script: string; args: string[] }> } {
  const calls: Array<{ script: string; args: string[] }> = [];
  const counters: Record<string, number> = {};
  const exec: ExecFn = (script, args) => {
    calls.push({ script, args });
    const idx = counters[script] ?? 0;
    counters[script] = idx + 1;
    const h = handlers[script];
    if (h === undefined) throw new Error(`fakeExec: sem handler para "${script}" (chamada #${idx}, args=${args.join(" ")})`);
    if (typeof h === "function") return h(args, idx);
    if (Array.isArray(h)) {
      const r = h[idx];
      if (!r) throw new Error(`fakeExec: handler array esgotado para "${script}" na chamada #${idx}`);
      return r;
    }
    return h;
  };
  return { exec, calls };
}

const NOW = new Date("2026-08-11T22:00:00.000Z"); // 19:00 BRT, 11/08/2026
const CYCLE = "2607-08";
const SEND_DATE = "2026-08-12"; // amanhã BRT

function wave(over: Partial<WaveState> & { key: string }): WaveState {
  return { listId: 1, subject: "Assunto Y", status: "sent", scheduledAt: "2026-08-05T09:00:00.000Z", volume: 100, ...over };
}

/** Proposta "feliz" no caminho travar (1 lista, sem célula) — cada teste sobrescreve o que precisa. */
function goldenProposal(over: Partial<WaveProposal> = {}): WaveProposal {
  return {
    cycle: CYCLE,
    dates: [SEND_DATE],
    volumes: { perDay: [3450], total: 3450, semaphore: "green", flagged: false, baseVolume: 3005, health: {} as any, spamSignal: {} as any },
    abc: { action: "travar", metric: "abertura", winner: "A", caveats: [], rationale: "vencedor claro" },
    state: {
      cycle: CYCLE,
      waves: [wave({ key: "d11-qua12", subject: "Assunto travado", status: "sent", scheduledAt: "2026-08-11T13:45:00.000Z" })],
      volumeSum: 100000,
      volumeComplete: true,
      sentCount: 10,
      scheduledCount: 0,
      unscopedCount: 0,
    },
    availableFirstSend: 5000,
    availableFirstSendByCohort: [],
    mvBacklog: { total: 0, byCohort: [], estimatedCostUsd: 0 },
    nonOpeners: { count: 0, fraction: 0, minSends: 2 },
    brevoCredits: 100000,
    staleNote: null,
    startingWaveNumber: 12,
    committedLookupFailed: false,
    novosFreshness: { status: "fresh", lastRunAt: "2026-08-11T20:00:00.000Z", ageHours: 2 },
    waves: [{ n: 12, date: SEND_DATE, scheduledAt: `${SEND_DATE}T09:00:00.000Z`, volume: 3450, keys: ["d12-qua12"] }],
    blockers: [],
    warnings: [],
    mvOnDemandPlan: { deficit: 0, targetVerifyCount: 0, byCohort: [], totalPlanned: 0, backlogInsufficient: false, estimatedCostUsd: 0 },
    consumedByCohort: [],
    cohortInversion: null,
    ...over,
  } as unknown as WaveProposal;
}

function healthyRisk(over: Partial<Record<string, unknown>> = {}) {
  return {
    brake: { level: "ok", reasons: ["risco de ISP dentro dos limiares."], maxUtil: 0.2 },
    step: 0.15,
    openTrend: { current: 20, previous: 19, deltaPp: 1, verdict: "estavel", sampleDays: 26 },
    freshWindow: { sampleDays: 3, sent: 5000, delivered: 4900 },
    accelWindow: {
      sampleDays: 20,
      sent: 50000,
      delivered: 49000,
      hardBounceRatePct: 0.2,
      bounceRatePct: 0.5,
      unsubRatePct: 0.1,
      utilization: {
        maxUtil: 0.2,
        byMetric: { hardBounce: 0.1, bounce: 0.1, unsub: 0.033, spam: 0.2 },
        worst: "spam",
        noDataMetrics: [],
        sufficientData: true,
      },
    },
    spamSignal: { source: "postmaster", ratePct: 0.05 },
    staleNote: null,
    ...over,
  };
}

function goldenHandlers(opts: { proposal?: Partial<WaveProposal>; risk?: Record<string, unknown> } = {}): Record<string, Handler> {
  const proposal = goldenProposal(opts.proposal);
  return {
    "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
    "scripts/clarice-build-db.ts": textResult(""),
    "scripts/clarice-plan-wave.ts": jsonResult(proposal),
    "scripts/clarice-envio-risk.ts": jsonResult(healthyRisk(opts.risk)),
    "scripts/clarice-build-segment.ts": jsonResult({ selected: proposal.volumes.baseVolume, cycle: CYCLE, group: "daily" }),
    "scripts/clarice-split-group-cells.ts": textResult("ok"),
    "scripts/clarice-import-waves.ts": jsonResult({ mode: "execute", results: [] }),
    // #7880 — default "sem colisão" (exit 0); testes específicos sobrescrevem.
    "scripts/audit-wave-no-duplicate-sends.ts": jsonResult({ cycle: CYCLE, group: "daily", month: "2026-08", checked: 0, collisions: [] }),
    "scripts/clarice-schedule-group.ts": [
      jsonResult({ key: "d12-qua12", listId: 500, campaignId: 900, phase: "create", status: "draft" }),
      jsonResult({ key: "d12-qua12", listId: 500, campaignId: 900, phase: "schedule", status: "scheduled", scheduledAt: `${SEND_DATE}T09:00:00.000Z` }),
    ],
  };
}

function baseDeps(rootDir: string, overrides: Partial<EnvioRunDeps> = {}): EnvioRunDeps {
  return {
    rootDir,
    now: () => NOW,
    exec: () => {
      throw new Error("exec não deveria ser chamado — configure `handlers`");
    },
    isEnabled: () => true,
    execMode: () => "local",
    resolveLatestCycle: () => ({ cycle: CYCLE, subject: "x", fallback: false, checked: [] }) as ResolveLatestMonthlyCycleResult,
    // #5055 — default ABERTO (o do arquivo ausente). Injetado em vez de lido
    // de `rootDir`: sem este seam, estes testes leriam `data/clarice-abc-state.json`
    // da máquina real e o assunto travado em produção vazaria pras asserções.
    readAbcState: () => abcAberto(),
    // #5058 — sleep FAKE que não espera de verdade: resolve na hora, mas
    // registra a chamada (via override em cada teste que precisa inspecionar
    // quanto tempo o retry pediu pra esperar).
    sleep: () => Promise.resolve(),
    ...overrides,
  };
}

/** Estado "teste A/B/C aberto" — o default de arquivo ausente. */
function abcAberto(): ClariceAbcStateRead {
  return { status: "aberto", subject: null, winner: null, decidedAt: null, decidedBy: null, rationale: null, invalidReason: null };
}

/** Estado "teste A/B/C encerrado" com o assunto travado pelo editor. */
function abcEncerrado(subject: string): ClariceAbcStateRead {
  return {
    status: "encerrado",
    subject,
    winner: null,
    decidedAt: "2026-08-12T00:00:00.000Z",
    decidedBy: "editor",
    rationale: "encerrado no chat",
    invalidReason: null,
  };
}

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "clarice-envio-run-"));
  mkdirSync(resolve(root, "data", "monthly", CYCLE, "_internal"), { recursive: true });
  writeFileSync(resolve(root, "data", "monthly", CYCLE, "_internal", ".step-4-done.json"), "{}", "utf8");
  return root;
}

describe("clarice-envio-run (#5026)", () => {
  let savedApiKey: string | undefined;
  before(() => {
    savedApiKey = process.env.BREVO_CLARICE_API_KEY;
    process.env.BREVO_CLARICE_API_KEY = "test-key";
  });
  after(() => {
    if (savedApiKey === undefined) delete process.env.BREVO_CLARICE_API_KEY;
    else process.env.BREVO_CLARICE_API_KEY = savedApiKey;
  });

  // ── helpers puros ────────────────────────────────────────────────────

  it("sendDateBrt: 19:00 BRT de 11/08 => amanhã (12/08)", () => {
    assert.equal(sendDateBrt(NOW), "2026-08-12");
  });

  it("parseStepJson extrai JSON mesmo com log antes", () => {
    assert.deepEqual(parseStepJson('log\n{"a":1}'), { a: 1 });
  });

  describe("resolveInheritedSubjects", () => {
    it("travar: herda da onda SEM célula de maior n", () => {
      const waves = [
        wave({ key: "d10-seg10", subject: "Antigo" }),
        wave({ key: "d11-ter11-A", subject: "Nunca (é célula)" }),
        wave({ key: "d12-qua12", subject: "Mais recente sem célula" }),
      ];
      const r = resolveInheritedSubjects({ waves, abcAction: "travar" });
      assert.deepEqual(r, { ok: true, mode: "single", subject: "Mais recente sem célula" });
    });

    it("travar: sem onda anterior sem célula E sem winner => falha (nunca inventa)", () => {
      const r = resolveInheritedSubjects({ waves: [wave({ key: "d10-seg10-A", subject: "x" })], abcAction: "travar" });
      assert.equal(r.ok, false);
    });

    it("REGRESSÃO (achado do code-reviewer): travar SEM precedente sem-célula, mas COM winner, herda da célula vencedora (destrava o bootstrap do teste A/B/C)", () => {
      // Cenário exato do deadlock: a 1ª vez que abc.action vira 'travar',
      // state.waves só tem entradas -A/-B/-C (o não-célula que o ramo
      // 'travar' normalmente procura só existiria DEPOIS de uma rodada
      // 'travar' bem-sucedida) — sem este fallback, a automação abortaria
      // pra sempre nesse ponto.
      const waves = [
        wave({ key: "d5-seg05-A", subject: "Perdedor A" }),
        wave({ key: "d5-seg05-B", subject: "Vencedor B" }),
        wave({ key: "d5-seg05-C", subject: "Perdedor C" }),
      ];
      const r = resolveInheritedSubjects({ waves, abcAction: "travar", winner: "B" });
      assert.deepEqual(r, { ok: true, mode: "single", subject: "Vencedor B" });
    });

    it("#5055: lockedSubject do estado gravado vence TUDO — não herda por inferência o que já está escrito", () => {
      const waves = [
        wave({ key: "d5-seg05-B", subject: "Assunto da célula B" }),
        wave({ key: "d7-qui07", subject: "Assunto herdado da onda sem célula" }),
      ];
      const r = resolveInheritedSubjects({ waves, abcAction: "travar", winner: "B", lockedSubject: "Assunto travado pelo editor" });
      assert.deepEqual(r, { ok: true, mode: "single", subject: "Assunto travado pelo editor" });
    });

    it('#5055: lockedSubject é IGNORADO no ramo "continuar" — pinado porque o guard de divergência é a única defesa', () => {
      // Achado do pr-test-analyzer no review da PR #5057: esta combinação é
      // inalcançável em produção (o guard bidirecional de `runEnvio` aborta
      // antes), mas se alguém enfraquecer o guard num refactor, esta função
      // NÃO é um segundo backstop — ela devolve 3 assuntos por célula mesmo
      // com o teste encerrado. Pinar isso deixa a rede de proteção visível:
      // quem mudar o guard tem que ler este teste.
      const waves = [
        wave({ key: "d5-seg05-A", subject: "Sub A" }),
        wave({ key: "d5-seg05-B", subject: "Sub B" }),
        wave({ key: "d5-seg05-C", subject: "Sub C" }),
      ];
      const r = resolveInheritedSubjects({ waves, abcAction: "continuar", lockedSubject: "Assunto travado" });
      assert.deepEqual(r, { ok: true, mode: "byCell", subjects: { A: "Sub A", B: "Sub B", C: "Sub C" } });
    });

    it("#5055: com lockedSubject, travar NUNCA falha por falta de precedente (deadlock de bootstrap impossível)", () => {
      // Sem estado gravado este mesmo input falha (teste acima). Com o estado,
      // não há o que herdar — o assunto já é conhecido.
      const r = resolveInheritedSubjects({ waves: [], abcAction: "travar", lockedSubject: "Assunto travado pelo editor" });
      assert.deepEqual(r, { ok: true, mode: "single", subject: "Assunto travado pelo editor" });
      assert.equal(resolveInheritedSubjects({ waves: [], abcAction: "travar" }).ok, false, "pré-condição: sem trava, falharia");
    });

    it("travar: onda sem-célula (mais recente) vence sobre o winner quando os dois existem", () => {
      const waves = [
        wave({ key: "d5-seg05-B", subject: "Assunto da célula B (antigo)" }),
        wave({ key: "d7-qui07", subject: "Assunto travado mais recente" }),
      ];
      const r = resolveInheritedSubjects({ waves, abcAction: "travar", winner: "B" });
      assert.deepEqual(r, { ok: true, mode: "single", subject: "Assunto travado mais recente" });
    });

    it("continuar: herda por CÉLULA, cada uma da sua onda de maior n", () => {
      const waves = [
        wave({ key: "d5-seg05-A", subject: "A velho" }),
        wave({ key: "d6-ter06-A", subject: "A novo" }),
        wave({ key: "d6-ter06-B", subject: "B novo" }),
        wave({ key: "d6-ter06-C", subject: "C novo" }),
      ];
      const r = resolveInheritedSubjects({ waves, abcAction: "continuar" });
      assert.deepEqual(r, { ok: true, mode: "byCell", subjects: { A: "A novo", B: "B novo", C: "C novo" } });
    });

    it("continuar: falta 1 célula (ex: C nunca rodou) => falha, nunca inventa a 3ª", () => {
      const waves = [wave({ key: "d6-ter06-A", subject: "A" }), wave({ key: "d6-ter06-B", subject: "B" })];
      const r = resolveInheritedSubjects({ waves, abcAction: "continuar" });
      assert.equal(r.ok, false);
    });
  });

  describe("detectMissedWaveToday (#4975)", () => {
    it("onda de hoje com scheduledAt no passado e status != sent => detectada", () => {
      const past = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString(); // 1h atrás, mesmo dia BRT
      const r = detectMissedWaveToday([wave({ key: "d11-qua11", status: "suspended", scheduledAt: past })], NOW);
      assert.ok(r);
      assert.equal(r!.key, "d11-qua11");
    });

    it("onda de hoje JÁ sent => não é perdida", () => {
      const past = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();
      const r = detectMissedWaveToday([wave({ key: "d11-qua11", status: "sent", scheduledAt: past })], NOW);
      assert.equal(r, null);
    });

    it("onda pra AMANHÃ (ainda não deveria ter saído) => não é perdida", () => {
      const r = detectMissedWaveToday([wave({ key: "d12-qua12", status: "scheduled", scheduledAt: `${SEND_DATE}T09:00:00.000Z` })], NOW);
      assert.equal(r, null);
    });

    it("array vazio => null", () => {
      assert.equal(detectMissedWaveToday([], NOW), null);
    });
  });

  describe("detectExistingWaveForSendDate (#5058, nota relacionada)", () => {
    it("onda já agendada pro sendDate (status queued) => detectada", () => {
      const r = detectExistingWaveForSendDate(
        [wave({ key: "d12-qua12", status: "queued", scheduledAt: `${SEND_DATE}T09:00:00.000Z` })],
        SEND_DATE,
      );
      assert.equal(r.length, 1);
      assert.equal(r[0].key, "d12-qua12");
    });

    it("onda já ENVIADA pro sendDate (status sent) => também detectada — não é só 'agendada'", () => {
      const r = detectExistingWaveForSendDate(
        [wave({ key: "d12-qua12", status: "sent", scheduledAt: `${SEND_DATE}T09:00:00.000Z` })],
        SEND_DATE,
      );
      assert.equal(r.length, 1);
    });

    it("onda CANCELADA (status suspended) pro sendDate => NÃO conta — não é uma onda viva competindo pelo dia", () => {
      const r = detectExistingWaveForSendDate(
        [wave({ key: "d12-qua12", status: "suspended", scheduledAt: `${SEND_DATE}T09:00:00.000Z` })],
        SEND_DATE,
      );
      assert.equal(r.length, 0);
    });

    it("onda pra outro dia => não detectada", () => {
      const r = detectExistingWaveForSendDate(
        [wave({ key: "d11-ter11", status: "sent", scheduledAt: "2026-08-11T09:00:00.000Z" })],
        SEND_DATE,
      );
      assert.equal(r.length, 0);
    });

    it("array vazio => []", () => {
      assert.deepEqual(detectExistingWaveForSendDate([], SEND_DATE), []);
    });

    // -------------------------------------------------------------------
    // #5064 — onda em DRAFT (--create rodou, --schedule não): sem
    // scheduledAt na Brevo, só o fragmento de data embutido na key
    // identifica pra qual dia ela foi montada.
    // -------------------------------------------------------------------

    it("onda em DRAFT (sem scheduledAt) casando o fragmento de data do sendDate => detectada (#5064)", () => {
      const r = detectExistingWaveForSendDate(
        [wave({ key: "d12-qua12", status: "draft", scheduledAt: null })],
        SEND_DATE,
      );
      assert.equal(r.length, 1);
      assert.equal(r[0].key, "d12-qua12");
      assert.equal(r[0].status, "draft");
      assert.equal(r[0].scheduledAt, null);
    });

    it("onda em DRAFT com célula (-A/-B/-C) também casa pelo prefixo do fragmento", () => {
      const r = detectExistingWaveForSendDate(
        [wave({ key: "d12-qua12-A", status: "draft", scheduledAt: null })],
        SEND_DATE,
      );
      assert.equal(r.length, 1);
    });

    it("onda em DRAFT pra OUTRO dia (fragmento não bate) => não detectada", () => {
      const r = detectExistingWaveForSendDate(
        [wave({ key: "d11-ter11", status: "draft", scheduledAt: null })],
        SEND_DATE,
      );
      assert.equal(r.length, 0);
    });

    it("status draft-similar mas SEM scheduledAt e status != 'draft' => NÃO cai no fallback (só draft genuíno)", () => {
      // Defensivo: `w.status` que não seja "draft" nem tenha scheduledAt não é
      // um estado real que summarizeCycleSends produz hoje (queued/sent sempre
      // têm scheduledAt ou sentDate), mas o guard não deveria inventar um match
      // por acidente se isso mudar.
      const r = detectExistingWaveForSendDate(
        [wave({ key: "d12-qua12", status: "in_process", scheduledAt: null })],
        SEND_DATE,
      );
      assert.equal(r.length, 0);
    });
  });

  // ── fluxo completo (fake exec) ──────────────────────────────────────

  describe("runEnvio — caminhos de parada limpa (code 0, sem tocar Brevo)", () => {
    it("kill switch desligado => pausa sem chamar exec nenhuma vez", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec({});
      const r = await runEnvio(baseDeps(root, { exec, isEnabled: () => false }));
      assert.equal(r.code, 0);
      assert.equal(calls.length, 0);
      rmSync(root, { recursive: true, force: true });
    });

    it("exec-mode cloud => aborta (code 1) antes de qualquer exec", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec({});
      const r = await runEnvio(baseDeps(root, { exec, execMode: () => "cloud" }));
      assert.equal(r.code, 1);
      assert.equal(calls.length, 0);
      rmSync(root, { recursive: true, force: true });
    });

    it("ciclo pronto diverge do esperado pelo calendário => pausa (code 0), nunca usa o ciclo antigo", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
      });
      const r = await runEnvio(
        baseDeps(root, { exec, resolveLatestCycle: () => ({ cycle: "2605-06", subject: "x", fallback: true, checked: [] }) }),
      );
      assert.equal(r.code, 0);
      assert.match(r.reportMarkdown, /nao pronto|não pronto|2605-06/);
      rmSync(root, { recursive: true, force: true });
    });

    it(".step-4-done.json ausente => aborta (code 1)", async () => {
      const root = mkdtempSync(join(tmpdir(), "clarice-envio-run-nostep4-"));
      const { exec } = makeFakeExec({ "scripts/clarice-check-derived-stale.ts": textResult("fresh") });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 1);
      rmSync(root, { recursive: true, force: true });
    });

    it("abc.action='iniciar' => pausa (code 0), nunca decide sozinha", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(goldenProposal({ abc: { action: "iniciar", metric: "nenhuma", winner: null, caveats: [], rationale: "sem teste em curso" } })),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0);
      assert.match(r.reportMarkdown, /iniciar/);
      rmSync(root, { recursive: true, force: true });
    });

    it("fila insuficiente mesmo sem plano de MV disponível => para (code 0), sem agendar", async () => {
      const root = freshRoot();
      const proposal = goldenProposal({ availableFirstSend: 10 }); // bem menor que o volume desejado
      const { exec, calls } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
        "scripts/clarice-envio-risk.ts": jsonResult(healthyRisk()),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0);
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-build-segment.ts"), "nunca deveria chegar a segmentar");
      rmSync(root, { recursive: true, force: true });
    });

    // #10096 — a parada da regra 260811 passou a ser DURÁVEL: antes ela valia
    // por 1 rodada e a seguinte escalava sobre uma base residual (ciclo
    // 2609-10: 40.180 → parou → 31 → 101), sem aviso.
    it("#10096: fila insuficiente grava a parada durável em disco; a rodada SEGUINTE sai pendente sem tocar Brevo", async () => {
      const root = freshRoot();
      const proposal = goldenProposal({ availableFirstSend: 10 });
      const { exec } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
        "scripts/clarice-envio-risk.ts": jsonResult(healthyRisk()),
      });
      const fileHalt = {
        readHalt: () => readClariceEnvioHalt(root),
        writeHalt: (h: ClariceEnvioHalt) => writeClariceEnvioHalt(root, h),
      };
      const r1 = await runEnvio(baseDeps(root, { exec, ...fileHalt }));
      assert.equal(r1.code, 0);
      assert.match(r1.reportId, /-fila-insuficiente$/);
      const read = readClariceEnvioHalt(root);
      assert.ok(read.halted && !read.invalid, "parada precisa estar gravada");
      if (read.halted && !read.invalid) {
        assert.equal(read.halt.kind, "fila-insuficiente");
        assert.equal(read.halt.cycle, CYCLE);
        assert.equal(read.halt.queueAvailable, 10);
        assert.equal(read.halt.baseVolume, 3005);
      }

      // Rodada seguinte (dia seguinte): mesmo com a fila "voltando", nada roda.
      const next = makeFakeExec({});
      const r2 = await runEnvio(baseDeps(root, { exec: next.exec, now: () => new Date("2026-08-12T22:00:00.000Z"), ...fileHalt }));
      assert.equal(r2.code, 0);
      assert.equal(r2.reportId, "envio-260812-fila-insuficiente-pendente");
      assert.equal(next.calls.length, 0, "parada pendente não chama sub-script nenhum");
      assert.match(r2.reportMarkdown, /PARADA desde/);
      assert.match(r2.reportMarkdown, /clarice-envio-halt\.ts --clear --reason/);
      rmSync(root, { recursive: true, force: true });
    });

    // #10115 — falha ao gravar a parada saía `-fila-insuficiente` (OK pro
    // alarme) com só uma nota: a rodada seguinte não acharia parada e podia
    // escalar sobre base residual sem ninguém saber.
    it("#10115: falha ao gravar a parada => sufixo -halt-write-failed, classificado como ALARME", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(goldenProposal({ availableFirstSend: 10 })),
        "scripts/clarice-envio-risk.ts": jsonResult(healthyRisk()),
      });
      const r = await runEnvio(
        baseDeps(root, {
          exec,
          readHalt: () => ({ halted: false }),
          writeHalt: () => {
            throw new Error("EACCES: permission denied");
          },
        }),
      );
      assert.equal(r.code, 0);
      assert.equal(r.reportId, "envio-260811-fila-insuficiente-halt-write-failed");
      assert.equal(classifyEnvioReportId(r.reportId, "260811"), "alarm");
      assert.match(r.reportMarkdown, /FALHA ao gravar a parada durável \(EACCES/);
      rmSync(root, { recursive: true, force: true });
    });

    // #10114 — números do ciclo 2609-10: d6-sab10 = 40.180, depois as ondas
    // residuais d7-seg12 = 31 e d8-ter13 = 101 (já com nome de rampa). A base
    // ficava em 101 e a rodada agendada propunha ~110 em silêncio.
    const collapsed = {
      collapsed: true as const,
      baseVolume: 101,
      baseDay: "2026-10-13",
      peakVolume: 40_180,
      peakDay: "2026-10-10",
      fraction: 101 / 40_180,
    };
    const collapsedProposal = () =>
      goldenProposal({
        volumes: { perDay: [116], total: 116, semaphore: "green", flagged: false, baseVolume: 101, baseCollapse: collapsed, health: {} as any, spamSignal: {} as any },
      });

    it("#10114: base colapsada na rodada agendada => -base-colapsada (ALARME), sem MV nem segmento", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(collapsedProposal()),
        "scripts/clarice-envio-risk.ts": jsonResult(healthyRisk()),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0);
      assert.equal(r.reportId, "envio-260811-base-colapsada");
      assert.equal(classifyEnvioReportId(r.reportId, "260811"), "alarm");
      assert.match(r.reportMarkdown, /volume-base COLAPSADO: 101 em 2026-10-13 = 0\.3% do pico recente da rampa \(40180 em 2026-10-10\)/);
      assert.match(r.reportMarkdown, /--accept-base --reason/);
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-mv-ondemand.ts"), "nunca gastar MV numa rodada que para");
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-build-segment.ts"), "nunca segmentar");
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-schedule-group.ts"), "nunca agendar");
      rmSync(root, { recursive: true, force: true });
    });

    it("#10114: base colapsada + --volume N (número confirmado) => segue, com nota", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec(goldenHandlers({ proposal: collapsedProposal() }));
      const r = await runEnvio(baseDeps(root, { exec }), { volume: 3000 });
      assert.notEqual(r.reportId, "envio-260811-base-colapsada");
      assert.match(r.reportMarkdown, /Seguindo só porque esta rodada é manual \(--volume 3000\)/);
      rmSync(root, { recursive: true, force: true });
    });

    // #10209 item 3 — o colapso vira estado DURÁVEL pro alarme; proposta sem
    // colapso o apaga.
    it("#10209: base colapsada na rodada agendada grava o estado durável; proposta sem colapso o apaga", async () => {
      const root = freshRoot();
      const written: unknown[] = [];
      let cleared = 0;
      const { exec } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(collapsedProposal()),
        "scripts/clarice-envio-risk.ts": jsonResult(healthyRisk()),
      });
      const r = await runEnvio(
        baseDeps(root, { exec, writeBaseCollapse: (s) => void written.push(s), clearBaseCollapse: () => void cleared++ }),
      );
      assert.equal(r.reportId, "envio-260811-base-colapsada");
      assert.equal(written.length, 1);
      assert.deepEqual(
        { ...(written[0] as Record<string, unknown>), detectedAt: "x" },
        { detectedAt: "x", reportId: "envio-260811-base-colapsada", baseVolume: 101, baseDay: "2026-10-13", peakVolume: 40_180, peakDay: "2026-10-10", fraction: 101 / 40_180 },
      );
      assert.equal(cleared, 0);
      // #10209 item 2 — orientação: N mínimo (25% de 40.180 = 10.045) e accept-base.
      assert.match(r.reportMarkdown, /só resolve com N ≥ 10045/);
      assert.match(r.reportMarkdown, /--accept-base --reason/);

      const { exec: exec2 } = makeFakeExec(goldenHandlers());
      await runEnvio(baseDeps(root, { exec: exec2, writeBaseCollapse: (s) => void written.push(s), clearBaseCollapse: () => void cleared++ }));
      assert.equal(cleared, 1, "proposta sem colapso limpa o estado");
      assert.equal(written.length, 1);
      rmSync(root, { recursive: true, force: true });
    });

    it("#10209: --volume N abaixo do limiar com base colapsada => aviso de que recolapsa e aponta --accept-base", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec(goldenHandlers({ proposal: collapsedProposal() }));
      const r = await runEnvio(baseDeps(root, { exec }), { volume: 3000 });
      assert.match(r.reportMarkdown, /--volume 3000 < 10045/);
      assert.match(r.reportMarkdown, /próxima rodada agendada recolapsa/);
      rmSync(root, { recursive: true, force: true });
    });

    // #10118 — parada vencida (idade > limite OU ciclo virou) deixa de ser
    // pausa legítima: reportId com sufixo fora de OK_SUFFIXES => alarme.
    const staleHalt = (overrides: Partial<ClariceEnvioHalt> = {}): ClariceEnvioHalt => ({
      kind: "fila-insuficiente",
      since: "2026-08-10T22:00:00.000Z",
      reportId: "envio-260810",
      cycle: CYCLE,
      queueAvailable: 10,
      desiredVolume: 3450,
      baseVolume: 3005,
      ...overrides,
    });

    it("#10118: parada dentro do limite e mesmo ciclo => -pendente (OK pro alarme)", async () => {
      const root = freshRoot();
      writeClariceEnvioHalt(root, staleHalt());
      const { exec, calls } = makeFakeExec({});
      const r = await runEnvio(
        baseDeps(root, { exec, now: () => new Date("2026-08-12T22:00:00.000Z"), readHalt: () => readClariceEnvioHalt(root) }),
      );
      assert.equal(r.reportId, "envio-260812-fila-insuficiente-pendente");
      assert.equal(classifyEnvioReportId(r.reportId, "260812"), "ok");
      assert.equal(calls.length, 0);
      rmSync(root, { recursive: true, force: true });
    });

    it("#10118: parada há mais de 3 dias => -fila-insuficiente-vencida, classificado como ALARME, sem tocar Brevo", async () => {
      const root = freshRoot();
      writeClariceEnvioHalt(root, staleHalt({ since: "2026-08-05T22:00:00.000Z" }));
      const { exec, calls } = makeFakeExec({});
      const r = await runEnvio(
        baseDeps(root, { exec, now: () => new Date("2026-08-12T22:00:00.000Z"), readHalt: () => readClariceEnvioHalt(root) }),
      );
      assert.equal(r.code, 0);
      assert.equal(r.reportId, "envio-260812-fila-insuficiente-vencida");
      assert.equal(classifyEnvioReportId(r.reportId, "260812"), "alarm");
      assert.match(r.reportMarkdown, /parada VENCIDA \(parada há mais de 3 dias \(desde 2026-08-05T22:00:00\.000Z\)\)/);
      assert.equal(calls.length, 0, "parada vencida continua sem enviar");
      assert.equal(readClariceEnvioHalt(root).halted, true, "vencer não limpa a parada");
      rmSync(root, { recursive: true, force: true });
    });

    it("#10118: ciclo atual diferente do gravado na parada => vencida mesmo dentro do limite de dias", async () => {
      const root = freshRoot();
      writeClariceEnvioHalt(root, staleHalt({ cycle: "2606-07", since: "2026-08-11T22:00:00.000Z" }));
      const { exec } = makeFakeExec({});
      const r = await runEnvio(
        baseDeps(root, { exec, now: () => new Date("2026-08-12T22:00:00.000Z"), readHalt: () => readClariceEnvioHalt(root) }),
      );
      assert.equal(r.reportId, "envio-260812-fila-insuficiente-vencida");
      assert.match(r.reportMarkdown, /ciclo mudou desde a parada \(2606-07 → 2607-08\)/);
      rmSync(root, { recursive: true, force: true });
    });

    it("#10096: parada ilegível em disco conta como ATIVA (lado seguro)", async () => {
      const root = freshRoot();
      mkdirSync(resolve(root, "data"), { recursive: true });
      writeFileSync(resolve(root, "data", "clarice-envio-halt.json"), "{ corrompido", "utf8");
      const { exec, calls } = makeFakeExec({});
      const r = await runEnvio(baseDeps(root, { exec, readHalt: () => readClariceEnvioHalt(root) }));
      assert.equal(r.code, 0);
      // #10121 — ilegível é VENCIDA de imediato (alarme), não -pendente (OK):
      // senão a rampa ficaria parada todo dia sem ninguém ser avisado.
      assert.match(r.reportId, /-fila-insuficiente-vencida$/);
      assert.equal(classifyEnvioReportId(r.reportId, r.reportId.slice("envio-".length, "envio-".length + 6)), "alarm");
      assert.match(r.reportMarkdown, /parada VENCIDA \(arquivo de parada ilegível \(/);
      assert.equal(calls.length, 0);
      rmSync(root, { recursive: true, force: true });
    });

    it("#10096: --volume N (número confirmado pelo editor) passa pela parada, mas NÃO a limpa", async () => {
      const root = freshRoot();
      writeClariceEnvioHalt(root, {
        kind: "fila-insuficiente",
        since: "2026-08-10T22:00:00.000Z",
        reportId: "envio-260810",
        cycle: CYCLE,
        queueAvailable: 10,
        desiredVolume: 3450,
        baseVolume: 3005,
      });
      const { exec, calls } = makeFakeExec(goldenHandlers());
      const r = await runEnvio(baseDeps(root, { exec, readHalt: () => readClariceEnvioHalt(root) }), { volume: 3000 });
      assert.ok(calls.some((c) => c.script === "scripts/clarice-plan-wave.ts"), "caminho manual segue");
      assert.match(r.reportMarkdown, /seguindo só porque esta rodada é manual \(--volume 3000\)/);
      assert.equal(readClariceEnvioHalt(root).halted, true, "parada continua gravada");
      rmSync(root, { recursive: true, force: true });
    });

    it("freio STOP => volume final 0, nada agendado (code 0)", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec(
        goldenHandlers({ risk: { brake: { level: "stop", reasons: ["hard bounce estourou"], maxUtil: 1.2 }, step: 0 } }),
      );
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0);
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-build-segment.ts"));
      rmSync(root, { recursive: true, force: true });
    });

    it("#5399 achado 2: spamSignal indeterminate => relatório destaca a leitura cega, separada da linha genérica do freio", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec(
        goldenHandlers({
          risk: {
            spamSignal: { source: "indeterminate", ratePct: null },
            brake: { level: "hold", reasons: ["spam (Postmaster): sem leitura confiável — assume 70% do limiar de 0,30%"], maxUtil: 0.7 },
          },
        }),
      );
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.match(r.reportMarkdown, /SEM LEITURA CONFIÁVEL \(indeterminate\)/);
      rmSync(root, { recursive: true, force: true });
    });

    it("#5399 achado 2: spamSignal postmaster (leitura confiável) => SEM a linha de destaque", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec(goldenHandlers());
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.doesNotMatch(r.reportMarkdown, /SEM LEITURA CONFIÁVEL/);
      rmSync(root, { recursive: true, force: true });
    });

    it("lock detido por outra rodada => aborta ANTES do Passo 1 (code 4, abort seguro), zero exec, guard #4765", async () => {
      // Fecha o gap de teste do pr-test-analyzer: a trava de concorrência
      // (scripts/lib/clarice-envio-lock.ts) existe especificamente pra
      // prevenir o incidente real do #4765 (52/1.963 contatos escaparam do
      // dedup por escrita concorrente) — mas nunca tinha teste de ponta a
      // ponta confirmando que runEnvio de fato respeita o lock.
      //
      // #5826: code 4 (não 1) — este abort é SEGURO (lock já travado por
      // outra sessão, nunca tocou Brevo), distinto de uma falha genuína.
      // `Diaria-Clarice-Envio` (scheduled-tasks.ts) marca 4 em
      // `successExitCodes` pra o alarme de units systemd falhas não disparar
      // falso-positivo em cima disto.
      const root = freshRoot();
      acquireEnvioLock(root, CYCLE, "sessao-manual-concorrente", new Date(NOW.getTime() - 60_000));
      const { exec, calls } = makeFakeExec({ "scripts/clarice-check-derived-stale.ts": textResult("fresh") });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 4);
      assert.match(r.reportMarkdown, /concorrente/);
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-plan-wave.ts"), "lock detido aborta ANTES de qualquer chamada de rede");
      rmSync(root, { recursive: true, force: true });
    });
  });

  describe("runEnvio — chave de onda já ocupada por manifest local (#9333)", () => {
    it("REGRESSÃO: retry com manifest já importado/agendado => aborta exit 1, sem split nem import (nunca pula p/ d+1)", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec(goldenHandlers());
      const r = await runEnvio(
        baseDeps(root, { exec, waveManifestExists: (_c, key) => key === "d12-qua12" }),
      );
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.equal(calls.some((c) => c.script === "scripts/clarice-split-group-cells.ts"), false);
      assert.match(r.reportMarkdown, /--wave N explícito/);
      rmSync(root, { recursive: true, force: true });
    });

    it("falha do split dentro do run => exit 1 (nunca 0)", async () => {
      const root = freshRoot();
      const h = goldenHandlers();
      h["scripts/clarice-split-group-cells.ts"] = { code: 1, stdout: "", stderr: "manifest já existe" };
      const { exec } = makeFakeExec(h);
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 1);
      rmSync(root, { recursive: true, force: true });
    });
  });

  describe("rollback de sent-or-queued quando o import falha (#9761)", () => {
    // Regressão: import falhou (Brevo 405 "list creation limit") DEPOIS do
    // build-segment reservar a seleção → 43k contatos presos no ciclo 2609-10.
    it("falha do import devolve a seleção à fila e segue exit 1, sem criar campanha", async () => {
      const root = freshRoot();
      const h = goldenHandlers();
      h["scripts/clarice-import-waves.ts"] = {
        code: 1,
        stdout: "",
        stderr: 'Error: Brevo API POST /contacts/lists falhou (405): {"message":"You have reached your list creation limit"}',
      };
      const { exec, calls } = makeFakeExec(h);
      const released: string[] = [];
      const r = await runEnvio(
        baseDeps(root, {
          exec,
          releaseWaveSelection: (cycle) => {
            released.push(cycle);
            return 18700;
          },
        }),
      );
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.deepEqual(released, [CYCLE]);
      assert.match(r.reportMarkdown, /18700 contato\(s\) devolvido\(s\) à fila/);
      assert.equal(calls.some((c) => c.script === "scripts/clarice-schedule-group.ts"), false);
      rmSync(root, { recursive: true, force: true });
    });

    it("falha do split também dispara o rollback; rollback que lança vira aviso sem mascarar o erro original", async () => {
      const root = freshRoot();
      const h = goldenHandlers();
      h["scripts/clarice-split-group-cells.ts"] = { code: 1, stdout: "", stderr: "boom" };
      const { exec } = makeFakeExec(h);
      const r = await runEnvio(
        baseDeps(root, {
          exec,
          releaseWaveSelection: () => {
            throw new Error("disco cheio");
          },
        }),
      );
      assert.equal(r.code, 1);
      assert.match(r.reportMarkdown, /rollback de sent-or-queued\.json também falhou \(disco cheio\)/);
      assert.match(r.reportMarkdown, /clarice-split-group-cells falhou/);
      rmSync(root, { recursive: true, force: true });
    });

    it("falha do build-segment (antes da seleção existir) NÃO dispara o rollback", async () => {
      const root = freshRoot();
      const h = goldenHandlers();
      h["scripts/clarice-build-segment.ts"] = { code: 1, stdout: "", stderr: "0 selecionados" };
      const { exec } = makeFakeExec(h);
      let called = false;
      const r = await runEnvio(baseDeps(root, { exec, releaseWaveSelection: () => ((called = true), 0) }));
      assert.equal(r.code, 1);
      assert.equal(called, false);
      rmSync(root, { recursive: true, force: true });
    });

    it("releaseWaveSelectionIn (implementação real): tira daily.csv de sent-or-queued, rotula o history e grava -released.json", () => {
      const segDir = mkdtempSync(join(tmpdir(), "release-wave-"));
      appendSentOrQueuedEmails(segDir, CYCLE, "daily", ["a@x.com", "b@x.com", "outro@x.com"]);
      writeFileSync(resolve(segDir, "daily.csv"), "email,NOME\na@x.com,A\nB@x.com,B\n");
      assert.equal(releaseWaveSelectionIn(segDir, CYCLE, "d1-sab03"), 2);
      const after = JSON.parse(readFileSync(sentOrQueuedFilePath(segDir), "utf8"));
      assert.deepEqual(after.emails, ["outro@x.com"]);
      assert.equal(after.history.at(-1).group, "rollback-d1-sab03");
      assert.equal(isWaveReleased(segDir, "d1-sab03"), true);
      rmSync(segDir, { recursive: true, force: true });
    });

    it("import OK não chama releaseWaveSelection", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec(goldenHandlers());
      let called = false;
      await runEnvio(baseDeps(root, { exec, releaseWaveSelection: () => ((called = true), 0) }));
      assert.equal(called, false);
      rmSync(root, { recursive: true, force: true });
    });
  });

  describe("summarizeStderr (#9506)", () => {
    it("stack longo preserva a mensagem inicial do erro, não só o rabo de frames", () => {
      const stderr = ["Error: Brevo POST /contacts/lists falhou: 400 duplicate_parameter", ...Array.from({ length: 10 }, (_, i) => `    at frame${i}`)].join("\n");
      const out = summarizeStderr(stderr);
      assert.match(out, /^Error: Brevo POST .*duplicate_parameter/);
      assert.match(out, /frame9/);
      assert.doesNotMatch(out, /frame2\b/);
    });
    it("stderr curto fica intacto e vazio vira (sem stderr)", () => {
      assert.equal(summarizeStderr("a\nb"), "a | b");
      assert.equal(summarizeStderr("  \n"), "(sem stderr)");
    });
  });

  describe("runEnvio — caminho feliz completo", () => {
    it("travar (1 célula): monta a onda e agenda com sucesso (code 0)", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec(goldenHandlers());
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);

      const create = calls.find((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--create"));
      assert.ok(create, "deveria ter chamado --create");
      assert.ok(create!.args.includes("--subject"));
      assert.equal(create!.args[create!.args.indexOf("--subject") + 1], "Assunto travado", "assunto herdado da onda anterior, nunca digitado");
      assert.ok(!create!.args.includes("--key"), "travar (sem célula) não precisa de --key");

      const schedule = calls.filter((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--schedule") && !c.args.includes("--create"));
      assert.equal(schedule.length, 1, "1 célula = 1 chamada --schedule");

      // Achado do pr-test-analyzer no review da PR: verificar SÓ que o script
      // foi chamado não pega um --budget/--no-cells invertido num refactor
      // futuro — checar os argumentos exatos de cada sub-script do Passo 6.
      // Volume esperado: baseVolume 3005 × (1 + step 0.15) = round(3455,75) = 3456
      // (sem cap de fila/crédito nesta fixture, ambos bem acima).
      const segment = calls.find((c) => c.script === "scripts/clarice-build-segment.ts");
      assert.ok(segment);
      // #7234: `--send-date` entra aqui porque o cutoff "já recebeu neste mês"
      // tem que derivar da data em que a onda SAI (SEND_DATE = NOW+1), não do
      // ciclo (resolvido pela data de EXECUÇÃO) — senão o 1º envio do mês herda
      // a janela do mês anterior e não reseta a fila.
      assert.deepEqual(segment!.args, [
        "--daily",
        "--cycle",
        CYCLE,
        "--budget",
        "3456",
        "--send-date",
        SEND_DATE,
      ]);

      const split = calls.find((c) => c.script === "scripts/clarice-split-group-cells.ts");
      assert.ok(split);
      assert.ok(split!.args.includes("--no-cells"), "travar => 1 lista só, --no-cells presente");
      assert.deepEqual(split!.args, ["--cycle", CYCLE, "--wave", "12", "--date", SEND_DATE, "--from", "segments/daily.csv", "--no-cells"]);

      const importCall = calls.find((c) => c.script === "scripts/clarice-import-waves.ts");
      assert.ok(importCall);
      assert.deepEqual(importCall!.args, ["--cycle", CYCLE, "--group", "d12-qua12", "--label", `${CYCLE} d12-qua12`, "--execute"]);

      // #7880 — auditoria pós-montagem: roda DEPOIS do import (o CSV já
      // existe), com `--group daily` (mesmo grupo do `--daily` do Passo 6,
      // não a chave da onda/célula) e `--month` derivado de `sendDate`
      // (#7234 — nunca do ciclo, que pode discordar na virada do mês).
      const auditCall = calls.find((c) => c.script === "scripts/audit-wave-no-duplicate-sends.ts");
      assert.ok(auditCall, "deveria ter rodado a auditoria pós-montagem (#7880)");
      assert.deepEqual(auditCall!.args, ["--cycle", CYCLE, "--group", "daily", "--month", "2026-08", "--json"]);
      assert.ok(calls.indexOf(auditCall!) > calls.indexOf(importCall!), "auditoria roda DEPOIS do import (#7880)");
      assert.ok(r.reportMarkdown.includes("nenhuma colisão"), "sem colisão na fixture default => relatório confirma");
      rmSync(root, { recursive: true, force: true });
    });

    // #7880 — REGRESSÃO: a issue original era "o guard existe mas nunca é
    // chamado" (script + lógica pura entregues, zero call site real). Este
    // teste prova a conexão: uma colisão relatada pelo script de auditoria
    // aparece no relatório da rodada, NOME + LISTA + CAMPANHA, e NÃO aborta
    // a rodada (decisão do editor: não-bloqueante nesta 1ª versão).
    it("#7880: auditoria pós-montagem acha colisão => relatório NOMEIA o contato/lista/campanha, rodada SEGUE (code 0)", async () => {
      const root = freshRoot();
      const handlers = goldenHandlers();
      handlers["scripts/audit-wave-no-duplicate-sends.ts"] = {
        code: 2,
        stdout: JSON.stringify({
          cycle: CYCLE,
          group: "daily",
          month: "2026-08",
          checked: 3456,
          collisions: [
            {
              email: "colidiu@example.com",
              listIds: ["77"],
              campaigns: [{ id: 900123, name: "Ciclo 2607-08 · onda d9", status: "sent", date: "2026-08-09T09:00:00.000Z" }],
            },
          ],
        }),
        stderr: "",
      };
      const { exec } = makeFakeExec(handlers);
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(r.reportMarkdown.includes("colidiu@example.com"), "e-mail em colisão nomeado no relatório");
      assert.ok(r.reportMarkdown.includes("lista(s) 77"), "lista em colisão nomeada no relatório");
      assert.ok(r.reportMarkdown.includes("900123"), "campanha em colisão nomeada no relatório");
      assert.ok(r.reportMarkdown.includes("NÃO-BLOQUEANTE") || r.reportMarkdown.includes("AUDITORIA"), "relatório sinaliza que é a checagem #7880");
      rmSync(root, { recursive: true, force: true });
    });

    it("#7880: auditoria pós-montagem FALHA (exit 1 — cota baixa/rede) => rodada SEGUE (code 0), aviso no relatório, nunca aborta", async () => {
      const root = freshRoot();
      const handlers = goldenHandlers();
      handlers["scripts/audit-wave-no-duplicate-sends.ts"] = {
        code: 1,
        stdout: "",
        stderr: "❌ cota de campanhas da Brevo abaixo da reserva — tente novamente após o reset horário.",
      };
      const { exec } = makeFakeExec(handlers);
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(r.reportMarkdown.includes("NÃO EXECUTADA"), "relatório avisa que a auditoria não rodou, sem abortar a onda");
      rmSync(root, { recursive: true, force: true });
    });

    // #7880 self-review (finding 1/2): exit 0/2 com stdout ILEGÍVEL não é o
    // mesmo que "0 colisões confirmadas" — trata como NÃO EXECUTADA (mesmo
    // texto do branch de erro), nunca como "✅ ... nenhuma colisão" (falsa
    // tranquilização, achado #2038).
    it("#7880: auditoria pós-montagem sai code 0 com stdout ilegível => relatório avisa NÃO EXECUTADA, nunca afirma 'nenhuma colisão'", async () => {
      const root = freshRoot();
      const handlers = goldenHandlers();
      handlers["scripts/audit-wave-no-duplicate-sends.ts"] = {
        code: 0,
        stdout: "not valid json{{{",
        stderr: "",
      };
      const { exec } = makeFakeExec(handlers);
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(r.reportMarkdown.includes("NÃO EXECUTADA"), "relatório avisa que a auditoria não foi de fato verificada");
      assert.ok(!r.reportMarkdown.includes("nenhuma colisão"), "nunca afirma 'nenhuma colisão' sem ter parseado o resultado");
      rmSync(root, { recursive: true, force: true });
    });

    // -----------------------------------------------------------------------
    // #6958 (achados 7/8 do review da PR #6958): a janela de 30d (acelerador)
    // tinha rate/utilização calculada e DESCARTADA — o relatório agora
    // reporta os dois. Findings 7/8 existem porque o sinal de risco da janela
    // de 30d tinha ficado invisível; um teste que só grepasse a palavra
    // "acelerador" (ou "30d") passaria contra uma linha que imprime zeros —
    // por isso as asserções abaixo pinam os NÚMEROS reais da fixture, não só
    // um rótulo. Regra do editor: a visibilidade É o fix, então é a
    // visibilidade que precisa ficar pinada.
    // -----------------------------------------------------------------------

    it("#6958: janela de 30d saudável => relatório cita a taxa/sent REAIS da fixture, não um rótulo genérico", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec(goldenHandlers());
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(
        r.reportMarkdown.includes("acelerador"),
        `relatório deveria nomear a janela de 30d (acelerador); reportMarkdown=${r.reportMarkdown}`,
      );
      // healthyRisk().accelWindow: hardBounceRatePct 0.2 => "0.20%"; sent 50000.
      // Se alguém reescrever a linha pra imprimir 0 (regressão dos achados
      // 7/8 — o cálculo volta a ser jogado fora), estes dois números somem
      // do relatório mesmo que a palavra "acelerador" continue lá.
      assert.ok(
        r.reportMarkdown.includes("0.20%"),
        `relatório deveria citar a taxa real de hard bounce da janela de 30d (fixture=0.2%), não zero; reportMarkdown=${r.reportMarkdown}`,
      );
      assert.ok(
        r.reportMarkdown.includes("50000"),
        `relatório deveria citar o sent real da janela de 30d (fixture=50000), não um valor fabricado; reportMarkdown=${r.reportMarkdown}`,
      );
      rmSync(root, { recursive: true, force: true });
    });

    it("#6958: accelWindow sem NENHUM envio (sent: 0, via riskUtilization real) => relatório avisa, sem abortar", async () => {
      const root = freshRoot();
      // Driblando a fixture pelo `sent: 0` — nunca setando `sufficientData`
      // à mão — e computando a utilização com a MESMA função pura que
      // `clarice-envio-risk.ts` chama em produção (`riskUtilization`). Isso
      // pina a fiação real ("sent 0 => sufficientData false"), não só o
      // branch do relatório que lê a flag já pronta.
      const accelRiskEmpty: RiskMetrics = { hardBounceRatePct: 0, bounceRatePct: 0, unsubRatePct: 0, sent: 0, delivered: 0 };
      const spamOk: SpamSignalLike = { source: "postmaster", ratePct: 0.05 };
      const utilization = riskUtilization(accelRiskEmpty, spamOk);
      assert.equal(
        utilization.sufficientData,
        false,
        "sanity: riskUtilization real confirma que sent=0 produz sufficientData=false — se isto falhar, o teste abaixo não estaria testando o cenário que promete",
      );
      const { exec } = makeFakeExec(
        goldenHandlers({
          risk: {
            accelWindow: {
              sampleDays: 0,
              sent: 0,
              delivered: 0,
              hardBounceRatePct: 0,
              bounceRatePct: 0,
              unsubRatePct: 0,
              utilization,
            },
          },
        }),
      );
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(
        r.reportMarkdown.includes("⚠️  sem NENHUM envio na janela de 30 dias"),
        `relatório deveria avisar sobre accelWindow sem dado (canal dormente reativado); reportMarkdown=${r.reportMarkdown}`,
      );
      rmSync(root, { recursive: true, force: true });
    });

    // -----------------------------------------------------------------------
    // #5395 — reconciliação: clarice-build-segment.ts corta silenciosamente
    // (`ordered.slice(0, budget)`, --group não suporta --exact-budget) quando
    // a fila real pós-guards é menor que `decision.volume` — sem esta checagem
    // a rodada declara sucesso (code 0) e o relatório fica 100% verde mesmo
    // com a onda saindo menor que o planejado (achado ao vivo 260816).
    // -----------------------------------------------------------------------

    it("#5395: clarice-build-segment devolve MENOS que o budget => relatório registra RECONCILIAÇÃO, sem abortar a rodada", async () => {
      const root = freshRoot();
      // baseVolume 3005 × (1+0.15) = 3456 (mesma conta do teste "caminho
      // feliz" acima) — a fila real só entregou 2000, bem menos.
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-build-segment.ts": jsonResult({ selected: 2000, cycle: CYCLE, group: "daily" }),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(
        r.reportMarkdown.includes("RECONCILIAÇÃO"),
        `relatório deveria registrar a divergência 2000×3456; reportMarkdown=${r.reportMarkdown}`,
      );
      assert.ok(r.reportMarkdown.includes("2000") && r.reportMarkdown.includes("3456"));
      const segment = calls.find((c) => c.script === "scripts/clarice-build-segment.ts");
      assert.ok(segment, "a rodada ainda deve chamar clarice-build-segment normalmente (reconciliação não bloqueia)");
      rmSync(root, { recursive: true, force: true });
    });

    it("#5395: clarice-build-segment devolve exatamente o budget => relatório NÃO menciona RECONCILIAÇÃO", async () => {
      const root = freshRoot();
      // budget real desta fixture é 3456 (baseVolume 3005 × (1+0,15)) — o
      // default de goldenHandlers (`selected: proposal.volumes.baseVolume`,
      // 3005) diverge de propósito nos OUTROS testes (nunca é lido por eles);
      // aqui a asserção depende disso, então fixamos `selected` = budget.
      const { exec } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-build-segment.ts": jsonResult({ selected: 3456, cycle: CYCLE, group: "daily" }),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(!r.reportMarkdown.includes("RECONCILIAÇÃO"), r.reportMarkdown);
      rmSync(root, { recursive: true, force: true });
    });

    // -----------------------------------------------------------------------
    // #5055 — estado durável do teste A/B/C no orquestrador
    // -----------------------------------------------------------------------

    it("#5055: teste ENCERRADO => assunto do estado vence a herança, e a onda sai com --no-cells", async () => {
      // `metric: "nenhuma"` não é detalhe do fixture: é a ASSINATURA do ramo
      // `lockedSubject` de `recommendAbcAction`, e é justamente o que o guard
      // bidirecional compara contra o estado. Um `travar` com `metric:
      // "clique"` (calculado) junto de um estado encerrado é a divergência que
      // o guard existe pra pegar — testada logo abaixo.
      const root = freshRoot();
      const proposal = goldenProposal({
        abc: { action: "travar", metric: "nenhuma", winner: null, caveats: [], rationale: "assunto travado em ciclos anteriores" },
      });
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
      });
      const r = await runEnvio(
        baseDeps(root, { exec, readAbcState: () => abcEncerrado("Assunto travado pelo editor") }),
      );
      assert.equal(r.code, 0, r.reportMarkdown);

      const create = calls.find((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--create"));
      assert.equal(
        create!.args[create!.args.indexOf("--subject") + 1],
        "Assunto travado pelo editor",
        "o assunto do ESTADO vence o herdado da onda anterior ('Assunto travado')",
      );
      assert.ok(!create!.args.includes("--key"), "onda única não precisa de --key (simetria com o teste 'travar (1 célula)')");
      const split = calls.find((c) => c.script === "scripts/clarice-split-group-cells.ts");
      assert.ok(split!.args.includes("--no-cells"), "teste encerrado => 1 lista só");
      assert.match(r.reportMarkdown, /ENCERRADO/, "o relatório precisa dizer de onde veio a decisão (item 5 da #5055)");
      assert.match(
        r.reportMarkdown,
        /encerrado no chat/,
        "o MOTIVO registrado pelo editor precisa chegar ao relatório verbatim, não só a palavra ENCERRADO",
      );
      rmSync(root, { recursive: true, force: true });
    });

    it("#14732: assunto travado no estado diferente do assunto do ciclo => aviso no relatório, onda segue com o do estado", async () => {
      const proposal = goldenProposal({
        abc: { action: "travar", metric: "nenhuma", winner: null, caveats: [], rationale: "assunto travado" },
      });
      for (const [cycleSubject, expectWarning] of [["Assunto do ciclo novo", true], ["Assunto travado", false]] as const) {
        const root = freshRoot();
        const { exec, calls } = makeFakeExec({ ...goldenHandlers(), "scripts/clarice-plan-wave.ts": jsonResult(proposal) });
        const r = await runEnvio(
          baseDeps(root, {
            exec,
            readAbcState: () => abcEncerrado("Assunto travado"),
            resolveLatestCycle: () => ({ cycle: CYCLE, subject: cycleSubject, fallback: false, checked: [] }) as ResolveLatestMonthlyCycleResult,
          }),
        );
        assert.equal(r.code, 0, r.reportMarkdown);
        assert.equal(/difere do assunto resolvido para o ciclo/.test(r.reportMarkdown), expectWarning, cycleSubject);
        const create = calls.find((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--create"));
        assert.equal(create!.args[create!.args.indexOf("--subject") + 1], "Assunto travado", "o estado segue sendo o assunto enviado");
        rmSync(root, { recursive: true, force: true });
      }
    });

    // -----------------------------------------------------------------------
    // #5140 — teste de HORÁRIO no orquestrador
    // -----------------------------------------------------------------------

    it("#5140: sem data/clarice-hour-test.json, NADA muda — o no-op é o claim central da PR", async () => {
      // Se este teste quebrar, a feature deixou de ser desligada por default e
      // passou a mexer numa onda real de ~4.000 destinatários sem ninguém ter
      // ligado nada.
      const root = freshRoot();
      const proposal = goldenProposal({
        abc: { action: "travar", metric: "nenhuma", winner: null, caveats: [], rationale: "assunto travado" },
      });
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
      });
      const r = await runEnvio(baseDeps(root, { exec, readAbcState: () => abcEncerrado("Assunto travado") }));
      assert.equal(r.code, 0, r.reportMarkdown);

      const split = calls.find((c) => c.script === "scripts/clarice-split-group-cells.ts");
      assert.ok(split!.args.includes("--no-cells"), "sem teste de horário => 1 lista só, como antes");
      assert.ok(!split!.args.includes("--hour-cells"), "--hour-cells não pode aparecer com o teste inativo");
      assert.ok(!/teste de horário/i.test(r.reportMarkdown), "nada sobre horário no relatório quando o teste está inativo");

      const creates = calls.filter((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--create"));
      assert.equal(creates.length, 1, "1 campanha, como sempre");
      assert.equal(
        creates[0].args[creates[0].args.indexOf("--schedule-at") + 1],
        `${SEND_DATE}T09:00:00.000Z`,
        "horário canônico 06:00 BRT preservado",
      );
      rmSync(root, { recursive: true, force: true });
    });

    it("#5140: teste ATIVO com A/B/C travado => 2 células, MESMO assunto, horários distintos", async () => {
      const root = freshRoot();
      writeFileSync(
        resolve(root, "data", "clarice-hour-test.json"),
        JSON.stringify({ status: "ativo", hoursBrt: [6, 10], startedAt: "2026-08-13T00:00:00.000Z", startedBy: "editor" }),
        "utf8",
      );
      const proposal = goldenProposal({
        abc: { action: "travar", metric: "nenhuma", winner: null, caveats: [], rationale: "assunto travado" },
      });
      const scheduleGroupHandler = (args: string[]) => {
        const key = args[args.indexOf("--key") + 1] ?? "?";
        if (args.includes("--create")) return jsonResult({ key, listId: 1, campaignId: 1, phase: "create", status: "draft" });
        return jsonResult({ key, listId: 1, campaignId: 1, phase: "schedule", status: "scheduled" });
      };
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
        "scripts/clarice-schedule-group.ts": scheduleGroupHandler,
      });
      const r = await runEnvio(baseDeps(root, { exec, readAbcState: () => abcEncerrado("Assunto travado") }));
      assert.equal(r.code, 0, r.reportMarkdown);

      const split = calls.find((c) => c.script === "scripts/clarice-split-group-cells.ts");
      assert.equal(split!.args[split!.args.indexOf("--hour-cells") + 1], "6,10");
      assert.ok(!split!.args.includes("--no-cells"), "--no-cells e --hour-cells são mutuamente exclusivos");

      const creates = calls.filter((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--create"));
      assert.equal(creates.length, 2, "um --create por braço");
      const horarios = creates.map((c) => c.args[c.args.indexOf("--schedule-at") + 1]);
      assert.deepEqual(horarios, [`${SEND_DATE}T09:00:00.000Z`, `${SEND_DATE}T13:00:00.000Z`], "06:00 e 10:00 BRT");
      const assuntos = new Set(creates.map((c) => c.args[c.args.indexOf("--subject") + 1]));
      assert.equal(assuntos.size, 1, "assunto IDÊNTICO nos dois braços — senão o teste mede duas variáveis");
      const keys = creates.map((c) => c.args[c.args.indexOf("--key") + 1]);
      assert.deepEqual(keys, ["d12-qua12-H06", "d12-qua12-H10"]);
      rmSync(root, { recursive: true, force: true });
    });

    // -----------------------------------------------------------------------
    // #9308 — teste A/B de CONTEÚDO (caixa) via ab-test.json
    // -----------------------------------------------------------------------

    const AB_TEST = { label: "caixa", arms: { a: "/x/caixa-a.html", b: "/x/caixa-b.html" } };
    const travadoProposal = () =>
      goldenProposal({ abc: { action: "travar", metric: "nenhuma", winner: null, caveats: [], rationale: "assunto travado" } });
    const perKeyScheduleGroup = (args: string[]) => {
      const key = args[args.indexOf("--key") + 1] ?? "?";
      if (args.includes("--create")) return jsonResult({ key, listId: 1, campaignId: 1, phase: "create", status: "draft" });
      return jsonResult({ key, listId: 1, campaignId: 1, phase: "schedule", status: "scheduled" });
    };

    it("#9308: ab-test.json presente => onda dividida em VA/VB, mesmo assunto e MESMO horário", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(travadoProposal()),
        "scripts/clarice-schedule-group.ts": perKeyScheduleGroup,
      });
      const seen: string[] = [];
      const r = await runEnvio(
        baseDeps(root, {
          exec,
          readAbcState: () => abcEncerrado("Assunto travado"),
          readAbTest: (c: string) => {
            seen.push(c);
            return AB_TEST;
          },
        }),
      );
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.deepEqual(seen, [CYCLE], "config lida pro ciclo do envio");

      const split = calls.find((c) => c.script === "scripts/clarice-split-group-cells.ts");
      assert.ok(split!.args.includes("--variant-cells"));
      assert.ok(!split!.args.includes("--no-cells"), "--variant-cells e --no-cells são exclusivos");

      const creates = calls.filter((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--create"));
      assert.deepEqual(creates.map((c) => c.args[c.args.indexOf("--key") + 1]), ["d12-qua12-VA", "d12-qua12-VB"]);
      assert.equal(new Set(creates.map((c) => c.args[c.args.indexOf("--subject") + 1])).size, 1, "mesmo assunto");
      assert.equal(new Set(creates.map((c) => c.args[c.args.indexOf("--schedule-at") + 1])).size, 1, "mesmo horário");
      const schedules = calls.filter((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--schedule"));
      assert.equal(schedules.length, 2, "os dois braços são agendados");
      assert.match(r.reportMarkdown, /teste A\/B de CONTEÚDO ativo \("caixa"\)/);
      rmSync(root, { recursive: true, force: true });
    });

    it("#9308: sem ab-test.json (readAbTest => null) nada muda — onda única com --no-cells", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(travadoProposal()),
      });
      const r = await runEnvio(baseDeps(root, { exec, readAbcState: () => abcEncerrado("Assunto travado"), readAbTest: () => null }));
      assert.equal(r.code, 0, r.reportMarkdown);
      const split = calls.find((c) => c.script === "scripts/clarice-split-group-cells.ts");
      assert.ok(split!.args.includes("--no-cells"));
      assert.ok(!split!.args.includes("--variant-cells"));
      rmSync(root, { recursive: true, force: true });
    });

    it("#9308: ab-test.json + teste de HORÁRIO ativo => aborta antes de montar/agendar", async () => {
      const root = freshRoot();
      writeFileSync(
        resolve(root, "data", "clarice-hour-test.json"),
        JSON.stringify({ status: "ativo", hoursBrt: [6, 10], startedAt: "2026-08-13T00:00:00.000Z", startedBy: "editor" }),
        "utf8",
      );
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(travadoProposal()),
      });
      const r = await runEnvio(
        baseDeps(root, { exec, readAbcState: () => abcEncerrado("Assunto travado"), readAbTest: () => AB_TEST }),
      );
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-split-group-cells.ts"), "nada dividido");
      // #9314 — abortar ANTES do build-segment: ele grava sent-or-queued.json.
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-build-segment.ts"), "build-segment não pode rodar antes da validação do ab-test");
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-schedule-group.ts"), "nada criado/agendado");
      rmSync(root, { recursive: true, force: true });
    });

    it("#9308: ab-test.json + A/B/C de assunto ABERTO => aborta antes de montar/agendar", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(
          goldenProposal({ abc: { action: "continuar", metric: "abertura", winner: null, caveats: [], rationale: "em curso" } }),
        ),
      });
      const r = await runEnvio(baseDeps(root, { exec, readAbTest: () => AB_TEST }));
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-split-group-cells.ts"), "nada dividido");
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-schedule-group.ts"), "nada criado/agendado");
      rmSync(root, { recursive: true, force: true });
    });

    it("#9308: ab-test.json inválido (readAbTest lança) => aborta, nunca cai em silêncio no HTML default", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(travadoProposal()),
      });
      const r = await runEnvio(
        baseDeps(root, {
          exec,
          readAbcState: () => abcEncerrado("Assunto travado"),
          readAbTest: () => {
            throw new Error("ab-test.json: \"label\" obrigatório");
          },
        }),
      );
      assert.equal(r.code, 1, r.reportMarkdown);
      // #9314 — abortar ANTES do build-segment: ele grava sent-or-queued.json.
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-build-segment.ts"), "build-segment não pode rodar antes da validação do ab-test");
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-schedule-group.ts"));
      rmSync(root, { recursive: true, force: true });
    });

    it("#5140: teste ATIVO com A/B/C ABERTO => horário PULADO com aviso, nunca 3×N células", async () => {
      // Duas dimensões na mesma onda fragmentariam a base e confundiriam os
      // efeitos. O guard tem que PULAR e dizer por quê — pular calado seria
      // indistinguível de a feature não existir.
      const root = freshRoot();
      writeFileSync(
        resolve(root, "data", "clarice-hour-test.json"),
        JSON.stringify({ status: "ativo", hoursBrt: [6, 10], startedAt: "2026-08-13T00:00:00.000Z", startedBy: "editor" }),
        "utf8",
      );
      // A/B/C aberto => a onda sai com 3 células, então o handler precisa
      // responder N vezes (mesma forma do teste "continuar (3 células)").
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        // `goldenProposal()` default é `travar` — aqui o ponto é justamente o
        // A/B/C EM CURSO, então a ação precisa ser explícita.
        "scripts/clarice-plan-wave.ts": jsonResult(
          goldenProposal({
            abc: { action: "continuar", metric: "abertura", winner: null, caveats: [], rationale: "teste em curso" },
            // `continuar` exige assunto herdável por célula — mesmo fixture do
            // teste "continuar (3 células)" logo abaixo.
            state: {
              cycle: CYCLE,
              waves: [
                wave({ key: "d11-ter11-A", subject: "Sub A" }),
                wave({ key: "d11-ter11-B", subject: "Sub B" }),
                wave({ key: "d11-ter11-C", subject: "Sub C" }),
              ],
              volumeSum: 1, volumeComplete: true, sentCount: 3, scheduledCount: 0, unscopedCount: 0,
            },
            waves: [{ n: 12, date: SEND_DATE, scheduledAt: `${SEND_DATE}T09:00:00.000Z`, volume: 3450, keys: ["d12-qua12-A", "d12-qua12-B", "d12-qua12-C"] }],
          }),
        ),
        "scripts/clarice-schedule-group.ts": (args: string[]) => {
          const key = args[args.indexOf("--key") + 1] ?? "?";
          if (args.includes("--create")) return jsonResult({ key, listId: 1, campaignId: 1, phase: "create", status: "draft" });
          return jsonResult({ key, listId: 1, campaignId: 1, phase: "schedule", status: "scheduled" });
        },
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);

      const split = calls.find((c) => c.script === "scripts/clarice-split-group-cells.ts");
      assert.ok(!split!.args.includes("--hour-cells"), "A/B/C aberto => teste de horário não entra");
      assert.match(r.reportMarkdown, /teste de horário ATIVO mas o A\/B\/C/i, "o relatório precisa dizer por que pulou");
      rmSync(root, { recursive: true, force: true });
    });

    it("#5140: estado corrompido => segue SEM teste de horário e AVISA", async () => {
      const root = freshRoot();
      writeFileSync(resolve(root, "data", "clarice-hour-test.json"), "{ nao é json", "utf8");
      const proposal = goldenProposal({
        abc: { action: "travar", metric: "nenhuma", winner: null, caveats: [], rationale: "assunto travado" },
      });
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
      });
      const r = await runEnvio(baseDeps(root, { exec, readAbcState: () => abcEncerrado("Assunto travado") }));
      assert.equal(r.code, 0, r.reportMarkdown);
      const split = calls.find((c) => c.script === "scripts/clarice-split-group-cells.ts");
      assert.ok(split!.args.includes("--no-cells"), "fail-soft aponta pro lado que NÃO divide a onda");
      assert.match(r.reportMarkdown, /estado do teste de horário ilegível/i);
      rmSync(root, { recursive: true, force: true });
    });

    it('#5055: estado ENCERRADO + planejador devolvendo "iniciar" => ABORTA com diagnóstico, não pausa em silêncio', async () => {
      // Achado HIGH do silent-failure-hunter no review da PR #5057: o ramo
      // `iniciar` retornava code 0 ANTES do guard, e `iniciar` é justamente o
      // que `recommendAbcAction` devolve quando o lock não foi aplicado E o
      // ciclo ainda não tem 2 células amostradas (estado NORMAL no começo de
      // um ciclo). A pausa sai com a mesma mensagem da espera rotineira pelo
      // editor — divergência disfarçada de operação normal. O guard agora
      // roda ANTES do ramo `iniciar`.
      const root = freshRoot();
      const proposal = goldenProposal({
        abc: { action: "iniciar", metric: "nenhuma", winner: null, caveats: [], rationale: "nenhuma célula amostrada" },
      });
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
      });
      const r = await runEnvio(baseDeps(root, { exec, readAbcState: () => abcEncerrado("Assunto travado") }));
      assert.equal(r.code, 1, "divergência é erro duro, não pausa limpa");
      assert.match(r.reportMarkdown, /ENCERRADO/);
      assert.doesNotMatch(r.reportMarkdown, /Pausando/, "não pode sair pela mensagem de espera rotineira");
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-schedule-group.ts").length, 0);
      rmSync(root, { recursive: true, force: true });
    });

    it("#5055: planejador travou o assunto mas o estado agora diz ABERTO (reopen concorrente) => ABORTA", async () => {
      // A outra direção do TOCTOU (achado do code-reviewer): sem este ramo,
      // `lockedSubject` viria null, o guard antigo não dispararia, e
      // `resolveInheritedSubjects` reusaria em silêncio o assunto que o editor
      // ACABOU de destravar.
      const root = freshRoot();
      const proposal = goldenProposal({
        abc: { action: "travar", metric: "nenhuma", winner: null, caveats: [], rationale: "assunto travado" },
      });
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
      });
      const r = await runEnvio(baseDeps(root, { exec, readAbcState: () => abcAberto() }));
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.match(r.reportMarkdown, /ABERTO/);
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-schedule-group.ts").length, 0);
      rmSync(root, { recursive: true, force: true });
    });

    it('#5055: estado ENCERRADO mas planejador devolveu "continuar" => ABORTA, nunca manda 3 assuntos', async () => {
      // Divergência = bug (cwd errado no spawn, script defasado). Seguir seria
      // reabrir o teste depois de o editor tê-lo encerrado — a falha exata que
      // a issue existe pra impedir.
      const root = freshRoot();
      const proposal = goldenProposal({
        abc: { action: "continuar", metric: "clique", winner: null, caveats: [], rationale: "p 0,27" },
        state: {
          cycle: CYCLE,
          waves: [
            wave({ key: "d11-ter11-A", subject: "Sub A" }),
            wave({ key: "d11-ter11-B", subject: "Sub B" }),
            wave({ key: "d11-ter11-C", subject: "Sub C" }),
          ],
          generatedAt: NOW.toISOString(),
        } as unknown as WaveProposal["state"],
      });
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
      });
      const r = await runEnvio(baseDeps(root, { exec, readAbcState: () => abcEncerrado("Assunto travado") }));
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.match(r.reportMarkdown, /ENCERRADO/);
      assert.equal(
        calls.filter((c) => c.script === "scripts/clarice-schedule-group.ts").length,
        0,
        "nenhuma campanha pode ser criada quando o estado diverge",
      );
      rmSync(root, { recursive: true, force: true });
    });

    it("#5055: estado ILEGÍVEL => segue como ABERTO, mas registra o aviso no relatório", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec(goldenHandlers());
      const r = await runEnvio(
        baseDeps(root, {
          exec,
          readAbcState: () => ({ ...abcAberto(), invalidReason: "JSON inválido (data/clarice-abc-state.json)" }),
        }),
      );
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.match(r.reportMarkdown, /ileg[íi]vel/i, "queda pro default nunca pode ser silenciosa");
      rmSync(root, { recursive: true, force: true });
    });

    it("continuar (3 células): --no-cells AUSENTE em clarice-split-group-cells.ts", async () => {
      const root = freshRoot();
      const proposal = goldenProposal({
        abc: { action: "continuar", metric: "abertura", winner: null, caveats: [], rationale: "teste em curso" },
        state: {
          cycle: CYCLE,
          waves: [
            wave({ key: "d11-ter11-A", subject: "Sub A" }),
            wave({ key: "d11-ter11-B", subject: "Sub B" }),
            wave({ key: "d11-ter11-C", subject: "Sub C" }),
          ],
          volumeSum: 1, volumeComplete: true, sentCount: 3, scheduledCount: 0, unscopedCount: 0,
        },
        waves: [{ n: 12, date: SEND_DATE, scheduledAt: `${SEND_DATE}T09:00:00.000Z`, volume: 3450, keys: ["d12-qua12-A", "d12-qua12-B", "d12-qua12-C"] }],
      });
      const scheduleGroupHandler: Handler = (args) => {
        const key = args[args.indexOf("--key") + 1] ?? "?";
        return args.includes("--create")
          ? jsonResult({ key, listId: 1, campaignId: 1, phase: "create", status: "draft" })
          : jsonResult({ key, listId: 1, campaignId: 1, phase: "schedule", status: "scheduled" });
      };
      const { exec, calls } = makeFakeExec({ ...goldenHandlers({ proposal }), "scripts/clarice-schedule-group.ts": scheduleGroupHandler });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      const split = calls.find((c) => c.script === "scripts/clarice-split-group-cells.ts");
      assert.ok(split && !split.args.includes("--no-cells"), "continuar (3 células) NUNCA passa --no-cells");
      rmSync(root, { recursive: true, force: true });
    });

    it("continuar (3 células): agenda A, B e C cada uma com seu assunto herdado", async () => {
      const root = freshRoot();
      const proposal = goldenProposal({
        abc: { action: "continuar", metric: "abertura", winner: null, caveats: [], rationale: "teste em curso" },
        state: {
          cycle: CYCLE,
          waves: [
            wave({ key: "d11-ter11-A", subject: "Sub A" }),
            wave({ key: "d11-ter11-B", subject: "Sub B" }),
            wave({ key: "d11-ter11-C", subject: "Sub C" }),
          ],
          volumeSum: 1, volumeComplete: true, sentCount: 3, scheduledCount: 0, unscopedCount: 0,
        },
        waves: [{ n: 12, date: SEND_DATE, scheduledAt: `${SEND_DATE}T09:00:00.000Z`, volume: 3450, keys: ["d12-qua12-A", "d12-qua12-B", "d12-qua12-C"] }],
      });
      const scheduleGroupHandler: Handler = (args) => {
        const key = args[args.indexOf("--key") + 1] ?? "?";
        if (args.includes("--create")) return jsonResult({ key, listId: 1, campaignId: 1, phase: "create", status: "draft" });
        return jsonResult({ key, listId: 1, campaignId: 1, phase: "schedule", status: "scheduled" });
      };
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers({ proposal }),
        "scripts/clarice-schedule-group.ts": scheduleGroupHandler,
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);

      const creates = calls.filter((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--create"));
      assert.equal(creates.length, 3);
      const subjects = creates.map((c) => c.args[c.args.indexOf("--subject") + 1]).sort();
      assert.deepEqual(subjects, ["Sub A", "Sub B", "Sub C"]);
      for (const c of creates) assert.ok(c.args.includes("--key"), "continuar (com célula) sempre passa --key");
      rmSync(root, { recursive: true, force: true });
    });

    it("#10274: corte por crédito é registrado mesmo quando a célula B falha depois da A já agendada", async () => {
      const root = freshRoot();
      const caps: Array<{ day: string; volume: number }> = [];
      const proposal = goldenProposal({
        availableFirstSend: 5000,
        brevoCredits: 2000,
        abc: { action: "continuar", metric: "abertura", winner: null, caveats: [], rationale: "teste em curso" },
        state: {
          cycle: CYCLE,
          waves: [
            wave({ key: "d11-ter11-A", subject: "Sub A" }),
            wave({ key: "d11-ter11-B", subject: "Sub B" }),
            wave({ key: "d11-ter11-C", subject: "Sub C" }),
          ],
          volumeSum: 1, volumeComplete: true, sentCount: 3, scheduledCount: 0, unscopedCount: 0,
        },
        waves: [{ n: 12, date: SEND_DATE, scheduledAt: `${SEND_DATE}T09:00:00.000Z`, volume: 3450, keys: ["d12-qua12-A", "d12-qua12-B", "d12-qua12-C"] }],
      });
      const scheduleGroupHandler: Handler = (args) => {
        const key = args[args.indexOf("--key") + 1] ?? "?";
        if (args.includes("--create")) return jsonResult({ key, listId: 1, campaignId: 1, phase: "create", status: "draft" });
        if (key.endsWith("-B")) return { code: 1, stdout: "", stderr: "boom B" };
        return jsonResult({ key, listId: 1, campaignId: 1, phase: "schedule", status: "scheduled" });
      };
      const { exec } = makeFakeExec({
        ...goldenHandlers({ proposal }),
        "scripts/clarice-schedule-group.ts": scheduleGroupHandler,
      });
      const r = await runEnvio(baseDeps(root, { exec, recordCreditCap: (c) => void caps.push(c) }));
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.match(r.reportMarkdown, /ONDA PARCIALMENTE MONTADA/);
      assert.deepEqual(caps, [{ day: SEND_DATE, volume: 2000 }], "A foi agendada com volume cortado: o corte precisa ser persistido");
      rmSync(root, { recursive: true, force: true });
    });

    it("agendamento INCERTO (exit 2) em 1 célula => code 2, mas não aborta as outras", async () => {
      const root = freshRoot();
      let scheduleCall = 0;
      const scheduleGroupHandler: Handler = (args) => {
        if (args.includes("--create")) return jsonResult({ key: "d12-qua12", listId: 1, campaignId: 1, phase: "create", status: "draft" });
        scheduleCall++;
        return jsonResult({ key: "d12-qua12", listId: 1, campaignId: 1, phase: "schedule", status: "scheduled" }, 2); // incerto
      };
      const { exec } = makeFakeExec({ ...goldenHandlers(), "scripts/clarice-schedule-group.ts": scheduleGroupHandler });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 2);
      assert.equal(scheduleCall, 1);
      rmSync(root, { recursive: true, force: true });
    });

    it("corte por crédito Brevo (volume > 0) => rodada SEGUE e agenda o volume reduzido, sem parar (#5042)", async () => {
      // Cobre a assimetria documentada no Passo 4/5 de clarice-envio-run.ts:
      // fila insuficiente PARA a rodada (teste acima); crédito insuficiente
      // (mas > 0) é só um corte de volume dentro do MESMO público já
      // elegível — a rodada segue e agenda o volume reduzido. Antes deste
      // teste, esse caminho só era exercitado nos testes puros de
      // `proposeNextVolume` (clarice-envio-policy.test.ts), nunca no
      // orquestrador.
      const root = freshRoot();
      // baseVolume 3005, step 0.15 (healthyRisk) => volume proposto = 3456.
      // availableFirstSend bem acima (não corta pela fila) — só o crédito,
      // deliberadamente abaixo do proposto, corta.
      const proposal = goldenProposal({ availableFirstSend: 5000, brevoCredits: 2000 });
      const { exec, calls } = makeFakeExec(goldenHandlers({ proposal }));
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);

      // A rodada SEGUIU: chegou a segmentar/montar a onda (não parou como no
      // caminho "fila insuficiente").
      const segment = calls.find((c) => c.script === "scripts/clarice-build-segment.ts");
      assert.ok(segment, "corte por crédito não deveria parar a rodada — deveria segmentar com o volume reduzido");
      // `--send-date` (#7234) acompanha o build-segment em TODO caminho, não só
      // no feliz — inclusive quando o volume veio de `--volume N` do editor.
      assert.deepEqual(segment!.args, [
        "--daily",
        "--cycle",
        CYCLE,
        "--budget",
        "2000",
        "--send-date",
        SEND_DATE,
      ]);

      const schedule = calls.filter((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--schedule") && !c.args.includes("--create"));
      assert.equal(schedule.length, 1, "onda com o volume cortado por crédito ainda é agendada");

      assert.match(r.reportMarkdown, /cappedBy: credit/, "relatório registra que o crédito foi quem cortou o volume final");
      rmSync(root, { recursive: true, force: true });
    });

    it("#10209: onda agendada com corte por crédito registra o dia (pro guard de colapso não tratar o corte como resíduo)", async () => {
      const root = freshRoot();
      const caps: Array<{ day: string; volume: number }> = [];
      const proposal = goldenProposal({ availableFirstSend: 5000, brevoCredits: 2000 });
      const { exec } = makeFakeExec(goldenHandlers({ proposal }));
      const r = await runEnvio(baseDeps(root, { exec, recordCreditCap: (c) => void caps.push(c) }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.deepEqual(caps, [{ day: SEND_DATE, volume: 2000 }]);

      // Sem corte por crédito => nada registrado.
      const caps2: Array<{ day: string; volume: number }> = [];
      const { exec: exec2 } = makeFakeExec(goldenHandlers());
      const root2 = freshRoot();
      await runEnvio(baseDeps(root2, { exec: exec2, recordCreditCap: (c) => void caps2.push(c) }));
      assert.deepEqual(caps2, []);
      rmSync(root, { recursive: true, force: true });
      rmSync(root2, { recursive: true, force: true });
    });

    it("#7042 (achado 7 do silent-failure-hunter): aviso de horário não-canônico do stderr de 'clarice-schedule-group --create' é PROMOVIDO pro relatório persistido, não só pro journal (console.error)", async () => {
      // Reproduz o cenário desassistido real: teste A/B de horário ativo,
      // `scheduleAt` com hora ≠ canônica — `clarice-schedule-group.ts
      // --create` escreve o aviso no PRÓPRIO stderr (mesma mecânica de
      // produção, não simulada aqui: só o texto que o processo real
      // produziria). Sem o fix, `step()` só fazia `console.error(stderr)` —
      // nunca `report.note(...)` — e o aviso nunca chegava ao .md que o
      // editor revisa.
      const root = freshRoot();
      const warningLine = `${SCHEDULE_AT_WARNING_PREFIX} --schedule-at "2026-08-12T17:00:00.000Z" está FORA do horário canônico da Clarice News (09:00 UTC = 06:00 BRT). Isso não bloqueia — pode ser intencional (teste A/B de horário, #5140) — mas confirme antes de prosseguir.`;
      const scheduleGroupHandler: Handler = (args) => {
        if (args.includes("--create")) {
          return {
            code: 0,
            stdout: JSON.stringify({ key: "d12-qua12", listId: 500, campaignId: 900, phase: "create", status: "draft" }),
            stderr: `📋 Campanha grupo — key='d12-qua12'  listId=500\n${warningLine}\n`,
          };
        }
        return jsonResult({ key: "d12-qua12", listId: 500, campaignId: 900, phase: "schedule", status: "scheduled", scheduledAt: `${SEND_DATE}T17:00:00.000Z` });
      };
      const { exec } = makeFakeExec({ ...goldenHandlers(), "scripts/clarice-schedule-group.ts": scheduleGroupHandler });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(
        r.reportMarkdown.includes(warningLine),
        `relatório persistido deveria conter o aviso de horário não-canônico (só apareceu no console antes do fix); reportMarkdown=${r.reportMarkdown}`,
      );
      // linha de log operacional (não-aviso) do MESMO stderr NÃO deve virar
      // uma linha de relatório própria — só o prefixo nomeado é promovido.
      assert.ok(
        !r.reportMarkdown.split("\n").some((l) => l.trim() === `- 📋 Campanha grupo — key='d12-qua12'  listId=500`),
        "só a linha com o prefixo de aviso deveria ser promovida, não o stderr inteiro linha a linha",
      );
      rmSync(root, { recursive: true, force: true });
    });

    it("MV on-demand roda quando a fila não cobre mas há backlog verificável, e a rodada segue com a fila atualizada", async () => {
      const root = freshRoot();
      process.env.MILLION_VERIFIER_API_KEY = "test-key";
      const shortProposal = goldenProposal({
        availableFirstSend: 100,
        mvOnDemandPlan: { deficit: 3000, targetVerifyCount: 3334, byCohort: [{ cohort: "leads-2026-07", count: 3334 }], totalPlanned: 3334, backlogInsufficient: false, estimatedCostUsd: 6.33 },
      });
      const replannedProposal = goldenProposal({ availableFirstSend: 5000 });
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": [jsonResult(shortProposal), jsonResult(replannedProposal)],
        "scripts/clarice-mv-ondemand.ts": jsonResult({ verified: 3000 }),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(calls.some((c) => c.script === "scripts/clarice-mv-ondemand.ts"));
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 2, "replaneja depois do MV");
      delete process.env.MILLION_VERIFIER_API_KEY;
      rmSync(root, { recursive: true, force: true });
    });
  });

  // -----------------------------------------------------------------------
  // #5058 — guard de onda já existente pra `sendDate`
  // -----------------------------------------------------------------------

  describe("runEnvio — guard de onda JÁ EXISTENTE pra sendDate (#5058)", () => {
    it("proposal.state.waves já tem onda pra sendDate (queued) => PARA a rodada (code 0), nunca segmenta de novo", async () => {
      const root = freshRoot();
      const proposal = goldenProposal({
        state: {
          cycle: CYCLE,
          waves: [
            wave({ key: "d11-qua11", subject: "Antiga", status: "sent", scheduledAt: "2026-08-11T13:45:00.000Z" }),
            wave({ key: "d12-qua12", subject: "Já montada nesta janela", status: "queued", scheduledAt: `${SEND_DATE}T09:00:00.000Z` }),
          ],
          volumeSum: 100000, volumeComplete: true, sentCount: 10, scheduledCount: 1, unscopedCount: 0,
        },
      });
      const { exec, calls } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
        "scripts/clarice-envio-risk.ts": jsonResult(healthyRisk()),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.match(r.reportMarkdown, /ONDA JÁ EXISTE/);
      assert.match(r.reportMarkdown, /d12-qua12/);
      // #5698 — o freio AINDA é lido (pra gravar o snapshot pro fallback do
      // guard das 05:00), mas o short-circuit continua nunca montando uma 2ª
      // onda: build-segment (que só roda depois de decidir volume) não pode
      // ser chamado.
      assert.ok(
        calls.some((c) => c.script === "scripts/clarice-envio-risk.ts"),
        "#5698 — mesmo em onda-já-existente, o freio deve ser lido pra gravar o snapshot pro fallback do guard",
      );
      assert.ok(
        !calls.some((c) => c.script === "scripts/clarice-build-segment.ts"),
        "onda já existente pra sendDate deve parar ANTES de calcular volume — nunca monta uma 2ª onda",
      );
      assert.match(r.reportMarkdown, /snapshot gravado/);
      const snapshotPath = resolve(root, "data", "clarice-subscribers", "envio-reports", "envio-260811-brake.json");
      assert.ok(existsSync(snapshotPath), "#5698 — snapshot de freio deve ser gravado mesmo no ramo onda-já-existe");
      const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
      assert.equal(snapshot.brake, "ok");
      rmSync(root, { recursive: true, force: true });
    });

    it("onda existente pro sendDate com status suspended (cancelada) => NÃO bloqueia, segue normal", async () => {
      const root = freshRoot();
      const proposal = goldenProposal({
        state: {
          cycle: CYCLE,
          waves: [
            wave({ key: "d12-qua12", subject: "Cancelada pelo freio", status: "suspended", scheduledAt: `${SEND_DATE}T09:00:00.000Z` }),
          ],
          volumeSum: 100000, volumeComplete: true, sentCount: 10, scheduledCount: 0, unscopedCount: 0,
        },
      });
      const { exec, calls } = makeFakeExec({ ...goldenHandlers({ proposal }) });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(calls.some((c) => c.script === "scripts/clarice-build-segment.ts"), "onda cancelada não deve travar a rodada");
      rmSync(root, { recursive: true, force: true });
    });

    it("proposal.state.waves tem onda em DRAFT (sem scheduledAt) pra sendDate => PARA a rodada, apontando reconciliação manual (#5064)", async () => {
      // Simula o incidente descrito na #5064: uma rodada anterior rodou
      // --create (campanha nasceu draft, apontando pra uma lista já criada
      // com o cycle no nome — daí `summarizeCycleSends` conseguir atribuí-la)
      // mas --schedule falhou/nunca rodou. Sem o fix, este `state.waves`
      // (draft, scheduledAt null) seria invisível pro guard, e a rodada
      // montaria uma 2ª onda pro mesmo dia.
      const root = freshRoot();
      const proposal = goldenProposal({
        state: {
          cycle: CYCLE,
          waves: [
            wave({ key: "d11-qua11", subject: "Antiga", status: "sent", scheduledAt: "2026-08-11T13:45:00.000Z" }),
            wave({ key: "d12-qua12", subject: "Onda parcial (só --create rodou)", status: "draft", scheduledAt: null }),
          ],
          volumeSum: 100000, volumeComplete: true, sentCount: 10, scheduledCount: 0, unscopedCount: 0,
        },
      });
      const { exec, calls } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
        "scripts/clarice-envio-risk.ts": jsonResult(healthyRisk()),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.match(r.reportMarkdown, /ONDA JÁ EXISTE/);
      assert.match(r.reportMarkdown, /d12-qua12/);
      assert.match(r.reportMarkdown, /status="draft"/);
      assert.match(r.reportMarkdown, /#5064/, "aponta o motivo (draft órfão) e o caminho de reconciliação, não só 'já existe'");
      // #5698 — mesma leitura de freio (pra gravar snapshot) no ramo draft;
      // volume/segmentação continuam nunca acontecendo.
      assert.ok(
        calls.some((c) => c.script === "scripts/clarice-envio-risk.ts"),
        "#5698 — mesmo em onda-em-draft, o freio deve ser lido pra gravar o snapshot pro fallback do guard",
      );
      assert.ok(
        !calls.some((c) => c.script === "scripts/clarice-build-segment.ts"),
        "onda em draft pra sendDate deve parar ANTES de calcular volume — nunca monta uma 2ª onda",
      );
      rmSync(root, { recursive: true, force: true });
    });

    it("clarice-envio-risk falha no ramo onda-já-existe => NÃO aborta a rodada, só não grava o snapshot (#5698)", async () => {
      const root = freshRoot();
      const proposal = goldenProposal({
        state: {
          cycle: CYCLE,
          waves: [wave({ key: "d12-qua12", subject: "Já montada nesta janela", status: "queued", scheduledAt: `${SEND_DATE}T09:00:00.000Z` })],
          volumeSum: 100000, volumeComplete: true, sentCount: 10, scheduledCount: 1, unscopedCount: 0,
        },
      });
      const { exec } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
        "scripts/clarice-envio-risk.ts": { code: 1, stdout: "", stderr: "dashboard indisponível" },
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown, "falha do risk NÃO deve virar abort — este ramo já é sucesso (nada a fazer)");
      assert.match(r.reportMarkdown, /ONDA JÁ EXISTE/);
      assert.match(r.reportMarkdown, /snapshot de freio NÃO gravado/);
      const snapshotPath = resolve(root, "data", "clarice-subscribers", "envio-reports", "envio-260811-brake.json");
      assert.ok(!existsSync(snapshotPath), "sem risco lido, nada pra gravar");
      rmSync(root, { recursive: true, force: true });
    });
  });

  // -----------------------------------------------------------------------
  // #5058 — retry com backoff de clarice-plan-wave transitório (429/503)
  // -----------------------------------------------------------------------

  describe("runEnvio — retry transitório de clarice-plan-wave (#5058)", () => {
    function transientResult(retryAfterSecs: number | null, reason = "GET .../api/campaigns falhou (503)"): StepResult {
      return { code: 3, stdout: JSON.stringify({ transient: true, retryAfterSecs, status: 503, reason }), stderr: reason };
    }

    it("1ª tentativa TRANSITÓRIA (503) seguida de sucesso => retenta e completa a rodada (code 0), honrando retryAfterSecs no sleep", async () => {
      const root = freshRoot();
      const sleeps: number[] = [];
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": [transientResult(5), jsonResult(goldenProposal())],
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 2, "retentou 1× e a 2ª chamada teve sucesso");
      assert.deepEqual(sleeps, [5000], "esperou exatamente retryAfterSecs*1000, não um fallback arbitrário");
      assert.match(r.reportMarkdown, /TRANSITÓRIA/);
      rmSync(root, { recursive: true, force: true });
    });

    it("retryAfterSecs ausente => usa o fallback (1min), nunca espera 0/undefined", async () => {
      const root = freshRoot();
      const sleeps: number[] = [];
      const { exec } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": [transientResult(null), jsonResult(goldenProposal())],
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.deepEqual(sleeps, [60_000]);
      rmSync(root, { recursive: true, force: true });
    });

    it("#6288 (decisão do editor, uniformiza com brevoGet/withBrevo429Retry): retryAfterSecs absurdamente alto excede o cap de 70min (#6831, era 35min) => desiste JÁ, nunca dorme o teto à toa", async () => {
      const root = freshRoot();
      const sleeps: number[] = [];
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": [transientResult(4300), jsonResult(goldenProposal())], // ~72min > cap de 70min (#6831)
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } }));
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.deepEqual(sleeps, [], "nunca dorme quando retryAfterSecs já excede o orçamento — dormir o teto e retentar falharia igual");
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 1, "desiste na 1ª chamada, nunca retenta com um Retry-After impossível");
      assert.match(r.reportMarkdown, /excede o orçamento/);
      rmSync(root, { recursive: true, force: true });
    });

    it("falha TRANSITÓRIA persiste nas 3 tentativas => desiste (code 1), nunca fica em loop infinito", async () => {
      const root = freshRoot();
      let sleepCalls = 0;
      const { exec, calls } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": [transientResult(1), transientResult(1), transientResult(1)],
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: () => { sleepCalls++; return Promise.resolve(); } }));
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 3, "exatamente 3 tentativas, não mais");
      assert.equal(sleepCalls, 2, "espera ENTRE tentativas (2 esperas pra 3 tentativas), nunca depois da última");
      assert.match(r.reportMarkdown, /falha TRANSITÓRIA persistiu/);
      rmSync(root, { recursive: true, force: true });
    });

    it("falha NÃO-transitória (exit 1 genérico) => aborta na 1ª tentativa, sem retry nem sleep", async () => {
      const root = freshRoot();
      let sleepCalls = 0;
      const { exec, calls } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": textResult("erro de config qualquer", 1),
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: () => { sleepCalls++; return Promise.resolve(); } }));
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 1, "erro não-transitório NUNCA retenta");
      assert.equal(sleepCalls, 0);
      rmSync(root, { recursive: true, force: true });
    });
  });

  describe("runEnvio — retryProposalOnCommittedRateLimit (#6831)", () => {
    it("committedLookupFailed com retryAfterSecs (rate limit real) => retenta o passo INTEIRO e completa (code 0)", async () => {
      const root = freshRoot();
      const sleeps: number[] = [];
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": [
          jsonResult(goldenProposal({ committedLookupFailed: true, committedLookupRetryAfterSecs: 300 })),
          jsonResult(goldenProposal()),
        ],
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 2, "retentou 1× e a 2ª chamada teve sucesso");
      assert.deepEqual(sleeps, [300_000], "esperou exatamente retryAfterSecs*1000");
      assert.match(r.reportMarkdown, /#6831/);
      rmSync(root, { recursive: true, force: true });
    });

    it("retryAfterSecs EXATAMENTE no limite do orçamento (70min) => ainda retenta (cabe, não excede)", async () => {
      const root = freshRoot();
      const sleeps: number[] = [];
      const CAP_SECS = 70 * 60; // 4200 — mesmo valor de TRANSIENT_RETRY_CAP_MS (regressão indireta do #6831)
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": [
          jsonResult(goldenProposal({ committedLookupFailed: true, committedLookupRetryAfterSecs: CAP_SECS })),
          jsonResult(goldenProposal()),
        ],
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } }));
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.deepEqual(sleeps, [CAP_SECS * 1000]);
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 2);
      rmSync(root, { recursive: true, force: true });
    });

    it("retryAfterSecs 1s ACIMA do orçamento de 70min => desiste JÁ, nunca dorme, segue com o bloqueio original", async () => {
      const root = freshRoot();
      const sleeps: number[] = [];
      const OVER_CAP_SECS = 70 * 60 + 1; // 4201 — 1s acima do cap (regressão indireta: trava o valor de TRANSIENT_RETRY_CAP_MS)
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(
          goldenProposal({ committedLookupFailed: true, committedLookupRetryAfterSecs: OVER_CAP_SECS }),
        ),
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } }));
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.deepEqual(sleeps, [], "nunca dorme quando o Retry-After já excede o orçamento");
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 1, "1 única chamada — desiste sem retentar");
      assert.match(r.reportMarkdown, /consulta de campanhas comprometidas/);
      rmSync(root, { recursive: true, force: true });
    });

    it("committedLookupFailed SEM retryAfterSecs (falha estrutural — 401/rede/chave ausente) => aborta na 1ª tentativa, comportamento INALTERADO", async () => {
      const root = freshRoot();
      const sleeps: number[] = [];
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": jsonResult(goldenProposal({ committedLookupFailed: true, committedLookupRetryAfterSecs: null })),
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } }));
      assert.equal(r.code, 1);
      assert.deepEqual(sleeps, []);
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 1);
      rmSync(root, { recursive: true, force: true });
    });

    it("committedLookupFailed persiste em TODAS as tentativas (rate limit contínuo) => esgota o orçamento (3 tentativas) e aborta (code 1)", async () => {
      const root = freshRoot();
      let sleepCalls = 0;
      const persistent = jsonResult(goldenProposal({ committedLookupFailed: true, committedLookupRetryAfterSecs: 60 }));
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": [persistent, persistent, persistent],
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: () => { sleepCalls++; return Promise.resolve(); } }));
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 3, "exatamente 3 tentativas totais, não mais");
      assert.equal(sleepCalls, 2, "espera ENTRE tentativas (2 esperas pra 3 tentativas)");
      rmSync(root, { recursive: true, force: true });
    });

    it("proposta sem o campo (chamador antigo, undefined) => tratado igual a null, nunca lança nem retenta", async () => {
      const root = freshRoot();
      const sleeps: number[] = [];
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        // committedLookupRetryAfterSecs OMITIDO de propósito — undefined.
        "scripts/clarice-plan-wave.ts": jsonResult(goldenProposal({ committedLookupFailed: true })),
      });
      const r = await runEnvio(baseDeps(root, { exec, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } }));
      assert.equal(r.code, 1);
      assert.deepEqual(sleeps, []);
      assert.equal(calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts").length, 1);
      rmSync(root, { recursive: true, force: true });
    });
  });

  describe("runEnvio — blockers estruturais (não dependem do semáforo antigo)", () => {
    it("committedLookupFailed => aborta (code 1)", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(goldenProposal({ committedLookupFailed: true })),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 1);
      rmSync(root, { recursive: true, force: true });
    });

    it("REGRESSÃO #7007: committedLookupError vaza pro relatório/mensagem de abort", async () => {
      // Antes desta issue, o relatório de `-abort` só dizia "falhou" sem
      // motivo — 3 ocorrências (260827/260830/260901) exigiram investigação
      // do zero cada vez. O motivo real precisa aparecer no reportMarkdown
      // que `runEnvio` grava (é o que o alarme/editor de fato lê).
      const root = freshRoot();
      const { exec } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(
          goldenProposal({ committedLookupFailed: true, committedLookupError: "Brevo GET /emailCampaigns HTTP 429" }),
        ),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 1);
      assert.match(r.reportMarkdown, /Motivo: Brevo GET \/emailCampaigns HTTP 429/);
      rmSync(root, { recursive: true, force: true });
    });

    it("brevoCredits null (não consultado) => aborta (code 1)", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(goldenProposal({ brevoCredits: null })),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 1);
      rmSync(root, { recursive: true, force: true });
    });

    it("novosFreshness 'never-run' => aborta (code 1)", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-plan-wave.ts": jsonResult(goldenProposal({ novosFreshness: { status: "never-run", lastRunAt: null, ageHours: null } })),
      });
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 1);
      rmSync(root, { recursive: true, force: true });
    });
  });

  // ── #5048: mesmo achado do #4983, script irmão ──────────────────────────
  //
  // Achado ao vivo na 1ª invocação real da task agendada (260811 22:00 UTC):
  // este orquestrador nunca chamava `loadProjectEnv()` — igual ao #4983 em
  // `clarice-novos-run.ts`, mas ninguém replicou o fix aqui quando o script
  // foi escrito. Sob systemd --user (sem herdar o `.env` do shell), o
  // preflight abortava com "BREVO_CLARICE_API_KEY não definida" mesmo com a
  // key presente em `.env` — a onda do dia seguinte não era planejada.
  //
  // Teste ESTÁTICO (regex sobre o source), não comportamental — mesmo
  // racional do #4983: `loadProjectEnv()` resolve a raiz do projeto a partir
  // do próprio `import.meta.url` do env-loader, sem ponto de override, e a
  // execução de módulo ESM (corpo do módulo roda inteiro na 1ª importação)
  // faria um teste comportamental passar mesmo com a chamada movida pra
  // depois do preflight — porque a essa altura o módulo já carregou. O
  // invariante real é sintático: a chamada aparece ANTES do bloco que lê
  // `process.env.BREVO_CLARICE_API_KEY`.
  describe("#5048 — loadProjectEnv() no orquestrador (não só nos sub-scripts)", () => {
    const SCRIPT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "clarice-envio-run.ts");
    const src = readFileSync(SCRIPT_PATH, "utf8");

    it("importa loadProjectEnv de lib/env-loader.ts", () => {
      assert.match(
        src,
        /import\s+\{\s*loadProjectEnv\s*\}\s+from\s+["']\.\/lib\/env-loader\.ts["']/,
        "scripts/clarice-envio-run.ts deve importar loadProjectEnv de ./lib/env-loader.ts",
      );
    });

    it("chama loadProjectEnv() em scope top-level (não dentro de runEnvio/função)", () => {
      assert.match(
        src,
        /^loadProjectEnv\(\);?\s*$/m,
        "scripts/clarice-envio-run.ts deve chamar loadProjectEnv() em scope top-level — guarda contra " +
          "remoção acidental (ex: mover pra dentro de runEnvio, ou apagar achando redundante).",
      );
    });

    it("a chamada de loadProjectEnv() aparece ANTES do bloco de preflight que lê " +
      "process.env.BREVO_CLARICE_API_KEY — trava a ORDEM, não só o comportamento final", () => {
      const callMatch = src.match(/^loadProjectEnv\(\);?\s*$/m);
      const preflightMatch = src.match(/if\s*\(\s*!process\.env\.BREVO_CLARICE_API_KEY\s*\)/);
      assert.ok(callMatch, "chamada explícita loadProjectEnv() não encontrada");
      assert.ok(preflightMatch, "bloco de preflight (if (!process.env.BREVO_CLARICE_API_KEY)) não encontrado — arquivo mudou de forma inesperada?");
      assert.ok(
        (callMatch!.index as number) < (preflightMatch!.index as number),
        "loadProjectEnv() deve vir ANTES do bloco de preflight no arquivo — uma reordenação de " +
          "imports/código que mova a chamada pra depois do preflight desfaz o fix do #5048 sem quebrar " +
          "nenhum teste comportamental (os outros testes desta suíte setam a key direto em process.env, " +
          "não via .env).",
      );
    });
  });

  // -----------------------------------------------------------------------
  // #5985 — gate de volume no caminho MANUAL (--plan-only / --volume N)
  // -----------------------------------------------------------------------

  describe("runEnvio — #5985 gate de volume no caminho manual", () => {
    it("sem flags (opts omitido) => idêntico a opts={} e ao comportamento pré-#5985 (regressão da task agendada)", async () => {
      // Este é o teste que mais importa (spec da issue, item a): a task
      // `Diaria-Clarice-Envio` nunca passa flags — precisa continuar montando
      // e agendando a onda exatamente como antes.
      const rootOmitted = freshRoot();
      const rootEmpty = freshRoot();
      const runOmitted = makeFakeExec(goldenHandlers());
      const runEmpty = makeFakeExec(goldenHandlers());

      const rOmitted = await runEnvio(baseDeps(rootOmitted, { exec: runOmitted.exec }));
      const rEmpty = await runEnvio(baseDeps(rootEmpty, { exec: runEmpty.exec }), {});

      for (const [r, calls, label] of [
        [rOmitted, runOmitted.calls, "omitido"],
        [rEmpty, runEmpty.calls, "opts={}"],
      ] as const) {
        assert.equal(r.code, 0, `${label}: ${r.reportMarkdown}`);
        assert.equal(r.plan, undefined, `${label}: plan só deve existir com --plan-only`);
        assert.match(r.reportMarkdown, /volume final: 3456/, label);
        assert.match(r.reportMarkdown, /origem do volume: default_policy/, label);

        // Sequência completa até o fim — nenhum passo pulado, nenhuma nova
        // chamada introduzida pela flag ausente.
        const create = calls.find((c) => c.script === "scripts/clarice-schedule-group.ts" && c.args.includes("--create"));
        assert.ok(create, `${label}: deveria ter chamado --create`);
        assert.equal(create!.args[create!.args.indexOf("--subject") + 1], "Assunto travado", label);
        const segment = calls.find((c) => c.script === "scripts/clarice-build-segment.ts");
        assert.deepEqual(
          segment!.args,
          ["--daily", "--cycle", CYCLE, "--budget", "3456", "--send-date", SEND_DATE],
          label,
        );
      }
      rmSync(rootOmitted, { recursive: true, force: true });
      rmSync(rootEmpty, { recursive: true, force: true });
    });

    it("--plan-only: para ANTES do MV sob demanda/build-segment/schedule-group, não grava relatório, libera o lock, exit 0", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec(goldenHandlers());
      const r = await runEnvio(baseDeps(root, { exec }), { planOnly: true });

      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(r.plan, "plan-only deveria devolver a proposta em `plan`");
      assert.equal(r.plan!.volume, 3456, "mesmo volume calculado pela política (probe.volume) do caminho normal");
      assert.equal(r.plan!.baseVolume, 3005);
      assert.equal(r.plan!.cycle, CYCLE);
      assert.equal(r.plan!.sendDate, SEND_DATE);
      assert.equal(r.plan!.abcAction, "travar");
      assert.deepEqual(r.plan!.subjects, { ok: true, mode: "single", subject: "Assunto travado" });
      assert.equal(r.plan!.brake.level, "ok");
      assert.equal(r.plan!.queueAvailable, 5000);
      assert.equal(r.plan!.brevoCredits, 100000);

      // Nunca gasta crédito real nem escreve nada — nenhum destes sub-scripts
      // pode ter sido chamado.
      const forbidden = [
        "scripts/clarice-mv-ondemand.ts",
        "scripts/clarice-build-segment.ts",
        "scripts/clarice-split-group-cells.ts",
        "scripts/clarice-import-waves.ts",
        "scripts/clarice-schedule-group.ts",
      ];
      for (const script of forbidden) {
        assert.ok(!calls.some((c) => c.script === script), `--plan-only não deveria ter chamado ${script}`);
      }

      // Nenhum relatório registrado (reportId/reportMarkdown vazios — plan-only não escreve arquivo).
      assert.equal(r.reportId, "");
      assert.equal(r.reportMarkdown, "");
      // A dir "envio-reports" pode existir (o sidecar `writeLastBrakeSnapshot`
      // do Passo 3 grava lá INCONDICIONALMENTE, mesmo em plan-only — é
      // bookkeeping local pro guard das 05:00, não uma escrita de publicação)
      // — o que NÃO pode existir é nenhum relatório MARKDOWN (`.md`).
      const reportsDir = resolve(root, "data", "clarice-subscribers", "envio-reports");
      if (existsSync(reportsDir)) {
        for (const f of readdirSync(reportsDir)) {
          assert.ok(!f.endsWith(".md"), `--plan-only não deveria criar relatório markdown; achado: ${f} em ${reportsDir}`);
        }
      }

      // Lock foi adquirido (o Passo 1 precisa dele pra chamar clarice-plan-wave)
      // e liberado ANTES de retornar — nada preso "enquanto o editor pensa".
      assert.ok(!existsSync(lockPathForCycle(root, CYCLE)), "--plan-only nunca deve deixar o lock preso");
      rmSync(root, { recursive: true, force: true });
    });

    // -----------------------------------------------------------------------
    // #7555 — ressalvas do teste A/B/C NUNCA zeram o passo fixo (#6888)
    // -----------------------------------------------------------------------
    it("#7555: ressalva do teste A/B/C (abc.caveats não-vazio) NÃO zera o passo fixo — só onda perdida zera", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec(
        goldenHandlers({
          proposal: {
            abc: { action: "travar", metric: "abertura", winner: "A", caveats: ["Poder baixo: a amostra atual só detectaria..."], rationale: "vencedor claro" },
          },
        }),
      );
      const r = await runEnvio(baseDeps(root, { exec }), { planOnly: true });

      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(r.plan, "plan-only deveria devolver a proposta em `plan`");
      // healthyRisk().step === 0.15 — ANTES do fix, ressalva do A/B/C zerava
      // isso pra 0 mesmo sem nenhuma onda perdida (bug da #7555).
      assert.equal(r.plan!.step, 0.15, "passo fixo (#6888) deve sobreviver a ressalvas do teste A/B/C");
      rmSync(root, { recursive: true, force: true });
    });

    it("#7555: onda perdida (`missed`) continua zerando o passo fixo — o freio de segurança real não regrediu", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec(
        goldenHandlers({
          proposal: {
            state: {
              cycle: CYCLE,
              waves: [
                wave({
                  key: "d11-ter11",
                  status: "scheduled",
                  scheduledAt: "2026-08-11T09:00:00.000Z", // agendada pra HOJE (11/08 BRT), mas nunca marcada "sent"
                }),
              ],
              volumeSum: 100000,
              volumeComplete: true,
              sentCount: 10,
              scheduledCount: 0,
              unscopedCount: 0,
            } as unknown as WaveProposal["state"],
          },
        }),
      );
      const r = await runEnvio(baseDeps(root, { exec }), { planOnly: true });

      assert.equal(r.code, 0, r.reportMarkdown);
      assert.ok(r.plan, "plan-only deveria devolver a proposta em `plan`");
      assert.equal(r.plan!.step, 0, "onda perdida deve continuar zerando o passo fixo (freio de segurança real, fora do escopo da #7555)");
      rmSync(root, { recursive: true, force: true });
    });

    it("--volume N acima do teto de CRÉDITO => aborta (code 1) citando o teto violado", async () => {
      const root = freshRoot();
      // Crédito bem abaixo do N pedido (500), enquanto fila/freio permitiriam
      // tranquilamente — isola o teto de crédito como o único violado.
      const { exec, calls } = makeFakeExec(goldenHandlers({ proposal: { brevoCredits: 500 } }));
      const r = await runEnvio(baseDeps(root, { exec }), { volume: 5000 });
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.match(r.reportMarkdown, /--volume 5000 acima do teto \(credit\)/);
      assert.ok(
        !calls.some((c) => c.script === "scripts/clarice-schedule-group.ts"),
        "teto violado deveria abortar ANTES de escrever qualquer campanha",
      );
      rmSync(root, { recursive: true, force: true });
    });

    it("--volume N acima do teto de FREIO (stop) => aborta (code 1) citando o teto", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers({ risk: { brake: { level: "stop", reasons: ["hard bounce acima do limiar"], maxUtil: 0.9 } } }),
      });
      const r = await runEnvio(baseDeps(root, { exec }), { volume: 1000 });
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.match(r.reportMarkdown, /--volume 1000 acima do teto \(stop\)/);
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-schedule-group.ts"));
      rmSync(root, { recursive: true, force: true });
    });

    it("--volume N abaixo do proposto => segue normal, agenda N e registra source \"editor_override\" (+ o que a política teria escolhido)", async () => {
      const root = freshRoot();
      // Política proposeria 3456 (baseVolume 3005 × 1.15); editor pede menos.
      const { exec, calls } = makeFakeExec(goldenHandlers());
      const r = await runEnvio(baseDeps(root, { exec }), { volume: 2000 });
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.match(r.reportMarkdown, /volume final: 2000/);
      assert.match(r.reportMarkdown, /origem do volume: editor_override \(política teria escolhido 3456 sozinha\)/);

      const segment = calls.find((c) => c.script === "scripts/clarice-build-segment.ts");
      assert.ok(segment, "deveria ter seguido até montar a onda");
      // `--send-date` (#7234) acompanha o build-segment em TODO caminho, não só
      // no feliz — inclusive quando o volume veio de `--volume N` do editor.
      assert.deepEqual(segment!.args, [
        "--daily",
        "--cycle",
        CYCLE,
        "--budget",
        "2000",
        "--send-date",
        SEND_DATE,
      ]);
      rmSync(root, { recursive: true, force: true });
    });

    it("--volume N igual ao proposto pela política => source \"editor_confirmed\"", async () => {
      const root = freshRoot();
      const { exec } = makeFakeExec(goldenHandlers());
      const r = await runEnvio(baseDeps(root, { exec }), { volume: 3456 });
      assert.equal(r.code, 0, r.reportMarkdown);
      assert.match(r.reportMarkdown, /origem do volume: editor_confirmed \(política teria escolhido 3456 sozinha\)/);
      rmSync(root, { recursive: true, force: true });
    });

    it("--volume N acima do teto de FILA (mesmo após MV sob demanda) => aborta (code 1) citando fila", async () => {
      const root = freshRoot();
      // Fila pequena e SEM backlog MV disponível — o guard de fila insuficiente
      // dispara direto (sem passar pelo ramo de MV sob demanda).
      const proposal = goldenProposal({ availableFirstSend: 100, mvOnDemandPlan: { deficit: 0, targetVerifyCount: 0, byCohort: [], totalPlanned: 0, backlogInsufficient: false, estimatedCostUsd: 0 } });
      const { exec, calls } = makeFakeExec({
        "scripts/clarice-check-derived-stale.ts": textResult("fresh"),
        "scripts/clarice-build-db.ts": textResult(""),
        "scripts/clarice-plan-wave.ts": jsonResult(proposal),
        "scripts/clarice-envio-risk.ts": jsonResult(healthyRisk()),
      });
      const r = await runEnvio(baseDeps(root, { exec }), { volume: 5000 });
      assert.equal(r.code, 1, r.reportMarkdown);
      assert.match(r.reportMarkdown, /teto violado: fila/);
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-mv-ondemand.ts"), "sem backlog MV, não deveria nem tentar");
      assert.ok(!calls.some((c) => c.script === "scripts/clarice-schedule-group.ts"));
      rmSync(root, { recursive: true, force: true });
    });

    // #6075 — REGRESSÃO: fila cobre o volume que a POLÍTICA propôs (por isso
    // `mvOnDemandPlan.byCohort` do mock vem vazio, exatamente como
    // `clarice-plan-wave.ts` calcularia SEM `--target-volume`), mas não cobre
    // o `--volume N` maior pedido pelo editor. Antes do fix, o guard
    // `mvOnDemandPlan.byCohort.length > 0` nunca disparava nesse cenário —
    // `clarice-envio-run.ts` precisa passar `--target-volume` pro
    // sub-processo pra que ELE recalcule o plano contra o volume pedido, não
    // contra o da política.
    it("#6075 — --volume N maior que a política propôs: passa --target-volume pros sub-scripts de MV (fila cobre a política, não o pedido)", async () => {
      const root = freshRoot();
      process.env.MILLION_VERIFIER_API_KEY = "test-key";
      // Política propõe 3456 (baseVolume 3005 × step); fila cobre isso (5000)
      // mas não cobre os 11000 pedidos pelo editor. Mock: como se
      // `clarice-plan-wave.ts` já tivesse recebido `--target-volume 11000`
      // (o comportamento CORRIGIDO) — plano de MV não-vazio.
      const shortProposal = goldenProposal({
        availableFirstSend: 5000,
        mvOnDemandPlan: {
          deficit: 6000,
          targetVerifyCount: 6667,
          byCohort: [{ cohort: "leads-2023h2", count: 6667 }],
          totalPlanned: 6667,
          backlogInsufficient: false,
          estimatedCostUsd: 12.67,
        },
      });
      const replannedProposal = goldenProposal({ availableFirstSend: 11000 });
      const { exec, calls } = makeFakeExec({
        ...goldenHandlers(),
        "scripts/clarice-plan-wave.ts": [jsonResult(shortProposal), jsonResult(replannedProposal)],
        "scripts/clarice-mv-ondemand.ts": jsonResult({ verified: 6000 }),
      });
      const r = await runEnvio(baseDeps(root, { exec }), { volume: 11000 });
      assert.equal(r.code, 0, r.reportMarkdown);

      // O MV sob demanda de fato rodou (o guard disparou) — sem o fix,
      // `mvOnDemandPlan.byCohort` teria vindo vazio e este passo nunca teria
      // sido chamado, mesmo com --volume acima do que a fila cobre.
      const mvCall = calls.find((c) => c.script === "scripts/clarice-mv-ondemand.ts");
      assert.ok(mvCall, "MV sob demanda deveria ter rodado — --volume 11000 > fila 5000, mesmo com política satisfeita");
      assert.ok(mvCall!.args.includes("--target-volume"), "clarice-mv-ondemand.ts precisa receber --target-volume");
      assert.equal(mvCall!.args[mvCall!.args.indexOf("--target-volume") + 1], "11000");

      const planCalls = calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts");
      assert.equal(planCalls.length, 2, "replaneja depois do MV");
      for (const c of planCalls) {
        assert.ok(c.args.includes("--target-volume"), "clarice-plan-wave.ts (1ª chamada E replan) precisa receber --target-volume");
        assert.equal(c.args[c.args.indexOf("--target-volume") + 1], "11000");
      }
      delete process.env.MILLION_VERIFIER_API_KEY;
      rmSync(root, { recursive: true, force: true });
    });

    it("#6075 — sem --volume (task agendada): nenhuma chamada recebe --target-volume", async () => {
      const root = freshRoot();
      const { exec, calls } = makeFakeExec(goldenHandlers());
      const r = await runEnvio(baseDeps(root, { exec }));
      assert.equal(r.code, 0, r.reportMarkdown);
      const planCalls = calls.filter((c) => c.script === "scripts/clarice-plan-wave.ts");
      assert.ok(planCalls.length > 0);
      for (const c of planCalls) {
        assert.ok(!c.args.includes("--target-volume"), "sem --volume, nunca introduzir --target-volume (comportamento pré-#6075)");
      }
      rmSync(root, { recursive: true, force: true });
    });
  });
});

// ─── #6133 — normalização de --target-volume no emissor ───
describe("normalizeTargetVolume (#6133)", () => {
  it("REGRESSÃO: string vazia => undefined (nunca propaga --target-volume \"\")", () => {
    assert.equal(normalizeTargetVolume(""), undefined);
    assert.equal(normalizeTargetVolume("   "), undefined);
  });
  it("string numérica válida => number", () => {
    assert.equal(normalizeTargetVolume("500"), 500);
    assert.equal(normalizeTargetVolume(" 500 "), 500);
  });
  it("número válido => passa; NaN/negativo/não-inteiro/0 => undefined", () => {
    assert.equal(normalizeTargetVolume(500), 500);
    assert.equal(normalizeTargetVolume(0), undefined);
    assert.equal(normalizeTargetVolume(-5), undefined);
    assert.equal(normalizeTargetVolume(1.5), undefined);
    assert.equal(normalizeTargetVolume(Number.NaN), undefined);
  });
  it("undefined e outros tipos => undefined", () => {
    assert.equal(normalizeTargetVolume(undefined), undefined);
    assert.equal(normalizeTargetVolume(null), undefined);
    assert.equal(normalizeTargetVolume({}), undefined);
  });
});

// #10105 — o relatório do envio diz QUEM ligou o kill switch e por quê; toggle
// ligado sem rastro (o caso de 01/10/2026) vira aviso.
describe("describeEnabledProvenance (#10105)", () => {
  it("toggle LIGADO sem máquina/motivo gravados => aviso de troca sem rastro", () => {
    const line = describeEnabledProvenance({ enabled: true, updatedAt: "2026-10-01T15:31:21.000Z" });
    assert.match(line, /SEM RASTRO/);
    assert.match(line, /--set enabled --reason/);
  });
  it("toggle com proveniência => linha neutra com máquina, sessão e motivo", () => {
    const line = describeEnabledProvenance({
      enabled: true,
      updatedAt: "2026-10-14T12:00:00.000Z",
      machine: "300",
      sessionId: "abc-123",
      reason: "decisão do editor em #8099",
    });
    assert.doesNotMatch(line, /SEM RASTRO/);
    assert.match(line, /máquina 300, sessão abc-123/);
    assert.match(line, /decisão do editor em #8099/);
  });
  it("arquivo ausente (default LIGADO) => diz que é o default, não aviso", () => {
    assert.match(describeEnabledProvenance({ enabled: true, updatedAt: null, fileAbsent: true }), /default de arquivo ausente/);
  });
  // #10117 — arquivo PRESENTE sem updatedAt (escrito à mão, mesma classe da
  // reativação de 01/10) era descrito como "default de arquivo ausente".
  it("#10117: arquivo presente sem updatedAt (escrito à mão) => aviso SEM RASTRO, nunca 'default de arquivo ausente'", () => {
    const line = describeEnabledProvenance({ enabled: true, updatedAt: null });
    assert.doesNotMatch(line, /default de arquivo ausente/);
    assert.match(line, /SEM RASTRO/);
    assert.match(line, /sem updatedAt/);
  });
  it('#10117: ponta a ponta — {"enabled": true} real em disco cai no SEM RASTRO; arquivo ausente segue default', () => {
    const root = mkdtempSync(join(tmpdir(), "clarice-envio-run-manual-toggle-"));
    mkdirSync(resolve(root, "data"), { recursive: true });
    writeFileSync(resolve(root, "data", "clarice-envio-enabled.json"), JSON.stringify({ enabled: true }), "utf8");
    assert.match(describeEnabledProvenance(readClariceEnvioEnabledState(root, { onInvalid: () => {} })), /SEM RASTRO/);
    rmSync(root, { recursive: true, force: true });
    const absentRoot = mkdtempSync(join(tmpdir(), "clarice-envio-run-absent-toggle-"));
    assert.match(describeEnabledProvenance(readClariceEnvioEnabledState(absentRoot)), /default de arquivo ausente/);
    rmSync(absentRoot, { recursive: true, force: true });
  });
  it("runEnvio registra a linha no relatório quando readEnabledState é injetado", async () => {
    const root = mkdtempSync(join(tmpdir(), "clarice-envio-run-prov-"));
    const { exec } = makeFakeExec({});
    const r = await runEnvio(
      baseDeps(root, {
        exec,
        readEnabledState: () => ({ enabled: true, updatedAt: "2026-10-01T15:31:21.000Z" }),
        readHalt: () => ({ halted: true, invalid: true, error: "teste" }),
      }),
    );
    assert.match(r.reportMarkdown, /SEM RASTRO/);
    rmSync(root, { recursive: true, force: true });
  });

  it("#10142 alarme decisão×toggle roda ANTES do kill switch: rampa pausada + toggle novos fora de sincronia", async () => {
    const root = mkdtempSync(join(tmpdir(), "clarice-envio-run-drift-paused-"));
    const { exec, calls } = makeFakeExec({});
    const marker = formatDecisionMarker({
      decided_at: "2026-10-01T12:00:00.000Z",
      pergunta: "Religar o clarice-novos?",
      resposta: "Não — mantém pausado",
      sessao: "develop",
      estado_esperado: { toggle: "clarice-novos-enabled", enabled: false },
    });
    const r = await runEnvio(
      baseDeps(root, {
        exec,
        isEnabled: () => false,
        readDecisionDrift: () =>
          decisionDriftReportLines(
            () => ({ ok: true, issues: [{ number: 8099, title: "Clarice", commentBodies: [marker] }] }),
            (toggle) =>
              toggle === "clarice-novos-enabled"
                ? { enabled: true, updatedAt: "2026-10-05T10:00:00.000Z" }
                : { enabled: false, updatedAt: "2026-10-13T14:00:00.000Z" },
          ),
      }),
    );
    assert.equal(r.code, 0);
    assert.equal(calls.length, 0, "rampa pausada: nenhuma chamada externa");
    assert.match(r.reportId, /-paused$/);
    assert.match(r.reportMarkdown, /PAUSADA/);
    assert.match(r.reportMarkdown, /DECISÃO CONTRADITA/);
    assert.match(r.reportMarkdown, /#8099/);
    rmSync(root, { recursive: true, force: true });
  });

  it("#10105 alarme decisão×toggle: linhas de readDecisionDrift entram no relatório", async () => {
    const root = mkdtempSync(join(tmpdir(), "clarice-envio-run-drift-"));
    const { exec } = makeFakeExec({});
    const r = await runEnvio(
      baseDeps(root, {
        exec,
        readDecisionDrift: () => ["⚠️  DECISÃO CONTRADITA (#8099): manda PAUSADO, toggle LIGADO"],
        readHalt: () => ({ halted: true, invalid: true, error: "teste" }),
      }),
    );
    assert.match(r.reportMarkdown, /DECISÃO CONTRADITA \(#8099\)/);
    rmSync(root, { recursive: true, force: true });
  });
});

/**
 * test/onboarding-followup-pedidos-10605.test.ts (#10605 v3, decisão do editor de 09/11/2026)
 *
 * Regra de pedidos e cadência nova dos lembretes do formulário:
 *  - `isAsk` é o ponto único do que é pedido;
 *  - lembretes do onboarding em D+19/49/79 da âncora, os da base a cada 30
 *    dias, um texto por lembrete, teto de 3;
 *  - depois do 1º mês, dois pedidos nunca a 10 dias ou menos (`ask_min_gap_days` 11);
 *  - REGRESSÃO: o pedido adiado pelo espaçamento espera e nunca é descartado
 *    pela janela de `grace_days` (puro e no executor, com o store em disco);
 *  - REGRESSÃO: confirmação tardia do cadastro (as duas âncoras se deslocam)
 *    e a regra continua valendo, sem nenhum pedido descartado.
 * Mais: tag de quem respondeu (`--tag-respondents`), `--status`, lista de
 * conversas e resposta mais recente por e-mail.
 */
import { FORM_CFG, FORM_SECRET, FORM_SNIPPETS, formCohortDeps, formCohortStore } from "./_helpers/followup-form-cohort.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASK_RULE_STARTS_AFTER_DAYS,
  FORM_RESPONDENT_TAG,
  apoioStepDue,
  applyFormResponses,
  askContextFromEntries,
  formStepDue,
  isAsk,
  parseFollowupSnippet,
  planFollowup,
  askGapBlocks,
  lastAskSec,
  resolveRespondentIds,
  recordAskDeferrals,
  resolveFollowupConfig,
  type AskContext,
  type FollowupPerson,
  type FollowupSnippets,
  type FollowupStepKind,
} from "../scripts/lib/onboarding-followup.ts";
import { formStatusReport, loadPeopleForTagging, parseArgs, runFollowupRound, runTagRespondents, type FollowupRoundDeps, type TagRespondentsDeps } from "../scripts/onboarding-followup-run.ts";
import { CliExit } from "../scripts/lib/cli-exit.ts";
import { writeFileSync } from "node:fs";
import { conversaRows, parseConversaArgs, renderConversaTable } from "../scripts/onboarding-form-conversas.ts";
import { FORM_CONVERSA_SIM, FORM_VERSION, type FormResponse } from "../scripts/lib/onboarding-form-contract.ts";
import { emptyStore, readStore, writeStore, type OnboardingEntry } from "../scripts/lib/onboarding-store.ts";
import { makeTrackedKv } from "./_helpers/make-tracked-kv.ts";

const DAY = 86_400;
const T0 = Date.parse("2026-01-01T12:00:00Z") / 1000;
const iso = (sec: number) => new Date(sec * 1000).toISOString();
const cfg = resolveFollowupConfig({ enabled: true, form_url: "https://form.example/", form_responses_url: "https://form.example/api/respostas" });

function person(over: Partial<FollowupPerson> = {}): FollowupPerson {
  return { kit_subscriber_id: 1, email: "a@x.com", cadastro_at: null, sends: [], ...over };
}

describe("#10605 v3: config e ponto único do que é pedido", () => {
  it("defaults: ask_min_gap_days 11 (no lugar do min_gap_days 7), lembretes do onboarding em 19/49/79", () => {
    assert.equal(cfg.askMinGapDays, 11);
    assert.deepEqual(cfg.formReminderDaysOnboarding, [19, 49, 79]);
    assert.equal(ASK_RULE_STARTS_AFTER_DAYS, 30);
    assert.equal("minGapDays" in cfg, false);
    const custom = resolveFollowupConfig({ ask_min_gap_days: 14, form_reminder_days_onboarding: [20, 50] });
    assert.deepEqual([custom.askMinGapDays, custom.formReminderDaysOnboarding], [14, [20, 50]]);
    assert.deepEqual(resolveFollowupConfig({ form_reminder_days_onboarding: [49, 19] }).formReminderDaysOnboarding, [19, 49, 79], "fora de ordem cai no default");
  });

  it("isAsk: apoio, convites, os 3 lembretes e o e-mail 3 da escada (edições e e-mails 1/2 nem são AskKind)", () => {
    for (const k of ["apoio30", "apoio90", "apoio180", "apoio360", "form", "form_base", "form_lembrete", "form_lembrete2", "form_lembrete3", "email3"] as const) assert.ok(isAsk(k), k);
    // @ts-expect-error — edição diária não é pedido: o tipo nem aceita.
    assert.equal(isAsk("edicao"), false);
  });

  it("avisa chave obsoleta min_gap_days e form_reminder_days_onboarding inválido", () => {
    const warns: string[] = [];
    resolveFollowupConfig({ min_gap_days: 7, form_reminder_days_onboarding: [49, 19] } as never, (m) => warns.push(m));
    assert.equal(warns.length, 2);
    assert.match(warns[0], /min_gap_days é obsoleto/);
    assert.match(warns[1], /form_reminder_days_onboarding inválido/);
    const none: string[] = [];
    resolveFollowupConfig({ form_reminder_days_onboarding: [19, 49, 79] }, (m) => none.push(m));
    assert.deepEqual(none, []);
  });

  it("parseArgs: --apply só com --tag-respondents; --status/--tag-respondents não combinam com --send nem entre si", () => {
    const code = (argv: string[]) => {
      try {
        parseArgs(argv);
        return 0;
      } catch (e) {
        return e instanceof CliExit ? e.code : -1;
      }
    };
    const origWrite = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      assert.equal(code(["--apply"]), 2);
      assert.equal(code(["--send", "--apply"]), 2);
      assert.equal(code(["--status", "--send"]), 2);
      assert.equal(code(["--tag-respondents", "--send"]), 2);
      assert.equal(code(["--status", "--tag-respondents"]), 2);
      assert.equal(code(["--tag-respondents", "--apply"]), 0);
      assert.equal(code(["--status"]), 0);
    } finally {
      process.stderr.write = origWrite;
    }
  });
});

describe("#10605 v3: lembretes do formulário", () => {
  it("convite da base: cada lembrete 30 dias depois do anterior, um texto por lembrete, até 3", () => {
    const p = person({ sends: [{ step: "form_base", at: iso(T0), lot_id: "b" }] });
    const kinds = ["form_lembrete", "form_lembrete2", "form_lembrete3"] as const;
    let at = T0;
    for (const k of kinds) {
      assert.equal(formStepDue(null, at + 29 * DAY, p, cfg).due, null);
      assert.deepEqual(formStepDue(null, at + 30 * DAY, p, cfg), { due: k });
      at += 30 * DAY;
      p.sends.push({ step: k, at: iso(at), lot_id: k });
    }
    assert.deepEqual(formStepDue(null, at + 300 * DAY, p, cfg), { due: null, motivo: "teto_lembretes" });
  });

  it("registro antigo com vários `form_lembrete` conta para o teto e escolhe o texto seguinte", () => {
    const p = person({ sends: [{ step: "form", at: iso(T0 + 6 * DAY), lot_id: "f" }, { step: "form_lembrete", at: iso(T0 + 36 * DAY), lot_id: "l1" }, { step: "form_lembrete", at: iso(T0 + 66 * DAY), lot_id: "l2" }] });
    assert.deepEqual(formStepDue(T0, T0 + 79 * DAY, p, cfg), { due: "form_lembrete3" });
  });
});

const cad = (sec: number) => [{ kit_subscriber_id: 1, email: "a@x.com", cadastro_at: iso(sec) }];
const formCand = (anchor: number | null) => [{ kit_subscriber_id: 1, email: "a@x.com", anchorSec: anchor }];

describe("#10605 v3: regra de pedidos", () => {
  it("askGapBlocks: fronteira de 10 dias barra e 11 libera; fronteira do 1º mês; sem âncora e sem pedido", () => {
    const last = T0 + 40 * DAY;
    assert.equal(askGapBlocks(last + 10 * DAY, [T0], last, 11), true, "10 dias barra");
    assert.equal(askGapBlocks(last + 11 * DAY - 1, [T0], last, 11), true, "1 s antes dos 11 dias ainda barra");
    assert.equal(askGapBlocks(last + 11 * DAY, [T0], last, 11), false, "11 dias libera");
    assert.equal(askGapBlocks(T0 + 30 * DAY - 1, [T0], T0 + 25 * DAY, 11), false, "1º mês: não barra");
    assert.equal(askGapBlocks(T0 + 30 * DAY, [T0], T0 + 25 * DAY, 11), true, "em âncora + 30 dias a regra já vale");
    assert.equal(askGapBlocks(T0 + 30 * DAY, [T0 + 10 * DAY, T0], T0 + 25 * DAY, 11), true, "vale a âncora mais antiga");
    assert.equal(askGapBlocks(T0 + 5 * DAY, [null, null], T0, 11), true, "sem âncora: regra vale (conservador)");
    assert.equal(askGapBlocks(T0 + 5 * DAY, [null, null], null, 11), false, "sem pedido anterior não barra");
  });

  it("lembrete do onboarding nunca a menos de 11 dias do e-mail anterior do formulário (convite D+6 atrasado)", () => {
    const p = person({ sends: [{ step: "form", at: iso(T0 + 15 * DAY), lot_id: "f" }] });
    assert.equal(formStepDue(T0, T0 + 19 * DAY, p, cfg).due, null, "D+19 só 4 dias depois do convite: espera");
    assert.deepEqual(formStepDue(T0, T0 + 26 * DAY, p, cfg), { due: "form_lembrete" });
    p.sends.push({ step: "form_lembrete", at: iso(T0 + 45 * DAY), lot_id: "l1" });
    assert.equal(formStepDue(T0, T0 + 49 * DAY, p, cfg).due, null, "lembrete 1 atrasado empurra o 2");
    assert.deepEqual(formStepDue(T0, T0 + 56 * DAY, p, cfg), { due: "form_lembrete2" });
  });

  it("no 1º mês não barra: lembrete do D+19 sai 9 dias depois do e-mail 3 (D+10)", () => {
    const people = { "1": person({ cadastro_at: iso(T0), sends: [{ step: "form", at: iso(T0 + 6 * DAY), lot_id: "f" }] }) };
    const askContext = new Map<number, AskContext>([[1, { anchorSec: T0, extraAskSecs: [T0 + 10 * DAY] }]]);
    const plan = planFollowup({ apoioCandidates: cad(T0), formCandidates: formCand(T0), people, nowSec: T0 + 19 * DAY, cfg, apoioBlocked: null, formBlocked: null, askContext });
    assert.deepEqual(plan.due.map((d) => d.kind), ["form_lembrete"]);
  });

  it("fecha com o D+19 diante do apoio do D+30: 11 dias, sai no dia", () => {
    const people = { "1": person({ cadastro_at: iso(T0), sends: [{ step: "form", at: iso(T0 + 6 * DAY), lot_id: "f" }, { step: "form_lembrete", at: iso(T0 + 19 * DAY), lot_id: "l" }] }) };
    const plan = planFollowup({ apoioCandidates: cad(T0), formCandidates: formCand(T0), people, nowSec: T0 + 30 * DAY, cfg, apoioBlocked: null, formBlocked: null });
    assert.deepEqual(plan.due.map((d) => d.kind), ["apoio30"]);
  });

  it("o e-mail 3 da escada conta como pedido anterior depois do 1º mês", () => {
    // Cadastro T0, e-mail 3 em T0+25: o apoio do D+30 espera até T0+36.
    const askContext = new Map<number, AskContext>([[1, { anchorSec: T0, extraAskSecs: [T0 + 25 * DAY] }]]);
    const at = (d: number) => planFollowup({ apoioCandidates: cad(T0), formCandidates: [], people: {}, nowSec: T0 + d * DAY, cfg, apoioBlocked: null, formBlocked: null, askContext });
    assert.deepEqual(at(30).due, []);
    assert.deepEqual(at(30).askDeferred.map((d) => d.kind), ["apoio30"]);
    assert.deepEqual(at(36).due.map((d) => d.kind), ["apoio30"]);
  });

  it("askContextFromEntries: âncora da escada e a hora do e-mail 3 só quando ele saiu", () => {
    const base = { kit_subscriber_id: 7, email: "a@x.com", status_detectado: "active", created_at: T0, detected_at: iso(T0), email1_sent_at: iso(T0 + 2 * DAY), email1_brevo_id: null, email2_sent_at: null, email2_brevo_id: null, email3_campaign_id: null } as const;
    const ctx = askContextFromEntries([
      { ...base, subscription_id: "7", email3_state: "campaign_created", email3_decided_at: iso(T0 + 12 * DAY) } as OnboardingEntry,
      { ...base, kit_subscriber_id: 8, subscription_id: "8", email3_state: "skipped_no_open", email3_decided_at: iso(T0 + 12 * DAY) } as OnboardingEntry,
    ]);
    assert.deepEqual(ctx.get(7), { anchorSec: T0 + 2 * DAY, extraAskSecs: [T0 + 12 * DAY] });
    assert.deepEqual(ctx.get(8)?.extraAskSecs, []);
  });
});

describe("#10605 v3 x #12490/#12495: reenvio anual é pedido; resultados não", () => {
  const filled = T0 + 400 * DAY;
  const base = (now: number, sends: FollowupPerson["sends"], extraCfg: Partial<typeof cfg> = {}) =>
    planFollowup({
      apoioCandidates: [],
      formCandidates: [],
      people: { "1": person({ cadastro_at: iso(T0), form_filled_at: iso(filled), sends }) },
      nowSec: now,
      cfg: { ...cfg, ...extraCfg },
      apoioBlocked: null,
      formBlocked: null,
      annualBlocked: null,
      resultsBlocked: null,
    });

  it("isAsk: form_anual e form_anual_lembrete são pedidos; form_resultados não", () => {
    assert.ok(isAsk("form_anual") && isAsk("form_anual_lembrete"));
    assert.equal(isAsk("form_resultados"), false);
  });

  it("convite anual a 10 dias ou menos de outro pedido espera (11 dias); sem marca de janela", () => {
    const due = filled + 365 * DAY;
    const sends = [{ step: "apoio360" as const, at: iso(due - 5 * DAY), lot_id: "a" }];
    const held = base(due, sends);
    assert.deepEqual(held.due, []);
    assert.equal(held.counts.form_anual?.espacamento, 1);
    const people = { "1": person({ form_filled_at: iso(filled), sends }) };
    assert.equal(recordAskDeferrals(people, held.askDeferred, iso(due)), 0, "anual não tem janela: nada a marcar");
    assert.deepEqual(base(due + 5 * DAY, sends).due.map((d) => d.kind), [], "10 dias depois do apoio ainda espera");
    assert.deepEqual(base(due + 6 * DAY, sends).due.map((d) => d.kind), ["form_anual"], "11 dias: sai");
  });

  it("o envio do convite anual conta como pedido anterior para o seguinte", () => {
    const due = filled + 365 * DAY;
    const sends = [{ step: "form_anual" as const, at: iso(due), lot_id: "f" }];
    const people = { "1": person({ cadastro_at: iso(T0), form_filled_at: iso(filled), sends }) };
    assert.equal(askGapBlocks(due + 10 * DAY, [T0], lastAskSec(people["1"]), 11), true);
  });

  it("e-mail dos resultados não é segurado pela regra (não é pedido) e não conta como anterior", () => {
    const results = { url: "https://r.example/x", published_at: iso(T0) };
    const recent = filled + 3 * DAY;
    const r = planFollowup({
      apoioCandidates: [],
      formCandidates: [],
      people: { "1": person({ cadastro_at: iso(T0), form_filled_at: iso(filled), sends: [{ step: "apoio360", at: iso(recent - 2 * DAY), lot_id: "a" }] }) },
      nowSec: recent,
      cfg: { ...cfg, results },
      apoioBlocked: null,
      formBlocked: null,
      resultsBlocked: null,
    });
    assert.deepEqual(r.due.map((d) => d.kind), ["form_resultados"]);
    assert.equal(lastAskSec(person({ sends: [{ step: "form_resultados", at: iso(recent), lot_id: "r" }] })), null);
  });
});

describe("#10605 v3 REGRESSÃO: adiamento por espaçamento nunca é descartado por grace_days", () => {
  // Lembrete da base em T0+38: o apoio do D+30 (janela [30, 40)) só pode sair em T0+49, fora da janela.
  const sends = () => [{ step: "form_base" as const, at: iso(T0 + 8 * DAY), lot_id: "b" }, { step: "form_lembrete" as const, at: iso(T0 + 38 * DAY), lot_id: "l" }];

  it("puro: apoio adiado pelo intervalo continua devido e sai no 11º dia, sem marca (#12569: apoio não vence)", () => {
    const people = { "1": person({ cadastro_at: iso(T0), sends: sends() }) };
    const at = (d: number) => planFollowup({ apoioCandidates: cad(T0), formCandidates: [], people, nowSec: T0 + d * DAY, cfg, apoioBlocked: null, formBlocked: null });
    assert.deepEqual(at(39).askDeferred.map((d) => d.kind), ["apoio30"]);
    assert.equal(recordAskDeferrals(people, at(39).askDeferred, iso(T0 + 39 * DAY)), 0, "sem janela, nada a proteger");
    assert.deepEqual(at(48).due, [], "ainda dentro dos 10 dias");
    assert.deepEqual(at(49).due.map((d) => d.kind), ["apoio30"], "sai no 11º dia");
    assert.deepEqual(at(300).due.map((d) => d.kind), ["apoio30"], "executor parado não descarta");
  });

  it("convite D+6 adiado: marca gravada 1 vez, renovada no dia seguinte, e expira depois do intervalo", () => {
    const people: Record<string, FollowupPerson> = { "1": person() };
    const due = [{ kit_subscriber_id: 1, email: "1@x.com", kind: "form" as const }];
    assert.equal(recordAskDeferrals(people, due, iso(T0 + 14 * DAY)), 1);
    assert.equal(recordAskDeferrals(people, due, iso(T0 + 15 * DAY)), 0, "idempotente");
    assert.deepEqual(people["1"].ask_deferred, [{ step: "form", at: iso(T0 + 15 * DAY) }]);
    assert.deepEqual(formStepDue(T0, T0 + 26 * DAY, people["1"], cfg), { due: "form" }, "dentro de 11 dias + 1 de folga");
    assert.deepEqual(formStepDue(T0, T0 + 27 * DAY, people["1"], cfg), { due: null, motivo: "vencida" });
  });

  it("executor: o convite D+6 segurado pelo intervalo grava ask_deferred no store", async () => {
    const formCfg = resolveFollowupConfig({ ...FORM_CFG, form_first_days: 40 });
    const storePath = formCohortStore([T0]);
    const s = readStore(storePath).store;
    s.followup!.people["1"] = person({ sends: [{ step: "apoio30", at: iso(T0 + 38 * DAY), lot_id: "a" }] });
    writeStore(s, storePath);
    const r = await runFollowupRound(
      { storePath, send: true, cfg: formCfg, snippets: FORM_SNIPPETS, formLinkSecret: FORM_SECRET, nowMs: (T0 + 41 * DAY) * 1000 },
      formCohortDeps(),
    );
    assert.equal(r.run.counts.form?.espacamento, 1);
    assert.deepEqual(readStore(storePath).store.followup!.people["1"].ask_deferred?.map((d) => d.step), ["form"]);
  });

  it("convite D+6 adiado também espera (exceção vale para o form)", () => {
    const p = person({ ask_deferred: [{ step: "form", at: iso(T0 + 30 * DAY) }] });
    assert.deepEqual(formStepDue(T0, T0 + 40 * DAY, p, cfg), { due: "form" });
    assert.deepEqual(formStepDue(T0, T0 + 40 * DAY, person(), cfg), { due: null, motivo: "vencida" });
  });

  it("executor: a rodada adiada não envia e a seguinte, fora do intervalo, manda o pedido", async () => {
    const dir = mkdtempSync(join(tmpdir(), "followup-pedidos-"));
    const storePath = join(dir, "store.json");
    const s = emptyStore();
    s.followup!.people["1"] = person({ cadastro_at: iso(T0), sends: sends() });
    writeStore(s, storePath);
    const ok = parseFollowupSnippet(`<!--\nassunto: "A"\n-->\nCorpo`);
    const snippets: FollowupSnippets = { apoio30: ok, apoio90: ok, apoio180: ok, apoio360: ok };
    const calls: string[] = [];
    let nowMs = 0;
    const deps: FollowupRoundDeps = {
      listActiveSubscribers: async () => cad(T0),
      getSubscriber: async () => ({ state: "active", apoioNivel: "" }),
      listEnvioBrevoEmails: async () => [],
      fetchFormResponses: async () => [],
      async runLot(lot) {
        calls.push(lot.kind);
        lot.broadcast_id = 99;
        lot.tag_id = 5;
        lot.status = "scheduled";
        lot.send_at = new Date(nowMs).toISOString();
      },
    };
    nowMs = (T0 + 39 * DAY) * 1000;
    const r1 = await runFollowupRound({ storePath, send: true, cfg, snippets, nowMs }, deps);
    assert.equal(r1.run.counts.apoio30?.espacamento, 1);
    assert.deepEqual(calls, []);
    nowMs = (T0 + 49 * DAY) * 1000;
    const r2 = await runFollowupRound({ storePath, send: true, cfg, snippets, nowMs }, deps);
    assert.equal(r2.run.counts.apoio30?.vencida, undefined);
    assert.equal(r2.run.cap_window_overflow, 0, "adiada não conta como excedente de janela");
    assert.deepEqual(calls, ["apoio30"]);
    assert.ok(readStore(storePath).store.followup!.people["1"].sends.some((x) => x.step === "apoio30"));
  });
});

/**
 * Simula as rodadas diárias (pura) de uma pessoa até `days`, aplicando os
 * envios e as marcas de adiamento como o executor faria.
 */
function simulate(cadastroSec: number, anchorSec: number, days: number): { sends: { step: FollowupStepKind | "email3"; sec: number }[]; vencidas: number } {
  const people: Record<string, FollowupPerson> = { "1": person({ cadastro_at: iso(cadastroSec) }) };
  const email3 = anchorSec + 10 * DAY;
  const out: { step: FollowupStepKind | "email3"; sec: number }[] = [];
  let vencidas = 0;
  for (let d = 0; d <= days; d++) {
    const nowSec = cadastroSec + d * DAY;
    if (nowSec >= email3 && !out.some((x) => x.step === "email3")) out.push({ step: "email3", sec: email3 });
    const askContext = new Map<number, AskContext>([[1, { anchorSec, extraAskSecs: nowSec >= email3 ? [email3] : [] }]]);
    const plan = planFollowup({ apoioCandidates: cad(cadastroSec), formCandidates: formCand(anchorSec), people, nowSec, cfg, apoioBlocked: null, formBlocked: null, askContext });
    vencidas += Object.values(plan.counts).reduce((a, c) => a + (c?.vencida ?? 0), 0);
    recordAskDeferrals(people, plan.askDeferred, iso(nowSec));
    for (const due of plan.due) {
      people["1"].sends.push({ step: due.kind, at: iso(nowSec), lot_id: `${due.kind}-${d}` });
      out.push({ step: due.kind, sec: nowSec });
    }
  }
  return { sends: out.sort((a, b) => a.sec - b.sec), vencidas };
}

/** Depois do 1º mês nenhum pedido destas sequências sai a menos de 11 dias do
 *  anterior (o e-mail 3 conta como anterior). O e-mail 3 em si sai no relógio
 *  da escada (`onboarding-state.ts`), fora desta regra: com confirmação mais
 *  de 20 dias depois do cadastro ele cai depois do 1º mês e pode ficar perto
 *  de um pedido anterior (resíduo declarado na PR #12471). */
function assertAskRule(sends: readonly { step: string; sec: number }[], firstMonthEnd: number): void {
  for (let i = 1; i < sends.length; i++) {
    if (sends[i].sec < firstMonthEnd || sends[i].step === "email3") continue;
    const gap = (sends[i].sec - sends[i - 1].sec) / DAY;
    assert.ok(gap >= 11, `${sends[i - 1].step} → ${sends[i].step}: ${gap} dias`);
  }
}

describe("#10605 v3 REGRESSÃO: confirmação tardia do cadastro (âncoras deslocadas)", () => {
  it("confirmação no mesmo dia: D+6, D+10, D+19, D+30, D+49, D+79, D+90 no calendário", () => {
    const { sends, vencidas } = simulate(T0, T0, 100);
    assert.equal(vencidas, 0);
    assert.deepEqual(sends.map((s) => [s.step, (s.sec - T0) / DAY]), [
      ["form", 6], ["email3", 10], ["form_lembrete", 19], ["apoio30", 30], ["form_lembrete2", 49], ["form_lembrete3", 79], ["apoio90", 90],
    ]);
    assertAskRule(sends, T0 + 30 * DAY);
  });

  for (const delay of [5, 15, 25]) {
    it(`confirmação ${delay} dias depois do cadastro: a regra continua valendo e nenhum pedido é descartado`, () => {
      const anchor = T0 + delay * DAY;
      const { sends, vencidas } = simulate(T0, anchor, 200);
      assert.equal(vencidas, 0, "nada descartado pela janela");
      for (const k of ["form", "apoio30", "form_lembrete", "form_lembrete2", "form_lembrete3", "apoio90", "apoio180"]) {
        assert.equal(sends.filter((s) => s.step === k).length, 1, `${k} saiu uma vez`);
      }
      assertAskRule(sends, T0 + 30 * DAY);
      const lembrete1 = sends.find((s) => s.step === "form_lembrete")!;
      assert.ok(lembrete1.sec >= anchor + 19 * DAY, "lembrete conta da confirmação, não do cadastro");
    });
  }
});

describe("#10605 v3: respostas (histórico) e tag de quem respondeu", () => {
  const resp = (email: string, at: string, answers: Record<string, string> = { uso_ia: "x" }) => ({ email, submitted_at: at, answers });

  it("applyFormResponses (#12490): vale o envio mais recente; a 1ª resposta fica em form_first_filled_at", () => {
    const people = { "1": person() };
    assert.deepEqual(applyFormResponses(people, [resp("a@x.com", "2026-11-11T00:00:00Z", { v: "2" }), resp("a@x.com", "2026-11-10T00:00:00Z", { v: "1" })]), { marked: 1, unmatched: 0 });
    assert.deepEqual(people["1"].form_answers, { v: "2" });
    assert.equal(people["1"].form_filled_at, "2026-11-11T00:00:00Z");
    assert.deepEqual(applyFormResponses(people, [resp("a@x.com", "2026-11-12T00:00:00Z", { v: "3" })]), { marked: 1, unmatched: 0 });
    assert.deepEqual(people["1"].form_answers, { v: "3" });
    assert.equal(people["1"].form_filled_at, "2026-11-12T00:00:00Z");
    // #12530: a 1ª é o envio mais antigo do histórico (11-10), não a 1ª que o store marcou.
    assert.equal(people["1"].form_first_filled_at, "2026-11-10T00:00:00Z");
  });

  it("resolveRespondentIds: id do store (também por e-mail antigo), um por id; fora do store à parte", () => {
    const people = { "1": person(), "2": person({ kit_subscriber_id: 2, email: "novo@x.com", previous_emails: ["velho@x.com"] }) };
    const r = resolveRespondentIds(
      [resp("a@x.com", "2026-11-10T00:00:00Z"), resp("A@x.com", "2026-11-11T00:00:00Z"), resp("velho@x.com", "2026-11-10T00:00:00Z"), resp("novo@x.com", "2026-11-10T00:00:00Z"), resp("fora@x.com", "2026-11-10T00:00:00Z")],
      people,
    );
    assert.equal(r.respondents, 4);
    assert.deepEqual(r.resolved, [{ email: "a@x.com", kit_subscriber_id: 1 }, { email: "velho@x.com", kit_subscriber_id: 2 }], "velho e novo são a mesma pessoa");
    assert.deepEqual(r.unresolved, ["fora@x.com"]);
  });

  const TAG = 77;
  function tagDeps(over: Partial<TagRespondentsDeps> & { tagId?: number | null; tagged?: number[]; states?: Record<number, string> } = {}) {
    const tagged = new Set(over.tagged ?? []);
    const calls: string[] = [];
    const deps: TagRespondentsDeps & { calls: string[] } = {
      calls,
      findTagId: async (name) => (calls.push(`find:${name}`), over.tagId === undefined ? TAG : over.tagId),
      fetchFormResponses: async () => [resp("a@x.com", "2026-11-10T00:00:00Z"), resp("fora@x.com", "2026-11-10T00:00:00Z"), resp("nao@x.com", "2026-11-10T00:00:00Z"), resp("erro@x.com", "2026-11-10T00:00:00Z")],
      async lookupByEmail(email) {
        if (email === "erro@x.com") throw new Error("Kit 503");
        if (email === "fora@x.com") return { id: 9, state: "active" };
        return null;
      },
      getState: async (id) => over.states?.[id] ?? "active",
      listSubscriberTagIds: async (id) => (calls.push(`tags:${id}`), tagged.has(id) ? [TAG] : [1]),
      async tag(tagId, kitId) {
        calls.push(`tag:${tagId}:${kitId}`);
        tagged.add(kitId);
      },
      ...over,
    };
    return deps;
  }
  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    const w = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      return await fn();
    } finally {
      process.stderr.write = w;
    }
  };

  it("tag inexistente: avisa e para (exit 2), sem ler respostas nem gravar", async () => {
    const deps = tagDeps({ tagId: null });
    const out = await runTagRespondents({ "1": person() }, true, deps);
    assert.equal(out.code, 2);
    assert.equal(out.report.error, "tag_ausente");
    assert.match(String(out.report.detalhe), /não a cria/);
    assert.deepEqual(deps.calls, [`find:${FORM_RESPONDENT_TAG}`]);
  });

  it("dry-run: lê as tags DO ASSINANTE (nunca a listagem da tag), separa não ativos e falhas de leitura, não grava", async () => {
    const deps = tagDeps({ tagged: [9], states: { 1: "active" } });
    const out = await quiet(() => runTagRespondents({ "1": person(), "5": person({ kit_subscriber_id: 5, email: "nao@x.com" }) }, false, { ...deps, getState: async (id) => (id === 5 ? "cancelled" : "active") }));
    assert.equal(out.report.ja_com_tag, 1, "o 9 já tem a tag (por id)");
    assert.equal(out.report.a_marcar, 1);
    assert.equal(out.report.nao_ativo, 1);
    assert.equal(out.report.lookup_falhou, 1, "falha da leitura por e-mail não para os outros");
    assert.equal(out.code, 1, "leitura falha conta");
    assert.ok(!deps.calls.some((c) => c.startsWith("tag:")));
  });

  it("--apply: marca e confirma pessoa a pessoa pelas tags do assinante; releitura que falha = não confirmado", async () => {
    const people = { "1": person() };
    const noErr = { fetchFormResponses: async () => [resp("a@x.com", "2026-11-10T00:00:00Z"), resp("fora@x.com", "2026-11-10T00:00:00Z")] };
    const ok = tagDeps(noErr);
    const r = await runTagRespondents(people, true, ok);
    assert.equal(r.code, 0);
    assert.deepEqual(ok.calls.filter((c) => c.startsWith("tag:")), [`tag:${TAG}:1`, `tag:${TAG}:9`]);
    assert.equal(r.report.marcados_confirmados, 2);
    let reads = 0;
    const flaky = tagDeps({
      ...noErr,
      async listSubscriberTagIds() {
        reads++;
        if (reads > 2) throw new Error("Kit 429");
        return [];
      },
    });
    const r2 = await quiet(() => runTagRespondents(people, true, flaky));
    assert.equal(r2.code, 1);
    assert.equal(r2.report.nao_confirmados, 2);
  });

  it("store ausente ou corrompido sai 2 (nunca vira {})", () => {
    const dir = mkdtempSync(join(tmpdir(), "tag-store-"));
    const bad = join(dir, "store.json");
    writeFileSync(bad, "{ não é json");
    for (const p of [join(dir, "nao-existe.json"), bad]) {
      const w = process.stderr.write;
      process.stderr.write = (() => true) as typeof process.stderr.write;
      try {
        assert.throws(() => loadPeopleForTagging(p), (e) => e instanceof CliExit && e.code === 2, p);
      } finally {
        process.stderr.write = w;
      }
    }
  });
});

describe("#10605 v3: --status e lista de conversas", () => {
  const R = (email: string, at: string, answers: Record<string, string>, extra: Partial<FormResponse> = {}): FormResponse => ({ email, submitted_at: at, answers, ...extra });

  it("--status: respondentes por versão e tempo em segundos e minutos", () => {
    const rep = formStatusReport([R("a@x.com", "2026-11-10T00:00:00Z", {}, { form_version: 3, duration_s: 120 }), R("b@x.com", "2026-11-10T00:00:00Z", {}, { form_version: 3, duration_s: 240 }), R("c@x.com", "2026-10-10T00:00:00Z", {})]);
    assert.equal(rep.respondentes, 3);
    assert.deepEqual(rep.por_versao, { v3: 2, v2: 1 });
    assert.deepEqual(rep.tempo_de_preenchimento, { respostas_com_tempo: 2, mediana_s: 120, p75_s: 240, mediana_min: 2, p75_min: 4 });
  });

  it("conversas: só quem marcou, mais recente por e-mail, filtros por trecho sem acento, relato só aqui", () => {
    const base = { uso_ia: "Já montei coisas mais elaboradas (assistentes personalizados, automações, prompts reutilizáveis)", situacao: "Tenho meu próprio negócio", area: "Outra", area_outro: "Arquitetura", motivacao: "Crescer ou melhorar meu negócio", dificuldades: "Falta tempo para aprender | Outro", dificuldades_outro: "custo", maior_gasto: "Até R$ 100", relato_falha: "inventou\nnúmeros" };
    const rows = conversaRows([
      R("a@x.com", "2026-11-09T00:00:00Z", { ...base, conversa: FORM_CONVERSA_SIM }),
      R("a@x.com", "2026-11-10T00:00:00Z", { ...base }),
      R("b@x.com", "2026-11-11T00:00:00Z", { ...base, situacao: "Estudante", conversa: FORM_CONVERSA_SIM }),
      R("c@x.com", "2026-11-12T00:00:00Z", { ...base, conversa: FORM_CONVERSA_SIM }),
    ]);
    assert.deepEqual(rows.map((r) => r.email), ["c@x.com", "b@x.com"], "a@ desmarcou no envio mais recente");
    assert.equal(rows[0].area, "Outra (Arquitetura)");
    assert.equal(rows[0].dificuldades, "Falta tempo para aprender; Outro (custo)");
    assert.deepEqual(conversaRows([R("b@x.com", "2026-11-11T00:00:00Z", { ...base, situacao: "Estudante", conversa: FORM_CONVERSA_SIM })], { situacao: "ESTUDANTE" }).length, 1);
    assert.equal(conversaRows([R("c@x.com", "2026-11-12T00:00:00Z", { ...base, conversa: FORM_CONVERSA_SIM })], { situacao: "estudante" }).length, 0);
    assert.equal(conversaRows([R("c@x.com", "2026-11-12T00:00:00Z", { ...base, conversa: FORM_CONVERSA_SIM })], { uso_ia: "automacoes" }).length, 1);
    assert.equal(conversaRows([R("c@x.com", "2026-11-12T00:00:00Z", { ...base, conversa: FORM_CONVERSA_SIM })], { desde: "2026-11-13" }).length, 0);
    assert.match(renderConversaTable(rows), /relato: {7}inventou \/ números/);
    assert.match(renderConversaTable([]), /Ninguém/);
    assert.deepEqual(parseConversaArgs(["--area", "saude", "--json"]), { filters: { area: "saude" }, json: true });
    assert.throws(() => parseConversaArgs(["--nada"]), /desconhecida/);
    assert.throws(() => parseConversaArgs(["--desde", "2026-13-01"]), /AAAA-MM-DD/);
    assert.throws(() => parseConversaArgs(["--desde", "ontem"]), /AAAA-MM-DD/);
  });
});

describe("#10605 v3 / #12490: Worker grava histórico, versão e tempo de preenchimento", () => {
  const SECRET = "segredo-de-teste-com-32-caracteres-ou-mais";
  const minimal: [string, string][] = [
    ["uso_ia", "Uso pouco: só testei ou uso de vez em quando"],
    ["situacao", "Estudante"],
    ["area", "Contabilidade"],
    ["uso_recente", "Mudei a forma de fazer uma tarefa"],
    ["ferramentas", "ChatGPT"],
    ["motivacao", "Ganhar tempo nas tarefas do meu trabalho"],
    ["dificuldades", "Falta tempo para aprender"],
    ["produto_formato", "Nada disso, a newsletter já me basta"],
    ["quem_paga", "Ninguém: só uso versões gratuitas"],
    ["maior_gasto", "Até R$ 100"],
    ["apoio_independente", "Não"],
  ];

  it("dois envios da mesma pessoa: resp: fica a mais recente, hist: guarda os dois e o legado; versão atual e tempo gravados", async () => {
    const { default: worker } = await import("../workers/onboarding-form/src/index.ts");
    const { signFormEmail } = await import("../scripts/lib/onboarding-form-link-sig.ts");
    const legacy = { email: "a@x.com", submitted_at: "2026-10-01T00:00:00Z", answers: { nivel_ia: "x" } };
    const kv = makeTrackedKv({ "resp:a@x.com": JSON.stringify(legacy) }, { listPageSize: 1000 });
    const env = { ONBOARDING_FORM: kv, RESPONSES_TOKEN: "token-de-teste-com-24-caracteres-ou-mais", ONBOARDING_FORM_LINK_SECRET: SECRET } as never;
    const sig = await signFormEmail("a@x.com", SECRET);
    const page = await (await worker.fetch(new Request(`https://f.example/?email=a@x.com&sig=${sig}`), env)).text();
    const t = /name="t" value="([^"]+)"/.exec(page)?.[1];
    assert.ok(t, "página leva a hora assinada");
    for (let i = 0; i < 2; i++) {
      const body = new URLSearchParams([["email", "a@x.com"], ["sig", sig], ["t", t!], ...minimal]);
      const res = await worker.fetch(new Request("https://f.example/enviar", { method: "POST", body }), env);
      assert.equal(res.status, 200);
      await new Promise((r) => setTimeout(r, 5));
    }
    const hist = [...kv._map.keys()].filter((k) => k.startsWith("hist:a@x.com:"));
    assert.equal(hist.length, 3, "legado copiado + os dois envios, nada sobrescrito");
    const latest = JSON.parse(kv._map.get("resp:a@x.com")!);
    assert.equal(latest.form_version, FORM_VERSION);
    assert.equal(typeof latest.duration_s, "number");
    assert.ok(latest.duration_s >= 0 && latest.duration_s < 60);
    // Token forjado: grava sem duration_s.
    const forged = new URLSearchParams([["email", "a@x.com"], ["sig", sig], ["t", "1.AAAA"], ...minimal]);
    await worker.fetch(new Request("https://f.example/enviar", { method: "POST", body: forged }), env);
    assert.equal(JSON.parse(kv._map.get("resp:a@x.com")!).duration_s, undefined, "forjado sem tempo");
    const get = async (q: string) => ((await (await worker.fetch(new Request(`https://f.example/api/respostas${q}`, { headers: { authorization: "Bearer token-de-teste-com-24-caracteres-ou-mais" } }), env)).json()) as { responses: FormResponse[] }).responses;
    assert.equal((await get("")).length, 1, "a mais recente por pessoa");
    const all = await get("?historico=1");
    assert.equal(all.length, 4);
    assert.equal(all.filter((r) => r.form_version == null).length, 1, "legado lido junto");
  });

  it("registro ilegível no KV é pulado com log sem e-mail; falha ao assinar a hora não derruba a página", async () => {
    const { default: worker } = await import("../workers/onboarding-form/src/index.ts");
    const { signFormEmail } = await import("../scripts/lib/onboarding-form-link-sig.ts");
    const kv = makeTrackedKv({ "resp:a@x.com:2026-11-10T00:00:00.000Z:abcd1234": "{quebrado", "resp:b@x.com": JSON.stringify({ email: "b@x.com", submitted_at: "2026-10-01T00:00:00Z", answers: {} }) }, { listPageSize: 1000 });
    const env = { ONBOARDING_FORM: kv, RESPONSES_TOKEN: "token-de-teste-com-24-caracteres-ou-mais", ONBOARDING_FORM_LINK_SECRET: SECRET } as never;
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (m: string) => void errs.push(String(m));
    try {
      const res = await worker.fetch(new Request("https://f.example/api/respostas", { headers: { authorization: "Bearer token-de-teste-com-24-caracteres-ou-mais" } }), env);
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { responses: unknown[] }).responses.length, 1);
      assert.equal(errs.length, 1);
      assert.match(errs[0], /resposta_ilegivel/);
      assert.ok(!errs[0].includes("a@x.com"), "log sem e-mail");
      // 2ª chamada a crypto.subtle.sign (a da hora) falha: página sai sem o campo `t`.
      const sig = await signFormEmail("a@x.com", SECRET);
      const subtle = globalThis.crypto.subtle;
      const origSign = subtle.sign.bind(subtle);
      let n = 0;
      (subtle as { sign: typeof subtle.sign }).sign = (async (...args: Parameters<typeof subtle.sign>) => {
        n++;
        if (n === 2) throw new Error("sign falhou");
        return origSign(...args);
      }) as typeof subtle.sign;
      try {
        errs.length = 0;
        const page = await worker.fetch(new Request(`https://f.example/?email=a@x.com&sig=${sig}`), env);
        assert.equal(page.status, 200);
        const body = await page.text();
        assert.ok(body.includes('name="sig"') && !body.includes('name="t"'));
        assert.ok(errs.some((e) => /rendered_at_sign_failed/.test(e)));
      } finally {
        (subtle as { sign: typeof subtle.sign }).sign = origSign;
      }
    } finally {
      console.error = origErr;
    }
  });
});

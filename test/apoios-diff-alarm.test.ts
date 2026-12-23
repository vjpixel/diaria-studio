/**
 * test/apoios-diff-alarm.test.ts (#4485 item 2)
 *
 * Regressão pura pra `scripts/lib/apoios-diff-alarm.ts` — fingerprint,
 * idempotência (re-arma quando o diff limpa), e o texto do e-mail. Nenhum
 * teste bate em rede/Gmail/Beehiiv real.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  hasPendingDiff,
  computeDiffFingerprint,
  emptyApoiosDiffAlarmState,
  advanceState,
  shouldAlarm,
  buildApoiosDiffAlarmEmail,
  maskEmailForIssue,
  summarizeNotSubscribed,
  computeNotSubscribedFingerprint,
  buildNotSubscribedAlarmEmail,
  type DiffAlarmInput,
} from "../scripts/lib/apoios-diff-alarm.ts";
import { applyCliAction } from "../scripts/lib/cli-args.ts";
import { diffApoioTags } from "../scripts/lib/apoio-nivel-sync.ts";
import { ACCEPT_KIT_BASELINE_COMMAND, CLI_SPEC, fetchValidatedKitState, loadState, saveState, toAlarmFinding, toNotSubscribedFinding } from "../scripts/apoios-diff-alarm.ts";

const EMPTY: DiffAlarmInput = { toApply: [], toRemove: [] };

function entry(email: string, fromLevel: string | null, toLevel: string | null) {
  return { email, contactName: email.split("@")[0], fromLevel, toLevel };
}

describe("hasPendingDiff (#4485 item 2)", () => {
  it("sem toApply nem toRemove -> false", () => {
    assert.equal(hasPendingDiff(EMPTY), false);
  });

  it("com toApply -> true", () => {
    assert.equal(hasPendingDiff({ toApply: [entry("a@x.com", null, "amigo")], toRemove: [] }), true);
  });

  it("com toRemove -> true", () => {
    assert.equal(hasPendingDiff({ toApply: [], toRemove: [entry("a@x.com", "amigo", null)] }), true);
  });
});

describe("computeDiffFingerprint (#4485 item 2)", () => {
  it("determinístico e independente da ordem de chegada", () => {
    const a: DiffAlarmInput = { toApply: [entry("a@x.com", null, "amigo"), entry("b@x.com", "amigo", "patrono")], toRemove: [] };
    const b: DiffAlarmInput = { toApply: [entry("b@x.com", "amigo", "patrono"), entry("a@x.com", null, "amigo")], toRemove: [] };
    assert.equal(computeDiffFingerprint(a), computeDiffFingerprint(b));
  });

  it("diff diferente -> fingerprint diferente", () => {
    const a: DiffAlarmInput = { toApply: [entry("a@x.com", null, "amigo")], toRemove: [] };
    const b: DiffAlarmInput = { toApply: [entry("a@x.com", null, "apoiador")], toRemove: [] };
    assert.notEqual(computeDiffFingerprint(a), computeDiffFingerprint(b));
  });

  it("toApply e toRemove nunca colidem no fingerprint mesmo com o mesmo email/níveis", () => {
    const applyOnly: DiffAlarmInput = { toApply: [entry("a@x.com", "amigo", "apoiador")], toRemove: [] };
    const removeOnly: DiffAlarmInput = { toApply: [], toRemove: [entry("a@x.com", "amigo", "apoiador")] };
    assert.notEqual(computeDiffFingerprint(applyOnly), computeDiffFingerprint(removeOnly));
  });
});

describe("shouldAlarm (#4485 item 2)", () => {
  it("sem diff pendente -> nunca alarma, mesmo com state vazio", () => {
    assert.equal(shouldAlarm(emptyApoiosDiffAlarmState(), EMPTY), false);
  });

  it("1ª ocorrência de um diff (state vazio) -> alarma", () => {
    const input: DiffAlarmInput = { toApply: [entry("a@x.com", null, "amigo")], toRemove: [] };
    assert.equal(shouldAlarm(emptyApoiosDiffAlarmState(), input), true);
  });

  it("MESMO diff já alarmado antes -> não realarma (evita spam diário do mesmo pendente)", () => {
    const input: DiffAlarmInput = { toApply: [entry("a@x.com", null, "amigo")], toRemove: [] };
    const state = advanceState(computeDiffFingerprint(input), new Date("2026-08-01T09:00:00Z"));
    assert.equal(shouldAlarm(state, input), false);
  });

  it("diff MUDOU de shape desde o último alarme -> alarma de novo", () => {
    const before: DiffAlarmInput = { toApply: [entry("a@x.com", null, "amigo")], toRemove: [] };
    const after: DiffAlarmInput = { toApply: [entry("a@x.com", null, "amigo"), entry("b@x.com", null, "apoiador")], toRemove: [] };
    const state = advanceState(computeDiffFingerprint(before), new Date("2026-08-01T09:00:00Z"));
    assert.equal(shouldAlarm(state, after), true);
  });

  it("diff resolvido (state re-armado pra null) e o MESMO diff reaparece -> alarma de novo", () => {
    const input: DiffAlarmInput = { toApply: [entry("a@x.com", null, "amigo")], toRemove: [] };
    // Rodada 1: diff existia, foi alarmado.
    let state = advanceState(computeDiffFingerprint(input), new Date("2026-08-01T09:00:00Z"));
    assert.equal(shouldAlarm(state, input), false);
    // Rodada 2: editor rodou --push, diff limpou -> caller re-arma (fingerprint null).
    state = advanceState(null, new Date("2026-08-02T09:00:00Z"));
    // Rodada 3: o MESMO diff reaparece (ex: cancelou e re-assinou no mesmo nível).
    assert.equal(shouldAlarm(state, input), true);
  });
});

describe("buildApoiosDiffAlarmEmail (#4485 item 2)", () => {
  it("assunto reporta as contagens; corpo lista as entradas de toApply e toRemove; nunca menciona --push automático", () => {
    const input: DiffAlarmInput = {
      toApply: [entry("novo@x.com", null, "amigo")],
      toRemove: [entry("saiu@x.com", "apoiador", null)],
    };
    const { subject, body } = buildApoiosDiffAlarmEmail(input);
    assert.match(subject, /1 adição/);
    assert.match(subject, /1 remoção/);
    assert.match(body, /novo@x\.com/);
    assert.match(body, /saiu@x\.com/);
    assert.match(body, /NUNCA aplica --push sozinho/);
  });

  it("sem toApply -> corpo não lista seção de adições", () => {
    const input: DiffAlarmInput = { toApply: [], toRemove: [entry("saiu@x.com", "apoiador", null)] };
    const { body } = buildApoiosDiffAlarmEmail(input);
    assert.doesNotMatch(body, /Adições\/trocas/);
    assert.match(body, /Remoções/);
  });

  it("sem guardWarnings (omitido) -> corpo não menciona nenhum guard (back-compat)", () => {
    const input: DiffAlarmInput = { toApply: [], toRemove: [entry("saiu@x.com", "apoiador", null)] };
    const { body } = buildApoiosDiffAlarmEmail(input);
    assert.doesNotMatch(body, /dados parciais/);
    assert.doesNotMatch(body, /blast radius/);
  });

  it("guardWarnings.partialDataBlocksRemovals -> corpo avisa que dados parciais bloqueariam as remoções", () => {
    const input: DiffAlarmInput = { toApply: [], toRemove: [entry("saiu@x.com", "apoiador", null)] };
    const { body } = buildApoiosDiffAlarmEmail(input, {
      partialDataBlocksRemovals: true,
      blastRadiusBlocked: false,
      blastRadiusRatioPct: 0,
    });
    assert.match(body, /dados parciais hoje bloqueariam estas remoções/);
    assert.doesNotMatch(body, /guard de blast radius bloquearia/);
  });

  it("guardWarnings.blastRadiusBlocked -> corpo avisa com o percentual calculado", () => {
    const input: DiffAlarmInput = { toApply: [], toRemove: [entry("saiu@x.com", "apoiador", null)] };
    const { body } = buildApoiosDiffAlarmEmail(input, {
      partialDataBlocksRemovals: false,
      blastRadiusBlocked: true,
      blastRadiusRatioPct: 42.5,
    });
    assert.match(body, /guard de blast radius bloquearia o --push inteiro \(42\.5% > 30%/);
  });

  it("guardWarnings sem toRemove -> nenhum aviso aparece (não há seção de remoções pra anexar)", () => {
    const input: DiffAlarmInput = { toApply: [entry("novo@x.com", null, "amigo")], toRemove: [] };
    const { body } = buildApoiosDiffAlarmEmail(input, {
      partialDataBlocksRemovals: true,
      blastRadiusBlocked: true,
      blastRadiusRatioPct: 99,
    });
    assert.doesNotMatch(body, /dados parciais/);
    assert.doesNotMatch(body, /blast radius/);
  });
});

describe("loadState / saveState (scripts/apoios-diff-alarm.ts, I/O)", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "apoios-diff-alarm-state-"));
  });
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

  it("arquivo ausente -> estado vazio (fail-soft)", () => {
    assert.deepEqual(loadState(resolve(tmpDir, "nao-existe.json")), emptyApoiosDiffAlarmState());
  });

  it("roundtrip: save + load preserva o estado", () => {
    const path = resolve(tmpDir, "sub", "state.json");
    const state = advanceState("abc123", new Date("2026-08-02T09:00:00Z"));
    saveState(state, path);
    assert.equal(existsSync(path), true);
    assert.deepEqual(loadState(path), state);
  });

  it("JSON corrompido -> estado vazio, nunca lança", () => {
    const path = resolve(tmpDir, "corrompido.json");
    writeFileSync(path, "{ nao é json válido");
    assert.deepEqual(loadState(path), emptyApoiosDiffAlarmState());
  });

  it("lastAlarmedFingerprint: null é preservado no roundtrip (diff limpo/re-armado)", () => {
    const path = resolve(tmpDir, "state.json");
    const state = advanceState(null, new Date("2026-08-02T09:00:00Z"));
    saveState(state, path);
    const loaded = loadState(path);
    assert.equal(loaded.lastAlarmedFingerprint, null);
  });
});

describe("maskEmailForIssue (#5339)", () => {
  it("mantém só o 1º caractere do local-part, sem domínio nem arroba (#16358)", () => {
    assert.equal(maskEmailForIssue("joao@example.com"), "j***[e-mail]");
  });

  it("e-mail sem @ (malformado) — mascara tudo menos o 1º caractere, fail-soft", () => {
    assert.equal(maskEmailForIssue("naoehemail"), "n***");
  });

  it("string vazia — não lança, retorna máscara genérica", () => {
    assert.equal(maskEmailForIssue(""), "***");
  });
});

describe("buildApoiosDiffAlarmEmail com issueRef (#5339)", () => {
  it("cita o número da issue quando issueRef tem action created/reused", () => {
    const input: DiffAlarmInput = { toApply: [entry("novo@x.com", null, "amigo")], toRemove: [] };
    const { body } = buildApoiosDiffAlarmEmail(input, undefined, {
      issueNumber: 5342,
      url: "https://github.com/vjpixel/diaria-studio/issues/5342",
      action: "created",
    });
    assert.match(body, /Issue: #5342/);
    assert.match(body, /issues\/5342/);
  });

  it("action 'failed' cita o motivo em vez de um número — e-mail nunca perde o achado por falha de gh", () => {
    const input: DiffAlarmInput = { toApply: [entry("novo@x.com", null, "amigo")], toRemove: [] };
    const { body } = buildApoiosDiffAlarmEmail(input, undefined, {
      issueNumber: null,
      url: null,
      action: "failed",
      error: "gh não autenticado",
    });
    assert.match(body, /falha ao criar\/reusar \(gh não autenticado\)/);
  });

  it("sem issueRef (undefined) — corpo sai igual ao comportamento pré-#5339, sem quebrar", () => {
    const input: DiffAlarmInput = { toApply: [entry("novo@x.com", null, "amigo")], toRemove: [] };
    const { body } = buildApoiosDiffAlarmEmail(input);
    assert.doesNotMatch(body, /Issue:/);
  });
});

describe("toAlarmFinding — family (#5558)", () => {
  it("é sempre 'estado' — diff pendente é recomputado a cada execução, condição re-checável", () => {
    const input: DiffAlarmInput = { toApply: [entry("novo@x.com", null, "amigo")], toRemove: [] };
    assert.equal(toAlarmFinding(input).family, "estado");
  });
});

describe("apoiador pago sem assinante ativo (#16067 item 2)", () => {
  // Cenário real da issue: contato pago cujo e-mail do apoia.se não é um
  // assinante ativo (o ativo é outro endereço, com `+`).
  const desired = [
    { contactId: "c-pago", contactName: "Fulana Real", emails: ["fulana@x.com"], level: "mantenedor" as const, unresolved: false },
    { contactId: "c-sem-nivel", contactName: "Beltrano", emails: ["bel@x.com"], level: null, unresolved: false },
  ];
  const current = [{ email: "fulana+news@x.com", subscriptionId: "s1", apoioNivel: "" }];

  it("só entra no alarme quem tem nível; contato sem nível não perde recompensa", () => {
    const diff = diffApoioTags(desired, current);
    assert.equal(diff.notSubscribed.length, 2);
    const entries = summarizeNotSubscribed(diff.notSubscribed);
    assert.deepEqual(entries.map((e) => e.contactId), ["c-pago"]);
    assert.equal(entries[0].level, "mantenedor");
  });

  it("fingerprint é independente da ordem e ignora nome/nível", () => {
    const a = [
      { contactId: "2", contactName: "B", level: "amigo", candidateCount: 0 },
      { contactId: "1", contactName: "A", level: "amigo", candidateCount: 1 },
    ];
    const b = [
      { contactId: "1", contactName: "A2", level: "patrono", candidateCount: 0 },
      { contactId: "2", contactName: "B", level: "amigo", candidateCount: 0 },
    ];
    assert.equal(computeNotSubscribedFingerprint(a), computeNotSubscribedFingerprint(b));
    assert.notEqual(computeNotSubscribedFingerprint(a), computeNotSubscribedFingerprint([a[0]]));
  });

  it("achado da issue (repo público) não carrega nome nem e-mail, só contagem e id", () => {
    const entries = summarizeNotSubscribed(diffApoioTags(desired, current).notSubscribed);
    const f = toNotSubscribedFinding(entries);
    assert.equal(f.check, "apoios-sem-assinante");
    assert.equal(f.family, "estado");
    assert.match(f.title, /1 apoiador\(es\) pago\(s\) sem assinante ativo/);
    assert.ok(f.body.includes("c-pago"));
    assert.ok(!f.body.includes("Fulana"));
    assert.ok(!f.body.includes("@"));
    assert.ok(!f.title.includes("Fulana"));
  });

  it("e-mail (canal privado) cita o nome e nunca promete aplicar sozinho", () => {
    const entries = summarizeNotSubscribed(diffApoioTags(desired, current).notSubscribed);
    const { subject, body } = buildNotSubscribedAlarmEmail(entries, { issueNumber: 7, url: "https://x/7", action: "created" });
    assert.match(subject, /1 apoiador\(es\) pago\(s\) sem assinante ativo/);
    assert.ok(body.includes("Fulana Real"));
    assert.ok(body.includes("NUNCA liga e-mails sozinho"));
    assert.ok(body.includes("#7"));
  });

  it("lista vazia: nada a alarmar (nenhum contato com nível sem assinante)", () => {
    const ok = [{ email: "fulana@x.com", subscriptionId: "s1", apoioNivel: "" }];
    const diff = diffApoioTags([desired[0]], ok);
    assert.deepEqual(summarizeNotSubscribed(diff.notSubscribed), []);
  });
});


describe("leitura degradada do Kit (#16081)", () => {
  const subscribers = (count: number) => Array.from({ length: count }, (_, i) => ({
    email: `s${i}@example.com`, subscriptionId: String(i), apoioNivel: "",
  }));

  it("fetchCurrentKitState devolvendo [] aborta inclusive sem linha de base", async () => {
    for (const previous of [undefined, 100]) {
      await assert.rejects(fetchValidatedKitState(async () => [], previous), /Leitura do Kit suspeita/);
    }
  });

  it("queda >30% aborta; queda de 30%, crescimento e primeira leitura são aceitos", async () => {
    await assert.rejects(fetchValidatedKitState(async () => subscribers(69), 100), /queda acima de 30%/);
    for (const [count, previous] of [[70, 100], [120, 100], [1, undefined]] as const) {
      assert.equal((await fetchValidatedKitState(async () => subscribers(count), previous)).length, count);
    }
  });

  it("falha preserva contagem e cursor anteriores no disco; próxima leitura usa a mesma referência", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apoios-kit-count-"));
    try {
      const path = resolve(dir, "state.json");
      const state = { ...advanceState("pendente", new Date("2026-12-21T09:00:00Z")), lastKitSubscriberCount: 100 };
      saveState(state, path);
      assert.deepEqual(loadState(path), state);
      await assert.rejects(fetchValidatedKitState(async () => [], loadState(path).lastKitSubscriberCount));
      assert.deepEqual(loadState(path), state);
      await assert.rejects(fetchValidatedKitState(async () => subscribers(69), loadState(path).lastKitSubscriberCount));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("propaga erro do fetch sem tratá-lo como leitura válida", async () => {
    await assert.rejects(fetchValidatedKitState(async () => { throw new Error("Kit indisponível"); }, 100), /Kit indisponível/);
  });
});


describe("--accept-kit-baseline (#16086)", () => {
  const subscribers = (count: number) => Array.from({ length: count }, (_, i) => ({
    email: `s${i}@example.com`, subscriptionId: String(i), apoioNivel: "",
  }));
  const seed = (path: string, count: number) =>
    saveState({ ...advanceState("pendente", new Date("2026-12-21T09:00:00Z")), lastKitSubscriberCount: count }, path);

  it("queda grande sem a flag trava, cita o comando exato e não mexe no state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apoios-accept-"));
    try {
      const path = resolve(dir, "state.json");
      seed(path, 100);
      const before = loadState(path);
      await assert.rejects(
        fetchValidatedKitState(async () => subscribers(65), before.lastKitSubscriberCount),
        (e: Error) => /queda acima de 30%/.test(e.message)
          && e.message.includes(ACCEPT_KIT_BASELINE_COMMAND)
          && /confirme no Kit/.test(e.message),
      );
      assert.deepEqual(loadState(path), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("com a flag a referência avança (log com valor antigo e novo) e a execução seguinte passa sem ela", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apoios-accept-"));
    try {
      const path = resolve(dir, "state.json");
      seed(path, 100);
      const logs: string[] = [];
      const current = await fetchValidatedKitState(
        async () => subscribers(65), loadState(path).lastKitSubscriberCount,
        { acceptBaseline: true, log: (m) => logs.push(m) },
      );
      assert.equal(current.length, 65);
      assert.ok(logs.some((l) => l.includes("anterior: 100") && l.includes("nova: 65")));
      // o que o fim do main faz em execução bem-sucedida
      saveState({ ...advanceState(null, new Date("2026-12-22T09:00:00Z")), lastKitSubscriberCount: current.length }, path);
      assert.equal(loadState(path).lastKitSubscriberCount, 65);
      assert.equal((await fetchValidatedKitState(async () => subscribers(65), loadState(path).lastKitSubscriberCount)).length, 65);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a flag vale só para a chamada: sem ela, nova queda volta a travar", async () => {
    await fetchValidatedKitState(async () => subscribers(65), 100, { acceptBaseline: true, log: () => {} });
    await assert.rejects(fetchValidatedKitState(async () => subscribers(40), 65), /queda acima de 30%/);
  });

  it("com a flag, leitura vazia (zero) continua travando, com ou sem referência", async () => {
    for (const previous of [undefined, 100]) {
      await assert.rejects(
        fetchValidatedKitState(async () => [], previous, { acceptBaseline: true, log: () => {} }),
        /Leitura do Kit suspeita: 0 assinantes ativos/,
      );
    }
  });

  it("com a flag, falha de leitura do Kit continua propagando", async () => {
    await assert.rejects(
      fetchValidatedKitState(async () => { throw new Error("Kit indisponível"); }, 100, { acceptBaseline: true, log: () => {} }),
      /Kit indisponível/,
    );
  });

  it("CLI_SPEC aceita --accept-kit-baseline (e --dry-run junto); flag desconhecida segue recusada", () => {
    const io = { out: () => {}, err: () => {} };
    assert.equal(applyCliAction(["--accept-kit-baseline"], CLI_SPEC, io), null);
    assert.equal(applyCliAction(["--dry-run", "--accept-kit-baseline"], CLI_SPEC, io), null);
    assert.equal(applyCliAction(["--accept-baseline"], CLI_SPEC, io), 1);
  });
});

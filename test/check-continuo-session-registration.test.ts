/**
 * test/check-continuo-session-registration.test.ts (#7890)
 *
 * Integração ponta-a-ponta do CLI: lê sidecars de tick sintéticos +
 * registros de sessão sintéticos de diretórios temporários, confirma que o
 * veredito (`status`) reflete o caso central da issue — um tick que rodou
 * (tem sidecar) sem `session-registry.ts register --kind continuo`
 * correspondente vira `"alarm"`, nunca silêncio.
 */
import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultPreScriptLogPath, runCheck } from "../scripts/check-continuo-session-registration.ts";
import { parsePreScriptRegistrations } from "../scripts/lib/continuo-session-registration-check.ts";

const NOW = "2026-09-10T06:00:00.000Z";

let dir: string;
let sidecarDir: string;
let sessionsDir: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "continuo-session-check-"));
  sidecarDir = join(dir, "tick-sidecars");
  sessionsDir = join(dir, "sessions");
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeSidecar(name: string, sessionId: string, firstAt: string, lastAt: string): void {
  mkdirSync(sidecarDir, { recursive: true });
  writeFileSync(
    join(sidecarDir, `${name}.json`),
    JSON.stringify({ sessionId, firstAt, lastAt, toolCallCount: 3, toolCalls: [], capturedAt: NOW }),
    "utf8",
  );
}

function writeSession(
  name: string,
  kind: string,
  sessionId: string,
  startedAt: string,
  lastHeartbeat: string | null,
): void {
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(
    join(sessionsDir, `${name}.json`),
    JSON.stringify({ kind, sessionId, startedAt, lastHeartbeat }),
    "utf8",
  );
}

describe("check-continuo-session-registration CLI", () => {
  it("diretório de sidecars ausente → indeterminate (checkout fresco, #7814 nunca rodou ali)", () => {
    const freshDir = mkdtempSync(join(tmpdir(), "continuo-session-check-fresh-"));
    try {
      const result = runCheck(join(freshDir, "no-sidecars"), join(freshDir, "sessions"), NOW);
      assert.equal(result.status, "indeterminate");
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  });

  it("sidecars existem mas data/sessions/ ausente → indeterminate, nunca 'alarm' precipitado", () => {
    const soloSidecarDir = join(dir, "solo-sidecar");
    mkdirSync(soloSidecarDir, { recursive: true });
    writeFileSync(
      join(soloSidecarDir, "cron_x_20260909_100000.json"),
      JSON.stringify({
        sessionId: "cron_x_20260909_100000",
        firstAt: "2026-09-09T10:00:00.000Z",
        lastAt: "2026-09-09T10:25:00.000Z",
        toolCallCount: 1,
        toolCalls: [],
        capturedAt: NOW,
      }),
      "utf8",
    );
    const result = runCheck(soloSidecarDir, join(dir, "no-sessions-dir"), NOW);
    assert.equal(result.status, "indeterminate");
  });

  it("tick recente com sidecar e SEM sessão continuo correspondente → alarm (o achado do #7641)", () => {
    writeSidecar(
      "cron_x_20260909_140000",
      "cron_x_20260909_140000",
      "2026-09-09T14:00:00.000Z",
      "2026-09-09T14:25:00.000Z",
    );
    // Sessão de um tick BEM anterior — não deveria correlacionar (é o modo
    // de falha que fez `latest_continuo_session` escolher errado no #7641).
    writeSession(
      "continuo-machine-uuid-old",
      "continuo",
      "uuid-old",
      "2026-09-08T08:00:00.000Z",
      "2026-09-08T08:20:00.000Z",
    );
    const result = runCheck(sidecarDir, sessionsDir, NOW);
    assert.equal(result.status, "alarm");
    assert.ok(result.unregisteredTicks.some((t) => t.sessionId === "cron_x_20260909_140000"));
  });

  it("tick recente com sessão continuo registrada na janela → ok", () => {
    const okDir = mkdtempSync(join(tmpdir(), "continuo-session-check-ok-"));
    try {
      const okSidecarDir = join(okDir, "tick-sidecars");
      const okSessionsDir = join(okDir, "sessions");
      mkdirSync(okSidecarDir, { recursive: true });
      mkdirSync(okSessionsDir, { recursive: true });
      writeFileSync(
        join(okSidecarDir, "cron_x_20260909_150000.json"),
        JSON.stringify({
          sessionId: "cron_x_20260909_150000",
          firstAt: "2026-09-09T15:00:00.000Z",
          lastAt: "2026-09-09T15:25:00.000Z",
          toolCallCount: 2,
          toolCalls: [],
          capturedAt: NOW,
        }),
        "utf8",
      );
      writeFileSync(
        join(okSessionsDir, "continuo-machine-uuid-new.json"),
        JSON.stringify({
          kind: "continuo",
          sessionId: "uuid-new",
          startedAt: "2026-09-09T15:03:00.000Z",
          lastHeartbeat: "2026-09-09T15:20:00.000Z",
        }),
        "utf8",
      );
      const result = runCheck(okSidecarDir, okSessionsDir, NOW);
      assert.equal(result.status, "ok");
      assert.equal(result.unregisteredTicks.length, 0);
    } finally {
      rmSync(okDir, { recursive: true, force: true });
    }
  });

  it("sessão kind=continuo-review NÃO conta como registro do contínuo (achado #7890 — colisão de prefixo de nome de arquivo)", () => {
    const collDir = mkdtempSync(join(tmpdir(), "continuo-session-check-coll-"));
    try {
      const collSidecarDir = join(collDir, "tick-sidecars");
      const collSessionsDir = join(collDir, "sessions");
      mkdirSync(collSidecarDir, { recursive: true });
      mkdirSync(collSessionsDir, { recursive: true });
      writeFileSync(
        join(collSidecarDir, "cron_x_20260909_160000.json"),
        JSON.stringify({
          sessionId: "cron_x_20260909_160000",
          firstAt: "2026-09-09T16:00:00.000Z",
          lastAt: "2026-09-09T16:25:00.000Z",
          toolCallCount: 1,
          toolCalls: [],
          capturedAt: NOW,
        }),
        "utf8",
      );
      // Nome de arquivo começa com "continuo-" mas o kind real é
      // "continuo-review" (5º kind, continuo-pr-review.sh) — um filtro por
      // PREFIXO DE NOME casaria isto erroneamente; o filtro correto lê o
      // campo `kind` do JSON.
      writeFileSync(
        join(collSessionsDir, "continuo-review-machine-uuid-rev.json"),
        JSON.stringify({
          kind: "continuo-review",
          sessionId: "uuid-rev",
          startedAt: "2026-09-09T16:05:00.000Z",
          lastHeartbeat: "2026-09-09T16:20:00.000Z",
        }),
        "utf8",
      );
      const result = runCheck(collSidecarDir, collSessionsDir, NOW);
      assert.equal(result.status, "alarm");
    } finally {
      rmSync(collDir, { recursive: true, force: true });
    }
  });

  // ─── #8378 — sessão que registrou, deu heartbeat e ENCERROU LIMPO dentro
  // da janela do tick some de `data/sessions/` (`endSession` faz `rmSync`) —
  // sem o log de ciclo de vida (`data/session-lifecycle.jsonl`, #6624) como
  // 2ª fonte, o checker alarma sobre um tick que na verdade registrou
  // corretamente. Esta é a reprodução do modo de falha real por trás do
  // "17 de 17" da issue.
  describe("#8378 — sessão encerrada limpo é lida de data/session-lifecycle.jsonl", () => {
    function writeLifecycleEvent(
      lifecycleDir: string,
      event: { event: "ended" | "gc-removed-without-end" | "swept-without-end"; kind: string; sessionId: string; startedAt: string; lastHeartbeat: string | null; ts: string },
    ): void {
      mkdirSync(lifecycleDir, { recursive: true });
      writeFileSync(join(lifecycleDir, "session-lifecycle.jsonl"), `${JSON.stringify(event)}\n`, "utf8");
    }

    it("tick cuja sessão continuo já terminou (arquivo removido) ainda conta como registrada via lifecycle log", () => {
      const root = mkdtempSync(join(tmpdir(), "continuo-session-check-8378-"));
      try {
        const rootSidecarDir = join(root, "tick-sidecars");
        const rootSessionsDir = join(root, "sessions"); // propositalmente SEM nenhum arquivo — sessão já terminou e foi removida
        mkdirSync(rootSidecarDir, { recursive: true });
        mkdirSync(rootSessionsDir, { recursive: true });
        writeFileSync(
          join(rootSidecarDir, "cron_x_20260917_161543.json"),
          JSON.stringify({
            sessionId: "cron_x_20260917_161543",
            firstAt: "2026-09-17T19:15:54.453Z",
            lastAt: "2026-09-17T19:22:03.387Z",
            toolCallCount: 5,
            toolCalls: [],
            capturedAt: "2026-09-17T20:30:00.000Z",
          }),
          "utf8",
        );
        // Sem lifecycle log ainda: deve alarmar (comportamento pré-fix preservado).
        const before = runCheck(rootSidecarDir, rootSessionsDir, "2026-09-17T20:30:00.000Z");
        assert.equal(before.status, "alarm");

        // Sessão registrou, deu heartbeat e encerrou LIMPO dentro da janela
        // do tick (com folga) — `endSession` apagou o arquivo real, mas
        // gravou o evento "ended" com startedAt/lastHeartbeat capturados
        // antes da remoção.
        writeLifecycleEvent(root, {
          event: "ended",
          kind: "continuo",
          sessionId: "uuid-real-8378",
          startedAt: "2026-09-17T19:16:10.000Z",
          lastHeartbeat: "2026-09-17T19:21:50.000Z",
          ts: "2026-09-17T19:22:05.000Z",
        });

        const after = runCheck(rootSidecarDir, rootSessionsDir, "2026-09-17T20:30:00.000Z");
        assert.equal(after.status, "ok", after.reason);
        assert.equal(after.unregisteredTicks.length, 0);
        // #14698: após rollout, só há shard da máquina, sem log legado.
        renameSync(join(root, "session-lifecycle.jsonl"), join(root, "session-lifecycle.Neo.jsonl"));
        const sharded = runCheck(rootSidecarDir, rootSessionsDir, "2026-09-17T20:30:00.000Z");
        assert.equal(sharded.status, "ok", sharded.reason);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("evento gc-removed-without-end também conta como registro (o register RODOU, só não chamou end)", () => {
      const root = mkdtempSync(join(tmpdir(), "continuo-session-check-8378-gc-"));
      try {
        const rootSidecarDir = join(root, "tick-sidecars");
        const rootSessionsDir = join(root, "sessions");
        mkdirSync(rootSidecarDir, { recursive: true });
        mkdirSync(rootSessionsDir, { recursive: true });
        writeFileSync(
          join(rootSidecarDir, "cron_x_20260918_010536.json"),
          JSON.stringify({
            sessionId: "cron_x_20260918_010536",
            firstAt: "2026-09-18T04:05:46.765Z",
            lastAt: "2026-09-18T04:21:57.847Z",
            toolCallCount: 4,
            toolCalls: [],
            capturedAt: "2026-09-18T05:00:00.000Z",
          }),
          "utf8",
        );
        writeLifecycleEvent(root, {
          event: "gc-removed-without-end",
          kind: "continuo",
          sessionId: "uuid-gc-8378",
          startedAt: "2026-09-18T04:06:00.000Z",
          lastHeartbeat: "2026-09-18T04:20:00.000Z",
          ts: "2026-09-18T06:00:00.000Z",
        });
        const result = runCheck(rootSidecarDir, rootSessionsDir, "2026-09-18T05:00:00.000Z");
        assert.equal(result.status, "ok", result.reason);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("evento swept-without-end (#10020) também conta como registro — o register RODOU, o sweep só encerrou depois", () => {
      const root = mkdtempSync(join(tmpdir(), "continuo-session-check-10020-swept-"));
      try {
        const rootSidecarDir = join(root, "tick-sidecars");
        const rootSessionsDir = join(root, "sessions");
        mkdirSync(rootSidecarDir, { recursive: true });
        mkdirSync(rootSessionsDir, { recursive: true });
        writeFileSync(
          join(rootSidecarDir, "cron_x_20261010_010536.json"),
          JSON.stringify({
            sessionId: "cron_x_20261010_010536",
            firstAt: "2026-10-10T04:05:46.765Z",
            lastAt: "2026-10-10T04:06:57.847Z",
            toolCallCount: 1,
            toolCalls: [],
            capturedAt: "2026-10-10T05:00:00.000Z",
          }),
          "utf8",
        );
        writeLifecycleEvent(root, {
          event: "swept-without-end",
          kind: "continuo",
          sessionId: "hermes-cron-x-20261010T040540Z",
          startedAt: "2026-10-10T04:05:40.000Z",
          lastHeartbeat: "2026-10-10T04:05:40.000Z",
          ts: "2026-10-10T12:00:00.000Z",
        });
        const result = runCheck(rootSidecarDir, rootSessionsDir, "2026-10-10T05:00:00.000Z");
        assert.equal(result.status, "ok", result.reason);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("evento de OUTRO kind (overnight/develop) no lifecycle log nunca conta pro correlacionador do contínuo", () => {
      const root = mkdtempSync(join(tmpdir(), "continuo-session-check-8378-otherkind-"));
      try {
        const rootSidecarDir = join(root, "tick-sidecars");
        const rootSessionsDir = join(root, "sessions");
        mkdirSync(rootSidecarDir, { recursive: true });
        mkdirSync(rootSessionsDir, { recursive: true });
        writeFileSync(
          join(rootSidecarDir, "cron_x_20260918_022237.json"),
          JSON.stringify({
            sessionId: "cron_x_20260918_022237",
            firstAt: "2026-09-18T05:22:44.162Z",
            lastAt: "2026-09-18T05:24:57.765Z",
            toolCallCount: 2,
            toolCalls: [],
            capturedAt: "2026-09-18T06:00:00.000Z",
          }),
          "utf8",
        );
        writeLifecycleEvent(root, {
          event: "ended",
          kind: "overnight",
          sessionId: "uuid-overnight-8378",
          startedAt: "2026-09-18T05:23:00.000Z",
          lastHeartbeat: "2026-09-18T05:24:30.000Z",
          ts: "2026-09-18T05:25:00.000Z",
        });
        const result = runCheck(rootSidecarDir, rootSessionsDir, "2026-09-18T06:00:00.000Z");
        assert.equal(result.status, "alarm");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("--lifecycle-log-path explícito sobrescreve o default derivado de sessions-dir", () => {
      const root = mkdtempSync(join(tmpdir(), "continuo-session-check-8378-explicit-"));
      try {
        const rootSidecarDir = join(root, "tick-sidecars");
        const rootSessionsDir = join(root, "sessions");
        const otherLifecycleDir = join(root, "elsewhere");
        mkdirSync(rootSidecarDir, { recursive: true });
        mkdirSync(rootSessionsDir, { recursive: true });
        mkdirSync(otherLifecycleDir, { recursive: true });
        writeFileSync(
          join(rootSidecarDir, "cron_x_20260918_032538.json"),
          JSON.stringify({
            sessionId: "cron_x_20260918_032538",
            firstAt: "2026-09-18T06:25:57.483Z",
            lastAt: "2026-09-18T06:44:10.920Z",
            toolCallCount: 3,
            toolCalls: [],
            capturedAt: "2026-09-18T07:00:00.000Z",
          }),
          "utf8",
        );
        writeFileSync(
          join(otherLifecycleDir, "custom-lifecycle.jsonl"),
          `${JSON.stringify({
            event: "ended",
            kind: "continuo",
            sessionId: "uuid-explicit-8378",
            startedAt: "2026-09-18T06:26:10.000Z",
            lastHeartbeat: "2026-09-18T06:43:00.000Z",
            ts: "2026-09-18T06:44:15.000Z",
          })}\n`,
          "utf8",
        );
        const result = runCheck(rootSidecarDir, rootSessionsDir, "2026-09-18T07:00:00.000Z", {
          lifecycleLogPath: join(otherLifecycleDir, "custom-lifecycle.jsonl"),
        });
        assert.equal(result.status, "ok", result.reason);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it("sidecar corrompido (JSON inválido) é ignorado, não derruba a checagem inteira", () => {
    const corruptDir = mkdtempSync(join(tmpdir(), "continuo-session-check-corrupt-"));
    try {
      const corruptSidecarDir = join(corruptDir, "tick-sidecars");
      mkdirSync(corruptSidecarDir, { recursive: true });
      writeFileSync(join(corruptSidecarDir, "broken.json"), "{ not valid json", "utf8");
      const result = runCheck(corruptSidecarDir, join(corruptDir, "sessions-missing"), NOW);
      // sessions dir ainda ausente -> indeterminate; o ponto do teste é que
      // ler o sidecar corrompido não lança.
      assert.equal(result.status, "indeterminate");
      assert.ok(result.readErrors.some((e) => e.includes("broken.json")));
    } finally {
      rmSync(corruptDir, { recursive: true, force: true });
    }
  });
});

// O evento real da #14521 sobreviveu apenas em .conflict2 do bisync.
for (const canonical of [true, false]) {
  it(`#14521: conflito preserva registro (canônico presente=${canonical})`, () => {
    const root = mkdtempSync(join(tmpdir(), "registration-conflict-"));
    try {
      const ticks = join(root, "ticks");
      const sessions = join(root, "sessions");
      mkdirSync(ticks);
      mkdirSync(sessions);
      writeFileSync(join(ticks, "tick.json"), JSON.stringify({
        sessionId: "cron_5d791ef6fc2c_20261129_183018",
        firstAt: "2026-11-29T21:30:22.203Z", lastAt: "2026-11-29T21:33:36.672Z",
      }));
      const log = join(root, "session-lifecycle.jsonl");
      if (canonical) writeFileSync(log, "");
      const event = JSON.stringify({
        event: "ended", kind: "continuo",
        sessionId: "hermes-cron-5d791ef6fc2c-20261129T213016Z",
        startedAt: "2026-11-29T21:30:18.697Z",
        lastHeartbeat: "2026-11-29T21:30:18.697Z",
      });
      const now = "2026-11-30T16:30:00.000Z";
      // Arquivos alheios e cópia corrompida nunca provam registro.
      writeFileSync(`${log}.conflict1`, "invalid json");
      writeFileSync(`${log}.conflict2.bak`, event);
      assert.equal(runCheck(ticks, sessions, now).status, "alarm");
      writeFileSync(`${log}.conflict2`, event + "\n");
      assert.equal(runCheck(ticks, sessions, now).status, "ok");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// #14666: o tick cron_5d791ef6fc2c_20261201_141645 registrou pelo pré-script
// (17:16:45Z, exit=0), mas o evento de fim se perdeu no lifecycle log
// compartilhado entre máquinas. O pre-script.log local prova o registro.
describe("#14666 — pre-script.log do cron como 3ª fonte de registro", () => {
  const PRE_SCRIPT = [
    "2026-12-01T17:16:44Z hermes-cron-5d791ef6fc2c-20261201T171644Z [register-continuo-tick] início job=5d791ef6fc2c repo=/home/vjpixel/diaria-studio",
    "2026-12-01T17:16:45Z hermes-cron-5d791ef6fc2c-20261201T171644Z [register-continuo-tick] register tentativa 1/2 exit=0: npm notice run diaria-studio@0.1.0 npx",
    "npm notice run 'tsx' scripts/lib/session-registry.ts register --kind continuo --session-id hermes-cron-5d791ef6fc2c-20261201T171644Z",
    "session-registry: registered /home/vjpixel/diaria-studio/data/sessions/continuo-300-hermes-cron-5d791ef6fc2c-20261201T171644Z.json",
    "",
  ].join("\n");
  const NOW_14666 = "2026-12-02T16:30:00.000Z";

  function setup(): { root: string; ticks: string; sessions: string } {
    const root = mkdtempSync(join(tmpdir(), "registration-prescript-14666-"));
    const ticks = join(root, "tick-sidecars");
    const sessions = join(root, "sessions");
    mkdirSync(ticks);
    mkdirSync(sessions);
    writeFileSync(join(ticks, "cron_5d791ef6fc2c_20261201_141645.json"), JSON.stringify({
      sessionId: "cron_5d791ef6fc2c_20261201_141645",
      firstAt: "2026-12-01T17:16:52.870Z",
      lastAt: "2026-12-01T18:00:17.362Z",
    }));
    // lifecycle log presente, sem o evento do tick (a linha perdida).
    writeFileSync(join(root, "session-lifecycle.jsonl"), "");
    return { root, ticks, sessions };
  }

  it("sem pre-script.log o caso real alarma (reprodução do falso alarme)", () => {
    const { root, ticks, sessions } = setup();
    try {
      assert.equal(runCheck(ticks, sessions, NOW_14666).status, "alarm");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("com o register exit=0 no pre-script.log o tick conta como registrado", () => {
    const { root, ticks, sessions } = setup();
    try {
      const log = join(root, "pre-script.log");
      writeFileSync(log, PRE_SCRIPT);
      const result = runCheck(ticks, sessions, NOW_14666, { preScriptLogPath: log });
      assert.equal(result.status, "ok", result.reason);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("register com exit não-zero (ou log ausente) nunca prova registro", () => {
    const { root, ticks, sessions } = setup();
    try {
      const log = join(root, "pre-script.log");
      writeFileSync(log, PRE_SCRIPT.replace("exit=0", "exit=1"));
      assert.equal(runCheck(ticks, sessions, NOW_14666, { preScriptLogPath: log }).status, "alarm");
      assert.equal(
        runCheck(ticks, sessions, NOW_14666, { preScriptLogPath: join(root, "ausente.log") }).status,
        "alarm",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("parsePreScriptRegistrations só aceita a linha de register exit=0", () => {
    assert.deepEqual(parsePreScriptRegistrations(PRE_SCRIPT), [{
      sessionId: "hermes-cron-5d791ef6fc2c-20261201T171644Z",
      startedAt: "2026-12-01T17:16:45Z",
      lastHeartbeat: "2026-12-01T18:16:45.000Z",
    }]);
  });

  // #15673: register exit=0 às 10:08:33Z, 1º evento do sidecar às 10:55:50Z
  // (47min depois, fora da folga de 15min de um ponto). Não pode alarmar.
  it("#15673: register exit=0 que precede o 1º evento do tick em 47min conta como registrado", () => {
    const root = mkdtempSync(join(tmpdir(), "registration-prescript-15673-"));
    try {
      const ticks = join(root, "tick-sidecars");
      const sessions = join(root, "sessions");
      mkdirSync(ticks);
      mkdirSync(sessions);
      writeFileSync(join(ticks, "cron_5d791ef6fc2c_20261215_070833.json"), JSON.stringify({
        sessionId: "cron_5d791ef6fc2c_20261215_070833",
        firstAt: "2026-12-15T10:55:50.753Z",
        lastAt: "2026-12-15T12:58:55.557Z",
      }));
      writeFileSync(join(root, "session-lifecycle.jsonl"), "");
      const log = join(root, "pre-script.log");
      writeFileSync(log, "2026-12-15T10:08:33Z hermes-cron-5d791ef6fc2c-20261215T100831Z [register-continuo-tick] register tentativa 1/2 exit=0: ok\n");
      const now = "2026-12-15T16:00:00.000Z";
      assert.equal(runCheck(ticks, sessions, now, { preScriptLogPath: log }).status, "ok");
      assert.equal(runCheck(ticks, sessions, now).status, "alarm");
      // tick vizinho 3h depois do registro NÃO é coberto por ele.
      writeFileSync(join(ticks, "cron_5d791ef6fc2c_20261215_105900.json"), JSON.stringify({
        sessionId: "cron_5d791ef6fc2c_20261215_105900",
        firstAt: "2026-12-15T13:59:50.000Z",
        lastAt: "2026-12-15T14:30:00.000Z",
      }));
      const r = runCheck(ticks, sessions, now, { preScriptLogPath: log });
      assert.equal(r.status, "alarm");
      assert.equal(r.unregisteredTicks.length, 1);
      assert.equal(r.unregisteredTicks[0].sessionId, "cron_5d791ef6fc2c_20261215_105900");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #15673: borda da janela (60min a frente + 15min de folga = 75min).
  for (const [offsetMin, expected] of [[74, "ok"], [76, "alarm"]] as const) {
    it(`#15673: tick com 1º evento ${offsetMin}min depois do register exit=0 => ${expected}`, () => {
      const root = mkdtempSync(join(tmpdir(), "registration-prescript-edge-"));
      try {
        const ticks = join(root, "tick-sidecars");
        const sessions = join(root, "sessions");
        mkdirSync(ticks);
        mkdirSync(sessions);
        const registerMs = Date.parse("2026-12-15T10:00:00Z");
        const firstAt = new Date(registerMs + offsetMin * 60 * 1000).toISOString();
        writeFileSync(join(ticks, "cron_edge_20261215_100000.json"), JSON.stringify({
          sessionId: "cron_edge_20261215_100000",
          firstAt,
          lastAt: new Date(registerMs + (offsetMin + 30) * 60 * 1000).toISOString(),
        }));
        writeFileSync(join(root, "session-lifecycle.jsonl"), "");
        const log = join(root, "pre-script.log");
        writeFileSync(log, "2026-12-15T10:00:00Z hermes-cron-edge [register-continuo-tick] register tentativa 1/2 exit=0: ok\n");
        assert.equal(runCheck(ticks, sessions, "2026-12-15T16:00:00.000Z", { preScriptLogPath: log }).status, expected);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("defaultPreScriptLogPath segue a precedência do register-continuo-tick.sh", () => {
    assert.equal(defaultPreScriptLogPath({ HERMES_CONTINUO_PRE_SCRIPT_LOG: "/x/p.log", HOME: "/h" }), "/x/p.log");
    assert.equal(defaultPreScriptLogPath({ HERMES_CRON_OUTPUT_DIR: "/o", HOME: "/h" }), join("/o", "pre-script.log"));
    assert.equal(
      defaultPreScriptLogPath({ HOME: "/h" }),
      join("/h", ".hermes", "cron", "output", "5d791ef6fc2c", "pre-script.log"),
    );
    assert.equal(defaultPreScriptLogPath({}), undefined);
  });
});

// Review do PR #14696 (finding média/P3): a regex do parser acopla o checker
// ao texto que `register-continuo-tick.sh` grava. Este teste roda o script
// REAL (com `npx` fake no PATH, como o register-continuo-tick.test.sh) e passa
// o log gerado pelo parser: se o shell mudar o formato da linha, o parser
// deixa de achar o registro e este teste quebra, em vez de o checker voltar
// ao falso alarme em silêncio.
describe("#14666 — contrato do pre-script.log com register-continuo-tick.sh", () => {
  const REGISTER_SCRIPT = fileURLToPath(new URL("../hermes/scripts/register-continuo-tick.sh", import.meta.url));
  const skip = process.platform === "win32" ? "script real roda no 300 (Linux); npx fake exige bash POSIX" : false;

  function runRegister(registerRc: number): { log: string; sessionId: string } {
    const root = mkdtempSync(join(tmpdir(), "registration-contract-14666-"));
    try {
      const bin = join(root, "bin");
      const repo = join(root, "repo");
      mkdirSync(bin);
      mkdirSync(repo);
      const npx = join(bin, "npx");
      writeFileSync(
        npx,
        `#!/usr/bin/env bash\ncase "$*" in *" register "*) echo "session-registry: fake"; exit ${registerRc};; esac\nexit 0\n`,
      );
      chmodSync(npx, 0o755);
      const log = join(root, "pre-script.log");
      const result = spawnSync("bash", [REGISTER_SCRIPT], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          REPO_ROOT_OVERRIDE: repo,
          SESSION_ID_FILE_OVERRIDE: join(root, "session-id"),
          SESSION_TS_OVERRIDE: "20261201T171644Z",
          HERMES_CONTINUO_PRE_SCRIPT_LOG: log,
          HERMES_CRON_OUTPUT_DIR: join(root, "cron-output"),
          HERMES_CONTINUO_JOB_ID: "5d791ef6fc2c",
          REGISTER_RETRY_DELAY_OVERRIDE: "0",
        },
      });
      assert.equal(result.status, 0, result.stderr);
      return { log: readFileSync(log, "utf8"), sessionId: result.stdout.trim() };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("register exit=0 do script real vira exatamente 1 janela no parser", { skip }, () => {
    const { log, sessionId } = runRegister(0);
    assert.equal(sessionId, "hermes-cron-5d791ef6fc2c-20261201T171644Z");
    const windows = parsePreScriptRegistrations(log);
    assert.equal(windows.length, 1, log);
    assert.equal(windows[0].sessionId, sessionId);
    assert.match(windows[0].startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("register que falha nas 2 tentativas do script real nunca vira janela", { skip }, () => {
    const { log } = runRegister(1);
    assert.match(log, /register tentativa 2\/2 exit=1/);
    assert.deepEqual(parsePreScriptRegistrations(log), []);
  });
});

/**
 * test/run-log-segments-14560.test.ts (#14560, continuação da #14525) —
 * rotação por tamanho do run-log e leitura do histórico por segmentos.
 *
 * Regressão: sem rotação, `data/run-log.jsonl` chegou a 14,6 MB e cada append
 * fazia o Drive for desktop reler e reenviar o arquivo inteiro. Os testes
 * travam (1) o teto por segmento, (2) que os leitores enxergam eventos de
 * segmentos e meses diferentes, (3) o tail do Studio durante a rotação e
 * (4) escritores concorrentes sem perda de linha.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  compactStamp,
  listRunLogFiles,
  listRunLogSegments,
  readRunLogLines,
  readRunLogText,
  rotateRunLogIfNeeded,
  runLogExists,
  runLogSegmentsDir,
  segmentFileName,
  segmentRotatedAtMs,
  RUN_LOG_SEGMENT_MAX_BYTES,
} from "../scripts/lib/run-log-segments.ts";
import { logEvent } from "../scripts/lib/run-log.ts";
import { readNewRunLogEvents, tailJsonl } from "../scripts/studio-ui/run-log-tail.ts";
import { readRunLog } from "../scripts/report-stage4-timing.ts";
import { measureMergeTrainCiRuns } from "../scripts/measure-merge-train-ci-runs.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function setup(): { dir: string; logPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "run-log-seg-14560-"));
  const logPath = join(dir, "data", "run-log.jsonl");
  mkdirSync(join(dir, "data"), { recursive: true });
  return { dir, logPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function line(msg: string, ts = "2026-12-01T00:00:00.000Z"): string {
  return JSON.stringify({ timestamp: ts, edition: null, stage: null, agent: "t", level: "info", message: msg, details: null }) + "\n";
}

function writeSegment(logPath: string, at: string, body: string): string {
  const dir = runLogSegmentsDir(logPath);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, segmentFileName(logPath, new Date(at), 1));
  writeFileSync(p, body);
  return p;
}

function messages(lines: string[]): string[] {
  return lines.filter((l) => l.trim()).map((l) => (JSON.parse(l) as { message: string }).message);
}

describe("nomes de segmento (#14560)", () => {
  it("dir irmão `run-log-segments`, nome com o instante da rotação e ida-e-volta do carimbo", () => {
    const logPath = "/x/data/run-log.jsonl";
    assert.equal(runLogSegmentsDir(logPath), join("/x/data", "run-log-segments"));
    const now = new Date("2026-12-01T18:26:00.123Z");
    assert.equal(compactStamp(now), "20261201T182600123Z");
    const name = segmentFileName(logPath, now, 4242);
    assert.equal(name, "run-log.20261201T182600123Z-4242.jsonl");
    assert.equal(segmentRotatedAtMs(logPath, name), now.getTime());
    // casa o padrão local-only `run-log*.jsonl` de data-sync-exclusions.ts
    assert.match(name, /^run-log.*\.jsonl$/);
    assert.equal(segmentRotatedAtMs(logPath, "run-log-Neo-2.jsonl"), null);
    assert.equal(segmentRotatedAtMs(logPath, ".rotate.lock"), null);
  });
});

describe("rotateRunLogIfNeeded (#14560)", () => {
  it("abaixo do teto não rotaciona; ausente/vazio também não", () => {
    const { logPath, cleanup } = setup();
    try {
      assert.equal(rotateRunLogIfNeeded(logPath, 10, { maxBytes: 100 }).reason, "missing");
      writeFileSync(logPath, "");
      assert.equal(rotateRunLogIfNeeded(logPath, 1000, { maxBytes: 100 }).reason, "empty");
      writeFileSync(logPath, "x".repeat(50));
      assert.equal(rotateRunLogIfNeeded(logPath, 50, { maxBytes: 100 }).rotated, false);
      assert.equal(existsSync(runLogSegmentsDir(logPath)), false);
    } finally {
      cleanup();
    }
  });

  it("acima do teto move o ativo para um segmento, sem sobrescrever segmento existente", () => {
    const { logPath, cleanup } = setup();
    try {
      const now = new Date("2026-12-01T10:00:00.000Z");
      writeFileSync(logPath, "a".repeat(90));
      const r1 = rotateRunLogIfNeeded(logPath, 20, { maxBytes: 100, now, tag: 7 });
      assert.equal(r1.rotated, true);
      assert.equal(existsSync(logPath), false);
      writeFileSync(logPath, "b".repeat(90));
      const r2 = rotateRunLogIfNeeded(logPath, 20, { maxBytes: 100, now, tag: 7 });
      assert.equal(r2.rotated, true);
      assert.notEqual(r2.segmentPath, r1.segmentPath);
      assert.equal(readFileSync(r1.segmentPath!, "utf8"), "a".repeat(90));
      assert.equal(readFileSync(r2.segmentPath!, "utf8"), "b".repeat(90));
      assert.equal(existsSync(join(runLogSegmentsDir(logPath), ".rotate.lock")), false, "lock solto");
    } finally {
      cleanup();
    }
  });

  it("carimbo sempre depois do segmento mais novo: relógio atrasado e mesmo ms não invertem a ordem de leitura", () => {
    const { logPath, cleanup } = setup();
    try {
      // Cenário do CI da PR #14600: um processo lê o relógio, espera o lock e
      // rotaciona DEPOIS de outro que leu um instante posterior. Com o
      // carimbo lido fora do lock, o segmento mais novo ganhava o nome mais
      // velho e as linhas do mesmo escritor saíam fora de ordem.
      const later = new Date("2026-12-01T10:00:00.500Z");
      const earlier = new Date("2026-12-01T10:00:00.100Z");
      writeFileSync(logPath, line("velho"));
      const r1 = rotateRunLogIfNeeded(logPath, 1000, { maxBytes: 100, now: later, tag: 99999 });
      writeFileSync(logPath, line("novo"));
      const r2 = rotateRunLogIfNeeded(logPath, 1000, { maxBytes: 100, now: earlier, tag: 11111 });
      // Mesmo ms do anterior, com pid que ordena antes como texto.
      writeFileSync(logPath, line("mais-novo"));
      const r3 = rotateRunLogIfNeeded(logPath, 1000, { maxBytes: 100, now: later, tag: 1 });
      assert.ok(r1.rotated && r2.rotated && r3.rotated);
      assert.deepEqual(listRunLogSegments(logPath), [r1.segmentPath, r2.segmentPath, r3.segmentPath]);
      assert.deepEqual(messages(readRunLogLines(logPath)), ["velho", "novo", "mais-novo"]);
    } finally {
      cleanup();
    }
  });

  it("rename que falha (EBUSY no Windows) não lança e não perde o ativo", () => {
    const { logPath, cleanup } = setup();
    try {
      writeFileSync(logPath, "a".repeat(200));
      const r = rotateRunLogIfNeeded(logPath, 1, {
        maxBytes: 100,
        rename: () => {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        },
      });
      assert.deepEqual(r, { rotated: false, reason: "rename-failed" });
      assert.equal(statSync(logPath).size, 200);
    } finally {
      cleanup();
    }
  });

  it("lock vivo de outro processo: pula a rotação; lock velho é recolhido", () => {
    const { logPath, cleanup } = setup();
    try {
      writeFileSync(logPath, "a".repeat(200));
      mkdirSync(runLogSegmentsDir(logPath), { recursive: true });
      const lock = join(runLogSegmentsDir(logPath), ".rotate.lock");
      writeFileSync(lock, "");
      assert.equal(rotateRunLogIfNeeded(logPath, 1, { maxBytes: 100 }).reason, "locked");
      const future = new Date(Date.now() + 10 * 60_000);
      assert.equal(rotateRunLogIfNeeded(logPath, 1, { maxBytes: 100, now: future }).rotated, true);
    } finally {
      cleanup();
    }
  });

  it("append sequencial nunca cresce um segmento além do teto e preserva todas as linhas em ordem", () => {
    const { logPath, cleanup } = setup();
    try {
      const maxBytes = 600;
      let t = Date.parse("2026-11-30T23:59:00.000Z");
      const expected: string[] = [];
      for (let i = 0; i < 120; i++) {
        const l = line(`e${i}`);
        rotateRunLogIfNeeded(logPath, Buffer.byteLength(l), { maxBytes, now: new Date(t++), tag: 1 });
        appendFileSync(logPath, l);
        expected.push(`e${i}`);
      }
      const segs = listRunLogSegments(logPath);
      assert.ok(segs.length >= 10, `esperava várias rotações, veio ${segs.length}`);
      for (const f of [...segs, logPath]) assert.ok(statSync(f).size <= maxBytes, `${f} passou do teto`);
      assert.deepEqual(messages(readRunLogLines(logPath)), expected);
    } finally {
      cleanup();
    }
  });

  it("lock ocupado: grava sem rotacionar e o ativo passa do teto sem limite fixo; solto o lock, a próxima chamada rotaciona (#14733)", () => {
    // Versão determinística do que o teste de 4 processos via por timing: o
    // excesso sobre o teto depende só de quanto tempo o lock ficou preso.
    const { logPath, cleanup } = setup();
    try {
      const maxBytes = 500;
      mkdirSync(runLogSegmentsDir(logPath), { recursive: true });
      const lock = join(runLogSegmentsDir(logPath), ".rotate.lock");
      writeFileSync(lock, "");
      const expected: string[] = [];
      for (let i = 0; i < 60; i++) {
        const l = line(`l${i}`);
        assert.equal(rotateRunLogIfNeeded(logPath, Buffer.byteLength(l), { maxBytes }).rotated, false);
        appendFileSync(logPath, l);
        expected.push(`l${i}`);
      }
      assert.ok(statSync(logPath).size > maxBytes * 5, `ativo com ${statSync(logPath).size} B: o lock preso não limita o excesso`);
      assert.equal(listRunLogSegments(logPath).length, 0);
      rmSync(lock);
      const r = rotateRunLogIfNeeded(logPath, 10, { maxBytes });
      assert.equal(r.rotated, true);
      assert.deepEqual(messages(readRunLogLines(logPath)), expected, "nenhuma linha perdida");
    } finally {
      cleanup();
    }
  });
});

describe("logEvent rotaciona no teto padrão (#14560)", () => {
  it("ativo de ~2 MB vira segmento e o evento novo vai para um ativo pequeno", () => {
    const { dir, logPath, cleanup } = setup();
    try {
      writeFileSync(logPath, line("velho").repeat(Math.ceil(RUN_LOG_SEGMENT_MAX_BYTES / line("velho").length)));
      assert.ok(statSync(logPath).size >= RUN_LOG_SEGMENT_MAX_BYTES);
      assert.equal(logEvent({ edition: null, stage: null, agent: "t", level: "info", message: "novo" }, dir), true);
      assert.equal(listRunLogSegments(logPath).length, 1);
      assert.deepEqual(messages(readFileSync(logPath, "utf8").split("\n")), ["novo"]);
      const all = messages(readRunLogLines(logPath));
      assert.equal(all.at(-1), "novo");
      assert.equal(all.filter((m) => m === "velho").length, all.length - 1);
    } finally {
      cleanup();
    }
  });
});

describe("leitura entre segmentos e meses (#14560)", () => {
  it("segmentos de meses diferentes + ativo saem em ordem cronológica; sinceMs pula só segmentos velhos", () => {
    const { logPath, cleanup } = setup();
    try {
      writeSegment(logPath, "2026-11-30T23:00:00.000Z", line("nov", "2026-11-30T22:00:00.000Z"));
      writeSegment(logPath, "2026-10-15T00:00:00.000Z", line("out", "2026-10-14T00:00:00.000Z"));
      // segmento sem \n final não pode colar na linha seguinte
      writeSegment(logPath, "2026-12-01T05:00:00.000Z", line("dez-1", "2026-12-01T04:00:00.000Z").trimEnd());
      writeFileSync(logPath, line("dez-2", "2026-12-01T06:00:00.000Z"));
      assert.deepEqual(messages(readRunLogLines(logPath)), ["out", "nov", "dez-1", "dez-2"]);
      const since = Date.parse("2026-11-01T00:00:00.000Z");
      assert.deepEqual(messages(readRunLogLines(logPath, { sinceMs: since })), ["nov", "dez-1", "dez-2"]);
      assert.equal(listRunLogFiles(logPath).at(-1), logPath);
    } finally {
      cleanup();
    }
  });

  it("sem nada: [] e runLogExists false; só segmentos: runLogExists true", () => {
    const { logPath, cleanup } = setup();
    try {
      assert.deepEqual(readRunLogLines(logPath), []);
      assert.equal(readRunLogText(logPath), "");
      assert.equal(runLogExists(logPath), false);
      writeSegment(logPath, "2026-11-01T00:00:00.000Z", line("x"));
      assert.equal(runLogExists(logPath), true);
    } finally {
      cleanup();
    }
  });

  it("leitores adaptados enxergam o histórico rotacionado (report-stage4-timing, measure-merge-train-ci-runs)", () => {
    const { dir, logPath, cleanup } = setup();
    try {
      writeSegment(logPath, "2026-11-30T00:00:00.000Z", line("antigo"));
      writeFileSync(logPath, line("recente"));
      assert.deepEqual(
        readRunLog(logPath).map((e) => (e as { message: string }).message),
        ["antigo", "recente"],
      );
      writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ logging: { path: "data/run-log.jsonl" } }));
      const ev = (ts: string) =>
        JSON.stringify({ timestamp: ts, edition: "261201", stage: null, agent: "overnight", level: "info", message: "merge_train_ci_runs", details: { kind: "overnight", runs: 2 } }) + "\n";
      writeSegment(logPath, "2026-11-29T00:00:00.000Z", ev("2026-11-28T00:00:00.000Z"));
      appendFileSync(logPath, ev("2026-12-01T00:00:00.000Z"));
      const withSegments = JSON.stringify(measureMergeTrainCiRuns(dir));
      rmSync(runLogSegmentsDir(logPath), { recursive: true, force: true });
      const activeOnly = JSON.stringify(measureMergeTrainCiRuns(dir));
      assert.notEqual(withSegments, activeOnly, "o segmento precisa entrar na medição");
    } finally {
      cleanup();
    }
  });
});

describe("tail do Studio durante a rotação (#14560)", () => {
  function rotateNow(logPath: string, at: string): void {
    const dir = runLogSegmentsDir(logPath);
    mkdirSync(dir, { recursive: true });
    renameSync(logPath, join(dir, segmentFileName(logPath, new Date(at), 1)));
  }

  it("linhas gravadas entre a última leitura e a rotação não se perdem (sem inode)", () => {
    const { logPath, cleanup } = setup();
    try {
      writeFileSync(logPath, line("a") + line("b"));
      const { newSize } = readNewRunLogEvents(logPath, 0);
      appendFileSync(logPath, line("c")); // ainda não lida
      rotateNow(logPath, "2026-12-01T10:00:00.000Z");
      writeFileSync(logPath, line("d"));
      const { events } = readNewRunLogEvents(logPath, newSize);
      assert.deepEqual(events.map((e) => (e as { message: string }).message), ["c", "d"]);
    } finally {
      cleanup();
    }
  });

  it("detecta a troca pelo inode mesmo quando o ativo novo já passou do tamanho lido", () => {
    const { logPath, cleanup } = setup();
    try {
      writeFileSync(logPath, line("a"));
      const r0 = readNewRunLogEvents(logPath, 0);
      assert.ok(r0.ino && r0.ino !== 0, "FS de teste informa inode");
      appendFileSync(logPath, line("b"));
      rotateNow(logPath, "2026-12-01T10:00:00.000Z");
      writeFileSync(logPath, line("c") + line("d") + line("e"));
      const r1 = readNewRunLogEvents(logPath, r0.newSize, r0.ino);
      assert.deepEqual(r1.events.map((e) => (e as { message: string }).message), ["b", "c", "d", "e"]);
      const r2 = readNewRunLogEvents(logPath, r1.newSize, r1.ino);
      assert.deepEqual(r2.events, []);
    } finally {
      cleanup();
    }
  });

  it("janela sem ativo (logo após o rename): lê o resto do segmento e recomeça do zero no ativo novo", () => {
    const { logPath, cleanup } = setup();
    try {
      writeFileSync(logPath, line("a"));
      const r0 = readNewRunLogEvents(logPath, 0);
      appendFileSync(logPath, line("b"));
      rotateNow(logPath, "2026-12-01T10:00:00.000Z");
      const r1 = readNewRunLogEvents(logPath, r0.newSize, r0.ino);
      assert.deepEqual(r1.events.map((e) => (e as { message: string }).message), ["b"]);
      writeFileSync(logPath, line("c"));
      const r2 = readNewRunLogEvents(logPath, r1.newSize, r1.ino);
      assert.deepEqual(r2.events.map((e) => (e as { message: string }).message), ["c"]);
    } finally {
      cleanup();
    }
  });

  it("tail inicial completa com o fim dos segmentos quando o ativo acabou de rotacionar", () => {
    const { logPath, cleanup } = setup();
    try {
      writeSegment(logPath, "2026-11-30T00:00:00.000Z", line("s1") + line("s2"));
      writeSegment(logPath, "2026-12-01T00:00:00.000Z", line("s3") + line("s4"));
      writeFileSync(logPath, line("a1"));
      assert.deepEqual(
        (tailJsonl(logPath, 4) as Array<{ message: string }>).map((e) => e.message),
        ["s2", "s3", "s4", "a1"],
      );
      assert.deepEqual((tailJsonl(logPath, 1) as Array<{ message: string }>).map((e) => e.message), ["a1"]);
    } finally {
      cleanup();
    }
  });
});

describe("escritores concorrentes (#14560)", () => {
  it("4 processos gravando com rotação: nenhuma linha perdida ou duplicada, ordem de cada escritor preservada", async () => {
    const { dir, logPath, cleanup } = setup();
    try {
      const child = join(dir, "writer.ts");
      const mod = join(REPO_ROOT, "scripts", "lib", "run-log-segments.ts");
      writeFileSync(
        child,
        [
          `import { appendFileSync } from "node:fs";`,
          `import { rotateRunLogIfNeeded } from ${JSON.stringify(mod)};`,
          `const [logPath, id, n] = process.argv.slice(2);`,
          `for (let i = 0; i < Number(n); i++) {`,
          `  const l = JSON.stringify({ timestamp: new Date().toISOString(), message: id + ":" + i }) + "\\n";`,
          `  rotateRunLogIfNeeded(logPath, Buffer.byteLength(l), { maxBytes: 1500 });`,
          `  appendFileSync(logPath, l);`,
          `}`,
        ].join("\n"),
      );
      const N = 150;
      const writers = ["w0", "w1", "w2", "w3"];
      await Promise.all(
        writers.map(
          (id) =>
            new Promise<void>((res, rej) => {
              const p = spawn(process.execPath, ["--import", "tsx", child, logPath, id, String(N)], {
                cwd: REPO_ROOT,
                stdio: ["ignore", "ignore", "pipe"],
              });
              let err = "";
              p.stderr.on("data", (d) => (err += d));
              p.on("exit", (code) => (code === 0 ? res() : rej(new Error(`writer ${id} saiu ${code}: ${err}`))));
            }),
        ),
      );
      const msgs = messages(readRunLogLines(logPath));
      assert.equal(msgs.length, writers.length * N, "nenhuma linha perdida nem duplicada");
      assert.equal(new Set(msgs).size, msgs.length);
      for (const id of writers) {
        const mine = msgs.filter((m) => m.startsWith(id + ":")).map((m) => Number(m.split(":")[1]));
        assert.deepEqual(mine, [...Array(N).keys()], `ordem de ${id}`);
      }
      // Rotação com ~48 KB gravados contra um teto de 1500: sempre há pelo
      // menos uma (quem pega o lock com o ativo acima do teto rotaciona; quem
      // não pega, só não pega porque outro está rotacionando). "Ativo que
      // nunca rotaciona" não passa daqui.
      assert.ok(listRunLogSegments(logPath).length >= 1, "houve rotação");
      const segDir = runLogSegmentsDir(logPath);
      assert.ok(!readdirSync(segDir).includes(".rotate.lock"), "lock solto no fim");
      // Sem teto de bytes por arquivo aqui (#14733): enquanto um processo
      // segura o .rotate.lock, os outros recebem "locked" e gravam no ativo sem
      // rotacionar (fail-soft: log nunca espera lock), então o excesso cresce
      // com o tempo em que o dono do lock ficou fora da CPU, sem limite fixo
      // (docblock de run-log-segments.ts). Todo limite de bytes neste teste
      // mediu o escalonador do runner, não o código: 1905 B contra 1820 na
      // PR #14600, 7661 B contra 4500 (3× o teto) na PR #14721. O teto vale
      // de forma determinística para um escritor por vez ("append sequencial
      // nunca cresce um segmento além do teto") e o lock ocupado tem teste
      // próprio ("lock ocupado: grava sem rotacionar...").
    } finally {
      cleanup();
    }
  });
});

/**
 * test/session-beacon-hook.test.ts (#6168 Parte B)
 *
 * O argumento central de desenho da issue é uma observação sobre este repo:
 * **o que depende de skill lembrar, não acontece.** Três mecanismos corretos,
 * testados e INERTES provaram isso — `heartbeat --active-worktrees` (#5156
 * item 6, nunca chamado por skill nenhuma, campo `undefined` há meses),
 * `register --pid` (#6160, fechado por HOOK e não por skill) e
 * `plan.session_id` (#5156 item 11, rollout pendente).
 *
 * Por isso o beacon é um hook `PreToolUse`. O teste que importa mais neste
 * arquivo é o último: um registro que nasce **só de chamadas de ferramenta**,
 * sem nenhuma skill chamar nada.
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, copyFileSync, rmSync, closeSync, openSync, unlinkSync, renameSync, existsSync, symlinkSync, utimesSync } from "node:fs";
import { spawnSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { childClosed } from "./_helpers/child-closed.ts";

/**
 * #18114: no Windows o rename falha enquanto outro processo (o beacon do teste)
 * tem o destino aberto. Só esses códigos repetem, e com limite.
 */
function renameRetrying(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt >= 50 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

import {
  BEACON_KIND,
  COORDINATOR_KIND_PREFIXES,
  TOUCHED_PATHS_CAP,
  MIN_WRITE_INTERVAL_MS,
  buildBeaconRecord,
  collapsePaths,
  extractTouchedPaths,
  findExistingSessionFile,
  resolveWritePathAtWriteTime,
  normalizePath,
  readCurrentBranch,
  resolveMainRepoRootNoSpawn,
  sniffVerb,
  isLinkedWorktree,
  findGitRootNoSpawn,
  machineTag,
  dispatchBeacon,
  buildBeaconJob,
  confirmBeacon,
  isUnderDataLink,
  sweepBeaconTmp,
  writeBeacon,
  MAX_SENT_PATH_BYTES,
} from "../.claude/hooks/session-beacon.mjs";
import {
  acquireInflightSlot, MAX_IN_FLIGHT, spawnDetachedNode,
  drainHookRunLogSpool, persistHookRunLog, spoolHookRunLogLine, MAX_SPOOLED,
} from "../.claude/hooks/lib/hook-run-log.mjs";
import { logHookBlock } from "../.claude/hooks/lib/hook-block-log.mjs";

describe("#17681: freio do lançamento no processo do hook", () => {
  const job = { sessionId: "freio", branch: "b", newPaths: [] as string[], verb: null as string | null };

  /** Roda `calls` em sequência num tmpdir isolado e devolve quantos filhos subiram. */
  function launches(calls: Array<[typeof job, number]>, spoil?: (stampFile: string) => void): number {
    const tmpRoot = mkdtempSync(join(tmpdir(), "beacon-freio-"));
    let count = 0;
    try {
      for (const [j, nowMs] of calls) {
        dispatchBeacon(j, { tmpRoot, nowMs, launch: () => (++count, process.pid), write: () => {} });
        const stamps = join(tmpRoot, "diaria-beacon-stamp");
        for (const name of readdirSync(stamps)) spoil?.(join(stamps, name));
      }
      return count;
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  const t = 1_000_000;

  it("duas chamadas seguidas sem novidade lançam um filho só", () => {
    assert.equal(launches([[job, t], [job, t + 100]]), 1);
  });

  it("caminho novo, verbo, outra branch ou intervalo vencido lançam de novo", () => {
    assert.equal(launches([[job, t], [{ ...job, newPaths: ["a.ts"] }, t + 100]]), 2);
    assert.equal(launches([[job, t], [{ ...job, verb: "commit" }, t + 100]]), 2);
    assert.equal(launches([[job, t], [{ ...job, branch: "outra" }, t + 100]]), 2);
    assert.equal(launches([[job, t], [job, t + MIN_WRITE_INTERVAL_MS]]), 2);
  });

  it("carimbo ilegível lança", () => {
    assert.equal(launches([[job, t], [job, t + 100]], (f) => writeFileSync(f, "{")), 2);
  });
});

/** Tmpdir do hook com o filho substituído: guarda cada job enviado e cada aviso. */
function fakeDispatch(pid: number | null = process.pid) {
  const tmpRoot = mkdtempSync(join(tmpdir(), "beacon-17681-"));
  after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const sent: Array<{ newPaths: string[]; committedPaths: string[]; commitAt?: string; dispatchMs: number }> = [];
  const warnings: string[] = [];
  let current = pid;
  const setPid = (next: number | null) => void (current = next);
  const call = (nowMs: number, over: Record<string, unknown> = {}) =>
    dispatchBeacon(
      { sessionId: "s1", branch: "b", newPaths: [], verb: null, ...over },
      {
        tmpRoot,
        nowMs,
        launch: (args: string[]) => (sent.push(JSON.parse(args[2])), current),
        write: (s: string) => warnings.push(JSON.parse(s).systemMessage),
      },
    );
  const inflight = () => readdirSync(join(tmpRoot, "diaria-beacon-inflight"));
  return { tmpRoot, sent, warnings, call, inflight, setPid };
}

/** Pid de um processo que já saiu. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid;

describe("#17681: teto de filhos em voo", () => {
  function fill(pid: number, ageMs: number): { dir: string; now: number } {
    const dir = mkdtempSync(join(tmpdir(), "inflight-17681-"));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const now = Date.now();
    const then = new Date(now - ageMs);
    for (let i = 0; i < MAX_IN_FLIGHT; i++) {
      writeFileSync(join(dir, `m${i}`), String(pid));
      utimesSync(join(dir, `m${i}`), then, then);
    }
    return { dir, now };
  }

  it("marcador de filho vivo segura a vaga mesmo velho de horas", () => {
    const { dir, now } = fill(process.pid, 3 * 60 * 60 * 1000);
    assert.equal(acquireInflightSlot(dir, now), null);
  });

  it("filho morto libera a vaga; idade só recolhe pid vivo depois de 7 dias", () => {
    const dead = fill(deadPid(), 0);
    assert.equal(typeof acquireInflightSlot(dead.dir, dead.now), "string");
    assert.equal(readdirSync(dead.dir).length, 1);
    const ancient = fill(process.pid, 8 * 24 * 60 * 60 * 1000);
    assert.equal(typeof acquireInflightSlot(ancient.dir, ancient.now), "string");
  });

  it("no teto não lança e avisa uma vez", () => {
    const d = fakeDispatch();
    for (let i = 0; i <= MAX_IN_FLIGHT + 1; i++) d.call(1000 + i, { verb: "push" });
    assert.equal(d.sent.length, MAX_IN_FLIGHT);
    assert.equal(d.warnings.length, 1);
    assert.match(d.warnings[0], /presas em data/);
  });

  it("falha assíncrona do spawn não conta como lançamento", () => {
    assert.equal(spawnDetachedNode([], { execPath: join(tmpdir(), "nao-existe-17681") }), null);
    const d = fakeDispatch(null);
    d.call(1000);
    d.call(1100);
    assert.equal(d.sent.length, 2, "sem freio: retenta");
    assert.deepEqual(d.inflight(), [], "sem marcador órfão");
    assert.equal(d.warnings.length, 1);
  });
});

describe("#17681: caminhos sem confirmação", () => {
  it("vão juntos no lançamento seguinte e saem depois de confirmados", () => {
    const d = fakeDispatch();
    d.call(1000, { newPaths: ["a.ts"] });
    d.call(2000, { newPaths: ["b.ts"] });
    assert.deepEqual(d.sent[1].newPaths, ["a.ts", "b.ts"]);
    confirmBeacon("s1", undefined, 2000, d.tmpRoot);
    d.call(3000, { newPaths: ["c.ts"] });
    assert.deepEqual(d.sent[2].newPaths, ["c.ts"]);
  });

  it("caminho anterior a um commit não volta como não-commitado", () => {
    const d = fakeDispatch();
    d.call(1000, { newPaths: ["a.ts"] });
    d.call(2000, { verb: "commit" });
    d.call(3000, { newPaths: ["b.ts"] });
    for (const sent of d.sent.slice(1)) assert.ok(!sent.newPaths.includes("a.ts"));
    assert.deepEqual(d.sent[2].committedPaths, ["a.ts"]);

    const base = { kind: "interactive", machineTag: "m", sessionId: "s", branch: "b", pid: 1 };
    const record = buildBeaconRecord(null, {
      ...base, newPaths: ["b.ts"], committedPaths: ["a.ts"], verb: null, nowIso: "2026-12-29T10:00:00.000Z",
    });
    assert.deepEqual(record?.touched_paths, ["a.ts", "b.ts"]);
    assert.deepEqual(record?.dirty_paths, ["b.ts"]);
  });

  it("avisa depois de 10 min, repete no máximo a cada 10 min e volta em novo episódio", () => {
    const d = fakeDispatch();
    const min = 60 * 1000;
    d.call(min);
    d.call(9 * min);
    assert.equal(d.warnings.length, 0);
    d.call(12 * min);
    d.call(13 * min);
    assert.equal(d.warnings.length, 1);
    assert.match(d.warnings[0], /sem confirmação/);
    d.call(23 * min);
    assert.equal(d.warnings.length, 2);

    confirmBeacon("s1", undefined, 23 * min, d.tmpRoot);
    d.call(24 * min);
    d.call(30 * min);
    assert.equal(d.warnings.length, 2);
    d.call(36 * min);
    assert.equal(d.warnings.length, 3);
  });

  it("confirmado em dia não avisa, mesmo depois de horas parado", () => {
    const d = fakeDispatch();
    d.call(1000);
    confirmBeacon("s1", undefined, 1000, d.tmpRoot);
    d.call(5 * 60 * 60 * 1000);
    assert.equal(d.warnings.length, 0);
  });
});

describe("#17719: commit cujo lançamento não subiu", () => {
  it("fica pendente, não vira freio e não suja o que foi editado depois", () => {
    const d = fakeDispatch();
    d.call(1000, { newPaths: ["a.ts"] });
    confirmBeacon("s1", undefined, 1000, d.tmpRoot);
    d.setPid(null);
    d.call(2000, { verb: "commit" });
    d.call(2100);
    assert.equal(d.sent.length, 3, "commit pendente não é freado");
    d.setPid(process.pid);
    d.call(3000, { newPaths: ["b.ts"] });
    assert.equal(d.sent[3].commitAt, new Date(2000).toISOString());
    assert.deepEqual(d.sent[3].newPaths, ["b.ts"]);
    confirmBeacon("s1", undefined, 3000, d.tmpRoot);
    d.call(20_000);
    assert.equal(d.sent[4].commitAt, undefined);
  });

  it("limpa o não-commitado anterior no registro, mesmo sem novidade e dentro do freio", () => {
    const root = mkdtempSync(join(tmpdir(), "commit-17719-"));
    after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "data", "sessions"), { recursive: true });
    const job = (over: Record<string, unknown>) => ({
      sessionId: "s-commit", cwdRoot: root, mainRoot: root, branch: null, newPaths: [], committedPaths: [],
      verb: null, nowIso: new Date().toISOString(), pid: 1, ...over,
    });
    const record = () => {
      const dir = join(root, "data", "sessions");
      return JSON.parse(readFileSync(join(dir, readdirSync(dir).find((n) => n.endsWith(".json"))!), "utf8"));
    };
    const at = (s: number) => new Date(Date.UTC(2026, 0, 5, 10, 0, s)).toISOString();
    writeBeacon(job({ newPaths: ["a.ts"], nowIso: at(0) }));
    writeBeacon(job({ commitAt: at(1), committedPaths: ["a.ts"], nowIso: at(2) }));
    assert.deepEqual(record().dirty_paths, []);
    // Um reenvio do mesmo commit não limpa o que já entrou depois dele.
    writeBeacon(job({ commitAt: at(1), newPaths: ["b.ts"], nowIso: at(3) }));
    writeBeacon(job({ commitAt: at(1), newPaths: ["c.ts"], nowIso: at(4) }));
    assert.deepEqual(record().dirty_paths, ["b.ts", "c.ts"]);
  });
});

describe("#17719: relógio que recua e arquivo re-editado", () => {
  const T = Date.UTC(2026, 0, 5, 10);
  const iso = (s: number) => new Date(T + s * 1000).toISOString();
  const base = { kind: "interactive", machineTag: "m", sessionId: "s", branch: "b", pid: 1, verb: null };

  it("recuo curto descarta o commit pendente, que não volta quando o relógio o alcança", () => {
    const d = fakeDispatch();
    let record: ReturnType<typeof buildBeaconRecord> = null;
    const hook = (s: number, over: Record<string, unknown> = {}) => d.call(T + s * 1000, { nowIso: iso(s), ...over });
    const land = (s: number) => {
      const job = d.sent.at(-1)!;
      record = buildBeaconRecord(record, { ...base, ...job, wallMs: T + s * 1000 }) ?? record;
      confirmBeacon("s1", undefined, job.dispatchMs, d.tmpRoot);
    };
    hook(0, { newPaths: ["a.ts"] });
    land(0);
    d.setPid(null);
    hook(35, { verb: "commit" });
    d.setPid(process.pid);
    hook(35.01); // sobe com o commit e o filho se perde
    hook(16, { newPaths: ["d.ts"] });
    land(16);
    hook(18, { newPaths: ["c.ts"] });
    land(18);
    hook(40, { newPaths: ["e.ts"] });
    assert.equal(d.sent.at(-1)!.commitAt, undefined);
    assert.ok(record!.dirty_paths.includes("d.ts") && record!.dirty_paths.includes("c.ts"));
  });

  it("filho lento com commitAt à frente de quem grava não limpa o não-commitado", () => {
    const previous = buildBeaconRecord(null, { ...base, newPaths: ["d.ts"], nowIso: iso(-70) });
    const late = buildBeaconRecord(previous, {
      ...base, newPaths: [], commitAt: iso(35), nowIso: iso(35.01), wallMs: T - 60_000,
    });
    assert.deepEqual((late ?? previous)!.dirty_paths, ["d.ts"]);
  });

  it("editar de novo um arquivo commitado há menos de 5 s volta a sujá-lo", () => {
    const edit = (previous: unknown, s: number, over: Record<string, unknown> = {}) =>
      buildBeaconRecord(previous, { ...base, newPaths: ["b.ts"], nowIso: iso(s), ...over });
    const first = edit(null, 0);
    const committed = edit(first, 1, { newPaths: [], verb: "commit" });
    assert.deepEqual(edit(committed, 2)?.dirty_paths, ["b.ts"]);
    // Já sujo, ou coberto por um diretório colapsado: o freio segue valendo.
    assert.equal(edit(first, 1), null);
    assert.equal(edit({ ...first, touched_paths: ["s/x.ts"], dirty_paths: ["s"] }, 1, { newPaths: ["s/x.ts"] }), null);
  });
});

describe("#17719: aviso e relógio", () => {
  const min = 60 * 1000;

  it("uma falha isolada não avisa; a segunda tentativa sem confirmação, sim", () => {
    const d = fakeDispatch();
    d.call(min);
    d.call(31 * min);
    d.call(31 * min + 100);
    assert.equal(d.warnings.length, 0);
    d.call(31 * min + 31_000);
    assert.equal(d.warnings.length, 1);
  });

  it("confirmação no futuro não descarta caminho pendente nem segura a nova", () => {
    const d = fakeDispatch();
    d.call(1000, { newPaths: ["a.ts"] });
    confirmBeacon("s1", undefined, 60 * min, d.tmpRoot);
    d.call(2000, { newPaths: ["b.ts"] });
    assert.deepEqual(d.sent[1].newPaths, ["a.ts", "b.ts"]);

    const ahead = Date.now() + 60 * min;
    confirmBeacon("s1", "/r", ahead, d.tmpRoot);
    const now = Date.now();
    confirmBeacon("s1", "/r", now, d.tmpRoot);
    const dir = join(d.tmpRoot, "diaria-beacon-confirm");
    const stored = readdirSync(dir).map((n) => JSON.parse(readFileSync(join(dir, n), "utf8")).ms);
    assert.ok(stored.includes(now) && !stored.includes(ahead));
  });
});

describe("#17719: linha de run-log que não subiu filho", () => {
  const HOOKS = join(dirname(fileURLToPath(import.meta.url)), "..", ".claude", "hooks");
  function sandbox() {
    const root = mkdtempSync(join(tmpdir(), "spool-17719-"));
    after(() => rmSync(root, { recursive: true, force: true }));
    const tmp = join(root, "tmp");
    const spool = join(tmp, "diaria-runlog-spool");
    mkdirSync(tmp);
    const log = () =>
      readFileSync(join(root, "data", "run-log.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).message);
    return { root, tmp, spool, log };
  }

  /** `tmpdir()` lê o env a cada chamada: aponta teto e spool para o sandbox. */
  function withTmp(tmp: string, fn: () => void) {
    const saved = ["TMPDIR", "TMP", "TEMP"].map((k) => [k, process.env[k]] as const);
    try {
      for (const [k] of saved) process.env[k] = tmp;
      fn();
    } finally {
      for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
  }

  it("no teto vai para o tmpdir e é gravada depois, uma vez só", () => {
    const b = sandbox();
    const inflight = join(b.tmp, "diaria-runlog-inflight");
    mkdirSync(inflight);
    for (let i = 0; i < MAX_IN_FLIGHT; i++) writeFileSync(join(inflight, `m${i}`), String(process.pid));
    withTmp(b.tmp, () => {
      persistHookRunLog(b.root, { message: "tsc_pr_guard_bypassed" }, { env: {} });
      logHookBlock("block-x", "motivo", {}, { env: { DIARIA_HOOK_BLOCK_LOG_ROOT: b.root } });
    });
    assert.equal(readdirSync(b.spool).length, 2);
    assert.equal(existsSync(join(b.root, "data")), false);
    // Um segundo filho recolhendo no meio do primeiro não repete linha.
    drainHookRunLogSpool(b.spool, {
      appendFn: (path: string, data: string) => {
        drainHookRunLogSpool(b.spool);
        writeFileSync(path, data, { flag: "a" });
      },
    });
    assert.deepEqual(b.log().sort(), ["hook_block", "tsc_pr_guard_bypassed"]);
    assert.deepEqual(readdirSync(b.spool), []);
  });

  it("sem destino a linha espera; tomada por processo morto volta a valer; o spool tem teto", () => {
    const b = sandbox();
    spoolHookRunLogLine(b.root, { message: "m" }, { dir: b.spool, requireData: true });
    drainHookRunLogSpool(b.spool);
    assert.equal(readdirSync(b.spool).length, 1);
    assert.equal(existsSync(join(b.root, "data")), false);
    const [name] = readdirSync(b.spool);
    renameSync(join(b.spool, name), join(b.spool, `${name}.claim-${deadPid()}`));
    mkdirSync(join(b.root, "data"));
    drainHookRunLogSpool(b.spool);
    assert.deepEqual(b.log(), ["m"]);

    for (let i = 0; i < MAX_SPOOLED; i++) writeFileSync(join(b.spool, `x${i}.json`), "{}");
    assert.equal(spoolHookRunLogLine(b.root, { message: "m" }, { dir: b.spool }), false);
    assert.equal(spoolHookRunLogLine(b.root, { message: "x".repeat(9000) }, { dir: join(b.tmp, "outro") }), false);
  });

  const writers: Array<[string, (root: string) => string[]]> = [
    ["run-log", (root) => [join(HOOKS, "lib", "hook-run-log-writer.mjs"), root, JSON.stringify({ message: "propria" })]],
    ["bloqueio", (root) => [join(HOOKS, "lib", "hook-block-log-writer.mjs"), JSON.stringify({ hook: "h" }), root]],
    ["beacon", (root) => [
      join(HOOKS, "session-beacon.mjs"), "--write",
      JSON.stringify({ sessionId: "s", cwdRoot: root, mainRoot: root, newPaths: [], nowIso: new Date().toISOString(), dispatchMs: 1 }),
    ]],
  ];
  for (const [nome, args] of writers) {
    it(`o filho de ${nome} recolhe o que ficou guardado`, () => {
      const b = sandbox();
      spoolHookRunLogLine(b.root, { message: "guardada" }, { dir: b.spool });
      const { NODE_TEST_CONTEXT: _a, NODE_OPTIONS: _b, ...env } = process.env;
      const res = spawnSync(process.execPath, args(b.root), {
        // Marca da suíte VAZIA (#16506): caminho de produção, contra o sandbox.
        env: { ...env, DIARIA_TEST_SUITE: "", TMPDIR: b.tmp, TMP: b.tmp, TEMP: b.tmp },
        encoding: "utf8", timeout: 20_000, windowsHide: true,
      });
      assert.equal(res.status, 0, res.stderr);
      assert.ok(b.log().includes("guardada"));
    });
  }
});

describe("#17681: cwd dentro de data/", () => {
  it("corta por texto, pelo link e pelo alvo, sem subir a partir de lá", () => {
    const base = mkdtempSync(join(tmpdir(), "cwd-data-17681-"));
    after(() => rmSync(base, { recursive: true, force: true }));
    const repo = join(base, "repo");
    const drive = join(base, "drive");
    // Um `.git` no alvo denuncia quem subir a árvore a partir de dentro dele.
    mkdirSync(join(drive, ".git"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".claude", "hooks"), { recursive: true });
    symlinkSync(drive, join(repo, "data"), "junction");

    for (const cwd of [join(repo, "data"), join(repo, "data", "x"), drive, join(drive, "x")]) {
      assert.equal(isUnderDataLink(cwd, repo), true, cwd);
      const job = buildBeaconJob({ session_id: "s", cwd, tool_name: "Bash" }, join(repo, ".claude", "hooks"));
      assert.equal(job?.cwdRoot, repo, cwd);
    }
    assert.equal(isUnderDataLink(join(repo, "database"), repo), false);
    assert.equal(isUnderDataLink(repo, repo), false);
    // Caso comum (cwd no repo): nem o link `data` é lido.
    const readlink = () => assert.fail("não deveria ler o link");
    assert.equal(isUnderDataLink(join(repo, "scripts"), repo, { readlink }), false);
    assert.equal(isUnderDataLink(join(repo, "data", "x"), repo, { readlink }), true);
  });
});

describe("#17681: data/ ausente, dois repos e tamanho do envio", () => {
  const job = (root: string) => ({
    sessionId: "s-wb", cwdRoot: root, mainRoot: root, branch: null, newPaths: ["a.ts"], committedPaths: [],
    verb: null, nowIso: new Date().toISOString(), pid: 1,
  });

  it("link data quebrado não conta como gravado; repo sem data/ conta", () => {
    const root = mkdtempSync(join(tmpdir(), "data-quebrado-17681-"));
    after(() => rmSync(root, { recursive: true, force: true }));
    assert.equal(writeBeacon(job(root)), true);
    symlinkSync(join(root, "nao-montado"), join(root, "data"), "junction");
    assert.equal(writeBeacon(job(root)), false);
  });

  it("caminho pendente de um repo não vai para o de outro nem é confirmado por ele", () => {
    const d = fakeDispatch();
    d.call(1000, { mainRoot: "/repo-a", newPaths: ["a.ts"] });
    d.call(2000, { mainRoot: "/repo-b", newPaths: ["b.ts"] });
    assert.deepEqual(d.sent[1].newPaths, ["b.ts"]);
    confirmBeacon("s1", "/repo-b", 2000, d.tmpRoot);
    d.call(3000, { mainRoot: "/repo-a", newPaths: ["c.ts"] });
    assert.deepEqual(d.sent[2].newPaths, ["a.ts", "c.ts"]);
  });

  it("limita o envio por bytes e manda o resto depois da confirmação", () => {
    const d = fakeDispatch();
    const paths = Array.from({ length: 150 }, (_, i) => `scripts/${"x".repeat(200)}-${i}.ts`);
    d.call(1000, { newPaths: paths });
    const first = d.sent[0].newPaths;
    assert.ok(first.length > 0 && first.length < paths.length);
    assert.ok(Buffer.byteLength(JSON.stringify(first)) <= MAX_SENT_PATH_BYTES + 2);
    confirmBeacon("s1", undefined, 1000, d.tmpRoot);
    d.call(10_000);
    assert.equal(d.sent[1].newPaths[0], paths[first.length]);
    confirmBeacon("s1", undefined, 10_000, d.tmpRoot);
    d.call(20_000);
    assert.deepEqual([...first, ...d.sent[1].newPaths, ...d.sent[2].newPaths], paths);
  });
});

describe("#17681: estado local e relógio", () => {
  it("limpa estado de sessão com mais de 7 dias, no máximo uma vez por dia", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "sweep-17681-"));
    after(() => rmSync(tmpRoot, { recursive: true, force: true }));
    mkdirSync(join(tmpRoot, "diaria-beacon-stamp"));
    const old = join(tmpRoot, "diaria-beacon-stamp", "velha");
    const fresh = join(tmpRoot, "diaria-beacon-stamp", "nova");
    const marker = join(tmpRoot, "diaria-beacon-skipped-velha");
    for (const f of [old, fresh, marker]) writeFileSync(f, "");
    const then = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const f of [old, marker]) utimesSync(f, then, then);
    sweepBeaconTmp(tmpRoot);
    assert.deepEqual([old, fresh, marker].map((f) => existsSync(f)), [false, true, false]);
    writeFileSync(old, "");
    utimesSync(old, then, then);
    sweepBeaconTmp(tmpRoot);
    assert.equal(existsSync(old), true);
  });

  it("lastHeartbeat no futuro não congela o registro", () => {
    const base = { kind: "interactive", machineTag: "m", sessionId: "s", branch: "b", pid: 1, newPaths: [] };
    const previous = {
      lastHeartbeat: "2026-12-30T10:00:00.000Z", branch: "b", touched_paths: [], dirty_paths: [],
    };
    const record = buildBeaconRecord(previous, { ...base, verb: null, nowIso: "2026-12-29T10:00:00.000Z" });
    assert.equal(record?.lastHeartbeat, "2026-12-29T10:00:00.000Z");
  });
});

describe("statIsDirectory não usa require() morto em .mjs puro ESM (#6322 achado 1)", () => {
  it("o hook não chama require() no caminho quente de statIsDirectory", () => {
    // `.claude/hooks/session-beacon.mjs` é ESM puro (import/export, sem
    // "type": "commonjs" nem transpile) — `require` não existe nesse escopo,
    // então toda chamada a `require("node:fs")` lançava `ReferenceError`,
    // caindo sempre no catch/fallback silenciosamente (#6322). A correção
    // troca isso por `import { statSync } from "node:fs"` real. Este teste
    // guarda contra reintrodução: nenhum `require(` sobrevive no arquivo, e
    // `statSync` chega via import ESM no topo.
    const hookPath = fileURLToPath(new URL("../.claude/hooks/session-beacon.mjs", import.meta.url));
    const source = readFileSync(hookPath, "utf8");
    assert.doesNotMatch(source, /\brequire\s*\(/, "require() não deve mais aparecer no hook ESM");
    assert.match(
      source,
      /import\s*\{[^}]*\bstatSync\b[^}]*\}\s*from\s*"node:fs"/,
      "statSync precisa ser importado via ESM real de node:fs",
    );
  });
});

const T0 = Date.parse("2026-08-26T12:00:00.000Z");
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

function event(over: Record<string, unknown> = {}) {
  return {
    kind: BEACON_KIND,
    machineTag: "Neo",
    sessionId: "sess-1",
    branch: "master",
    newPaths: [] as string[],
    verb: null as string | null,
    nowIso: iso(0),
    pid: 4242,
    ...over,
  };
}

describe("#6168 Parte B — o kind do beacon nunca é coordenador", () => {
  it('BEACON_KIND é "interactive"', () => {
    assert.equal(BEACON_KIND, "interactive");
  });
});

describe("#6168 Parte B — extração de caminho tocado", () => {
  const root = "C:/repo";

  it("Edit/Write/NotebookEdit produzem caminho relativo à raiz", () => {
    assert.deepEqual(extractTouchedPaths("Edit", { file_path: "C:/repo/scripts/a.ts" }, root), ["scripts/a.ts"]);
    assert.deepEqual(extractTouchedPaths("Write", { file_path: "C:/repo/test/b.test.ts" }, root), ["test/b.test.ts"]);
  });

  it("Bash NÃO produz caminho — o sinal do Bash é o VERBO", () => {
    // Parsear caminho de linha de comando é frágil e não é o que interessa:
    // o que o Bash informa é o que MUDOU de estado (commit/checkout/push).
    assert.deepEqual(extractTouchedPaths("Bash", { command: "vim scripts/a.ts" }, root), []);
  });

  it("arquivo FORA do repo é ignorado (scratchpad, /tmp)", () => {
    // Não interessa a peer nenhum, e vazaria caminho de fora do projeto pro
    // registro compartilhado.
    assert.deepEqual(extractTouchedPaths("Write", { file_path: "C:/tmp/scratch.md" }, root), []);
  });

  it("arquivo em OUTRO DRIVE do Windows é ignorado (#6303 Finding U)", () => {
    // `path.relative()` entre drives distintos no Windows não devolve uma
    // string começando com ".." (devolve o path ABSOLUTO do destino, sem
    // transformação nenhuma) — o guard `rel.startsWith("..")` sozinho não
    // pega esse caso. Sem o guard adicional `isAbsolute(rel)`, o path
    // absoluto de outro drive entraria em touched_paths como se fosse
    // relativo à raiz.
    assert.deepEqual(extractTouchedPaths("Write", { file_path: "D:/outro/lugar.md" }, "C:/repo"), []);
  });

  it("sem file_path → vazio", () => {
    assert.deepEqual(extractTouchedPaths("Edit", {}, root), []);
    assert.deepEqual(extractTouchedPaths("Edit", undefined, root), []);
  });
});

describe("#6168 Parte B — sniffVerb", () => {
  it("reconhece os verbos que mudam estado compartilhado", () => {
    assert.equal(sniffVerb("git commit -m 'x'"), "commit");
    assert.equal(sniffVerb("git checkout master"), "checkout");
    assert.equal(sniffVerb("git switch -c nova"), "checkout");
    assert.equal(sniffVerb("git push -u origin nova"), "push");
    assert.equal(sniffVerb("gh pr create --fill"), "pr-create");
    assert.equal(sniffVerb("gh pr merge 42 --squash"), "pr-merge");
    assert.equal(sniffVerb("git worktree add x y"), "worktree-open");
  });

  it("comando comum não vira verbo", () => {
    assert.equal(sniffVerb("npx tsc --noEmit"), null);
    assert.equal(sniffVerb("ls -la"), null);
  });

  it("entrada não-string nunca lança", () => {
    assert.equal(sniffVerb(undefined), null);
    assert.equal(sniffVerb(null), null);
    assert.equal(sniffVerb(42), null);
  });
});

describe("#6168 Parte B — dirty_paths significa NÃO COMMITADO", () => {
  it("Edit/Write acumulam em touched_paths E dirty_paths", () => {
    const r1 = buildBeaconRecord(null, event({ newPaths: ["scripts/a.ts"] }));
    assert.deepEqual(r1!.touched_paths, ["scripts/a.ts"]);
    assert.deepEqual(r1!.dirty_paths, ["scripts/a.ts"]);

    const r2 = buildBeaconRecord(r1, event({ newPaths: ["scripts/b.ts"], nowIso: iso(60_000) }));
    assert.deepEqual(r2!.touched_paths, ["scripts/a.ts", "scripts/b.ts"]);
    assert.deepEqual(r2!.dirty_paths, ["scripts/a.ts", "scripts/b.ts"]);
  });

  it("`git commit` ZERA dirty_paths mas PRESERVA touched_paths", () => {
    // É o que faz o campo significar "trabalho não commitado" em vez de
    // "arquivos que a sessão já tocou alguma vez" — a distinção exata que a
    // evidência 2 da issue pedia.
    const r1 = buildBeaconRecord(null, event({ newPaths: ["scripts/a.ts", "scripts/b.ts"] }));
    const r2 = buildBeaconRecord(r1, event({ verb: "commit", nowIso: iso(60_000) }));
    assert.deepEqual(r2!.dirty_paths, [], "commit zera o não-commitado");
    assert.deepEqual(r2!.touched_paths, ["scripts/a.ts", "scripts/b.ts"], "mas o histórico da sessão fica");
    assert.equal(r2!.last_action.verb, "commit");
  });

  it("depois do commit, editar de novo volta a sujar", () => {
    const r1 = buildBeaconRecord(null, event({ newPaths: ["a.ts"] }));
    const r2 = buildBeaconRecord(r1, event({ verb: "commit", nowIso: iso(60_000) }));
    const r3 = buildBeaconRecord(r2, event({ newPaths: ["c.ts"], nowIso: iso(120_000) }));
    assert.deepEqual(r3!.dirty_paths, ["c.ts"]);
  });
});

describe("#6168 Parte B — throttle de escrita", () => {
  it("nada novo + write recente → NÃO reescreve", () => {
    // `data/sessions/` vive na junction OneDrive; escrita de alta frequência
    // ali é o que gera cópia de conflito `-safeBackup-NNNN` (#5427/#6130).
    const r1 = buildBeaconRecord(null, event({ newPaths: ["a.ts"] }));
    const r2 = buildBeaconRecord(r1, event({ nowIso: iso(MIN_WRITE_INTERVAL_MS - 1) }));
    assert.equal(r2, null);
  });

  it("nada novo mas passou o intervalo → reescreve (heartbeat segue vivo)", () => {
    const r1 = buildBeaconRecord(null, event({ newPaths: ["a.ts"] }));
    const r2 = buildBeaconRecord(r1, event({ nowIso: iso(MIN_WRITE_INTERVAL_MS + 1) }));
    assert.ok(r2, "sem isto o heartbeat congelaria e a sessão viva viraria stale");
  });

  it("caminho NOVO fura o throttle", () => {
    const r1 = buildBeaconRecord(null, event({ newPaths: ["a.ts"] }));
    const r2 = buildBeaconRecord(r1, event({ newPaths: ["b.ts"], nowIso: iso(10) }));
    assert.ok(r2);
    assert.deepEqual(r2!.dirty_paths, ["a.ts", "b.ts"]);
  });

  it("troca de BRANCH fura o throttle", () => {
    // É o dado que a checagem "a branch ainda é minha?" consome — atrasá-lo
    // por throttle derrotaria o propósito.
    const r1 = buildBeaconRecord(null, event({ branch: "master" }));
    const r2 = buildBeaconRecord(r1, event({ branch: "develop/fix-1", nowIso: iso(10) }));
    assert.ok(r2);
    assert.equal(r2!.branch, "develop/fix-1");
  });

  it("verbo NOVO fura o throttle", () => {
    const r1 = buildBeaconRecord(null, event({ newPaths: ["a.ts"] }));
    const r2 = buildBeaconRecord(r1, event({ verb: "commit", nowIso: iso(10) }));
    assert.ok(r2);
  });
});

describe("#6168 Parte B — o beacon nunca destrói estado alheio", () => {
  it("claimed_issues de um registro COORDENADOR sobrevive ao beacon", () => {
    // O beacon roda sobre o registro de QUALQUER sessão, inclusive uma
    // overnight com 12 issues reivindicadas. Zerar isso aqui seria o mesmo
    // dano do #6294, por outro caminho.
    const previous = {
      kind: "overnight",
      machineTag: "300",
      sessionId: "sess-1",
      startedAt: iso(-3_600_000),
      lastHeartbeat: iso(-60_000),
      claimed_issues: [5653, 5942, 6035],
    };
    const r = buildBeaconRecord(previous, event({ newPaths: ["a.ts"] }));
    assert.deepEqual(r!.claimed_issues, [5653, 5942, 6035]);
    assert.equal(r!.kind, "overnight", "o beacon NÃO rebaixa uma coordenadora a interactive");
    assert.equal(r!.machineTag, "300");
    assert.equal(r!.startedAt, previous.startedAt, "startedAt original preservado — o beacon não rejuvenesce a sessão");
  });

  it("findExistingSessionFile acha o registro coordenador do MESMO sessionId", () => {
    // Sem isto, o beacon criaria um `interactive-*` paralelo pro mesmo
    // sessionId, e a sessão apareceria DUAS vezes em `list-active`.
    const root = mkdtempSync(join(tmpdir(), "beacon-find-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "overnight-300-sess-1.json"), "{}", "utf8");
      assert.equal(findExistingSessionFile(dir, "sess-1"), "overnight-300-sess-1.json");
      assert.equal(findExistingSessionFile(dir, "sess-outra"), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("findExistingSessionFile ignora cópias de conflito do OneDrive", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-find2-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "develop-Neo-sess-1-Neo-safeBackup-0001.json"), "{}", "utf8");
      assert.equal(findExistingSessionFile(dir, "sess-1"), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("diretório ausente → null, nunca lança", () => {
    assert.equal(findExistingSessionFile(join(tmpdir(), "nao-existe-mesmo"), "s"), null);
  });

  // ─── #8954 — reconciliação de coordenador rebaixado por safeBackup ──────

  it("#8954: só sobra -safeBackup- de uma coordenadora overnight (canônico sumiu) → restaura a identidade overnight, nunca cria interactive", () => {
    // Reproduz o achado ao vivo da rodada 260928c: o arquivo canônico
    // `overnight-300-{sessionId}.json` virou cópia de conflito do OneDrive
    // e nenhum arquivo termina em `-{sessionId}.json` — sem a reconciliação,
    // `findExistingSessionFile` devolveria null e o beacon criaria
    // `interactive-300-{sessionId}.json` do zero, rebaixando a coordenadora.
    const root = mkdtempSync(join(tmpdir(), "beacon-find8-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      const backupName = "overnight-300-sess-8954-300-safeBackup-0001.json";
      writeFileSync(
        join(dir, backupName),
        JSON.stringify({
          kind: "overnight",
          machineTag: "300",
          sessionId: "sess-8954",
          startedAt: "2026-09-28T14:00:00.000Z",
          lastHeartbeat: "2026-09-28T15:00:00.000Z",
          claimed_issues: [8954],
        }),
        "utf8",
      );
      const found = findExistingSessionFile(dir, "sess-8954");
      assert.equal(found, "overnight-300-sess-8954.json", "restaura o nome canônico, não cria interactive-*");
      assert.equal(existsSync(join(dir, "overnight-300-sess-8954.json")), true, "o restore é físico — o canônico existe em disco depois");
      assert.equal(existsSync(join(dir, backupName)), false, "o backup restaurado foi renomeado (não duplicado)");
      const restored = JSON.parse(readFileSync(join(dir, "overnight-300-sess-8954.json"), "utf8"));
      assert.deepEqual(restored.claimed_issues, [8954], "conteúdo do backup preservado pelo rename");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#8954: -safeBackup- de OUTRO sessionId não é tocado", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-find9-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      const backupName = "overnight-300-sess-outra-300-safeBackup-0001.json";
      writeFileSync(
        join(dir, backupName),
        JSON.stringify({ kind: "overnight", machineTag: "300", sessionId: "sess-outra", startedAt: "2026-09-28T14:00:00.000Z" }),
        "utf8",
      );
      assert.equal(findExistingSessionFile(dir, "sess-8954"), null, "backup de outra sessão não reconcilia nem é confundido");
      assert.equal(existsSync(join(dir, backupName)), true, "backup de outra sessão fica intocado");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#8954: backup com endedAt preenchido (endSession já rodou) → NÃO restaura, nunca ressuscita uma coordenadora encerrada", () => {
    // #7002 (session-registry.ts, endSession): endedAt é o carimbo que
    // distingue "encerrada limpo" de "real sumiu com sessão viva". Fase 2 do
    // overnight pode chamar ferramentas DEPOIS do end (#6758) — se o beacon
    // ignorasse endedAt, essa chamada pós-end restauraria a coordenadora já
    // encerrada, com claimed_issues e autoridade de merge de volta.
    const root = mkdtempSync(join(tmpdir(), "beacon-find11-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      const backupName = "overnight-300-sess-8954-300-safeBackup-0001.json";
      writeFileSync(
        join(dir, backupName),
        JSON.stringify({
          kind: "overnight",
          machineTag: "300",
          sessionId: "sess-8954",
          startedAt: "2026-09-28T14:00:00.000Z",
          lastHeartbeat: "2026-09-28T15:00:00.000Z",
          claimed_issues: [8954],
          endedAt: "2026-09-28T15:05:00.000Z",
        }),
        "utf8",
      );
      assert.equal(findExistingSessionFile(dir, "sess-8954"), null, "backup encerrado não é restaurado — a chamada cai no caminho de sempre (cria interactive-*)");
      assert.equal(existsSync(join(dir, backupName)), true, "o backup encerrado fica intocado, nunca renomeado");
      assert.equal(existsSync(join(dir, "overnight-300-sess-8954.json")), false, "nenhum canônico é criado a partir de um backup encerrado");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#8954: backup de kind interactive (não-coordenador) é ignorado pela reconciliação", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-find12-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      const backupName = "interactive-300-sess-8954-300-safeBackup-0001.json";
      writeFileSync(
        join(dir, backupName),
        JSON.stringify({ kind: "interactive", machineTag: "300", sessionId: "sess-8954", startedAt: "2026-09-28T14:00:00.000Z" }),
        "utf8",
      );
      assert.equal(findExistingSessionFile(dir, "sess-8954"), null, "kind não-coordenador nunca reconcilia (COORDINATOR_KIND_PREFIXES)");
      assert.equal(existsSync(join(dir, backupName)), true, "backup interactive fica intocado");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#8954: canônico já existe → não sobrescreve, ignora os backups (corrida com reconciliação concorrente)", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-find10-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "overnight-300-sess-8954.json"), JSON.stringify({ kind: "overnight", claimed_issues: [1] }), "utf8");
      // Deve nem chegar a olhar pro backup — matches já acha o canônico.
      writeFileSync(
        join(dir, "overnight-300-sess-8954-300-safeBackup-0001.json"),
        JSON.stringify({ kind: "overnight", machineTag: "300", sessionId: "sess-8954", startedAt: "2026-09-28T16:00:00.000Z" }),
        "utf8",
      );
      assert.equal(findExistingSessionFile(dir, "sess-8954"), "overnight-300-sess-8954.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // ─── #6326 fleet review item 3 — desempate por KIND, não por alfabeto ──

  it("COORDINATOR_KIND_PREFIXES lista os 3 kinds coordenadores, nunca interactive", () => {
    assert.deepEqual([...COORDINATOR_KIND_PREFIXES].sort(), ["continuo", "develop", "overnight"]);
  });

  it("interactive- + overnight- presentes → escolhe overnight- (achado ao vivo #6326: 'interactive' < 'overnight' alfabeticamente, mas overnight é quem deve vencer)", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-find3-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "interactive-300-sess-1.json"), "{}", "utf8");
      writeFileSync(join(dir, "overnight-300-sess-1.json"), "{}", "utf8");
      assert.equal(findExistingSessionFile(dir, "sess-1"), "overnight-300-sess-1.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("interactive- + develop- presentes → escolhe develop- (esta ordem já vinha certa por acidente alfabético — segue certa, agora por regra explícita)", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-find4-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "interactive-300-sess-1.json"), "{}", "utf8");
      writeFileSync(join(dir, "develop-300-sess-1.json"), "{}", "utf8");
      assert.equal(findExistingSessionFile(dir, "sess-1"), "develop-300-sess-1.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("só interactive- presente → continua achando ele normalmente (sem coordenador pra preferir)", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-find5-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "interactive-300-sess-1.json"), "{}", "utf8");
      assert.equal(findExistingSessionFile(dir, "sess-1"), "interactive-300-sess-1.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#6934 review fleet (PR #7051, finding 5) — interactive- + continuo-review- presentes, SEM outra coordenadora → escolhe interactive- (continuo-review NÃO é coordenador, é o kind dedicado do merge-lock do #6934)", () => {
    // "continuo-review-..." COMEÇA com "continuo-" — mesma classe de bug de
    // substring que a exclusão em findExistingSessionFile existe pra
    // prevenir. Este teste, ao ser escrito, PEGOU um bug real na versão
    // original da PR: excluir "continuo-review-*" só de `coordinatorMatches`
    // (não de `matches`) deixava esse arquivo sobrevivendo no fallback
    // `matches.sort()[0]` — e "continuo-review" < "interactive"
    // alfabeticamente, então ele venceria um interactive- genuíno sem
    // NENHUM coordenador real presente (o mesmo bug de ordem lexicográfica
    // que o #6326 já tinha corrigido pro par overnight/interactive,
    // reintroduzido por este kind novo). Corrigido movendo a exclusão pro
    // filtro de `matches` — ver docblock da função.
    const root = mkdtempSync(join(tmpdir(), "beacon-find6-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "interactive-300-sess-1.json"), "{}", "utf8");
      writeFileSync(join(dir, "continuo-review-300-sess-1.json"), "{}", "utf8");
      assert.equal(findExistingSessionFile(dir, "sess-1"), "interactive-300-sess-1.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#6934 review fleet (PR #7051, finding 5) — só continuo-review- presente (sem interactive/coordenador nenhum) → null, nunca o próprio continuo-review-", () => {
    // continuo-review não faz parte do espaço de identidade que esta
    // função resolve (nunca é escrito por `registerSession` — só pelo
    // merge-lock) — mesmo sozinho no diretório, não deve nunca ser
    // devolvido como "o registro existente desta sessão".
    const root = mkdtempSync(join(tmpdir(), "beacon-find7-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "continuo-review-300-sess-1.json"), "{}", "utf8");
      assert.equal(findExistingSessionFile(dir, "sess-1"), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // ─── #6326 fleet review item 3 — re-resolução no instante do write ──────

  it("resolveWritePathAtWriteTime: path resolvido AINDA existe → usa ele sem re-resolver", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-rewrite1-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      const resolvedPath = join(dir, "interactive-300-sess-1.json");
      writeFileSync(resolvedPath, "{}", "utf8");
      assert.equal(resolveWritePathAtWriteTime(dir, "sess-1", resolvedPath), resolvedPath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolveWritePathAtWriteTime: path resolvido SUMIU (promovido por registerSession no meio) → re-resolve pro registro coordenador que apareceu", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-rewrite2-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      // O `interactive-*` que o beacon resolveu originalmente NÃO existe mais
      // em disco (foi promovido/removido por `registerSession` entre a
      // resolução e este ponto) — só o `overnight-*` promovido existe agora.
      const resolvedPath = join(dir, "interactive-300-sess-1.json");
      const promotedPath = join(dir, "overnight-300-sess-1.json");
      writeFileSync(promotedPath, "{}", "utf8");
      assert.equal(resolveWritePathAtWriteTime(dir, "sess-1", resolvedPath), promotedPath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolveWritePathAtWriteTime: path resolvido sumiu e NADA reapareceu → cai de volta no resolvedPath original (cria do zero, comportamento de sempre)", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-rewrite3-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      const resolvedPath = join(dir, "interactive-300-sess-1.json");
      assert.equal(resolveWritePathAtWriteTime(dir, "sess-1", resolvedPath), resolvedPath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#7962: path resolvido é COORDENADOR e sumiu, nada reapareceu → NUNCA recria o coordenador do zero, cai no interactive default", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-rewrite4-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      // `existing` encontrou `overnight-300-sess-1.json` no início da
      // invocação (é o `resolvedPath`), mas sumiu do disco antes deste ponto
      // — a MESMA perda de âncora sob escrita concorrente que
      // `claimIssueAutoRegistering` existe pra reparar do lado
      // `session-registry.ts` (#7002/#7003). Nada reapareceu no diretório.
      const resolvedPath = join(dir, `overnight-${machineTag()}-sess-1.json`);
      const got = resolveWritePathAtWriteTime(dir, "sess-1", resolvedPath);
      assert.notEqual(
        got,
        resolvedPath,
        "cair de volta no path do coordenador recriaria a âncora do zero (claimed_issues: []), " +
          "silenciosamente — exatamente o bug da #7962",
      );
      assert.equal(
        got,
        join(dir, `interactive-${machineTag()}-sess-1.json`),
        "mesmo destino do caminho 'nunca achei nada'",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#7962: develop/continuo também nunca são recriados do zero — só overnight testado acima, mesma regra pros outros 2 kinds coordenadores", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-rewrite5-"));
    const dir = join(root, "sessions");
    try {
      mkdirSync(dir, { recursive: true });
      for (const kind of ["develop", "continuo"]) {
        const resolvedPath = join(dir, `${kind}-${machineTag()}-sess-1.json`);
        const got = resolveWritePathAtWriteTime(dir, "sess-1", resolvedPath);
        assert.notEqual(got, resolvedPath, `kind=${kind} não pode ser recriado do zero pelo beacon`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolveWritePathAtWriteTime nunca lança mesmo com sessionsDir ausente", () => {
    const missingDir = join(tmpdir(), "beacon-rewrite-missing");
    assert.doesNotThrow(() => resolveWritePathAtWriteTime(missingDir, "sess-1", join(missingDir, "x.json")));
  });
});

describe("#6168 Parte B — resolução de raiz e branch sem subprocesso", () => {
  it("checkout principal: .git é diretório → a própria raiz", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-root-"));
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      assert.equal(resolveMainRepoRootNoSpawn(root), root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("worktree: .git é arquivo apontando pra .git/worktrees/<nome> → sobe pra raiz principal", () => {
    const base = mkdtempSync(join(tmpdir(), "beacon-wt-"));
    try {
      const main = join(base, "principal");
      const wt = join(base, "wt");
      mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`, "utf8");
      assert.equal(resolveMainRepoRootNoSpawn(wt), main);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("sem .git → null (fail-open: o caller não faz nada)", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-nogit-"));
    try {
      assert.equal(resolveMainRepoRootNoSpawn(root), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("readCurrentBranch lê ref de .git/HEAD; detached vira null", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-head-"));
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/develop/fix-6168\n", "utf8");
      assert.equal(readCurrentBranch(root), "develop/fix-6168");

      writeFileSync(join(root, ".git", "HEAD"), "aaea3860f1e2d3c4b5a6\n", "utf8");
      assert.equal(readCurrentBranch(root), null, "detached HEAD não tem branch pra declarar");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("readCurrentBranch nunca lança quando não há repo", () => {
    assert.equal(readCurrentBranch(join(tmpdir(), "nao-existe-mesmo")), null);
  });
});

describe("#6168 Parte B — comportamento das funções do PRÓPRIO hook (não é cross-check)", () => {
  // #6303 Findings L/M/J: os títulos anteriores ("TOUCHED_PATHS_CAP é 200 NOS
  // DOIS LADOS", "normalizePath do hook CONCORDA COM O DO MÓDULO") prometiam
  // uma paridade cruzada que estes 3 testes nunca verificaram — cada um só
  // compara a função DESTE arquivo contra um literal/comportamento esperado,
  // sem importar a versão irmã de `session-registry.ts`. Os testes em si
  // continuam úteis (documentam o comportamento do hook), só o título mentia.
  // O cross-check DE VERDADE (importa os dois módulos, compara valor a
  // valor) mora em `test/session-beacon-blast-radius.test.ts`, describe
  // "#6303 Findings L/M/J".
  it("TOUCHED_PATHS_CAP deste arquivo é 200", () => {
    assert.equal(TOUCHED_PATHS_CAP, 200);
  });

  it("collapsePaths colapsa em vez de truncar", () => {
    const many = Array.from({ length: 40 }, (_, i) => `scripts/lib/m${i}.ts`);
    const out = collapsePaths(many, 4);
    assert.ok(out.length <= 4);
  });

  it("normalizePath deste arquivo produz o separador esperado", () => {
    assert.equal(normalizePath("scripts\\lib\\a.ts"), "scripts/lib/a.ts");
    assert.equal(normalizePath("./a/"), "a");
  });
});

describe("#6168 Parte B — CRITÉRIO DE ACEITE: registro nasce só de chamadas de ferramenta", () => {
  it("uma sessão que NUNCA chama skill nenhuma acaba com branch, caminhos e verbo populados", () => {
    // Este é o teste que a issue pede literalmente: "Hook de beacon popula
    // esses campos SEM NENHUMA SKILL CHAMAR NADA, e o teste prova isso com um
    // registro nascido só de chamadas Bash."
    //
    // Simula a sequência real de uma sessão interativa: edita 2 arquivos,
    // roda um typecheck, commita, cria PR. Nenhum `register`, nenhum
    // `heartbeat`, nenhuma linha de SKILL.md envolvida.
    // Tipado como `any` de proposito: `record` so e atribuido DENTRO do
    // closure `step`, e a analise de fluxo do TS nao enxerga isso — ela
    // estreita pra `null` no ponto das assercoes e todo acesso vira
    // `never`. O valor real e sempre um record do beacon.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let record: any = null;
    let t = 0;
    const step = (over: Record<string, unknown>) => {
      t += MIN_WRITE_INTERVAL_MS + 1000;
      const next = buildBeaconRecord(record, event({ ...over, nowIso: iso(t) }));
      if (next) record = next;
    };

    step({ branch: "develop/fix-6168", newPaths: ["scripts/lib/session-registry.ts"] });
    step({ branch: "develop/fix-6168", newPaths: [".claude/hooks/session-beacon.mjs"] });
    step({ branch: "develop/fix-6168", verb: null }); // npx tsc --noEmit
    step({ branch: "develop/fix-6168", verb: "commit" });
    step({ branch: "develop/fix-6168", verb: "pr-create" });

    assert.ok(record, "o registro existe sem nenhuma skill ter chamado nada");
    assert.equal(record!.kind, "interactive");
    assert.equal(record!.branch, "develop/fix-6168");
    assert.deepEqual(record!.touched_paths, [
      ".claude/hooks/session-beacon.mjs",
      "scripts/lib/session-registry.ts",
    ]);
    assert.deepEqual(record!.dirty_paths, [], "commitou antes de abrir a PR — nada pendente");
    assert.equal((record!.last_action as { verb: string }).verb, "pr-create");
    assert.equal(record!.pid, 4242, "pid vem do hook (process.ppid), não de uma skill lembrar de --pid");
  });

  it("a MESMA sessão que edita e NÃO commita fica com dirty_paths — o sintoma da evidência 2", () => {
    // O tick do contínuo que deixou 4 arquivos sem commit em master e
    // reportou "concluído". Com o beacon, isso fica visível a qualquer peer.
    // Tipado como `any` de proposito: `record` so e atribuido DENTRO do
    // closure `step`, e a analise de fluxo do TS nao enxerga isso — ela
    // estreita pra `null` no ponto das assercoes e todo acesso vira
    // `never`. O valor real e sempre um record do beacon.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let record: any = null;
    let t = 0;
    const step = (over: Record<string, unknown>) => {
      t += MIN_WRITE_INTERVAL_MS + 1000;
      const next = buildBeaconRecord(record, event({ ...over, nowIso: iso(t) }));
      if (next) record = next;
    };

    step({ branch: "master", newPaths: [".claude/skills/diaria-develop/SKILL.md"] });
    step({ branch: "master", newPaths: [".claude/skills/diaria-overnight/SKILL.md"] });
    step({ branch: "master", newPaths: ["scripts/lib/session-registry.ts"] });
    step({ branch: "master", newPaths: ["test/session-registry.test.ts"] });

    assert.equal((record!.dirty_paths as string[]).length, 4);
    assert.equal(record!.branch, "master", "e em master, num checkout compartilhado");
  });
});

// ─── #6303 Finding H: o ENTRYPOINT do hook nunca é exercitado ──────────────

describe("CLI end-to-end — harness real via stdin (#6303 Finding H, mesmo padrão do #5161 item 10)", () => {
  // Achado do fleet review: os 24 testes acima chamam só as funções PURAS
  // (`buildBeaconRecord` e companhia) — ninguém spawna o ARQUIVO com um
  // payload real no stdin. Se o shape real do payload do harness divergir
  // (`tool_input.file_path` sob outra chave, `session_id` ausente nalguma
  // tool call), o beacon escreveria nada — ou errado — pra sempre, com a
  // suíte inteira verde.
  //
  // `resolveMainRepoRootNoSpawn` deriva a raiz a partir de ONDE O ARQUIVO DO
  // HOOK MORA (`import.meta.url`), não do cwd do processo spawnado — spawnar
  // o hook REAL deste worktree resolveria a raiz do checkout PRINCIPAL de
  // verdade (a junction OneDrive real). Por isso cada teste aqui copia o
  // hook pra um diretório temporário ISOLADO, com `.git/` e `data/sessions/`
  // PRÓPRIOS, e spawna essa CÓPIA — nunca o arquivo original do worktree.
  const REAL_HOOK_PATH = fileURLToPath(new URL("../.claude/hooks/session-beacon.mjs", import.meta.url));
  const roots: string[] = [];

  function makeIsolatedHookCopy(): { root: string; hookPath: string; sessionsDir: string } {
    const root = mkdtempSync(join(tmpdir(), "beacon-e2e-"));
    roots.push(root);
    // `.git` como DIRETÓRIO (sem HEAD nem mais nada dentro) já basta pra
    // `resolveMainRepoRootNoSpawn` devolver a própria `root` como raiz —
    // `readCurrentBranch` cai em `null` de forma fail-open (sem HEAD pra
    // ler), que é aceitável pros propósitos deste teste.
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, "data", "sessions"), { recursive: true });
    mkdirSync(join(root, ".claude", "hooks"), { recursive: true });
    const hookPath = join(root, ".claude", "hooks", "session-beacon.mjs");
    copyFileSync(REAL_HOOK_PATH, hookPath);
    // #9203: o hook importa ./lib/registry-lock.mjs — copiar junto.
    mkdirSync(join(root, ".claude", "hooks", "lib"), { recursive: true });
    copyFileSync(join(dirname(REAL_HOOK_PATH), "lib", "registry-lock.mjs"), join(root, ".claude", "hooks", "lib", "registry-lock.mjs"));
    copyFileSync(join(dirname(REAL_HOOK_PATH), "lib", "hook-run-log.mjs"), join(root, ".claude", "hooks", "lib", "hook-run-log.mjs")); // #9280
    copyFileSync(join(dirname(REAL_HOOK_PATH), "lib", "session-ended.mjs"), join(root, ".claude", "hooks", "lib", "session-ended.mjs")); // #16786
    copyFileSync(join(dirname(REAL_HOOK_PATH), "lib", "hook-failure-warning.mjs"), join(root, ".claude", "hooks", "lib", "hook-failure-warning.mjs")); // #17625
    return { root, hookPath, sessionsDir: join(root, "data", "sessions") };
  }

  function runHook(hookPath: string, payload: Record<string, unknown>) {
    return spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 10_000,
    });
  }

  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it("payload de Edit com file_path REAL → registro criado com touched_paths", () => {
    const { root, hookPath, sessionsDir } = makeIsolatedHookCopy();
    const payload = {
      session_id: "sess-e2e-edit",
      tool_name: "Edit",
      tool_input: { file_path: join(root, "scripts", "lib", "foo.ts") },
    };
    const result = runHook(hookPath, payload);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.trim(), "", "o beacon nunca emite saída — PreToolUse aqui é side-effect puro");

    const files = readdirSync(sessionsDir);
    assert.equal(files.length, 1, `esperava exatamente 1 registro, achou: ${JSON.stringify(files)}`);
    assert.match(files[0]!, /^interactive-.+-sess-e2e-edit\.json$/);
    const record = JSON.parse(readFileSync(join(sessionsDir, files[0]!), "utf8"));
    assert.equal(record.kind, "interactive");
    assert.deepEqual(record.touched_paths, ["scripts/lib/foo.ts"]);
    assert.deepEqual(record.dirty_paths, ["scripts/lib/foo.ts"]);
  });

  it("payload de Bash com 'git commit' → dirty_paths ZERADO (mesmo registro da sessão)", () => {
    const { root, hookPath, sessionsDir } = makeIsolatedHookCopy();
    // 1º: Edit suja um arquivo.
    runHook(hookPath, {
      session_id: "sess-e2e-commit",
      tool_name: "Edit",
      tool_input: { file_path: join(root, "a.ts") },
    });
    let files = readdirSync(sessionsDir);
    let record = JSON.parse(readFileSync(join(sessionsDir, files[0]!), "utf8"));
    assert.deepEqual(record.dirty_paths, ["a.ts"], "sanity check do passo 1");

    // 2º: Bash com `git commit` — deve zerar dirty_paths e preservar touched_paths.
    const result = runHook(hookPath, {
      session_id: "sess-e2e-commit",
      tool_name: "Bash",
      tool_input: { command: "git commit -m 'x'" },
    });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");

    files = readdirSync(sessionsDir);
    assert.equal(files.length, 1, "commit não cria um 2º registro — enriquece o mesmo");
    record = JSON.parse(readFileSync(join(sessionsDir, files[0]!), "utf8"));
    assert.deepEqual(record.dirty_paths, [], "commit zera o não-commitado");
    assert.deepEqual(record.touched_paths, ["a.ts"], "mas o histórico da sessão sobrevive");
    assert.equal(record.last_action.verb, "commit");
  });

  it("payload SEM session_id → nada é escrito, nunca lança", () => {
    const { hookPath, sessionsDir } = makeIsolatedHookCopy();
    const result = runHook(hookPath, {
      tool_name: "Edit",
      tool_input: { file_path: "/algum/lugar.ts" },
    });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(readdirSync(sessionsDir), []);
  });

  // #6327 — travando a garantia que a docstring de `heartbeat` (session-registry.ts)
  // agora documenta explicitamente: `overnight`/`develop` nunca chamam
  // `heartbeat` neste módulo, e MESMO ASSIM `lastHeartbeat` fica fresco,
  // porque o beacon ENRIQUECE o registro coordenador EXISTENTE em vez de
  // criar um `interactive-*` paralelo. Sem este teste, reduzir/desligar o
  // beacon (ou quebrar `findExistingSessionFile`) pareceria uma mudança
  // inócua de um hook de observabilidade — na prática destrava a garantia de
  // exclusão mútua entre sessões que este achado documenta.
  it(
    "beacon atualiza lastHeartbeat de um registro de kind COORDENADOR já existente, " +
      "sem criar um interactive-* paralelo (#6327)",
    () => {
      const { hookPath, sessionsDir } = makeIsolatedHookCopy();
      const sessionId = "sess-e2e-coord";
      const coordFile = join(sessionsDir, `overnight-Neo-${sessionId}.json`);
      const originalHeartbeat = iso(-60 * 60 * 1000); // 1h atrás — nunca chamou heartbeat() diretamente
      writeFileSync(
        coordFile,
        JSON.stringify({
          kind: "overnight",
          machineTag: "Neo",
          sessionId,
          startedAt: originalHeartbeat,
          lastHeartbeat: originalHeartbeat,
          claimed_issues: [1, 2],
        }),
      );

      const result = runHook(hookPath, {
        session_id: sessionId,
        tool_name: "Bash",
        tool_input: { command: "gh pr list" },
      });
      assert.equal(result.status, 0);
      assert.equal(result.stderr, "");

      const files = readdirSync(sessionsDir);
      assert.deepEqual(files, [`overnight-Neo-${sessionId}.json`], "nenhum interactive-* paralelo foi criado");

      const record = JSON.parse(readFileSync(coordFile, "utf8"));
      assert.equal(record.kind, "overnight", "o kind coordenador é preservado — o beacon nunca reclassifica");
      assert.deepEqual(record.claimed_issues, [1, 2], "claims existentes sobrevivem intactas");
      assert.notEqual(
        record.lastHeartbeat,
        originalHeartbeat,
        "lastHeartbeat avançou — é isto que mantém a claim fora de SOFT_STALE_MS sem a skill chamar heartbeat()",
      );
    },
  );
});

describe("#6303 P1/P2 — o beacon NÃO registra subagente", () => {
  it("worktree vinculado (.git é ARQUIVO) é detectado", () => {
    // Todo subagente implementador roda com `isolation: "worktree"`, então o
    // próprio arquivo do hook mora num worktree vinculado. Sem este
    // discriminador, o beacon criaria um registro por subagente: o Stage 1 de
    // UMA edição despacha ~53 `source-researcher` (uma por fonte ativa de
    // `seed/sources.csv`), mais discovery, writers e sociais — centenas de
    // arquivos/dia numa junction OneDrive cujo GC (`Diaria-Session-Registry-Gc`,
    // #6130) está "DECLARADA — ainda NÃO armada".
    const base = mkdtempSync(join(tmpdir(), "beacon-wt-guard-"));
    try {
      const main = join(base, "principal");
      const wt = join(base, "wt");
      mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`, "utf8");

      assert.equal(isLinkedWorktree(wt), true, "worktree vinculado → não registra");
      assert.equal(isLinkedWorktree(main), false, "checkout principal → registra normalmente");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("sem .git → false (fail-open pro lado de REGISTRAR)", () => {
    // Errar aqui custa um registro a mais, não um a menos — e um a menos
    // cegaria o `conflicts` de uma sessão real.
    const root = mkdtempSync(join(tmpdir(), "beacon-nogit-guard-"));
    try {
      assert.equal(isLinkedWorktree(root), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ─── #7712 achado colateral — cwdRoot via payload.cwd, não via hookDir ─────
//
// Medição direta (10/09/2026): instrumentar a cópia deste hook dentro de um
// worktree de subagente (`isolation: "worktree"`) e disparar uma chamada
// Bash real não teve NENHUM efeito — a cópia que roda de verdade é sempre a
// do checkout PRINCIPAL (`${CLAUDE_PROJECT_DIR}` fixo). Isso significa que,
// antes deste fix, `hookDir`/`cwdRoot` derivados de `import.meta.url`
// resolviam SEMPRE pro checkout principal — o discriminador "#6303 NÃO
// registrar subagente" nunca via um worktree de verdade, mesmo quando o
// subagente que disparou a chamada estava rodando de dentro de um. O teste
// abaixo prova o cenário: um `payload.cwd` que aponta pra dentro de um
// worktree vinculado precisa fazer `findGitRootNoSpawn` devolver a RAIZ do
// worktree (não a do checkout principal) — é essa raiz que, passada a
// `isLinkedWorktree`, faz o discriminador funcionar.
describe("findGitRootNoSpawn (#7712 achado colateral)", () => {
  it("sobe de um subdiretório fundo até achar a raiz do WORKTREE (não a do checkout principal)", () => {
    const base = mkdtempSync(join(tmpdir(), "beacon-cwdroot-"));
    try {
      const main = join(base, "principal");
      const wt = join(base, "wt");
      mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
      mkdirSync(join(wt, "scripts", "lib"), { recursive: true });
      writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`, "utf8");

      const deepCwd = join(wt, "scripts", "lib");
      const found = findGitRootNoSpawn(deepCwd);

      assert.equal(found, wt, "deve achar a raiz do WORKTREE, não a do checkout principal");
      // É esta propriedade que fecha o achado colateral do #7712: com a
      // raiz correta, o discriminador funciona.
      assert.equal(isLinkedWorktree(found), true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("startDir já É a raiz (checkout principal) → devolve ela mesma", () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-cwdroot-main-"));
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      assert.equal(findGitRootNoSpawn(root), root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("nenhum .git em nenhum ancestral até maxDepth → null (fail-soft: caller cai pro comportamento pré-#7712)", () => {
    const base = mkdtempSync(join(tmpdir(), "beacon-cwdroot-nogit-"));
    try {
      const deep = join(base, "a", "b", "c");
      mkdirSync(deep, { recursive: true });
      assert.equal(findGitRootNoSpawn(deep, 2), null, "maxDepth=2 não alcança a raiz sem .git nenhum");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("cwd vazio/ausente → null, nunca lança", () => {
    assert.equal(findGitRootNoSpawn(""), null);
    assert.equal(findGitRootNoSpawn(undefined), null);
    assert.equal(findGitRootNoSpawn(null), null);
  });
});

// ─── #6952 — lost update: o beacon apaga o que outro escritor gravou ────────
//
// O defeito medido ao vivo (01/09): uma coordenadora concedeu `merge_grant`,
// a beneficiária confirmou `granted: true`, e antes do `gh pr merge` o grant
// tinha sumido — sem ninguém consumi-lo.
//
// A causa é a ESTRUTURA do beacon, não o `merge_grant`. O hook:
//   1. lê o registro (`previous`) no início;
//   2. faz trabalho no meio (resolver branch, colapsar paths, re-resolver o
//      path de escrita com um `readdirSync`);
//   3. escreve mesclando num `...previous` congelado no passo 1.
// Qualquer escrita de outro processo entre 1 e 3 é apagada em silêncio.
//
// A janela é ESTREITA (o passo 2 é só I/O de disco, sem spawn), e é por isso
// que um teste que tenta acertá-la por `setTimeout` não presta: ele passa
// tanto com quanto sem a correção, porque a escrita concorrente quase nunca
// cai no meio. Foi medido: uma primeira versão destes testes, cronometrada,
// passava contra o beacon SEM correção — teste vacuoso.
//
// O que fecha a corrida não é a janela ser curta, é o beacon passar a
// respeitar a MESMA lock file que `session-registry.ts` usa. Então é isso que
// se testa, deterministicamente: com o lock retido por outro escritor, o
// beacon TEM que esperar. Um beacon que escreve enquanto o lock está retido é
// exatamente o beacon que apaga o grant, e o 1º teste falha nele.
describe("#6952 — escrita concorrente durante a janela read→write do beacon", () => {
  const REAL_HOOK = fileURLToPath(new URL("../.claude/hooks/session-beacon.mjs", import.meta.url));
  const raceRoots: string[] = [];

  after(() => {
    for (const r of raceRoots) rmSync(r, { recursive: true, force: true });
  });

  function makeRoot(): { root: string; hookPath: string; sessionsDir: string } {
    const root = mkdtempSync(join(tmpdir(), "beacon-6952-"));
    raceRoots.push(root);
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, "data", "sessions"), { recursive: true });
    mkdirSync(join(root, ".claude", "hooks"), { recursive: true });
    const hookPath = join(root, ".claude", "hooks", "session-beacon.mjs");
    copyFileSync(REAL_HOOK, hookPath);
    // #9203: o hook importa ./lib/registry-lock.mjs — copiar junto.
    mkdirSync(join(root, ".claude", "hooks", "lib"), { recursive: true });
    copyFileSync(join(dirname(REAL_HOOK), "lib", "registry-lock.mjs"), join(root, ".claude", "hooks", "lib", "registry-lock.mjs"));
    copyFileSync(join(dirname(REAL_HOOK), "lib", "hook-run-log.mjs"), join(root, ".claude", "hooks", "lib", "hook-run-log.mjs")); // #9280
    copyFileSync(join(dirname(REAL_HOOK), "lib", "session-ended.mjs"), join(root, ".claude", "hooks", "lib", "session-ended.mjs")); // #16786
    copyFileSync(join(dirname(REAL_HOOK), "lib", "hook-failure-warning.mjs"), join(root, ".claude", "hooks", "lib", "hook-failure-warning.mjs")); // #17625
    return { root, hookPath, sessionsDir: join(root, "data", "sessions") };
  }

  function runHookSync(hookPath: string, payload: Record<string, unknown>) {
    return spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 10_000,
    });
  }

  /**
   * Escreve `mutate(record)` no registro do jeito que um OUTRO processo
   * escreve: sob a MESMA lock file que o beacon usa, com write atômico.
   * É o que `session-registry.ts` faz em `grant-merge`/`claim-issue`.
   *
   * Sob o lock de propósito: sem isso o teste mediria "duas escritas cruas
   * colidem", que é verdade em qualquer implementação e não prova nada sobre
   * a correção. O que ele precisa medir é se o beacon RESPEITA um escritor
   * que se anunciou corretamente.
   */
  function writeAsOtherProcess(recordPath: string, mutate: (r: any) => any): void {
    const lockPath = `${recordPath}.lock`;
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        closeSync(openSync(lockPath, "wx"));
        break;
      } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
        if (Date.now() >= deadline) throw new Error(`lock timeout: ${lockPath}`);
        const end = Date.now() + 10;
        while (Date.now() < end) { /* busy wait */ }
      }
    }
    try {
      const current = JSON.parse(readFileSync(recordPath, "utf8"));
      const next = mutate(current);
      const tmp = `${recordPath}.tmp-other`;
      writeFileSync(tmp, JSON.stringify(next), "utf8");
      renameRetrying(tmp, recordPath);
    } finally {
      try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }

  const GRANT = {
    grantedTo: "benef-6952",
    grantedBy: "coord-6952",
    grantedAt: "2026-09-01T12:00:00.000Z",
    pr: 6952,
  };

  function acquire(lockPath: string): void {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try { closeSync(openSync(lockPath, "wx")); return; } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
        if (Date.now() >= deadline) throw new Error(`lock timeout: ${lockPath}`);
        const end = Date.now() + 10;
        while (Date.now() < end) { /* busy wait */ }
      }
    }
  }

  it("com o lock retido por outro escritor, o beacon ESPERA — e o merge_grant sobrevive (#6952)", async () => {
    const { root, hookPath, sessionsDir } = makeRoot();
    const sessionId = "sess-6952-grant";

    // Passo 1 — o registro já existe, sem grant. A coordenadora está viva e
    // fazendo tool calls; foi o beacon dela que criou isto.
    runHookSync(hookPath, {
      session_id: sessionId,
      tool_name: "Edit",
      tool_input: { file_path: join(root, "a.ts") },
    });
    const files = readdirSync(sessionsDir);
    assert.equal(files.length, 1, `esperava 1 registro, achou ${JSON.stringify(files)}`);
    const recordPath = join(sessionsDir, files[0]!);
    assert.equal(
      JSON.parse(readFileSync(recordPath, "utf8")).merge_grant,
      undefined,
      "sanity: ainda não há grant",
    );

    // Passo 2 — outro processo (o `grant-merge` de session-registry.ts) entra
    // na seção crítica e SEGURA o lock. Ele ainda não gravou nada.
    const lockPath = `${recordPath}.lock`;
    acquire(lockPath);

    // Passo 3 — no meio disso a sessão faz outra tool call e o beacon dispara,
    // com caminho novo pra não cair no throttle.
    const child = spawn(process.execPath, [hookPath], { stdio: ["pipe", "pipe", "pipe"] });
    const closed = childClosed(child);
    child.stdin.end(
      JSON.stringify({
        session_id: sessionId,
        tool_name: "Edit",
        tool_input: { file_path: join(root, "b.ts") },
      }),
    );

    // Passo 4 — ESTA é a asserção que separa o beacon corrigido do defeituoso.
    // Com o lock retido, o beacon corrigido está bloqueado e NÃO escreveu. O
    // beacon sem correção ignora o lock, já leu um `previous` sem grant e já
    // gravou — e é essa gravação que, daqui a um instante, vai apagar o grant.
    await new Promise((r) => setTimeout(r, 300));
    const midFlight = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.ok(
      !(midFlight.touched_paths ?? []).includes("b.ts"),
      "o beacon escreveu com o lock retido por outro escritor — é exatamente assim que o merge_grant do #6952 é apagado",
    );

    // Passo 5 — o outro escritor grava o grant e solta o lock.
    const withGrant = { ...midFlight, merge_grant: GRANT };
    const tmp = `${recordPath}.tmp-other`;
    writeFileSync(tmp, JSON.stringify(withGrant), "utf8");
    renameRetrying(tmp, recordPath);
    unlinkSync(lockPath);

    // Passo 6 — o beacon acorda, relê o estado FRESCO (com grant) e escreve.
    const status = await closed;
    assert.equal(status, 0, "o beacon nunca deve falhar a chamada de ferramenta");

    const after = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.deepEqual(
      after.merge_grant,
      GRANT,
      "o merge_grant foi apagado pelo beacon — lost update do #6952",
    );
    // Sem isto o teste passaria trivialmente por o beacon não ter escrito nada.
    assert.ok(
      (after.touched_paths ?? []).includes("b.ts"),
      "o beacon precisa ter feito o trabalho dele depois de esperar, não desistido",
    );
  });

  it("com o lock retido, uma claim gravada por outro escritor sobrevive (#6952)", async () => {
    const { root, hookPath, sessionsDir } = makeRoot();
    const sessionId = "sess-6952-claim";

    runHookSync(hookPath, {
      session_id: sessionId,
      tool_name: "Edit",
      tool_input: { file_path: join(root, "a.ts") },
    });
    const recordPath = join(sessionsDir, readdirSync(sessionsDir)[0]!);
    const lockPath = `${recordPath}.lock`;
    acquire(lockPath);

    const child = spawn(process.execPath, [hookPath], { stdio: ["pipe", "pipe", "pipe"] });
    const closed = childClosed(child);
    child.stdin.end(
      JSON.stringify({
        session_id: sessionId,
        tool_name: "Edit",
        tool_input: { file_path: join(root, "b.ts") },
      }),
    );

    await new Promise((r) => setTimeout(r, 300));
    const midFlight = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.ok(
      !(midFlight.touched_paths ?? []).includes("b.ts"),
      "o beacon escreveu com o lock retido — mesma classe do #6952",
    );

    const claimed = {
      ...midFlight,
      claimed_issues: [6952],
      claimed_issues_at: { "6952": "2026-09-01T12:00:00.000Z" },
    };
    const tmp = `${recordPath}.tmp-other`;
    writeFileSync(tmp, JSON.stringify(claimed), "utf8");
    renameRetrying(tmp, recordPath);
    unlinkSync(lockPath);

    assert.equal(await closed, 0, "o beacon nunca deve falhar a chamada de ferramenta");

    const after = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.deepEqual(after.claimed_issues, [6952], "a claim foi apagada pelo beacon");
    assert.deepEqual(after.claimed_issues_at, { "6952": "2026-09-01T12:00:00.000Z" });
    assert.ok((after.touched_paths ?? []).includes("b.ts"), "o beacon precisa ter escrito");
  });

  it("o beacon não deixa a lock file pra trás (senão trava todo escritor seguinte)", () => {
    const { root, hookPath, sessionsDir } = makeRoot();
    runHookSync(hookPath, {
      session_id: "sess-6952-lock",
      tool_name: "Edit",
      tool_input: { file_path: join(root, "a.ts") },
    });
    const leftovers = readdirSync(sessionsDir).filter((f) => f.endsWith(".lock"));
    assert.deepEqual(
      leftovers,
      [],
      "lock vazada: o próximo escritor (beacon OU session-registry) ficaria bloqueado até o timeout",
    );
  });
});

// ─── #6952 — os DOIS escritores contendo no MESMO arquivo ───────────────────
//
// Achado do review de type-design da PR: os testes acima provam que o beacon
// respeita o lock, e os de `test/session-registry.test.ts` provam que
// `session-registry.ts` respeita o lock — cada um sozinho. Nenhum provava a
// premissa da qual a correção inteira depende: que os dois respeitam o MESMO
// lock e portanto se excluem MUTUAMENTE.
//
// Isso não é zelo: o `.mjs` do beacon é uma reimplementação à mão do
// protocolo do lado TS (não dá pra importar `.ts` de dentro de um hook), e a
// convenção do path do lock — `{path}.lock` — é o único elo entre as duas.
// Se um dos lados mudar essa convenção, cada implementação continua passando
// nos SEUS testes e a exclusão mútua evapora em silêncio, que é exatamente o
// #6952 de volta.
//
// O cenário aqui é o do incidente, com os dois programas de verdade: uma
// sessão coordenadora registrada por `session-registry.ts`, o beacon dela
// disparando numa tool call, e um `claim-issue` concorrente — todos no mesmo
// arquivo de registro.
describe("#6952 — beacon e session-registry se excluem mutuamente no mesmo registro", () => {
  const REAL_HOOK = fileURLToPath(new URL("../.claude/hooks/session-beacon.mjs", import.meta.url));
  const REGISTRY_CLI = fileURLToPath(new URL("../scripts/lib/session-registry.ts", import.meta.url));
  // `--import tsx` resolve pelo CWD, e o CWD aqui é a raiz temporária — então
  // o specifier precisa ser o caminho absoluto do loader.
  const TSX_LOADER = pathToFileURL(
    fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url)),
  ).href;
  const roots: string[] = [];

  after(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });

  it("com o lock retido, beacon E claim-issue esperam — e nenhum apaga o efeito do outro", async () => {
    const root = mkdtempSync(join(tmpdir(), "beacon-registry-6952-"));
    roots.push(root);
    // `.git` como diretório vazio: o beacon resolve a raiz por ele
    // (`resolveMainRepoRootNoSpawn`), e o `git rev-parse` do CLI falha —
    // caindo no fallback de `resolveRepoRoot`. Desde o #7699 esse fallback
    // não é mais cego: ele exige um `package.json` com
    // `"name": "diaria-studio"` num ancestral, senão LANÇA (era exatamente o
    // fallback cego que criava a árvore recursiva `data/data/…` quando o cwd
    // ficava preso dentro do junction do OneDrive). Este fixture precisa do
    // marcador pra continuar representando uma raiz legítima — sem ele o
    // `register` do CLI falha e o teste quebra, que foi o que a CI da PR
    // #7797 pegou.
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "diaria-studio" }));
    mkdirSync(join(root, "data", "sessions"), { recursive: true });
    mkdirSync(join(root, ".claude", "hooks"), { recursive: true });
    const hookPath = join(root, ".claude", "hooks", "session-beacon.mjs");
    copyFileSync(REAL_HOOK, hookPath);
    // #9203: o hook importa ./lib/registry-lock.mjs — copiar junto.
    mkdirSync(join(root, ".claude", "hooks", "lib"), { recursive: true });
    copyFileSync(join(dirname(REAL_HOOK), "lib", "registry-lock.mjs"), join(root, ".claude", "hooks", "lib", "registry-lock.mjs"));
    copyFileSync(join(dirname(REAL_HOOK), "lib", "hook-run-log.mjs"), join(root, ".claude", "hooks", "lib", "hook-run-log.mjs")); // #9280
    copyFileSync(join(dirname(REAL_HOOK), "lib", "session-ended.mjs"), join(root, ".claude", "hooks", "lib", "session-ended.mjs")); // #16786
    copyFileSync(join(dirname(REAL_HOOK), "lib", "hook-failure-warning.mjs"), join(root, ".claude", "hooks", "lib", "hook-failure-warning.mjs")); // #17625
    const sessionsDir = join(root, "data", "sessions");
    const sessionId = "coord-6952-cross";

    // A coordenadora se registra pelo CLI (kind `overnight`).
    const reg = spawnSync(
      process.execPath,
      ["--import", TSX_LOADER, REGISTRY_CLI, "register", "--kind", "overnight", "--session-id", sessionId],
      { cwd: root, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(reg.status, 0, `register falhou: ${reg.stderr}`);
    const files = readdirSync(sessionsDir).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1, `esperava 1 registro, achou ${JSON.stringify(files)}`);
    const recordPath = join(sessionsDir, files[0]!);
    assert.match(files[0]!, /^overnight-/, "o registro da coordenadora é do kind overnight");
    const before = JSON.parse(readFileSync(recordPath, "utf8"));

    // Um terceiro escritor entra na seção crítica e segura o lock.
    const lockPath = `${recordPath}.lock`;
    const deadline = Date.now() + 10_000;
    for (;;) {
      try { closeSync(openSync(lockPath, "wx")); break; } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
        if (Date.now() >= deadline) throw new Error(`lock timeout: ${lockPath}`);
        const end = Date.now() + 10;
        while (Date.now() < end) { /* busy wait */ }
      }
    }

    // Agora os DOIS programas tentam escrever no mesmo registro, ao mesmo
    // tempo. O beacon escreve no arquivo `overnight-*` (não cria um
    // `interactive-*` paralelo) porque `findExistingSessionFile` acha o
    // registro da sessão por sessionId, qualquer que seja o kind.
    const beacon = spawn(process.execPath, [hookPath], { stdio: ["pipe", "pipe", "pipe"] });
    const beaconClosed = childClosed(beacon);
    beacon.stdin.end(
      JSON.stringify({
        session_id: sessionId,
        tool_name: "Edit",
        tool_input: { file_path: join(root, "b.ts") },
      }),
    );
    const claim = spawn(
      process.execPath,
      ["--import", TSX_LOADER, REGISTRY_CLI,
       "claim-issue", "--issue", "6952", "--kind", "overnight", "--session-id", sessionId],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    const claimClosed = childClosed(claim);

    // Com o lock retido, NENHUM dos dois pode ter escrito.
    await new Promise((r) => setTimeout(r, 1500));
    const midFlight = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(
      midFlight.lastHeartbeat,
      before.lastHeartbeat,
      "alguém escreveu com o lock retido — a exclusão mútua entre os dois programas não existe",
    );
    assert.ok(!(midFlight.touched_paths ?? []).includes("b.ts"), "o beacon escreveu com o lock retido");
    assert.ok(!(midFlight.claimed_issues ?? []).includes(6952), "o claim-issue escreveu com o lock retido");

    unlinkSync(lockPath);

    const [beaconStatus, claimStatus] = await Promise.all([beaconClosed, claimClosed]);
    assert.equal(beaconStatus, 0, "o beacon nunca falha a chamada de ferramenta");
    assert.equal(claimStatus, 0, "o claim-issue deve suceder depois de esperar");

    // O ponto do teste: os DOIS efeitos sobrevivem. Se os dois programas não
    // se serializassem, o último a gravar apagaria o efeito do primeiro — que
    // é literalmente o #6952.
    const after = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.ok(
      (after.claimed_issues ?? []).includes(6952),
      "a claim do session-registry foi apagada pelo beacon",
    );
    assert.ok(
      (after.touched_paths ?? []).includes("b.ts"),
      "o touched_paths do beacon foi apagado pelo session-registry",
    );
    // E nenhum dos dois deixou lock pra trás.
    assert.deepEqual(readdirSync(sessionsDir).filter((f) => f.endsWith(".lock")), []);
  });

  it("a convenção do path do lock é a MESMA nos dois programas (é o único elo entre eles)", () => {
    // Guard barato contra a drift que o teste acima detectaria só por acidente
    // de timing: se um lado mudar `${path}.lock`, os dois continuam passando
    // nos seus próprios testes e param de se excluir.
    // #14004: a escrita com lock mora em `scripts/lib/sessions/store.ts`.
    const registrySrc = readFileSync(fileURLToPath(new URL("../scripts/lib/sessions/store.ts", import.meta.url)), "utf8");
    const beaconSrc = readFileSync(REAL_HOOK, "utf8");
    for (const [nome, src] of [["session-registry.ts", registrySrc], [".mjs do beacon", beaconSrc]] as const) {
      assert.match(
        src,
        /const lockPath = `\$\{path\}\.lock`/,
        `${nome} não deriva mais o lock como \`\${path}.lock\` — a exclusão mútua com o outro escritor quebrou`,
      );
    }
  });
});

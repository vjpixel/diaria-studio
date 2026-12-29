/**
 * #17681: `data/` é link para o Google Drive, e abrir um arquivo ali pode nunca
 * voltar. Os hooks convertidos respondem sem abrir nada em `data/`; a gravação
 * fica num filho destacado.
 *
 * Cada caso roda o hook de verdade, numa cópia isolada em tmpdir, com um preload
 * que registra qualquer chamada de `fs` sob `data/` NO PROCESSO DO HOOK (o filho
 * destacado não herda o `--import`).
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  readSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// @ts-expect-error hook .mjs sem declaração de tipos
import { acquireInflightSlot, buildBeaconRecord, MAX_BEACONS_IN_FLIGHT } from "../.claude/hooks/session-beacon.mjs";

const REPO = resolve(import.meta.dirname, "..");
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const PRELOAD = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
const data = process.env.TEST_DATA_DIR;
const out = process.env.TEST_VIOLATIONS;
const append = fs.appendFileSync.bind(fs);
const underData = (p) => {
  const s = p instanceof URL ? fileURLToPath(p) : typeof p === "string" || Buffer.isBuffer(p) ? String(p) : null;
  if (s === null) return false;
  const abs = resolve(s);
  return abs === data || abs.startsWith(data + "/") || abs.startsWith(data + "\\\\");
};
const patch = (obj, prefix) => {
  for (const name of ["access", "appendFile", "exists", "lstat", "mkdir", "open", "opendir", "readFile", "readdir",
    "readlink", "realpath", "rename", "rm", "stat", "unlink", "writeFile", "createReadStream", "createWriteStream"]) {
    for (const key of [name, name + "Sync"]) {
      const real = obj[key];
      if (typeof real !== "function") continue;
      const wrapped = function (p, ...rest) {
        if (underData(p)) append(out, prefix + key + " " + String(p) + "\\n");
        return real.call(this, p, ...rest);
      };
      if (real.native) wrapped.native = real.native;
      obj[key] = wrapped;
    }
  }
};
patch(fs, "fs.");
patch(fs.promises, "fs.promises.");
syncBuiltinESMExports();
`;

interface Sandbox {
  root: string;
  tmp: string;
  violations: string;
  env: NodeJS.ProcessEnv;
}

/** Cópia dos hooks num repo git próprio: `data/` do sandbox, nunca o real. */
function makeSandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hooks-17681-")));
  roots.push(root);
  cpSync(join(REPO, ".claude", "hooks"), join(root, ".claude", "hooks"), { recursive: true });
  cpSync(join(REPO, "scripts", "lib"), join(root, "scripts", "lib"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
  mkdirSync(join(root, "data", "sessions"), { recursive: true });
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  writeFileSync(join(root, "preload.mjs"), PRELOAD);
  const violations = join(root, "violations.txt");
  // Sem as marcas da suíte: é o caminho de produção que se quer exercitar.
  const { NODE_TEST_CONTEXT: _a, NODE_TEST_WORKER_ID: _b, DIARIA_TEST_SUITE: _c, NODE_OPTIONS: _d, ...rest } = process.env;
  const env = {
    ...rest,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    TEST_DATA_DIR: join(root, "data"),
    TEST_VIOLATIONS: violations,
  };
  return { root, tmp, violations, env };
}

function runHook(box: Sandbox, hook: string, payload: unknown, env: Record<string, string> = {}, args: string[] = []) {
  return spawnSync(
    process.execPath,
    ["--import", pathToFileURL(join(box.root, "preload.mjs")).href, join(box.root, ".claude", "hooks", hook), ...args],
    { cwd: box.root, env: { ...box.env, ...env }, input: JSON.stringify(payload), encoding: "utf8", timeout: 20_000, windowsHide: true },
  );
}

const violationsOf = (box: Sandbox) => (existsSync(box.violations) ? readFileSync(box.violations, "utf8") : "");

async function waitFor<T>(probe: () => T | null | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const v = probe();
      if (v) return v;
    } catch {
      // arquivo ainda pela metade
    }
    if (Date.now() > deadline) assert.fail(`não apareceu: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const inflight = (box: Sandbox) => {
  const dir = join(box.tmp, "diaria-beacon-inflight");
  return existsSync(dir) ? readdirSync(dir) : [];
};

const sessionRecord = (box: Sandbox) => {
  const dir = join(box.root, "data", "sessions");
  const name = readdirSync(dir).find((n) => n.endsWith(".json"));
  return name ? JSON.parse(readFileSync(join(dir, name), "utf8")) : null;
};

const runLogMessages = (box: Sandbox): string[] =>
  readFileSync(join(box.root, "data", "run-log.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l).message);

const editPayload = (box: Sandbox, sessionId: string) => ({
  session_id: sessionId,
  cwd: box.root,
  tool_name: "Edit",
  tool_input: { file_path: join(box.root, "scripts", "a.ts") },
});

const PR_CREATE = { tool_name: "Bash", tool_input: { command: "gh pr create --title t --body b" } };

/** Hooks convertidos que registram no run-log, com o escape hatch que os faz logar sem rodar nada. */
const RUN_LOG_HOOKS: Array<{ hook: string; env: Record<string, string>; message: string }> = [
  {
    hook: "block-pr-create-orchestrator-snapshot-stale.mjs",
    env: { DIARIA_ALLOW_PR_WITH_STALE_ORCHESTRATOR_SNAPSHOT: "1" },
    message: "orchestrator_snapshot_pr_guard_bypassed",
  },
  { hook: "block-pr-create-tsc-failure.mjs", env: { DIARIA_ALLOW_PR_WITH_TSC_ERRORS: "1" }, message: "tsc_pr_guard_bypassed" },
  { hook: "block-pr-create-preflight.mjs", env: { DIARIA_ALLOW_PR_WITHOUT_PREFLIGHT: "1" }, message: "pr_create_preflight_bypassed" },
  { hook: "pr-create-review.mjs", env: {}, message: "review_instruction_suppressed" },
];

describe("#17681: o processo do hook não abre data/ antes de responder", () => {
  it("o detector enxerga acesso a data/ (controle: o modo de gravação do beacon)", () => {
    const box = makeSandbox();
    const job = {
      sessionId: "controle", cwdRoot: box.root, mainRoot: box.root, branch: null,
      newPaths: [], verb: null, nowIso: new Date().toISOString(), pid: 1,
    };
    const res = runHook(box, "session-beacon.mjs", {}, {}, ["--write", JSON.stringify(job)]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(violationsOf(box), /readdirSync .*sessions/);
  });

  it("session-beacon", async () => {
    const box = makeSandbox();
    const res = runHook(box, "session-beacon.mjs", editPayload(box, "sess-17681"));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, "");
    assert.equal(violationsOf(box), "");
    const record = await waitFor(() => sessionRecord(box), "registro da sessão");
    assert.deepEqual(record.touched_paths, ["scripts/a.ts"]);
    assert.equal(record.kind, "interactive");
    await waitFor(() => inflight(box).length === 0, "marcador em voo removido");
  });

  for (const { hook, env, message } of RUN_LOG_HOOKS) {
    it(hook, async () => {
      const box = makeSandbox();
      const res = runHook(box, hook, { ...PR_CREATE, cwd: box.root, tool_response: "" }, env);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(violationsOf(box), "");
      await waitFor(() => runLogMessages(box).includes(message), message);
    });
  }
});

// FIFO sem a outra ponta: abrir bloqueia para sempre, como o Drive travado.
describe("#17681: data/ que nunca responde não segura o hook", { skip: process.platform === "win32" }, () => {
  const fifo = (path: string) => execFileSync("mkfifo", [path]);

  it("run-log preso: o guard sai mesmo assim", async () => {
    const box = makeSandbox();
    const log = join(box.root, "data", "run-log.jsonl");
    fifo(log);
    const [{ hook, env, message }] = RUN_LOG_HOOKS;
    const res = runHook(box, hook, { ...PR_CREATE, cwd: box.root }, env);
    assert.equal(res.error, undefined);
    assert.equal(res.status, 0, res.stderr);
    // Com a ponta de leitura aberta o writer destrava, grava e sai.
    const fd = openSync(log, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const buffer = Buffer.alloc(4096);
      let text = "";
      await waitFor(() => {
        const n = readSync(fd, buffer, 0, buffer.length, null); // EAGAIN enquanto não há dado
        text += buffer.toString("utf8", 0, n);
        return text.includes("\n");
      }, "linha do writer");
      assert.equal(JSON.parse(text).message, message);
    } finally {
      closeSync(fd);
    }
  });

  it("registro de sessão preso: o beacon sai mesmo assim", async () => {
    const box = makeSandbox();
    const tag = hostname().replace(/[^a-zA-Z0-9_-]/g, "_");
    const record = join(box.root, "data", "sessions", `interactive-${tag}-preso.json`);
    fifo(record);
    const res = runHook(box, "session-beacon.mjs", editPayload(box, "preso"));
    assert.equal(res.error, undefined);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(inflight(box).length, 1, "o filho segue preso, com a vaga ocupada");
    // Solta o filho: cada abertura para escrita entrega EOF a um leitor.
    await waitFor(() => {
      try {
        if (statSync(record).isFIFO()) closeSync(openSync(record, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {
        // ENXIO: sem leitor neste instante
      }
      return inflight(box).length === 0;
    }, "filho destravado");
  });
});

describe("#17681: teto de gravações em voo", () => {
  it("recusa vaga no teto e ignora marcador velho", () => {
    const dir = mkdtempSync(join(tmpdir(), "inflight-17681-"));
    roots.push(dir);
    const now = Date.now();
    for (let i = 0; i < MAX_BEACONS_IN_FLIGHT; i++) writeFileSync(join(dir, `m${i}`), "");
    assert.equal(acquireInflightSlot(dir, now), null);
    const old = new Date(now - 2 * 60 * 60 * 1000);
    utimesSync(join(dir, "m0"), old, old);
    const slot = acquireInflightSlot(dir, now);
    assert.equal(typeof slot, "string");
    assert.ok(slot && existsSync(slot));
    assert.equal(existsSync(join(dir, "m0")), false);
  });
});

describe("#17681: beacon que chega fora de ordem", () => {
  const base = { kind: "interactive", machineTag: "m", sessionId: "s", pid: 1, worktreeBranches: null };
  it("não volta o relógio, não zera o não-commitado e não sobrepõe a última ação", () => {
    const newer = buildBeaconRecord(null, {
      ...base, branch: "b-nova", newPaths: ["x.ts"], verb: "push", nowIso: "2026-12-29T10:00:10.000Z",
    });
    const late = buildBeaconRecord(newer, {
      ...base, branch: "b-velha", newPaths: ["y.ts"], verb: "commit", nowIso: "2026-12-29T10:00:00.000Z",
    });
    assert.ok(late);
    assert.equal(late.lastHeartbeat, "2026-12-29T10:00:10.000Z");
    assert.deepEqual(late.dirty_paths, ["x.ts", "y.ts"]);
    assert.equal(late.branch, "b-nova");
    assert.equal(late.last_action?.verb, "push");
  });
});

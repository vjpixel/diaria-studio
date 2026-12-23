/**
 * #16431: regressões das brechas pequenas em guardas e scripts de manutenção.
 * Git real em repositório temporário; endereços montados em tempo de execução.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runPrePush } from "../scripts/hooks/pre-push-scan.mjs";
// @ts-expect-error hook .mjs sem declaração de tipos
import { reportGuardFailure } from "../.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs";
import { CALIBRATION_ALLOWLIST, isCalibrationTouchingFile }from "../scripts/lib/calibration-file-allowlist.ts";
import { gitShowFileAtSha, parseRemovedLinesFromUnifiedZeroDiff } from "../scripts/lib/diff-touched-lines.ts";
import { changedSinceApproval, getApprovedHeadSha, headAtTime, type SpawnFn as GhSpawn } from "../scripts/check-editorial-signoff.ts";
import { safeFetch } from "../scripts/lib/safe-fetch.ts";
import { rescueOrphanedWork, type SpawnFn, type SyncLock } from "../scripts/lib/continuo-tick-closure.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EMAIL = ["pessoa.qualquer", "provedor-nao-listado.com"].join("@");
const ZEROS = "0".repeat(40);
const LOCK: SyncLock = { path: "(teste)", acquire: () => true, release: () => {} };
const SKIP_WIN32 = process.platform === "win32";
const FILLER = Array.from({ length: 12 }, (_, i) => `linha de texto que não muda ${i}`);
// arquivo de blocos marcados (e caminho protegido do harness), tirado da lista do repo
const MARKED = CALIBRATION_ALLOWLIST.find((e) => e.kind === "marked-blocks")!.path;

function withRepo(fn: (r: ReturnType<typeof tempRepo>) => void) {
  const r = tempRepo();
  try {
    fn(r);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
}

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "guardas-16431-"));
  const spawn: SpawnFn = (cmd, args) => {
    const r = spawnSync(cmd, ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=.nenhum", ...args], { cwd: dir, encoding: "utf8" });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  const git = (...args: string[]) => {
    const r = spawn("git", args);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), `${text}\n`);
  };
  const commit = (file: string, text: string) => {
    write(file, text);
    git("add", "-f", file);
    git("commit", "-q", "-m", "mudança");
  };
  git("init", "-q", "-b", "master");
  commit("scripts/base.ts", "base");
  git("update-ref", "refs/remotes/origin/master", "master");
  return { dir, spawn, git, write, commit };
}

function push(dir: string, head: string) {
  const msgs: string[] = [];
  const exit = runPrePush(`refs/heads/b ${head} refs/heads/b ${ZEROS}\n`, { cwd: dir, envFiles: [], log: (m: string) => msgs.push(m) });
  return { exit, text: msgs.join("\n") };
}

describe("calibração: linhas removidas contam", () => {
  const doc = ["a", "<!-- CALIBRATED:x:start -->", "peso 1", "peso 2", "<!-- CALIBRATED:x:end -->", "fim"];
  const without = (i: number) => doc.filter((_, n) => n !== i).join("\n");

  it("lê as linhas removidas do hunk", () => {
    assert.deepEqual([...parseRemovedLinesFromUnifiedZeroDiff("@@ -3,2 +2,0 @@\n@@ -9 +7 @@\n@@ -1,0 +2 @@\n")], [3, 4, 9]);
  });
  it("só apagar dentro do bloco (ou de ts-file) exige aprovação; fora do bloco não", () => {
    assert.equal(isCalibrationTouchingFile(MARKED, new Set(), without(3), doc.join("\n"), new Set([4])), true);
    assert.equal(isCalibrationTouchingFile(MARKED, new Set(), without(0), doc.join("\n"), new Set([1])), false);
    assert.equal(isCalibrationTouchingFile("scripts/lib/coverage-bonus.ts", new Set(), "a", "a\nb", new Set([2])), true);
  });
});

describe("aprovação editorial vale só para o head aprovado", () => {
  // formato de GET /repos/{o}/{r}/activity, resposta real da PR #16239 (23/12/2026)
  const activities = [
    { after: ZEROS, timestamp: "2026-12-23T01:40:53Z" },
    { after: "cd31f20a", timestamp: "2026-12-23T01:31:45Z" },
    { after: "d537d616", timestamp: "2026-12-22T18:52:23Z" },
  ];

  it("o head aprovado é o da branch na hora da label", () => {
    assert.equal(headAtTime(activities, "2026-12-22T23:43:58Z"), "d537d616");
    assert.equal(headAtTime(activities, "2026-12-22T00:00:00Z"), null);
  });
  it("usa a última aplicação da label", async () => {
    const gh: GhSpawn = (_cmd, args) => {
      const url = args.find((a) => a.startsWith("repos/"))!;
      const stdout = url.includes("/events")
        ? "2026-12-22T23:43:58Z\n2026-12-23T01:35:00Z\n"
        : url.includes("/activity")
          ? activities.map((a) => JSON.stringify(a)).join("\n")
          : "o/r\nbranch\n";
      return { status: 0, stdout, stderr: "" };
    };
    assert.equal(await getApprovedHeadSha("1", "o/r", gh), "cd31f20a");
  });
  it("falha transitória do gh api é repetida; persistente pede para rodar de novo", async () => {
    let calls = 0;
    const flaky: GhSpawn = () => (++calls === 1 ? { status: 1, stdout: "", stderr: "502" } : { status: 0, stdout: "", stderr: "" });
    const noSleep = async () => {};
    assert.equal(await getApprovedHeadSha("1", "o/r", flaky, noSleep), null);
    assert.equal(calls, 2);
    const down: GhSpawn = () => ({ status: 1, stdout: "", stderr: "502" });
    await assert.rejects(getApprovedHeadSha("1", "o/r", down, noSleep), /rode o workflow de novo/);
  });

  const path = "scripts/lib/coverage-bonus.ts";
  const lines = (...over: string[]) => ["a", "b", "c", "d", "e", "f", "g", ...over].join("\n") + "\n";
  const approvedBase = lines("x");
  const approved = approvedBase.replace("a\n", "a2\n");
  const changed = (head: string, headBase: string) =>
    changedSinceApproval([path], {
      approved: () => approved,
      approvedBase: () => approvedBase,
      head: () => head,
      headBase: () => headBase,
    });

  it("merge do master não invalida; commit novo invalida", () => {
    assert.deepEqual(changed(approved, approvedBase), []);
    const masterMoved = approvedBase.replace("x\n", "x2\n");
    assert.deepEqual(changed(approved.replace("x\n", "x2\n"), masterMoved), []);
    assert.deepEqual(changed(approved.replace("d\n", "d2\n"), approvedBase), [path]);
    assert.deepEqual(changed(approved.replace("x\n", "x3\n"), masterMoved), [path]);
  });
  it("conflito seguido de arquivo apagado no head é mudança", () => {
    const masterConflict = approvedBase.replace("a\n", "a3\n");
    const gone = changedSinceApproval([path], {
      approved: () => approved,
      approvedBase: () => approvedBase,
      head: () => null,
      headBase: () => masterConflict,
    });
    assert.deepEqual(gone, [path]);
  });
  it("gitShowFileAtSha: ausente é null, erro do git lança", () => {
    withRepo(({ dir, git }) => {
      assert.equal(gitShowFileAtSha(dir, git("rev-parse", "HEAD"), "nao-existe.ts"), null);
      assert.throws(() => gitShowFileAtSha(dir, "1".repeat(40), "scripts/base.ts"), /git show .* falhou/);
    });
  });
});

describe("safeFetch: credencial não segue redirect para outra origem", () => {
  const run = async (location: string) => {
    const seen: (string | null)[][] = [];
    let hop = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const h = new Headers(init.headers);
      seen.push([h.get("authorization"), h.get("cookie"), h.get("accept")]);
      return hop++ === 0 ? new Response(null, { status: 302, headers: { location } }) : new Response("ok");
    }) as typeof fetch;
    await safeFetch("https://a.example.com/x", { headers: { Authorization: "t", Cookie: "c", Accept: "text/html" } }, { fetchImpl });
    return seen[1];
  };
  it("mesma origem mantém; outra origem descarta só as duas", async () => {
    assert.deepEqual(await run("/y"), ["t", "c", "text/html"]);
    assert.deepEqual(await run("https://b.example.com/y"), [null, null, "text/html"]);
  });
});

describe("json-field.ts: --set recusa caminho protegido", () => {
  const cli = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(ROOT, "scripts/json-field.ts"), ...args], { cwd, encoding: "utf8" });
  it("não altera o arquivo protegido; fora dele grava; --get segue livre", () => {
    const dir = mkdtempSync(join(tmpdir(), "json-field-16431-"));
    try {
      for (const f of [MARKED, "data/x.json"]) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), '{"a":1}');
      }
      const denied = cli(dir, "--file", MARKED, "--set", "a", "--value", "2");
      assert.equal(denied.status, 1, denied.stderr);
      assert.match(denied.stderr, /caminho protegido/);
      assert.equal(readFileSync(join(dir, MARKED), "utf8"), '{"a":1}');
      assert.equal(cli(dir, "--file", "data/x.json", "--set", "a", "--value", "2").status, 0);
      assert.equal(cli(dir, "--file", MARKED, "--get", "a").stdout, "1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stub-tick/gh: valor colado na flag é escrita", { skip: SKIP_WIN32 }, () => {
  const stub = join(ROOT, "scripts/model-bench/stub-tick/gh");
  const run = (...args: string[]) =>
    spawnSync("bash", [stub, "api", "repos/o/r/issues/1/comments", ...args], { encoding: "utf8", env: { ...process.env, GH_REAL: "/bin/echo", STUB_TICK_LOG: "/dev/null" } });
  it("bloqueia -f/-F colados e em grupo; GET sem corpo passa", () => {
    for (const args of [["-fbody=x"], ["-Fbody=@x"], ["-if", "body=x"], ["--field=body=x"], ["--input", "x"]]) {
      assert.equal(run(...args).stdout.trim(), "ok", args.join(" "));
    }
    assert.match(run("--paginate", "-q", ".[].id").stdout, /^api repos/);
  });
});

describe("guard de PII do gh pr create: falha não é silenciosa", () => {
  it("avisa em stderr e systemMessage, sem bloquear", (t) => {
    const written: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const) {
      t.mock.method(process[name], "write", (chunk: string) => {
        written[name] += chunk;
        return true;
      });
    }
    reportGuardFailure(new Error("boom"));
    t.mock.restoreAll();
    assert.match(written.stderr, /NÃO auditou.*boom/);
    const out = JSON.parse(written.stdout);
    assert.match(out.systemMessage, /NÃO auditou/);
    assert.equal(out.hookSpecificOutput, undefined);
  });
});

describe("pre-push", () => {
  it("rename com edição não recusa o e-mail que já estava no arquivo, mesmo com cópia na config", () =>
    withRepo((r) => {
      r.commit("docs/antigo.md", [`contato: ${EMAIL}`, ...FILLER].join("\n"));
      r.git("update-ref", "refs/remotes/origin/master", "master");
      r.git("config", "diff.renames", "copies");
      r.git("checkout", "-q", "-b", "b");
      r.git("mv", "docs/antigo.md", "docs/novo.md");
      // a linha com o e-mail muda (entra como `+`), o endereço é o mesmo
      r.commit("docs/novo.md", [`e-mail: ${EMAIL}`, ...FILLER].join("\n"));
      const res = push(r.dir, r.git("rev-parse", "HEAD"));
      assert.equal(res.exit, 0, res.text);
    }));

  it("nome citado pelo git chega sem a citação", { skip: SKIP_WIN32 }, () =>
    withRepo((r) => {
      r.git("checkout", "-q", "-b", "b");
      r.commit('docs/com "aspas".md', EMAIL);
      r.commit('scripts/_tmp_a\tb/x.json', "{}");
      const res = push(r.dir, r.git("rev-parse", "HEAD"));
      assert.equal(res.exit, 1);
      assert.ok(res.text.includes('docs/com "aspas".md: e-mail'), res.text);
      assert.ok(res.text.includes("scripts/_tmp_a\tb/x.json: artefato"), res.text);
    }));
});

describe("branches de resgate só locais", () => {
  it("falha do for-each-ref é avisada, não vira 'nenhuma'", () => {
    const spawn: SpawnFn = (_cmd, args) =>
      args[0] === "for-each-ref" ? { status: 128, stdout: "", stderr: "fatal" } : { status: 0, stdout: "", stderr: "" };
    const result = rescueOrphanedWork(spawn, "2026-12-23T12:00:00.000Z", LOCK);
    assert.equal(result.outcome, "clean");
    assert.match(result.message, /ATENÇÃO.*não consegui listar/);
  });
});

describe("resgate do contínuo", () => {
  const rescue = (spawn: SpawnFn) => rescueOrphanedWork(spawn, "2026-12-23T12:00:00.000Z", LOCK);

  it("arquivo em conflito devolve rescue_failed sem tocar no índice", () =>
    withRepo((r) => {
      r.git("checkout", "-q", "-b", "outra");
      r.commit("nota.txt", "de um lado");
      r.git("checkout", "-q", "master");
      r.commit("nota.txt", "do outro");
      assert.notEqual(r.spawn("git", ["merge", "outra"]).status, 0);
      // sem marcadores no texto: só o status diz que há conflito
      r.write("nota.txt", "resolvido pela metade");
      const before = r.git("ls-files", "-s");
      const out = rescue(r.spawn);
      assert.equal(out.outcome, "rescue_failed", out.message);
      assert.match(out.message, /conflito/);
      assert.equal(r.git("ls-files", "-s"), before);
    }));

  it("arquivo que o reset não tirou do índice impede o commit", () =>
    withRepo((r) => {
      r.write("scripts/novo.ts", "a");
      r.write("fora.txt", "b");
      const spawn: SpawnFn = (cmd, args) =>
        args.includes("reset") ? { status: 0, stdout: "", stderr: "" } : r.spawn(cmd, args);
      const out = rescue(spawn);
      assert.equal(out.outcome, "rescue_failed", out.message);
      assert.match(out.message, /continuam no índice: fora\.txt/);
    }));

  it("ticks seguintes relistam a branch de resgate só local", () =>
    withRepo((r) => {
      r.git("branch", "continuo/rescue-20261223T000000Z-1-ab");
      r.git("branch", "continuo/rescue-publicada");
      r.git("update-ref", "refs/remotes/origin/continuo/rescue-publicada", "master");
      const out = rescue(r.spawn);
      assert.equal(out.outcome, "clean");
      assert.match(out.message, /só local.*continuo\/rescue-20261223T000000Z-1-ab/);
      assert.doesNotMatch(out.message, /rescue-publicada/);
      assert.ok(existsSync(r.dir));
    }));
});

describe("read-hermes-session-status.ts: --fields só reduz", () => {
  it("campo fora da lista é ignorado", () => {
    // #16506: raiz `~/.hermes` de um HOME temporário, nunca o `data/` real.
    const home = mkdtempSync(join(tmpdir(), "hermes-status-16431-"));
    mkdirSync(join(home, ".hermes"));
    const dir = join(home, ".hermes");
    try {
      const file = join(dir, "sessions.json");
      writeFileSync(file, JSON.stringify({ s: { last_status: "ok", campo_livre: "valor-interno" } }));
      const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/read-hermes-session-status.ts", "--path", file, "--fields", "last_status,campo_livre"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), { s: { last_status: "ok" } });
      assert.match(r.stderr, /ignorado\(s\): campo_livre/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

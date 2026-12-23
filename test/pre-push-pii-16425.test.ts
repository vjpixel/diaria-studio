/**
 * #16425: dado pessoal e artefato de execução barrados ANTES do push, e o
 * resgate do contínuo sem publicar arquivo fora das pastas de código. Git real
 * em repositório temporário; endereços montados em tempo de execução.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decodeEncodedEmails, runPrePush } from "../scripts/hooks/pre-push-scan.mjs";
// @ts-expect-error hook .mjs sem declaração de tipos
import { countDisallowedEmailLines, extractEmailsSet, isEmailLineFullyExempt, isRuntimeArtifactPath } from "../.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs";
import { findDisallowedEmails } from "../scripts/check-no-real-emails.ts";
import {
  checkRescueBranch,
  pushRescueBranch,
  rescueOrphanedMasterCommits,
  rescueOrphanedWork,
  splitOutsideCode,
  unquotePorcelainPath,
  type SpawnFn,
  type SyncLock,
} from "../scripts/lib/continuo-tick-closure.ts";

const EMAIL = ["pessoa.qualquer", "provedor-nao-listado.com"].join("@");
const ZEROS = "0".repeat(40);
const LOCK: SyncLock = { path: "(teste)", acquire: () => true, release: () => {} };

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "prepush-16425-"));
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
  const publish = () => git("update-ref", "refs/remotes/origin/master", "master");
  git("init", "-q", "-b", "master");
  commit("scripts/base.ts", "base");
  publish();
  return { dir, spawn, git, write, commit, publish, rm: () => rmSync(dir, { recursive: true, force: true }) };
}
type Repo = ReturnType<typeof tempRepo>;

/** Roda o corpo do pre-push sobre a branch atual. */
function push(repo: Repo) {
  const msgs: string[] = [];
  const stdin = `refs/heads/b ${repo.git("rev-parse", "HEAD")} refs/heads/b ${ZEROS}\n`;
  const exit = runPrePush(stdin, { cwd: repo.dir, envFiles: [], log: (m: string) => msgs.push(m) });
  return { exit, text: msgs.join("\n") };
}

function withRepo(fn: (repo: Repo) => void) {
  const repo = tempRepo();
  try {
    repo.git("checkout", "-q", "-b", "b");
    fn(repo);
  } finally {
    repo.rm();
  }
}

describe("#16425: pre-push", () => {
  it("barra e-mail fora da allowlist sem imprimir o endereço", () =>
    withRepo((r) => {
      r.commit("docs/nota.md", `contato: ${EMAIL}`);
      const { exit, text } = push(r);
      assert.equal(exit, 1);
      assert.match(text, /docs\/nota\.md: e-mail fora da allowlist/);
      assert.ok(!text.includes(EMAIL));
    }));
  it("#16623: barra o e-mail em quoted-printable e em percent-encoding", () => {
    for (const at of ["=40", "%40"]) {
      withRepo((r) => {
        r.commit("docs/nota.eml", `para: ${EMAIL.replace("@", at)}`);
        assert.equal(push(r).exit, 1, at);
      });
    }
  });
  it("#16623: endereço codificado que o arquivo já tinha não barra de novo", () =>
    withRepo((r) => {
      const encoded = EMAIL.replace("@", "=40");
      r.git("checkout", "-q", "master");
      r.commit("docs/antigo.eml", encoded);
      r.publish();
      r.git("checkout", "-q", "-B", "b");
      r.commit("docs/antigo.eml", `de novo ${encoded}`);
      assert.equal(push(r).exit, 0);
    }));
  it("#16623: decodifica só o que tem forma de endereço", () => {
    assert.equal(decodeEncodedEmails("to=leitor%40example%2Ecom"), "to=leitor@example.com");
    assert.equal(decodeEncodedEmails("leitor=40example=2Ecom"), "leitor@example.com");
    assert.equal(decodeEncodedEmails("u=mailto%3Aleitor%40example.com"), "u=mailto leitor@example.com");
    assert.equal(decodeEncodedEmails("x%2Fleitor%40example.com%3Fa"), "x leitor@example.com a");
    // montadas em pedaços: o `check-no-real-emails` leria o literal como endereço
    const files = ["icone%" + "40x40.webp", "w=" + "40ab12.min.js", "pkg%" + "40latest.js", "pkg%" + "40latest%2Ejs"];
    for (const line of ["w=400.png", "/pacote/%40types%2Fnode", "a == 40", "taxa=40%", ...files]) {
      assert.equal(decodeEncodedEmails(line), line);
    }
  });
  it("#16623: endereço seguido de extensão de arquivo continua decodificado", () => {
    for (const tail of ["example.com.json", "example.com.txt", "example.com%2Ehtml", "example.com.min.js"]) {
      const expected = ["leitor", tail.replace("%2E", ".")].join("@");
      assert.equal(decodeEncodedEmails("leitor%" + "40" + tail), expected, tail);
    }
  });
  it("barra o e-mail que um commit põe e o seguinte tira", () =>
    withRepo((r) => {
      r.commit("scripts/a.ts", EMAIL);
      r.commit("scripts/a.ts", "limpo");
      assert.equal(push(r).exit, 1);
    }));
  it("libera endereço da allowlist em qualquer pasta", () =>
    withRepo((r) => {
      r.commit("scripts/a.ts", "const a = 'leitor@example.com';");
      assert.equal(push(r).exit, 0);
    }));
  it("barra artefato de execução, não a mensagem que o cita", () =>
    withRepo((r) => {
      r.write("scripts/ok.ts", "ok");
      r.git("add", "scripts/ok.ts");
      r.git("commit", "-q", "-m", "x\n\n:000000 100644 0 1 A\tdata/x.json");
      assert.equal(push(r).exit, 0);
      r.commit("scripts/_tmp_x/a.json", "{}");
      const { exit, text } = push(r);
      assert.equal(exit, 1);
      assert.match(text, /scripts\/_tmp_x\/a\.json: artefato de execução/);
    }));
  it("não barra o que já é público: merge do master e linha reeditada", () =>
    withRepo((r) => {
      r.commit("scripts/b.ts", "da branch");
      r.git("update-ref", "refs/remotes/origin/b", "HEAD");
      r.git("checkout", "-q", "master");
      r.commit("docs/antigo.md", EMAIL);
      r.publish();
      r.git("checkout", "-q", "b");
      r.git("merge", "-q", "--no-edit", "master");
      assert.equal(push(r).exit, 0);
      r.commit("docs/antigo.md", `de novo ${EMAIL}`);
      assert.equal(push(r).exit, 0);
    }));
});

describe("#16425: resgate do contínuo", () => {
  const committed = (r: Repo, branch: string) =>
    r.git("-c", "core.quotePath=false", "show", "--name-only", "--format=", branch).split("\n");

  it("arquivo novo fora das pastas de código não entra no commit e fica no disco", () =>
    withRepo((r) => {
      r.git("checkout", "-q", "master");
      r.write("scripts/novo.ts", "ok");
      r.write("exportação de clientes.csv", EMAIL);
      r.write("lixo/x.txt", "x");
      r.write("solto.txt", "x");
      r.git("add", "solto.txt"); // já no índice, mas nunca commitado
      const result = rescueOrphanedWork(r.spawn, "2026-12-23T10:00:00.000Z", LOCK);
      assert.equal(result.outcome, "rescued");
      if (result.outcome !== "rescued") return;
      assert.deepEqual(committed(r, result.branch), ["scripts/novo.ts"]);
      assert.match(result.message, /exportação de clientes\.csv/);
      for (const f of ["exportação de clientes.csv", "lixo/x.txt", "solto.txt"]) {
        assert.ok(existsSync(join(r.dir, f)), f);
      }
    }));
  it("só arquivo fora das pastas: nada vira branch, e o guard de master segue limpo", () =>
    withRepo((r) => {
      r.git("checkout", "-q", "master");
      r.git("remote", "add", "origin", r.dir);
      r.write("solto.csv", EMAIL);
      assert.equal(rescueOrphanedWork(r.spawn, undefined, LOCK).outcome, "clean");
      assert.equal(r.git("branch", "--list", "continuo/*"), "");
      assert.equal(rescueOrphanedMasterCommits(r.spawn, undefined, LOCK).outcome, "clean");
    }));
  it("achado de dado pessoal deixa a branch só local, com o trabalho preservado", () =>
    withRepo((r) => {
      r.commit("docs/nota.md", EMAIL);
      const calls: string[][] = [];
      const spawn: SpawnFn = (cmd, args) => (calls.push(args), { status: 0, stdout: "", stderr: "" });
      const result = pushRescueBranch(spawn, "b", (branch) => checkRescueBranch(branch, r.dir));
      assert.equal(result.ok, false);
      assert.equal(calls.length, 0);
      assert.match(result.message, /só existe local/);
      assert.match(result.message, /docs\/nota\.md/);
      assert.ok(!result.message.includes(EMAIL));
      assert.equal(r.git("show", "b:docs/nota.md"), EMAIL);
    }));
  it("arquivo novo staged fora das pastas sai do índice mesmo sem nada a resgatar", () =>
    withRepo((r) => {
      r.git("checkout", "-q", "master");
      r.write("solto.csv", "x");
      r.git("add", "solto.csv");
      const result = rescueOrphanedWork(r.spawn, undefined, LOCK);
      assert.equal(result.outcome, "clean");
      assert.deepEqual(result.outcome === "clean" ? result.leftOut : [], ["solto.csv"]);
      assert.equal(r.git("diff", "--cached", "--name-only"), "");
      assert.ok(existsSync(join(r.dir, "solto.csv")));
    }));
  it("nome com sintaxe de pathspec não trava o resgate", { skip: process.platform === "win32" }, () =>
    withRepo((r) => {
      r.git("checkout", "-q", "master");
      r.write("scripts/novo.ts", "ok");
      r.write(":(x)solto.txt", "x");
      const result = rescueOrphanedWork(r.spawn, undefined, LOCK);
      assert.equal(result.outcome, "rescued");
      if (result.outcome === "rescued") assert.deepEqual(committed(r, result.branch), ["scripts/novo.ts"]);
      r.git("checkout", "-q", "master");
      r.write(":(y)outro.txt", "x");
      r.git("--literal-pathspecs", "add", ":(y)outro.txt");
      assert.equal(rescueOrphanedWork(r.spawn, undefined, LOCK).outcome, "clean");
    }));
  it("reset recusado não cria branch nova a cada tick", () =>
    withRepo((r) => {
      r.git("checkout", "-q", "master");
      r.git("remote", "add", "origin", r.dir);
      r.commit("scripts/direto.ts", "direto em master");
      const spawn: SpawnFn = (cmd, args) => {
        if (args[0] === "fetch") return { status: 0, stdout: "", stderr: "" };
        if (args[0] === "reset") return { status: 1, stdout: "", stderr: "recusado" };
        return r.spawn(cmd, args);
      };
      const first = rescueOrphanedMasterCommits(spawn, "2026-12-23T10:00:00.000Z", LOCK);
      const second = rescueOrphanedMasterCommits(spawn, "2026-12-23T11:00:00.000Z", LOCK);
      assert.equal(first.outcome === "rescued" && second.outcome === "rescued" && first.branch === second.branch, true);
      assert.equal(r.git("branch", "--list", "continuo/*").split("\n").length, 1);
    }));
  it("arquivo só no índice (AD) não é resetado, com ou sem trabalho a resgatar", () =>
    withRepo((r) => {
      r.git("checkout", "-q", "master");
      r.git("remote", "add", "origin", r.dir);
      r.write("solto.csv", "única cópia");
      r.git("add", "solto.csv");
      rmSync(join(r.dir, "solto.csv"));
      const only = rescueOrphanedWork(r.spawn, undefined, LOCK);
      assert.equal(only.outcome, "clean");
      assert.match(only.message, /única cópia de solto\.csv está no índice/);
      r.write("scripts/novo.ts", "ok");
      assert.equal(rescueOrphanedWork(r.spawn, undefined, LOCK).outcome, "rescue_failed");
      assert.equal(r.git("branch", "--list", "continuo/*"), "");
      rmSync(join(r.dir, "scripts/novo.ts"));
      r.commit("scripts/direto.ts", "direto");
      r.write("solto.csv", "única cópia");
      assert.equal(r.git("show", ":solto.csv"), "única cópia");
    }));
  it("git add -N fora das pastas conta como arquivo novo", () =>
    withRepo((r) => {
      r.git("checkout", "-q", "master");
      r.write("scripts/novo.ts", "ok");
      r.write("solto.csv", "x");
      r.git("add", "-N", "solto.csv");
      const result = rescueOrphanedWork(r.spawn, undefined, LOCK);
      assert.equal(result.outcome, "rescued");
      if (result.outcome === "rescued") assert.deepEqual(committed(r, result.branch), ["scripts/novo.ts"]);
      assert.ok(existsSync(join(r.dir, "solto.csv")));
      r.git("checkout", "-q", "master");
      r.git("add", "-N", "solto.csv");
      assert.equal(rescueOrphanedWork(r.spawn, undefined, LOCK).outcome, "clean");
      assert.equal(r.git("status", "--porcelain"), "?? solto.csv");
    }));
  it("classifica caminho citado pelo porcelain", () => {
    assert.equal(unquotePorcelainPath('"a\\303\\247 b.txt"'), "aç b.txt");
    const split = splitOutsideCode(['?? "docs/a b.md"', "?? nova-pasta/", " M package.json"]);
    assert.deepEqual(split.outside, ["nova-pasta/"]);
    assert.equal(split.rest.length, 2);
  });
});

describe("#16425: forma de e-mail", () => {
  it("sequência longa com @ não custa tempo quadrático, e endereço colado ainda é achado", () => {
    const long = "a".repeat(200_000);
    const t = performance.now();
    assert.equal(countDisallowedEmailLines([`${long} @`, `@${long}`]), 0);
    assert.equal(countDisallowedEmailLines([`${long}${EMAIL}${"-".repeat(1000)}`]), 1);
    assert.equal(extractEmailsSet(`${long}@${long}`).size, 0);
    assert.ok(performance.now() - t < 5000);
  });
  it("asset retina, unit instanciada e código *-backup/*-dump passam; o resto não", () => {
    const at = (domain: string) => ["app", domain].join("@");
    for (const t of [at("2x.png"), at("prod.service")]) {
      assert.equal(countDisallowedEmailLines([t]), 0, t);
      assert.equal(isEmailLineFullyExempt(t, null), true, t);
      assert.deepEqual(findDisallowedEmails("scripts/a.ts", t), [], t);
    }
    assert.equal(countDisallowedEmailLines([at("prod.services")]), 1);
    // domínio real seguido de extensão continua sendo endereço
    for (const suffix of ["png", "service", "svg"]) {
      const t = `${EMAIL}.${suffix}`;
      assert.equal(countDisallowedEmailLines([t]), 1, suffix);
      assert.equal(findDisallowedEmails("scripts/a.ts", t).length, 1, suffix);
    }
    for (const p of ["scripts/db-backup.ts", "scripts/kv-dump.mjs", "test/x-dump.test.ts"]) assert.ok(!isRuntimeArtifactPath(p), p);
    for (const p of ["x/subs-backup.json", "x/subs_dump.csv", "dump.ts", "scripts/_tmp_a/b-dump.ts"]) assert.ok(isRuntimeArtifactPath(p), p);
  });
});

describe("#16431: .env* ignorado, menos o exemplo", () => {
  const ignored = (p: string) => spawnSync("git", ["check-ignore", "-q", "--no-index", p]).status === 0;
  it("cobre o temporário e o backup do .env", () => {
    for (const p of [".env", ".env.local", ".env.bak", ".env.tmp-123", "workers/x/.env.production"]) assert.ok(ignored(p), p);
    assert.ok(!ignored(".env.example"));
  });
});

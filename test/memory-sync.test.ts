/**
 * test/memory-sync.test.ts (#7533 item 5, #16525)
 *
 * Git de verdade em diretórios temporários: um remoto bare e duas "máquinas"
 * fictícias. Nada aqui toca a memória real nem o remoto real.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runMemorySync, type SecretScanner, type Spawner } from "../scripts/lib/memory-sync.ts";
import {
  acquireMemorySyncLock,
  STATUS_FILE,
  nextMemorySyncStatus,
  readMemorySyncStatus,
  shouldAlarmMemorySync,
  LOCK_FILE,
} from "../scripts/lib/memory-sync-state.ts";
import { runCli, type MemorySyncCliDeps } from "../scripts/memory-sync.ts";

const SECRET = "segredo-ficticio-" + "0123456789";
const scan: SecretScanner = (text) => (text.includes(SECRET) ? ["Ficticio"] : []);

// #16623: repo herdado do ambiente desviaria os `git` destes testes para fora do temporário.
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[name];

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: join(tmpdir(), "gitconfig-inexistente-16525"),
  GIT_CONFIG_NOSYSTEM: "1",
};
const spawner: Spawner = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, env: ENV, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
function git(cwd: string, ...args: string[]): string {
  const r = spawner("git", args, cwd);
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let root: string;
let remote: string;
let a: string;
let b: string;
const write = (dir: string, name: string, body: string) => writeFileSync(join(dir, name), body);
const sync = (dir: string) => runMemorySync(dir, spawner, scan);
const steps = (dir: string) => sync(dir).map((o) => o.step);
const last = (dir: string) => sync(dir).at(-1)!;
const remoteFiles = () => git(remote, "ls-tree", "--name-only", "master").split("\n");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mem-16525-"));
  remote = join(root, "remote.git");
  a = join(root, "a");
  b = join(root, "b");
  git(root, "init", "-q", "--bare", "-b", "master", remote);
  git(root, "init", "-q", "-b", "master", a);
  git(a, "remote", "add", "origin", remote);
  write(a, "base.md", "base\n");
  git(a, "add", "-A");
  git(a, "commit", "-qm", "seed");
  git(a, "push", "-q", "origin", "master");
  git(root, "clone", "-q", remote, b);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("runMemorySync (#16525)", () => {
  it("sem upstream configurado (o caso do 300), sincroniza nomeando origin master", () => {
    assert.notEqual(spawner("git", ["rev-parse", "--abbrev-ref", "@{u}"], a).status, 0);
    write(a, "nova.md", "x\n");
    assert.deepEqual(steps(a), ["committed", "pushed"]);
    assert.ok(remoteFiles().includes("nova.md"));
  });

  it("traz o que a outra máquina mandou e envia o local", () => {
    write(a, "de-a.md", "a\n");
    sync(a);
    write(b, "de-b.md", "b\n");
    assert.deepEqual(steps(b), ["committed", "pushed"]);
    assert.ok(existsSync(join(b, "de-a.md")));
    assert.ok(remoteFiles().includes("de-b.md"));
  });

  it("conflito: não toca os arquivos, não deixa marcador nem rebase pela metade", () => {
    write(a, "base.md", "versao a\n");
    sync(a);
    write(b, "base.md", "versao b\n");
    assert.equal(last(b).step, "conflict");
    assert.equal(readFileSync(join(b, "base.md"), "utf8"), "versao b\n");
    assert.equal(git(b, "symbolic-ref", "--short", "HEAD"), "master");
    assert.ok(!existsSync(join(b, ".git", "rebase-merge")));
    assert.equal(git(remote, "show", "master:base.md"), "versao a");
  });

  it("merge pela metade: não commita marcador", () => {
    write(a, "base.md", "versao a\n");
    sync(a);
    write(b, "base.md", "versao b\n");
    git(b, "add", "-A");
    git(b, "commit", "-qm", "b");
    git(b, "fetch", "-q");
    assert.notEqual(spawner("git", ["merge", "origin/master"], b).status, 0);
    const head = git(b, "rev-parse", "HEAD");
    assert.equal(last(b).step, "conflict-pending");
    assert.equal(git(b, "rev-parse", "HEAD"), head);
  });

  it("marcador de conflito em arquivo solto não é commitado", () => {
    write(a, "base.md", "<<<<<<< x\nu\n=======\nv\n>>>>>>> y\n");
    assert.equal(last(a).step, "conflict-markers");
    assert.equal(git(a, "log", "--oneline").split("\n").length, 1);
  });

  it("segredo não é commitado nem enviado, e o arquivo local fica", () => {
    write(a, "nota.md", `token ${SECRET}\n`);
    const o = last(a);
    assert.equal(o.step, "secret-refused");
    assert.ok(!o.detail!.includes(SECRET));
    assert.equal(git(a, "log", "--oneline").split("\n").length, 1);
    assert.equal(readFileSync(join(a, "nota.md"), "utf8"), `token ${SECRET}\n`);
  });

  it("segredo num commit feito à mão, mesmo já removido depois, não sai da máquina", () => {
    write(a, "nota.md", `token ${SECRET}\n`);
    git(a, "add", "-A");
    git(a, "commit", "-qm", "a mão");
    write(a, "nota.md", "limpo\n");
    assert.equal(last(a).step, "secret-refused");
    assert.ok(!remoteFiles().includes("nota.md"));
  });

  it("sem conseguir checar segredo, não commita", () => {
    write(a, "nota.md", "x\n");
    assert.equal(runMemorySync(a, spawner, () => null).at(-1)!.step, "scan-unavailable");
    assert.equal(git(a, "log", "--oneline").split("\n").length, 1);
  });

  it("diretório sem .git dentro de outro repo não commita no repo de fora", () => {
    const inner = join(a, "memory");
    mkdirSync(inner);
    write(inner, "nota.md", "x\n");
    assert.equal(last(inner).step, "not-a-git-repo");
    assert.equal(git(a, "log", "--oneline").split("\n").length, 1);
  });

  it("push recusado aparece como falha, sem force", () => {
    write(a, "nova.md", "x\n");
    const rejecting: Spawner = (cmd, args, cwd) =>
      args[0] === "push" ? { status: 1, stdout: "", stderr: "! [rejected]" } : spawner(cmd, args, cwd);
    assert.equal(runMemorySync(a, rejecting, scan).at(-1)!.step, "push-failed");
    assert.ok(!remoteFiles().includes("nova.md"));
  });

  it("branch local com outro nome não cria uma segunda branch no remoto", () => {
    git(a, "checkout", "-q", "-b", "outra");
    write(a, "nova.md", "x\n");
    assert.equal(last(a).step, "branch-mismatch");
    assert.equal(git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads/"), "master");
  });

  /** b atrasada em relação ao remoto, para o sync precisar de rebase. */
  function behind(): void {
    write(a, "de-a.md", "a\n");
    sync(a);
    write(b, "de-b.md", "b\n");
  }
  const failing = (match: (args: string[]) => boolean, status = 1): Spawner => (cmd, args, cwd) =>
    match(args) ? { status, stdout: "", stderr: "falhou" } : spawner(cmd, args, cwd);

  it("rebase que falha é abortado", () => {
    behind();
    const calls: string[] = [];
    const failRebase = failing((x) => x.includes("rebase") && !x.includes("--abort"));
    const o = runMemorySync(b, (c, x, d) => (calls.push(x.join(" ")), failRebase(c, x, d)), scan).at(-1)!;
    assert.equal(o.step, "pull-rebase-failed");
    assert.ok(calls.includes("rebase --abort"));
  });

  it("abort que falha com o rebase pela metade vira rebase-stuck", () => {
    behind();
    const stuck: Spawner = (cmd, args, cwd) => {
      if (args.includes("rebase")) {
        // #16623: rebase morto antes de parar num commit não deixa REBASE_HEAD.
        mkdirSync(join(cwd, ".git", "rebase-merge"), { recursive: true });
        return { status: 1, stdout: "", stderr: "falhou" };
      }
      return spawner(cmd, args, cwd);
    };
    assert.equal(runMemorySync(b, stuck, scan).at(-1)!.step, "rebase-stuck");
  });

  it("merge-tree que não roda não segue para o rebase", () => {
    behind();
    const o = runMemorySync(b, failing((x) => x[0] === "merge-tree", 129), scan).at(-1)!;
    assert.equal(o.step, "merge-check-failed");
    assert.ok(!existsSync(join(b, "de-a.md")));
  });

  it("remoção em massa não é commitada nem enviada", () => {
    for (let i = 0; i < 30; i++) write(a, `m${i}.md`, `${i}\n`);
    sync(a);
    for (let i = 0; i < 25; i++) unlinkSync(join(a, `m${i}.md`));
    assert.equal(last(a).step, "mass-delete-refused");
    assert.equal(remoteFiles().filter((f) => /^m\d/.test(f)).length, 30);
    git(a, "commit", "-qm", "a mão");
    assert.equal(last(a).step, "mass-delete-refused", "commit manual também é conferido");
    assert.equal(remoteFiles().filter((f) => /^m\d/.test(f)).length, 30);
  });

  it("#16623: memórias esvaziadas contam como remoção em massa", () => {
    for (let i = 0; i < 30; i++) write(a, `m${i}.md`, `${i}\n`);
    sync(a);
    for (let i = 0; i < 25; i++) write(a, `m${i}.md`, "");
    assert.equal(last(a).step, "mass-delete-refused");
    git(a, "commit", "-qm", "a mão");
    assert.equal(last(a).step, "mass-delete-refused", "commit manual também é conferido");
    assert.equal(git(remote, "show", "master:m0.md"), "0");
  });

  it("#16623: os git do teste não herdam o repo do ambiente", () => {
    assert.deepEqual(Object.keys(ENV).filter((k) => ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"].includes(k)), []);
  });

  it("apagar poucos arquivos sincroniza", () => {
    for (let i = 0; i < 30; i++) write(a, `m${i}.md`, `${i}\n`);
    sync(a);
    for (let i = 0; i < 3; i++) unlinkSync(join(a, `m${i}.md`));
    assert.deepEqual(steps(a), ["committed", "pushed"]);
  });

  it("corrida entre duas máquinas: o push perde, sem --force", () => {
    write(b, "de-b.md", "b\n");
    const pushes: string[][] = [];
    const racing: Spawner = (cmd, args, cwd) => {
      if (args[0] === "push") {
        pushes.push(args);
        write(a, "de-a.md", "a\n");
        sync(a); // a outra máquina envia entre o fetch e o push desta
      }
      return spawner(cmd, args, cwd);
    };
    assert.equal(runMemorySync(b, racing, scan).at(-1)!.step, "push-failed");
    assert.ok(remoteFiles().includes("de-a.md") && !remoteFiles().includes("de-b.md"));
    assert.ok(!pushes.flat().some((x) => x.startsWith("--force") || x === "-f" || x.startsWith("+")));
  });

  it("marcador de conflito commitado à mão não sai da máquina", () => {
    write(a, "nota.md", "<<<<<<< x\nu\n=======\nv\n>>>>>>> y\n");
    git(a, "add", "-A");
    git(a, "commit", "-qm", "a mão");
    assert.equal(last(a).step, "conflict-markers");
  });

  it("recusa de credencial não é tratada como falha de rede", () => {
    const denied: Spawner = (cmd, args, cwd) =>
      args[0] === "fetch"
        ? { status: 128, stdout: "", stderr: "Permission denied (publickey). Could not read from remote repository." }
        : spawner(cmd, args, cwd);
    assert.equal(runMemorySync(a, denied, scan).at(-1)!.transient, undefined);
  });

  it("remoto inalcançável: falha marcada como transitória quando é de rede", () => {
    const offline: Spawner = (cmd, args, cwd) =>
      args[0] === "fetch"
        ? { status: 128, stdout: "", stderr: "fatal: unable to access 'https://x': Could not resolve host: x" }
        : spawner(cmd, args, cwd);
    const o = runMemorySync(a, offline, scan).at(-1)!;
    assert.equal(o.step, "fetch-failed");
    assert.equal(o.transient, true);
  });
});

describe("trava e estado (#16525)", () => {
  it("duas execuções não correm juntas; trava velha é descartada", () => {
    const release = acquireMemorySyncLock(a);
    assert.ok(release);
    assert.equal(acquireMemorySyncLock(a), null);
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(join(a, ".git", LOCK_FILE), old, old);
    const again = acquireMemorySyncLock(a);
    assert.ok(again);
    again!();
    assert.ok(!existsSync(join(a, ".git", LOCK_FILE)));
  });

  it("falha de rede só alarma depois de 2 dias; as outras, na hora", () => {
    const t0 = new Date("2026-01-01T00:00:00Z");
    const t3 = new Date("2026-01-04T00:00:00Z");
    const first = nextMemorySyncStatus(null, { step: "fetch-failed", transient: true }, t0);
    assert.equal(shouldAlarmMemorySync(first, t0), false);
    const later = nextMemorySyncStatus(first, { step: "fetch-failed", transient: true }, t3);
    assert.equal(later.failingSince, t0.toISOString());
    assert.equal(shouldAlarmMemorySync(later, t3), true);
    assert.equal(shouldAlarmMemorySync(nextMemorySyncStatus(null, { step: "conflict" }, t0), t0), true);
    for (const bad of ["lixo", "2030-01-01T00:00:00Z"]) {
      const prev = { at: bad, step: "conflict" as const, ok: false, failingSince: bad };
      assert.equal(nextMemorySyncStatus(prev, { step: "conflict" }, t0).failingSince, t0.toISOString(), bad);
    }
  });
});

describe("memory-sync CLI (#16525)", () => {
  const calls: { notified: { body: string; fingerprint?: string }[]; closed: number } = { notified: [], closed: 0 };
  const deps = (): MemorySyncCliDeps => ({
    spawner,
    scan,
    notify: (async (f: { body: string }) => {
      calls.notified.push(f);
      return { issue: { action: "created", issueNumber: 1 } };
    }) as never,
    closeAlarm: () => void calls.closed++,
  });
  beforeEach(() => {
    calls.notified = [];
    calls.closed = 0;
  });

  it("sucesso: grava o estado e fecha o alarme", async () => {
    write(a, "nova.md", "x\n");
    assert.equal(await runCli(["--memory-dir", a, "--alarm"], deps()), 0);
    assert.equal(readMemorySyncStatus(a)?.ok, true);
    assert.equal(calls.closed, 1);
    assert.equal(calls.notified.length, 0);
  });

  it("falha: alarma sem nome de arquivo nem conteúdo", async () => {
    write(a, "nome-particular.md", `${SECRET}\n`);
    assert.equal(await runCli(["--memory-dir", a, "--alarm"], deps()), 0, "registrada no alarme");
    assert.equal(calls.notified.length, 1);
    const sent = JSON.stringify(calls.notified[0]);
    assert.ok(!sent.includes("nome-particular") && !sent.includes(SECRET) && !sent.includes(root));
    assert.equal(readMemorySyncStatus(a)?.step, "secret-refused");
    assert.equal(calls.closed, 1, "fecha só o alarme de etapa anterior");
  });

  it("scanner de verdade recusa chave sintética", async () => {
    const key = "sk-or-v1-" + "a1b2c3d4".repeat(8);
    write(a, "nota.md", `${key}\n`);
    assert.equal(await runCli(["--memory-dir", a], { spawner, envFiles: [] }), 1);
    assert.equal(readMemorySyncStatus(a)?.step, "secret-refused");
    assert.ok(!remoteFiles().includes("nota.md"));
  });

  it(".env ilegível: não commita", async () => {
    write(a, "nota.md", "x\n");
    assert.equal(await runCli(["--memory-dir", a], { spawner, envFiles: [root] }), 1);
    assert.equal(readMemorySyncStatus(a)?.step, "scan-unavailable");
    assert.equal(git(a, "log", "--oneline").split("\n").length, 1);
  });

  it("trava ocupada sai 0 sem tocar o repo; a execução solta a dela", async () => {
    write(a, "nova.md", "x\n");
    const release = acquireMemorySyncLock(a)!;
    assert.equal(await runCli(["--memory-dir", a], deps()), 0);
    assert.equal(readMemorySyncStatus(a), null);
    release();
    assert.equal(await runCli(["--memory-dir", a], deps()), 0);
    assert.ok(!existsSync(join(a, ".git", LOCK_FILE)));
  });

  it("trava ou status ingravável ainda alarma", async () => {
    for (const name of [LOCK_FILE, STATUS_FILE]) {
      calls.notified = [];
      // diretório no lugar do arquivo: abrir/gravar falha
      rmSync(join(a, ".git", name), { recursive: true, force: true });
      mkdirSync(join(a, ".git", name, "x"), { recursive: true });
      if (name === LOCK_FILE) utimesSync(join(a, ".git", name), new Date(0), new Date(0));
      assert.equal(await runCli(["--memory-dir", a, "--alarm"], deps()), 0, name);
      assert.equal(calls.notified[0]?.fingerprint, "state-unavailable", name);
      rmSync(join(a, ".git", name), { recursive: true });
    }
  });

  it("alarme que não registra derruba o passo da task", async () => {
    write(a, "nota.md", `${SECRET}\n`);
    const failed = (async () => ({ issue: { action: "failed", error: "x" } })) as never;
    assert.equal(await runCli(["--memory-dir", a, "--alarm"], { ...deps(), notify: failed }), 1);
    const thrown = (async () => {
      throw new Error("x");
    }) as never;
    assert.equal(await runCli(["--memory-dir", a, "--alarm"], { ...deps(), notify: thrown }), 1);
  });

  it("sem remote é falha", async () => {
    git(a, "remote", "remove", "origin");
    assert.equal(await runCli(["--memory-dir", a], deps()), 1);
  });

  it("--auto numa máquina sem repo de memória sai 0 sem fazer nada", async () => {
    assert.equal(await runCli(["--auto"], { ...deps(), cwd: "/x/y", home: root }), 0);
    assert.equal(calls.notified.length, 0);
  });
});

/**
 * test/gdrive-data-bisync-restore-conflict-16585.test.ts (#16585)
 *
 * Conflito sem vencedor no bisync de data/: o rclone renomeia as duas versões
 * (`.conflict1`/`.conflict2`) e o nome original some (registro de sessão em
 * 23/12). Roda o wrapper real com um `rclone` falso que mexe na pasta local
 * como o bisync faria; nunca toca o remote nem o data/ reais.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const DIR = join(import.meta.dirname, "..", "scripts", "systemd");
const OLD = 1_700_000_000; // segundos
const NEW = 1_700_000_600;

const sandboxes: string[] = [];
after(() => sandboxes.forEach((s) => rmSync(s, { recursive: true, force: true })));

function sandbox() {
  const sb = mkdtempSync(join(tmpdir(), "bisync-restore-16585-"));
  sandboxes.push(sb);
  const local = join(sb, "data");
  mkdirSync(local);
  writeFileSync(join(local, ".diaria-bisync-sentinel"), "");
  return { sb, local };
}

function put(local: string, rel: string, content: string, mtime: number) {
  const path = join(local, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  utimesSync(path, mtime, mtime);
}

/** Linhas de shell que o rclone falso executa para criar `rel` na pasta local. */
function make(local: string, rel: string, content: string, mtime: number): string {
  const path = join(local, rel);
  return `mkdir -p '${dirname(path)}'; printf '%s' '${content}' > '${path}'; touch -d @${mtime} '${path}'`;
}

function run(sb: string, local: string, body: string[], opts: { args?: string[]; script?: string; exit?: number } = {}) {
  const rclone = join(sb, "rclone");
  writeFileSync(rclone, ["#!/bin/sh", ...body, `exit ${opts.exit ?? 0}`, ""].join("\n"));
  chmodSync(rclone, 0o755);
  return spawnSync("/bin/sh", [join(DIR, opts.script ?? "gdrive-data-bisync.sh"), ...(opts.args ?? [])], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: sb,
      RCLONE_BIN: rclone,
      GDRIVE_DATA_MOUNT: sb,
      GDRIVE_DATA_LOCAL: local,
      GDRIVE_DATA_STATE_DIR: join(sb, "state"),
      GDRIVE_DATA_MOUNTPOINT_CMD: "true",
      GDRIVE_DATA_RESYNC_WINDOW_CMD: "true",
      GDRIVE_DATA_RESYNC_QUIET_SECS: "0",
      // usados só quando o script é o gdrive-bisync.sh direto (bisync grande)
      GDRIVE_MOUNT: sb,
      GDRIVE_LOCAL: opts.script ? local : "",
      GDRIVE_STATE_DIR: join(sb, "state-big"),
      GDRIVE_MOUNTPOINT_CMD: "true",
    },
  });
}

/** Conflito sem vencedor: as duas versões de `rel` renomeadas. */
const pair = (local: string, rel: string, mtime = OLD) => [
  make(local, `${rel}.conflict1`, "x", mtime),
  make(local, `${rel}.conflict2`, "y", mtime),
];

const read = (local: string, rel: string) => readFileSync(join(local, rel), "utf8");

describe("bisync de data/: conflito sem vencedor (#16585)", { skip: process.platform === "win32" ? "script POSIX-only" : false }, () => {
  it("duas cópias, nenhum original → volta da mais nova, por cópia, com o mtime dela; 2ª rodada não mexe", () => {
    const { sb, local } = sandbox();
    const rel = "sessions/interactive-Neo-abc.json";
    const r = run(sb, local, [make(local, `${rel}.conflict1`, "velho", OLD), make(local, `${rel}.conflict2`, "novo", NEW)]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(local, rel), "novo");
    assert.equal(statSync(join(local, rel)).mtimeMs, NEW * 1000);
    assert.equal(read(local, `${rel}.conflict1`), "velho");
    assert.equal(read(local, `${rel}.conflict2`), "novo");
    assert.match(r.stderr, /sessions\/interactive-Neo-abc\.json recriado a partir de interactive-Neo-abc\.json\.conflict2/);
    assert.doesNotMatch(r.stderr, /empate/);
    const names = readdirSync(join(local, "sessions")).sort();
    assert.equal(names.length, 3, "nenhum temporário sobra");

    const second = run(sb, local, []);
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /#16585/);
    assert.deepEqual(readdirSync(join(local, "sessions")).sort(), names);
  });

  it("original presente nunca é sobrescrito", () => {
    const { sb, local } = sandbox();
    put(local, "a.json", "vivo", OLD);
    const r = run(sb, local, [make(local, "a.json.conflict1", "outro", NEW)]);
    assert.equal(read(local, "a.json"), "vivo");
    assert.doesNotMatch(r.stderr, /recriado/);
  });

  it("uma cópia nova e original ausente não restaura", () => {
    const { sb, local } = sandbox();
    const r = run(sb, local, [make(local, "u.json.conflict1", "perdedora", OLD)]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(local, "u.json")), false);
    assert.doesNotMatch(r.stderr, /recriado/);
  });

  it("rodadas repetidas não acumulam cópias quando o vencedor nunca baixa", () => {
    const { sb, local } = sandbox();
    put(local, "l.json", "local", OLD);
    // conflito com vencedor cujo download falha: só renomeia o perdedor, se ele existir
    const orig = join(local, "l.json");
    const body = [`n=1; while [ -e '${orig}'.conflict$n ]; do n=$((n+1)); done`, `[ -e '${orig}' ] && mv '${orig}' '${orig}'.conflict$n`, "true"];
    for (let i = 0; i < 3; i++) run(sb, local, body, { exit: 1 });
    assert.deepEqual(readdirSync(local).filter((n) => n.startsWith("l.json")), ["l.json.conflict1"]);
  });

  it("cópia antiga não ressuscita arquivo apagado", () => {
    const { sb, local } = sandbox();
    put(local, "apagado.json.conflict1", "v1", OLD);
    put(local, "apagado.json.conflict2", "v2", NEW);
    const r = run(sb, local, []);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(local, "apagado.json")), false);
  });

  it("só a cópia nova desta rodada é candidata, mesmo com uma antiga de mtime maior", () => {
    const { sb, local } = sandbox();
    put(local, "b.json.conflict1", "antiga", NEW);
    run(sb, local, [make(local, "b.json.conflict2", "desta-rodada", OLD), make(local, "b.json.conflict3", "outra", OLD - 60)]);
    assert.equal(read(local, "b.json"), "desta-rodada");
  });

  it("empate de mtime → menor N (lado do Drive), comparado como número", () => {
    const { sb, local } = sandbox();
    const r = run(sb, local, [make(local, "t.json.conflict10", "dez", OLD), make(local, "t.json.conflict9", "nove", OLD)]);
    assert.equal(read(local, "t.json"), "nove");
    assert.match(r.stderr, /empate, usada a do Drive; conferir/);
  });

  it("nome e pasta com espaço e caracteres de glob", () => {
    const { sb, local } = sandbox();
    const rel = "pasta com espaco/meu arquivo [1].md";
    run(sb, local, [make(local, `${rel}.conflict1`, "um", NEW), make(local, `${rel}.conflict2`, "dois", OLD)]);
    assert.equal(read(local, rel), "um");
  });

  it("rodada que sai com erro também restaura e mantém o exit do rclone", () => {
    const { sb, local } = sandbox();
    const r = run(sb, local, pair(local, "c.json"), { exit: 7 });
    assert.equal(r.status, 7);
    assert.equal(read(local, "c.json"), "x");
  });

  it("--resync, --dry-run e _conflitos-* não restauram", () => {
    for (const args of [["--resync"], ["--dry-run"]]) {
      const { sb, local } = sandbox();
      run(sb, local, pair(local, "d.json"), { args });
      assert.equal(existsSync(join(local, "d.json")), false, args[0]);
    }
    const { sb, local } = sandbox();
    run(sb, local, pair(local, "_conflitos-261223/e.json"));
    assert.equal(existsSync(join(local, "_conflitos-261223/e.json")), false);
  });

  it("raiz de data/ que é symlink também restaura", () => {
    const { sb, local } = sandbox();
    const link = join(sb, "data-link");
    symlinkSync(local, link);
    run(sb, link, pair(local, "s.json"));
    assert.equal(read(local, "s.json"), "x");
  });

  it("banco (*.db, *.sqlite*) não é recriado, só registrado uma vez", () => {
    for (const rel of ["a.db", "b.SQLITE3"]) {
      const { sb, local } = sandbox();
      const r = run(sb, local, pair(local, rel));
      assert.equal(existsSync(join(local, rel)), false, rel);
      assert.equal(r.stderr.match(/NAO recriado/g)?.length, 1, r.stderr);
    }
  });

  it("o bisync do Drive inteiro não restaura", () => {
    const { sb, local } = sandbox();
    const r = run(sb, local, pair(local, "f.json"), { script: "gdrive-bisync.sh" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(local, "f.json.conflict1")), true);
    assert.equal(existsSync(join(local, "f.json")), false);
  });
});

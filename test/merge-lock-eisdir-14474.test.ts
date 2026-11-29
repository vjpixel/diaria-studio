/**
 * test/merge-lock-eisdir-14474.test.ts
 *
 * #14474: no Neo (`data/` no Google Drive para desktop), `merge-lock-acquire`
 * imprimia "criação exclusiva ... falhou (EISDIR)" e recusava o lock local. No
 * Windows o libuv traduz `ERROR_INVALID_FUNCTION`, que um filesystem virtual sem
 * hard link devolve para `CreateHardLinkW`, em `EISDIR`. Correções cobertas:
 *   1. `EISDIR` do `link` cai no `wx` em vez de recusar o lock;
 *   2. o espelho local só é dado como "regravado" depois de relido; falha ao
 *      gravar vira aviso honesto e não derruba a concessão do D1.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  acquireMergeLockShared,
  createLockFileExclusive,
  mergeLockPath,
  sessionsDir,
  type MergeLockIo,
} from "../scripts/lib/session-registry.ts";
import { d1ReadLock, mergeLockD1Name } from "../scripts/lib/d1-locks.ts";
import { createFakeD1 } from "./_helpers/fake-d1.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "merge-lock-14474-"));
  roots.push(root);
  mkdirSync(sessionsDir(root), { recursive: true });
  return root;
}

const REPO = "vjpixel/diaria-studio";

function errno(code: string, syscall: string): NodeJS.ErrnoException {
  const e = new Error(`${code}: illegal operation on a directory, ${syscall}`) as NodeJS.ErrnoException;
  e.code = code;
  e.syscall = syscall;
  return e;
}

describe("#14474 createLockFileExclusive: link com EISDIR (Drive para desktop)", () => {
  it("cai no wx e cria o lock com o JSON inteiro, sem temporário sobrando", () => {
    const root = freshRoot();
    const path = mergeLockPath(root);
    const data = JSON.stringify({ heldBy: "coord-1", acquiredAt: new Date().toISOString() });
    const ok = createLockFileExclusive(path, data, () => {
      throw errno("EISDIR", "link");
    });
    assert.equal(ok, true);
    assert.equal(readFileSync(path, "utf8"), data);
    assert.deepEqual(
      readdirSync(sessionsDir(root)).filter((f) => f.endsWith(".tmp")),
      [],
      "o temporário do link é removido",
    );
  });

  it("no fallback wx a 2ª criação segue recusada (EEXIST → false)", () => {
    const root = freshRoot();
    const path = mergeLockPath(root);
    const eisdir = () => {
      throw errno("EISDIR", "link");
    };
    assert.equal(createLockFileExclusive(path, '{"heldBy":"a","acquiredAt":"x"}', eisdir), true);
    assert.equal(createLockFileExclusive(path, '{"heldBy":"b","acquiredAt":"x"}', eisdir), false);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).heldBy, "a");
  });

  it("código fora da lista (ex.: EIO) continua relançado", () => {
    const root = freshRoot();
    assert.throws(
      () =>
        createLockFileExclusive(mergeLockPath(root), "{}", () => {
          throw errno("EIO", "link");
        }),
      /EIO/,
    );
  });
});

describe("#14474 acquireMergeLockShared: espelho local só é 'regravado' se relido", () => {
  function failingCreateIo(overwrite: MergeLockIo["overwrite"], read: MergeLockIo["readCurrent"]): MergeLockIo {
    return {
      tryCreateExclusive: () => {
        throw errno("EISDIR", "open");
      },
      readCurrent: read,
      overwrite,
      isRecentlyModified: () => false,
    };
  }

  it("overwrite lança: ok pelo D1, aviso diz NÃO gravado, lock do D1 fica com a sessão", async () => {
    const root = freshRoot();
    const d1 = createFakeD1();
    const now = Date.now();
    const warnings: string[] = [];
    const io = failingCreateIo(
      () => {
        throw errno("EISDIR", "rename");
      },
      () => null,
    );
    const r = await acquireMergeLockShared(root, "coord-1", REPO, { d1, now, d1Now: now, io, warn: (m) => warnings.push(m) });
    assert.equal(r.ok, true);
    assert.equal(r.backend, "d1");
    const all = warnings.join("");
    assert.match(all, /espelho local NÃO gravado \(EISDIR em rename\)/);
    assert.doesNotMatch(all, /espelho local regravado/);
    const held = await d1ReadLock(d1, mergeLockD1Name(REPO), { now });
    assert.equal(held.ok && held.value?.holder, "coord-1", "a concessão do D1 não é desfeita");
  });

  it("overwrite 'passa' mas o arquivo não aparece na releitura: aviso diz NÃO gravado", async () => {
    const root = freshRoot();
    const d1 = createFakeD1();
    const now = Date.now();
    const warnings: string[] = [];
    const io = failingCreateIo(
      () => {},
      () => null,
    );
    const r = await acquireMergeLockShared(root, "coord-1", REPO, { d1, now, d1Now: now, io, warn: (m) => warnings.push(m) });
    assert.equal(r.ok, true);
    assert.match(warnings.join(""), /espelho local NÃO gravado \(releitura não mostra esta sessão\)/);
  });

  it("overwrite grava de verdade: mantém a mensagem 'espelho local regravado'", async () => {
    const root = freshRoot();
    const d1 = createFakeD1();
    const now = Date.now();
    const warnings: string[] = [];
    const disk = new Map<string, string>();
    const io = failingCreateIo(
      (p, data) => disk.set(p, data),
      (p) => (disk.has(p) ? JSON.parse(disk.get(p)!) : null),
    );
    const r = await acquireMergeLockShared(root, "coord-1", REPO, { d1, now, d1Now: now, io, warn: (m) => warnings.push(m) });
    assert.equal(r.ok, true);
    assert.match(warnings.join(""), /espelho local regravado/);
    assert.equal(JSON.parse(disk.get(mergeLockPath(root, REPO))!).heldBy, "coord-1");
  });
});

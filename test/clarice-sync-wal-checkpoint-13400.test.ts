/**
 * test/clarice-sync-wal-checkpoint-13400.test.ts (#13400)
 *
 * O bisync de `data/` abortava ~12 vezes por dia na janela do
 * `Diaria-Clarice-Sync`: o checkpoint automático do WAL reescrevia o
 * `clarice-users.db` principal a cada lote e o rclone via o arquivo mudar no
 * meio do upload ("source file is being updated"). O sync agora adia o
 * checkpoint até o fim (`deferWalCheckpoints` + `checkpointWal`). Esta suíte
 * prova que, com o adiamento, o `.db` principal fica byte a byte igual durante
 * muitos commits (e que sem ele muda, para o teste discriminar), e que o
 * checkpoint final leva tudo para o `.db`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkpointWal, deferWalCheckpoints, openClariceDb } from "../scripts/lib/clarice-db.ts";

const ROOT = join(import.meta.dirname, "..");

function hashFile(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

/** ~8 MB em 40 commits: bem acima das 1000 páginas do autocheckpoint padrão. */
function writeManyBatches(db: ReturnType<typeof openClariceDb>): void {
  db.exec("CREATE TABLE IF NOT EXISTS t13400 (x TEXT)");
  const ins = db.prepare("INSERT INTO t13400 (x) VALUES (?)");
  const blob = "y".repeat(4000);
  for (let b = 0; b < 40; b++) {
    db.exec("BEGIN");
    for (let i = 0; i < 50; i++) ins.run(blob);
    db.exec("COMMIT");
  }
}

function withStore(fn: (dbPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "clarice-wal-13400-"));
  try {
    fn(join(dir, "clarice-users.db"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("clarice-db: checkpoint do WAL adiado durante o sync (#13400)", () => {
  it("com deferWalCheckpoints o .db principal não muda entre os commits; checkpointWal leva tudo para ele", () => {
    withStore((dbPath) => {
      const db = openClariceDb(dbPath);
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        deferWalCheckpoints(db);
        const before = hashFile(dbPath);
        writeManyBatches(db);
        assert.equal(hashFile(dbPath), before, "o .db principal mudou durante o run (checkpoint automático ativo)");
        assert.equal(checkpointWal(db), true);
        assert.notEqual(hashFile(dbPath), before, "o checkpoint final não chegou ao .db principal");
        const n = (db.prepare("SELECT COUNT(*) AS n FROM t13400").get() as { n: number }).n;
        assert.equal(n, 2000);
      } finally {
        db.close();
      }
    });
  });

  it("controle: sem o adiamento, o checkpoint automático reescreve o .db no meio do run", () => {
    withStore((dbPath) => {
      const db = openClariceDb(dbPath);
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        const before = hashFile(dbPath);
        writeManyBatches(db);
        assert.notEqual(hashFile(dbPath), before);
      } finally {
        db.close();
      }
    });
  });

  it("checkpointWal nunca lança (conexão já fechada devolve false)", () => {
    withStore((dbPath) => {
      const db = openClariceDb(dbPath);
      db.close();
      const origError = console.error;
      console.error = () => {};
      try {
        assert.equal(checkpointWal(db), false);
      } finally {
        console.error = origError;
      }
    });
  });

  it("clarice-sync-brevo.ts adia o checkpoint logo após abrir o store e faz o checkpoint antes de cada close", () => {
    const src = readFileSync(join(ROOT, "scripts", "clarice-sync-brevo.ts"), "utf8");
    assert.match(src, /const db = openClariceDb\(dbPath\);[\s\S]{0,300}?deferWalCheckpoints\(db\);/);
    const closes = src.match(/db\.close\(\);/g) ?? [];
    const checkpointed = src.match(/checkpointWal\(db\);\s*\n\s*db\.close\(\);/g) ?? [];
    assert.ok(closes.length >= 2);
    assert.equal(checkpointed.length, closes.length, "todo db.close() do sync precisa do checkpointWal antes");
  });
});

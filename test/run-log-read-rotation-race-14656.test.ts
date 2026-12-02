/**
 * test/run-log-read-rotation-race-14656.test.ts (#14656)
 *
 * Regressão: `readRunLogText` listava os segmentos com `readdir` e só depois
 * lia o ativo. Uma rotação de outro processo entre as duas coisas deixava o
 * segmento recém-criado fora da lista e o ativo lido já era o arquivo novo,
 * quase vazio: os eventos mais recentes antes da rotação sumiam da leitura
 * (avisos de MCP velhos virando "novos" no `edition-stage-runner`, falso
 * alarme de travamento no watchdog).
 *
 * O teste simula a rotação de verdade (rename do ativo para um segmento +
 * ativo novo) no meio da leitura, pela dep `readFile`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRunLogText, runLogSegmentsDir, segmentFileName } from "../scripts/lib/run-log-segments.ts";

function setup(): { logPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "run-log-race-14656-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  return { logPath: join(dir, "data", "run-log.jsonl"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function line(msg: string): string {
  return JSON.stringify({ timestamp: "2026-12-01T00:00:00.000Z", level: "info", message: msg }) + "\n";
}

function messages(text: string): string[] {
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => (JSON.parse(l) as { message: string }).message);
}

/** Rotação como `rotateRunLogIfNeeded` faz: rename do ativo + append no ativo novo. */
function rotate(logPath: string, at: string, nextLine: string): void {
  const dir = runLogSegmentsDir(logPath);
  mkdirSync(dir, { recursive: true });
  renameSync(logPath, join(dir, segmentFileName(logPath, new Date(at), 2)));
  writeFileSync(logPath, nextLine);
}

describe("readRunLogText com rotação concorrente (#14656)", () => {
  it("rotação depois da listagem não perde os eventos do segmento novo", () => {
    const { logPath, cleanup } = setup();
    try {
      const dir = runLogSegmentsDir(logPath);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, segmentFileName(logPath, new Date("2026-11-30T00:00:00.000Z"), 1)), line("velho"));
      writeFileSync(logPath, line("recente-1") + line("recente-2"));

      let rotated = false;
      const text = readRunLogText(logPath, {}, {
        readFile: (p) => {
          // 1ª leitura (o segmento velho): a lista já foi feita; outro processo
          // rotaciona agora e o próximo append vai para o ativo novo.
          if (!rotated) {
            rotated = true;
            rotate(logPath, "2026-12-01T12:00:00.000Z", line("pos-rotacao"));
          }
          return readFileSync(p, "utf8");
        },
      });

      assert.ok(rotated, "a rotação simulada precisa ter ocorrido");
      assert.deepEqual(messages(text), ["velho", "recente-1", "recente-2", "pos-rotacao"]);
    } finally {
      cleanup();
    }
  });

  it("sem rotação, lê uma vez só (append no ativo não dispara releitura)", () => {
    const { logPath, cleanup } = setup();
    try {
      writeFileSync(logPath, line("a"));
      let reads = 0;
      const text = readRunLogText(logPath, {}, {
        readFile: (p) => {
          reads++;
          const t = readFileSync(p, "utf8");
          writeFileSync(logPath, t + line("b"), { flag: "w" });
          return t;
        },
      });
      assert.equal(reads, 1);
      assert.deepEqual(messages(text), ["a"]);
    } finally {
      cleanup();
    }
  });
});

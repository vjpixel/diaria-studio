/**
 * replies-ledger-after-draft-16461.test.ts (#16461)
 *
 * Thread capturada no Passo 1b e sem rascunho tem que voltar no Stage 6: só o
 * ledger de tratadas (gravado depois do rascunho) tira uma thread da passada.
 * Os comandos saem dos próprios playbooks e rodam contra um EDITION_DIR
 * temporário.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureReplies, type GmailRequest } from "../scripts/capture-subscriber-replies.ts";

const STAGE_0 = ".claude/agents/orchestrator-stage-0-replies.md";
const STAGE_6 = ".claude/agents/orchestrator-stage-6.md";
const LEDGER = "captured-replies-late.json";

/** Comando do playbook que contém `needle`, já sem continuação de linha. */
function command(file: string, needle: string): string {
  const md = readFileSync(file, "utf8");
  const blocks = [...md.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1].replace(/\\\n\s*/g, " ").trim());
  const found = blocks.find((b) => b.includes(needle) && b.includes("subscriber-replies.ts"));
  assert.ok(found, `${file}: comando com ${needle} ausente`);
  return found;
}

function run(cmd: string, dir: string, ids = ""): ReturnType<typeof spawnSync> & { stdout: string; stderr: string } {
  const argv = cmd
    .replaceAll("{EDITION_DIR}", dir)
    .replace("{THREAD_IDS_TRATADOS}", ids)
    .split(/\s+/)
    .slice(2); // "npx tsx"
  return spawnSync(process.execPath, ["--import", "tsx", ...argv], {
    encoding: "utf8",
    env: { ...process.env, KIT_API_KEY: "" },
  }) as never;
}

const reply = (id: string, hour: number) => ({
  thread_id: id,
  from: `Leitora ${id} <${id}@example.com>`,
  subject: "Re: diar.ia.br — 06/10",
  date: `2026-10-06T${String(hour).padStart(2, "0")}:00:00.000Z`,
  body: "Uma dúvida sobre o segundo destaque: vocês têm a fonte do número citado?",
});

function edition(): { dir: string; early: string; pass: string; ledger: string } {
  const dir = mkdtempSync(join(tmpdir(), "replies-16461-"));
  mkdirSync(join(dir, "_internal"));
  return {
    dir,
    early: join(dir, "_internal", "captured-replies.json"),
    pass: join(dir, "_internal", "captured-replies-late-pass.json"),
    ledger: join(dir, "_internal", LEDGER),
  };
}

const ids = (stdout: string): string[] => JSON.parse(stdout).replies.map((r: { thread_id: string }) => r.thread_id);

describe("ledger de respostas só depois do rascunho (#16461)", () => {
  const stage6Filter = () => command(STAGE_6, "--exclude-captured");

  it("captura concluída e rascunho não criado: a thread volta no filtro do Stage 6, com aviso", () => {
    const e = edition();
    try {
      writeFileSync(e.early, JSON.stringify([reply("t-sem-rascunho", 9)]));
      writeFileSync(e.pass, JSON.stringify([reply("t-sem-rascunho", 9)]));
      const res = run(stage6Filter(), e.dir);
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(ids(res.stdout), ["t-sem-rascunho"]);
      assert.equal(JSON.parse(res.stdout).replies[0].seenWithoutRecord, true);
      assert.match(res.stderr, /sem registro de rascunho.*t-sem-rascunho@example\.com/);
    } finally {
      rmSync(e.dir, { recursive: true, force: true });
    }
  });

  it("a captura do Stage 6 também reabre a thread que só está em captured-replies.json", async () => {
    const e = edition();
    try {
      writeFileSync(e.early, JSON.stringify([reply("t-sem-rascunho", 9)]));
      const cmd = command(STAGE_6, "--skip-processed").replaceAll("{EDITION_DIR}", e.dir);
      const files = cmd.split("--skip-processed")[1].trim().split(/\s+/)[0].split(",");
      const processed = files.filter((f) => existsSync(f)).flatMap((f) => JSON.parse(readFileSync(f, "utf8")));
      const request: GmailRequest = async <T>(path: string): Promise<T> => {
        if (path.startsWith("drafts")) return { drafts: [] } as T;
        if (path.startsWith("threads/")) {
          return {
            id: "t-sem-rascunho",
            messages: [
              {
                id: "m1",
                internalDate: String(Date.parse("2026-10-06T09:00:00Z")),
                payload: { headers: [{ name: "From", value: "leitora@example.com" }] },
              },
            ],
          } as T;
        }
        return { threads: [{ id: "t-sem-rascunho" }] } as T;
      };
      const result = await captureReplies({ request, processed, query: "x" });
      assert.deepEqual(result.threads.map((t) => t.thread_id), ["t-sem-rascunho"]);
    } finally {
      rmSync(e.dir, { recursive: true, force: true });
    }
  });

  it("Passo 1b registra só a rascunhada: ela sai do Stage 6, a que falhou volta", () => {
    const e = edition();
    try {
      const both = [reply("t-ok", 9), reply("t-falhou", 10)];
      writeFileSync(e.early, JSON.stringify(both));
      writeFileSync(e.pass, JSON.stringify(both));
      const record = run(command(STAGE_0, "--record-processed"), e.dir, "t-ok");
      assert.equal(record.status, 0, record.stderr);
      const res = run(stage6Filter(), e.dir);
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(ids(res.stdout), ["t-falhou"]);
      // Retomada do Passo 1b: o filtro dele também pula só o ledger.
      const again = run(command(STAGE_0, "--exclude-captured"), e.dir);
      assert.equal(again.status, 0, again.stderr);
      assert.deepEqual(ids(again.stdout), ["t-falhou"]);
    } finally {
      rmSync(e.dir, { recursive: true, force: true });
    }
  });

  it("rascunho criado e ledger não gravado: rascunho pendente ou resposta enviada seguem marcados, sem 2º rascunho", () => {
    const e = edition();
    try {
      const pending = { ...reply("t-pendente", 9), hasPendingDraft: true };
      const sent = { ...reply("t-enviada", 10), alreadyRepliedByEditor: true };
      writeFileSync(e.early, JSON.stringify([reply("t-pendente", 9), reply("t-enviada", 10)]));
      writeFileSync(e.pass, JSON.stringify([pending, sent]));
      const res = run(stage6Filter(), e.dir);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stderr, /rascunho já existente.*t-pendente@example\.com/);
      assert.match(res.stderr, /já respondida\(s\) pelo editor/);
      assert.doesNotMatch(res.stderr, /sem registro de rascunho/);
    } finally {
      rmSync(e.dir, { recursive: true, force: true });
    }
  });
});

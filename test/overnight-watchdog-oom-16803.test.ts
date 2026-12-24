/**
 * test/overnight-watchdog-oom-16803.test.ts (#16803)
 *
 * Em 24/12 a sessão do overnight no 300 morreu por OOM e o watchdog só a veria
 * no limiar de stall. Linhas abaixo: journal real do 300. Nada toca rede,
 * journalctl ou e-mail.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";
import {
  newTmuxOomEvents,
  parseTmuxOomEvents,
  readUserJournalSince,
  type JournalRead,
} from "../scripts/lib/tmux-oom-journal.ts";
import { checkSessionOom, oomScanStatePath, type CheckSessionOomOptions } from "../scripts/overnight-watchdog.ts";

const UNIT = "tmux-spawn-8c8a13cf-b10b-470d-ac2f-103d352a10cf.scope";
const KILLED = `Dec 24 14:40:07 300 systemd[1878]: ${UNIT}: The kernel OOM killer killed some processes in this unit.`;
const FAILED = `Dec 24 14:40:09 300 systemd[1878]: ${UNIT}: Failed with result 'oom-kill'.`;
const NOT_OURS = [
  "Dec 24 14:51:43 300 systemd[1878]: hermes-worker-proc_0a4819ee0f9f.scope: Failed with result 'oom-kill'.",
  "Dec 24 13:00:05 300 systemd[1878]: app.slice: The kernel OOM killer killed some processes in this unit.",
];
const NOW = new Date(2026, 11, 24, 14, 50).getTime();

describe("#16803 — parsing do journal", () => {
  it("as duas linhas reais são um evento só, e cada uma sozinha também conta", () => {
    for (const lines of [[KILLED, FAILED], [KILLED], [FAILED]]) {
      const events = parseTmuxOomEvents(lines.join("\n"), NOW);
      assert.equal(events.length, 1);
      assert.equal(events[0].unit, UNIT);
    }
  });

  it("formato short-unix (o que a leitura pede)", () => {
    const line = `1798123207.000000 300 systemd[1878]: ${UNIT}: Failed with result 'oom-kill'.`;
    assert.equal(parseTmuxOomEvents(line, NOW)[0].firstMs, 1798123207000);
  });

  it("não alerta hermes-worker, app.slice nem texto ecoado por outro processo", () => {
    const echoed = `Dec 24 14:40:07 300 node[99]: ${UNIT}: Failed with result 'oom-kill'.`;
    assert.deepEqual(parseTmuxOomEvents([...NOT_OURS, echoed, "-- No entries --"].join("\r\n"), NOW), []);
  });

  it("não repete o evento já avisado; OOM bem posterior no mesmo scope é novo", () => {
    const [first] = parseTmuxOomEvents(KILLED, NOW);
    const alerted = { [UNIT]: first.lastMs };
    assert.deepEqual(newTmuxOomEvents(parseTmuxOomEvents(FAILED, NOW), alerted), []);
    const later = parseTmuxOomEvents(KILLED.replace("14:40:07", "14:49:00"), NOW);
    assert.equal(newTmuxOomEvents(later, alerted).length, 1);
  });
});

describe("#16803 — leitura do journal", () => {
  const ok = { status: 0, stdout: "", stderr: "" };

  it("falha, permissão e ausência de journal são erro, nunca 'sem OOM'", () => {
    for (const r of [
      { ...ok, status: 1, stderr: "boom" },
      { ...ok, status: null, error: new Error("spawn journalctl ENOENT") },
      { ...ok, stderr: "No journal files were found." },
    ]) {
      assert.equal(readUserJournalSince(0, () => r, "linux").status, "error");
    }
  });

  it("lê só o journal do usuário desde o cursor; fora do Linux não executa nada", () => {
    const calls: string[][] = [];
    const run = (args: string[]) => (calls.push(args), ok);
    assert.equal(readUserJournalSince(1_798_123_207_500, run, "linux").status, "ok");
    assert.ok(calls[0].includes("--user") && calls[0].includes("@1798123207"));
    assert.equal(readUserJournalSince(0, run, "win32").status, "unsupported");
    assert.equal(calls.length, 1);
  });
});

async function withRoot(fn: (h: ReturnType<typeof harness>) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "watchdog-oom-16803-"));
  try {
    mkdirSync(join(root, "data", "overnight"), { recursive: true });
    await fn(harness(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function harness(root: string) {
  const config = join(root, "platform.config.json");
  writeFileSync(config, JSON.stringify({ notifications: { email_policy: "urgent_only" } }), "utf8");
  const sent: string[] = [];
  const created: string[] = [];
  const announced: string[] = [];
  const bodies: string[] = [];
  const h = {
    root,
    sent,
    created,
    announced,
    pushOk: true,
    run(read: JournalRead, over: Partial<CheckSessionOomOptions> = {}) {
      return checkSessionOom(root, "overnight", "261224", {
        dryRun: false,
        nowMs: NOW,
        startedAt: new Date(NOW - 60 * 60_000).toISOString(),
        host: "300",
        readJournal: () => read,
        announce: (e) => announced.push(e.unit),
        notifyDeps: {
          platformConfigPath: config,
          log: () => {},
          sendPush: async (m) => (sent.push(m.subject), h.pushOk ? { ok: true } : { ok: false, error: "rede" }),
          ghRun: (args: string[]): GhSpawnResult => {
            if (args[1] === "list") {
              const found = bodies.map((body, i) => ({ number: i + 1, body, state: "OPEN", url: `u/${i + 1}` }));
              return { status: 0, stdout: JSON.stringify(found), stderr: "" };
            }
            if (args[1] === "create") {
              created.push(args.join(" "));
              bodies.push(args[args.indexOf("--body") + 1] ?? "");
              return { status: 0, stdout: `https://github.com/o/r/issues/${created.length}\n`, stderr: "" };
            }
            return { status: 0, stdout: JSON.stringify({ state: "OPEN" }), stderr: "" };
          },
        },
        ...over,
      });
    },
  };
  return h;
}

const journal = (...lines: string[]): JournalRead => ({ status: "ok", text: lines.join("\n") });

describe("#16803 — aviso do watchdog", () => {
  it("avisa na hora, uma vez só, por e-mail mesmo sob urgent_only", async () => {
    await withRoot(async (h) => {
      await h.run(journal(KILLED, ...NOT_OURS));
      await h.run(journal(KILLED, FAILED), { nowMs: NOW + 10 * 60_000 });
      assert.equal(h.created.length, 1);
      assert.match(h.created[0], /overnight:261224:oom:tmux-spawn-8c8a13cf/);
      assert.equal(h.sent.length, 1);
      assert.deepEqual(h.announced, [UNIT]);
    });
  });

  it("envio que falhou é reenviado na passada seguinte, sem avançar o cursor", async () => {
    await withRoot(async (h) => {
      const since: number[] = [];
      const read = (ms: number) => (since.push(ms), journal(KILLED));
      h.pushOk = false;
      await h.run(journal(), { readJournal: read });
      h.pushOk = true;
      await h.run(journal(), { readJournal: read, nowMs: NOW + 10 * 60_000 });
      await h.run(journal(), { readJournal: read, nowMs: NOW + 20 * 60_000 });
      assert.equal(h.sent.length, 2, "falha + reenvio, depois silêncio");
      assert.equal(since[1], since[0]);
    });
  });

  it("--dry-run não avisa nem grava estado", async () => {
    await withRoot(async (h) => {
      const r = await h.run(journal(KILLED), { dryRun: true });
      assert.equal(r.events.length, 1);
      assert.deepEqual([h.sent, h.created, h.announced], [[], [], []]);
      assert.equal(existsSync(oomScanStatePath(h.root, "overnight", "300")), false);
    });
  });

  it("journal ilegível abre alerta próprio e não grava cursor", async () => {
    await withRoot(async (h) => {
      const r = await h.run({ status: "error", reason: "permissão negada" });
      assert.equal(r.journal, "error");
      assert.equal(h.created.length, 1);
      assert.match(h.created[0], /oom-journal/);
      assert.equal(existsSync(oomScanStatePath(h.root, "overnight", "300")), false);
    });
  });
});

describe("#16803 — drop-in OOMPolicy", () => {
  it("vale para todo tmux-spawn-*.scope e só muda a política de OOM", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const conf = readFileSync(join(root, "scripts/systemd/tmux-spawn-.scope.d/10-oom-continue.conf"), "utf8");
    const effective = conf.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#"));
    assert.deepEqual(effective, ["[Scope]", "OOMPolicy=continue"]);
  });
});

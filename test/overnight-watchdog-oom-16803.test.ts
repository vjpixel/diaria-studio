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
  parseTmuxOomEvents,
  readUserJournalSince,
  type JournalRead,
} from "../scripts/lib/tmux-oom-journal.ts";
import {
  checkSessionOom,
  oomScanStatePath,
  planStallAlarmClosures,
  runWatchdogForKind,
  type CheckSessionOomOptions,
} from "../scripts/overnight-watchdog.ts";

const UNIT = "tmux-spawn-8c8a13cf-b10b-470d-ac2f-103d352a10cf.scope";
const KILLED = `Dec 24 14:40:07 300 systemd[1878]: ${UNIT}: The kernel OOM killer killed some processes in this unit.`;
const FAILED = `Dec 24 14:40:09 300 systemd[1878]: ${UNIT}: Failed with result 'oom-kill'.`;
const NOT_OURS = [
  "Dec 24 14:51:43 300 systemd[1878]: hermes-worker-proc_0a4819ee0f9f.scope: Failed with result 'oom-kill'.",
  "Dec 24 13:00:05 300 systemd[1878]: app.slice: The kernel OOM killer killed some processes in this unit.",
];
const NOW = new Date(2026, 11, 24, 14, 50).getTime();
// `journalctl --user -o short-unix` capturado no 300 (systemd 259).
const CAPTURED = [
  `1798123207.444234 300 systemd[1878]: ${UNIT}: The kernel OOM killer killed some processes in this unit.`,
  `1798123209.846547 300 systemd[1878]: ${UNIT}: Failed with result 'oom-kill'.`,
];
const at = (hms: string) => KILLED.replace("14:40:07", hms);

describe("#16803 — parsing do journal", () => {
  it("as duas linhas reais são um evento só, e cada uma sozinha também conta", () => {
    for (const lines of [[KILLED, FAILED], [KILLED], [FAILED]]) {
      const events = parseTmuxOomEvents(lines.join("\n"), NOW);
      assert.equal(events.length, 1);
      assert.equal(events[0].unit, UNIT);
    }
  });

  it("saída capturada em short-unix: um evento com as duas linhas", () => {
    assert.deepEqual(parseTmuxOomEvents(CAPTURED.join("\n"), NOW), [
      { unit: UNIT, firstMs: 1798123207444, lastMs: 1798123209847, count: 1 },
    ]);
  });

  // systemd v255 src/core/cgroup.c: com o drop-in, só esta linha sai.
  it("reconhece os textos do systemd-oomd e do systemd mais antigo", () => {
    for (const msg of [
      "systemd-oomd killed 3 process(es) in this unit.",
      "systemd-oomd killed some process(es) in this unit.",
      "A process of this unit has been killed by the OOM killer.",
    ]) {
      assert.equal(parseTmuxOomEvents(`Dec 24 14:40:07 300 systemd[1878]: ${UNIT}: ${msg}`, NOW).length, 1, msg);
    }
  });

  it("não alerta hermes-worker, app.slice nem texto ecoado por outro processo", () => {
    const echoed = `Dec 24 14:40:07 300 node[99]: ${UNIT}: Failed with result 'oom-kill'.`;
    assert.deepEqual(parseTmuxOomEvents([...NOT_OURS, echoed, "-- No entries --"].join("\r\n"), NOW), []);
  });

  it("não repete o já avisado, nem o 'Failed' do par que chega depois", () => {
    const delivered = parseTmuxOomEvents(KILLED, NOW);
    assert.deepEqual(parseTmuxOomEvents([KILLED, FAILED].join("\n"), NOW, delivered), []);
  });

  it("2º OOM no mesmo scope +3 min depois do avisado é novo", () => {
    const delivered = parseTmuxOomEvents(KILLED, NOW);
    assert.equal(parseTmuxOomEvents([KILLED, at("14:43:07")].join("\n"), NOW, delivered).length, 1);
  });

  it("+4 e +8 min depois do avisado saem num aviso com 2 estouros", () => {
    const delivered = parseTmuxOomEvents(KILLED, NOW);
    const events = parseTmuxOomEvents([KILLED, at("14:44:07"), at("14:48:07")].join("\n"), NOW, delivered);
    assert.equal(events.length, 1);
    assert.equal(events[0].count, 2);
    assert.equal(events[0].firstMs, parseTmuxOomEvents(at("14:44:07"), NOW)[0].firstMs);
  });

  it("rajada de 60 kills a cada 10 s é um aviso, e nenhuma linha volta depois", () => {
    const text = Array.from({ length: 60 }, (_, i) => CAPTURED[0].replace("1798123207", String(1798123207 + i * 10))).join("\n");
    const events = parseTmuxOomEvents(text, NOW);
    assert.deepEqual(events.map((e) => e.count), [60]);
    assert.deepEqual(parseTmuxOomEvents(text, NOW, events), []);
  });

  it("'Failed' até 2 min depois do kill não é OOM novo, na mesma passada ou na seguinte", () => {
    const late = at("14:41:47").replace("The kernel OOM killer killed some processes in this unit.", "Failed with result 'oom-kill'.");
    assert.equal(parseTmuxOomEvents([KILLED, late].join("\n"), NOW)[0].count, 1);
    assert.deepEqual(parseTmuxOomEvents([KILLED, late].join("\n"), NOW, parseTmuxOomEvents(KILLED, NOW)), []);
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

  it("timeout e arquivo corrompido são erro, preservando o que saiu", () => {
    const timeout = { ...ok, status: null, error: new Error("spawnSync journalctl ETIMEDOUT") };
    assert.equal(readUserJournalSince(0, () => timeout, "linux").status, "error");
    for (const stderr of ["Journal file x is truncated, ignoring file.", "File x is corrupted."]) {
      const r = readUserJournalSince(0, () => ({ ...ok, stdout: KILLED, stderr }), "linux");
      assert.ok(r.status === "error" && r.text === KILLED);
    }
  });

  // Capturado no 300 (systemd 259), 24/12: `journalctl --user --no-pager -o
  // short-unix --grep=oom --since "1 minute ago"` sem nada a casar.
  const NO_ENTRIES = { status: 1, stdout: "-- No entries --\n", stderr: "" };

  it("exit 1 com '-- No entries --' é o --grep sem resultado; stderr benigno vira aviso", () => {
    assert.equal(readUserJournalSince(0, () => NO_ENTRIES, "linux").status, "ok");
    const warned = readUserJournalSince(0, () => ({ ...NO_ENTRIES, stderr: "Hint: x" }), "linux");
    assert.ok(warned.status === "ok" && warned.warning === "Hint: x");
    const corrupt = { ...NO_ENTRIES, stderr: "File x is truncated, ignoring file." };
    assert.equal(readUserJournalSince(0, () => corrupt, "linux").status, "error");
  });

  it("exit 1 sem a linha '-- No entries --' é erro", () => {
    const silent = { status: 1, stdout: "", stderr: "" };
    assert.equal(readUserJournalSince(0, () => silent, "linux").status, "error");
  });

  it("lê só o journal do usuário desde o cursor; fora do Linux não executa nada", () => {
    const calls: string[][] = [];
    const run = (args: string[]) => (calls.push(args), ok);
    assert.equal(readUserJournalSince(1_798_123_207_500, run, "linux").status, "ok");
    assert.ok(calls[0].includes("--user") && calls[0].includes("@1798123207") && calls[0].includes("--grep=oom"));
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
  const closed: string[] = [];
  const h = {
    root,
    sent,
    created,
    announced,
    closed,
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
              const found = bodies.map((body, i) => ({ number: i + 1, body, state: "OPEN", url: `u/${i + 1}`, author: { login: "vjpixel" } }));
              return { status: 0, stdout: JSON.stringify(found), stderr: "" };
            }
            if (args[1] === "create") {
              created.push(args.join(" "));
              bodies.push(args[args.indexOf("--body") + 1] ?? "");
              return { status: 0, stdout: `https://github.com/o/r/issues/${created.length}\n`, stderr: "" };
            }
            if (args[1] === "close") closed.push(args[2]);
            if (args[0] === "api") return { status: 0, stdout: JSON.stringify({ author_association: "OWNER" }), stderr: "" };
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

  it("OOM novo no scope com reenvio pendente entra no reenvio e gera novo anúncio", async () => {
    await withRoot(async (h) => {
      h.pushOk = false;
      await h.run(journal(KILLED));
      h.pushOk = true;
      await h.run(journal(KILLED, at("14:43:07")), { nowMs: NOW + 10 * 60_000 });
      assert.deepEqual(h.announced, [UNIT, UNIT]);
      assert.equal(h.created.length, 1, "mesma chave: a 1ª linha não entregue");
      assert.equal(h.sent.length, 2, "falha e um reenvio com os dois");
      await h.run(journal(KILLED, at("14:43:07")), { nowMs: NOW + 20 * 60_000 });
      assert.equal(h.sent.length, 2);
    });
  });

  it("o texto nomeia a máquina e um painel tmux", async () => {
    await withRoot(async (h) => {
      await h.run(journal(KILLED));
      assert.match(h.sent[0], /painel tmux de 300/);
      // A issue não é editada depois: a contagem vem datada pela leitura.
      assert.ok(h.created[0].includes(`1 estouro(s) até a leitura de ${new Date(NOW).toISOString()}`));
    });
  });

  it("OOM anterior ao started_at não é desta rodada", async () => {
    await withRoot(async (h) => {
      const since: number[] = [];
      const startedAt = new Date(2026, 11, 24, 14, 45).toISOString();
      await h.run(journal(), { startedAt, readJournal: (ms) => (since.push(ms), journal(KILLED)) });
      assert.deepEqual([since, h.sent], [[Date.parse(startedAt)], []]);
    });
  });

  it("estado corrompido recomeça a rodada e é regravado", async () => {
    await withRoot(async (h) => {
      const path = oomScanStatePath(h.root, "overnight", "300");
      writeFileSync(path, "{truncado", "utf8");
      await h.run(journal(KILLED));
      assert.equal(h.sent.length, 1);
      assert.equal(JSON.parse(readFileSync(path, "utf8")).last_scan_ms, NOW);
    });
  });

  it("leitura incompleta avisa o OOM presente e não avança o cursor", async () => {
    await withRoot(async (h) => {
      await h.run({ status: "error", reason: "corrupted", text: KILLED });
      assert.equal(h.sent.length, 1);
      const state = JSON.parse(readFileSync(oomScanStatePath(h.root, "overnight", "300"), "utf8"));
      assert.equal(state.last_scan_ms, NOW - 60 * 60_000);
    });
  });

  it("issue de journal ilegível fecha quando a leitura volta", async () => {
    await withRoot(async (h) => {
      await h.run({ status: "error", reason: "x" });
      await h.run(journal(), { nowMs: NOW + 10 * 60_000 });
      await h.run(journal(), { nowMs: NOW + 20 * 60_000 });
      assert.deepEqual(h.closed, ["1"]);
    });
  });

  it("e a de rodada encerrada entra na limpeza do watchdog", () => {
    const body = "<!-- alarm-finding: overnight-watchdog-oom-journal:overnight:261223:oom-journal -->";
    assert.equal(planStallAlarmClosures([{ number: 7, body }], "overnight", "261224").length, 1);
  });

  it("journal ilegível abre alerta próprio e não avança o cursor", async () => {
    await withRoot(async (h) => {
      const r = await h.run({ status: "error", reason: "permissão negada" });
      assert.equal(r.journal, "error");
      assert.equal(h.created.length, 1);
      assert.match(h.created[0], /oom-journal/);
      const state = JSON.parse(readFileSync(oomScanStatePath(h.root, "overnight", "300"), "utf8"));
      assert.equal(state.last_scan_ms, NOW - 60 * 60_000);
    });
  });
});

describe("#16803 — ligação no watchdog", () => {
  it("runWatchdogForKind chama a checagem de OOM da rodada ativa", async () => {
    await withRoot(async (h) => {
      const dir = join(h.root, "data", "overnight", "261224");
      mkdirSync(dir);
      const startedAt = new Date().toISOString();
      writeFileSync(join(dir, "plan.json"), JSON.stringify({ started_at: startedAt, stall_events: [] }), "utf8");
      const calls: unknown[] = [];
      await runWatchdogForKind(h.root, "overnight", true, 45, async (_root, kind, aammdd, opts) => {
        calls.push([kind, aammdd, opts.startedAt, opts.dryRun]);
        return { journal: "ok", events: [] };
      });
      assert.deepEqual(calls, [["overnight", "261224", startedAt, true]]);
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

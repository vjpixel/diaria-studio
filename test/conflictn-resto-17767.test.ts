/**
 * test/conflictn-resto-17767.test.ts (#17767)
 * Cópias de conflito vistas por quem antes lia só o original. Tudo em tmpdir,
 * sem rede: dependência externa que for chamada reprova o teste.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as ingestKit, type KitIngestDeps } from "../scripts/diaria-subscribers-ingest-kit.ts";
import { main as ingestBrevo } from "../scripts/diaria-subscribers-ingest-brevo.ts";
import { main as ingestBeehiiv } from "../scripts/diaria-subscribers-ingest-beehiiv.ts";
import { runEnvioGuard } from "../scripts/clarice-envio-guard.ts";
import { readGroupCampaignsHistory } from "../scripts/clarice-reapply-scheduled-html.ts";
import { CONFLICT_COPY_WARNING_PREFIX, groupCampaignsConflictWarnings } from "../scripts/lib/clarice-group-campaigns-store.ts";
import { conferirInscricaoAposSaida, ErroSemDadoPessoal, kitCancellationsFromStore, retencaoStore, selectExits } from "../scripts/lib/reinscricao-apos-saida.ts";
import { main as scheduleGroup, resolveGroupCampaignHtmlPath } from "../scripts/clarice-schedule-group.ts";
import { syncTransactionalUnsubs, type UnsubSyncDeps } from "../scripts/sync-brevo-transactional-unsubs-to-kit.ts";
import { main as resolveIdentity } from "../scripts/diaria-subscribers-resolve-identity.ts";
import { main as backfillEdicao } from "../scripts/diaria-subscribers-backfill-edicao-canonica.ts";
import { main as backfillCadastros } from "../scripts/metrics-backfill-cadastros.ts";
import { listReports } from "../scripts/lib/reports-registry.ts";
import { openDiariaSubscribersDb } from "../scripts/lib/diaria-subscribers-db.ts";

async function inTmp(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "conflictn-17767-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Roda `fn` capturando stderr e devolve o exitCode que ela deixou. */
async function capture(fn: () => Promise<unknown> | unknown): Promise<{ exitCode: number; stderr: string }> {
  const before = process.exitCode;
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => void lines.push(args.join(" "));
  process.exitCode = 0;
  try {
    await fn();
    return { exitCode: Number(process.exitCode), stderr: lines.join("\n") };
  } finally {
    console.error = original;
    process.exitCode = before;
  }
}

describe("banco de assinantes: cópia de conflito aborta todo ingest antes de gravar", () => {
  const forbidden = () => {
    throw new Error("não deveria chamar o Kit");
  };
  const kitDeps: KitIngestDeps = {
    listAllBroadcasts: forbidden,
    fetchAudience: forbidden,
    getBroadcastStats: forbidden,
    sleep: forbidden,
    listAllRosterSubscribers: forbidden,
    readOnboardingExclusion: forbidden,
  };
  const ingests: Array<[string, (db: string, dir: string) => Promise<unknown>]> = [
    ["roster --write", (db) => ingestKit(["--db", db, "--write"], kitDeps)],
    ["roster sem --write (broadcasts gravam)", (db) => ingestKit(["--db", db], kitDeps)],
    ["brevo", (db, dir) => ingestBrevo(["--db", db, "--manifest", join(dir, "brevo.json")], { loadEnv: () => {} })],
    [
      "beehiiv --reset",
      (db, dir) =>
        ingestBeehiiv([
          "--db", db, "--reset",
          "--manifest", join(dir, "beehiiv.json"),
          "--source-dir", join(dir, "src"),
          "--roster-root", join(dir, "roster"),
          "--exit-history-root", join(dir, "exit"),
        ]),
    ],
  ];
  for (const [nome, run] of ingests) {
    it(nome, () =>
      inTmp(async (dir) => {
        const storeDir = join(dir, "data", "diaria-subscribers");
        mkdirSync(storeDir, { recursive: true });
        const db = join(storeDir, "diaria-subscribers.db");
        writeFileSync(`${db}.conflict1`, "");
        writeFileSync(join(dir, "beehiiv.json"), "{}");
        const r = await capture(() => run(db, dir));
        assert.equal(r.exitCode, 1);
        assert.match(r.stderr, /cópias de conflito de sync em .*diaria-subscribers\.db\.conflict1 — abortando a escrita \(escritor único\)/);
        assert.deepEqual(readdirSync(storeDir), ["diaria-subscribers.db.conflict1"], "nem store, nem cópia de trabalho");
        assert.equal(readFileSync(join(dir, "beehiiv.json"), "utf8"), "{}", "--reset não apaga o manifest");
      }),
    );
  }
});

const campaign = (key: string, campaignId: number) => ({
  key, campaignId, listId: 1, subject: "x", status: "scheduled", scheduledAt: "2026-08-12T09:00:00.000Z",
});

describe("guard da Clarice: campanha só na cópia de group-campaigns.json", () => {
  const NOW = new Date("2026-08-12T08:00:00.000Z"); // 05:00 BRT
  const wave = { key: "d12-qua12", listId: 1, subject: "x", status: "scheduled", scheduledAt: "2026-08-12T09:00:00.000Z", volume: 1 };

  async function runGuard(root: string, files: Record<string, string>, prereqFails = false) {
    const seg = join(root, "data", "clarice-subscribers", "2607-08", "segments");
    mkdirSync(seg, { recursive: true });
    mkdirSync(join(root, "data", "clarice-subscribers", "envio-reports"), { recursive: true });
    for (const [name, content] of Object.entries(files)) writeFileSync(join(seg, name), content);
    const suspended: number[] = [];
    const before = process.env.BREVO_CLARICE_API_KEY;
    process.env.BREVO_CLARICE_API_KEY = "test-key";
    try {
      const { code, reportMarkdown } = await runEnvioGuard({
        rootDir: root,
        now: () => NOW,
        exec: (script) => {
          if (prereqFails) return { code: 1, stdout: "", stderr: "estrutural" };
          const body = script.includes("plan-wave")
            ? { state: { waves: [wave] } }
            : { brake: { level: "stop", reasons: ["x"], maxUtil: 1.1 } };
          return { code: 0, stdout: JSON.stringify(body), stderr: "" };
        },
        isEnabled: () => true,
        execMode: () => "local",
        sleep: async () => {},
        setCampaignStatus: async (_k, id) => void suspended.push(id),
      });
      const index = listReports(root).map((e) => e.title).join("\n");
      return { code, report: reportMarkdown, index, suspended };
    } finally {
      if (before === undefined) delete process.env.BREVO_CLARICE_API_KEY;
      else process.env.BREVO_CLARICE_API_KEY = before;
    }
  }

  const original = JSON.stringify([campaign("d12-qua12", 10)]);
  const copy = JSON.stringify([campaign("d12-qua12", 10), campaign("d12-qua12-B", 20)]);

  for (const prereqFails of [false, true]) {
    it(`avisa e não age sobre a cópia (${prereqFails ? "fallback" : "freio STOP"})`, () =>
      inTmp(async (root) => {
        const r = await runGuard(root, { "group-campaigns.json": original, "group-campaigns.json.conflict1": copy }, prereqFails);
        assert.match(r.report, /"d12-qua12-B" \(campaignId 20\) está só na cópia de conflito/);
        assert.doesNotMatch(r.report, /campaignId 10\) está só/);
        assert.match(r.index, /conferir group-campaigns\.json/, "título do relatório");
        assert.deepEqual(r.suspended, [10]);
        assert.equal(r.code, 0);
      }));
  }

  it("cópia ilegível avisa e não derruba o guard", () =>
    inTmp(async (root) => {
      const r = await runGuard(root, { "group-campaigns.json": original, "group-campaigns.json.conflict1": "[{" });
      assert.match(r.report, /cópia de conflito ilegível/);
      assert.deepEqual(r.suspended, [10]);
      assert.equal(r.code, 0);
    }));

  it("sem cópia, relatório e título não mudam", () =>
    inTmp(async (root) => {
      const r = await runGuard(root, { "group-campaigns.json": original });
      assert.doesNotMatch(`${r.report}${r.index}`, /cópia de conflito|GROUP-CAMPAIGNS|conferir group-campaigns/);
    }));

  it("original sumido e cadeia .conflictN.conflictM: avisa uma vez por campanha", () =>
    inTmp((dir) => {
      writeFileSync(join(dir, "group-campaigns.json.conflict1"), copy);
      writeFileSync(join(dir, "group-campaigns.json.conflict2.conflict1"), copy);
      assert.equal(groupCampaignsConflictWarnings(join(dir, "group-campaigns.json")).length, 2);
    }));

  it("reaplicação do HTML avisa", () =>
    inTmp(async (dir) => {
      writeFileSync(join(dir, "group-campaigns.json"), original);
      writeFileSync(join(dir, "group-campaigns.json.conflict1"), copy);
      const r = await capture(() => assert.equal(readGroupCampaignsHistory("2607-08", dir).length, 1));
      assert.match(r.stderr, /campaignId 20\) está só na cópia/);
    }));

  it("original ilegível: um aviso só, com ou sem cópia", () =>
    inTmp((dir) => {
      const path = join(dir, "group-campaigns.json");
      writeFileSync(path, "[{");
      for (const comCopia of [false, true]) {
        if (comCopia) writeFileSync(`${path}.conflict1`, copy);
        const warnings = groupCampaignsConflictWarnings(path);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0]!, /ilegível/);
        assert.doesNotMatch(warnings[0]!, /está só na cópia/);
      }
    }));
});

describe("schedule-group --create com a key só na cópia de conflito", () => {
  class Saiu extends Error {
    constructor(readonly code: unknown) {
      super(`exit ${String(code)}`);
    }
  }

  async function create(dir: string, files: Record<string, string>) {
    const seg = join(dir, "segments");
    mkdirSync(join(dir, "monthly", "_internal"), { recursive: true });
    mkdirSync(seg, { recursive: true });
    writeFileSync(resolveGroupCampaignHtmlPath(join(dir, "monthly"), "d12-qua12"), "<p>oi</p>");
    for (const [name, content] of Object.entries(files)) writeFileSync(join(seg, name), content);
    const posts: string[] = [];
    const { fetch } = globalThis;
    const { exit } = process;
    const key = process.env.BREVO_CLARICE_API_KEY;
    process.env.BREVO_CLARICE_API_KEY = "test-key";
    globalThis.fetch = (async (url: unknown) => {
      posts.push(String(url));
      return new Response(JSON.stringify({ id: 99 }), { status: 201, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    process.exit = ((code?: unknown) => {
      throw new Saiu(code);
    }) as typeof process.exit;
    let code: unknown = 0;
    try {
      const r = await capture(async () => {
        try {
          await scheduleGroup(
            ["--cycle", "2607-08", "--list-id", "1", "--key", "d12-qua12", "--subject", "x", "--create"],
            { segmentsDir: seg, contentMonthlyDir: join(dir, "monthly") },
          );
        } catch (e) {
          if (!(e instanceof Saiu)) throw e;
          code = e.code;
        }
      });
      return { code, stderr: r.stderr, posts, seg };
    } finally {
      globalThis.fetch = fetch;
      process.exit = exit;
      if (key === undefined) delete process.env.BREVO_CLARICE_API_KEY;
      else process.env.BREVO_CLARICE_API_KEY = key;
    }
  }

  const soCopia = JSON.stringify([campaign("d12-qua12", 20)]);

  it("recusa antes de chamar a Brevo, com o motivo e o que fazer numa linha só", () =>
    inTmp(async (dir) => {
      const r = await create(dir, { "group-campaigns.json": "[]", "group-campaigns.json.conflict1": soCopia });
      assert.equal(r.code, 1);
      assert.deepEqual(r.posts, []);
      const recusa = r.stderr.split("\n").find((l) => l.includes("--create RECUSADO"))!;
      assert.ok(recusa.startsWith(CONFLICT_COPY_WARNING_PREFIX));
      assert.match(recusa, /campaignId 20.*conflict1.*O que fazer/);
      assert.equal(readFileSync(join(r.seg, "group-campaigns.json"), "utf8"), "[]");
    }));

  it("key no original segue como antes (pula), mesmo havendo a cópia", () =>
    inTmp(async (dir) => {
      const r = await create(dir, {
        "group-campaigns.json": JSON.stringify([campaign("d12-qua12", 10)]),
        "group-campaigns.json.conflict1": soCopia,
      });
      assert.equal(r.code, 0);
      assert.deepEqual(r.posts, []);
      assert.match(r.stderr, /já criada/);
    }));

  it("cópia ilegível só avisa: a campanha é criada", () =>
    inTmp(async (dir) => {
      const r = await create(dir, { "group-campaigns.json": "[]", "group-campaigns.json.conflict1": "[{" });
      assert.equal(r.code, 0);
      assert.equal(r.posts.length, 1);
      assert.match(r.stderr, /cópia de conflito ilegível/);
    }));
});

describe("descadastro-retidos.jsonl com cópia de conflito", () => {
  const reter = JSON.stringify({ ts: "2026-12-20T10:00:00Z", acao: "reter", kit_subscriber_id: 7 }) + "\n";

  for (const onlyIds of [undefined, new Set([1])]) {
    it(`bloqueia sem liberar ninguém nem gravar (${onlyIds ? "com" : "sem"} lista de ids)`, () =>
      inTmp((dir) => {
        const log = join(dir, "descadastro-retidos.jsonl");
        writeFileSync(log, reter);
        writeFileSync(`${log}.conflict1`, reter);
        const r = selectExits([1, 2], (id) => id, 10, onlyIds, { store: retencaoStore(log), push: true });
        assert.deepEqual(r.release, []);
        assert.match(r.erroRetencao!, /descadastro-retidos\.jsonl\.conflict1/);
        assert.equal(readFileSync(log, "utf8"), reter);
      }));
  }
});

describe("sync transacional: o aviso de falha diz o motivo sem dado pessoal", () => {
  async function run(getCancellations: UnsubSyncDeps["getCancellations"]) {
    const logs: string[] = [];
    const deps: UnsubSyncDeps = {
      listBlocks: async () => [
        { email: "a@example.com", blockedAt: "2026-10-04T12:30:00Z", senderEmail: "oi@diar.ia.br", reason: { code: "unsubscribedViaEmail" } },
      ],
      getSubscriber: async (email) => ({ id: 1, email_address: email, created_at: "2026-09-01T00:00:00Z", state: "active" }),
      getReaders: async () => new Set(),
      unsubscribe: async () => {},
      getState: async () => "active",
      getActivations: async () => [],
      getCancellations,
      logUnsubscribe: () => {},
    };
    await syncTransactionalUnsubs({
      push: false, senders: ["oi@diar.ia.br"], deps, nowMs: Date.parse("2026-12-16T02:00:00Z"), log: (m) => void logs.push(m),
    });
    return logs.join("\n");
  }

  it("arquivo ilegível é nomeado", async () => {
    const out = await run(async () => {
      throw new ErroSemDadoPessoal("/d/x.jsonl.conflict1: linha 1 ilegível");
    });
    assert.match(out, /x\.jsonl\.conflict1: linha 1 ilegível/);
  });

  it("falha de API mostra só classe e código", async () => {
    const out = await run(async () => {
      throw Object.assign(new TypeError('{"first_name":"Fulana","email":"a@example.com"}'), { status: 429 });
    });
    assert.match(out, /\(TypeError 429\)/);
    assert.doesNotMatch(out, /Fulana|@example/);
  });
});

describe("escritor único nos demais caminhos que gravam no banco", () => {
  async function withStore(fn: (db: string, dir: string) => Promise<void>) {
    await inTmp(async (dir) => {
      const storeDir = join(dir, "data", "diaria-subscribers");
      mkdirSync(storeDir, { recursive: true });
      const db = join(storeDir, "diaria-subscribers.db");
      openDiariaSubscribersDb(db).close();
      writeFileSync(`${db}.conflict1`, "");
      await fn(db, dir);
    });
  }

  for (const [nome, main] of [
    ["resolve-identity --apply", resolveIdentity],
    ["backfill-edicao-canonica --apply", backfillEdicao],
  ] as const) {
    it(nome, () =>
      withStore(async (db, dir) => {
        const r = await capture(() => main(["--db", db, "--apply"]));
        assert.equal(r.exitCode, 1);
        assert.match(r.stderr, /abortando a escrita \(escritor único\)/);
        assert.doesNotMatch(readdirSync(join(dir, "data", "diaria-subscribers")).join(), /backup|bak/);
      }));
  }

  it("metrics-backfill-cadastros --write", () =>
    withStore(async (db, dir) => {
      const snap = join(dir, "backup", "2026-08-01");
      mkdirSync(snap, { recursive: true });
      writeFileSync(join(snap, "subscribers.jsonl"), "");
      const log = join(dir, "captura-log.jsonl");
      const r = await capture(() =>
        backfillCadastros(["--db", db, "--write", "--backup-root", join(dir, "backup"), "--origem-map", join(dir, "o.json"), "--captura-log", log]),
      );
      assert.equal(r.exitCode, 1);
      assert.match(r.stderr, /abortando a escrita \(escritor único\)/);
      assert.equal(existsSync(log), false);
    }));
});

describe("aborto do roster por banco em conflito deixa a linha de falha", () => {
  const forbidden = () => {
    throw new Error("não deveria chamar o Kit");
  };
  const deps: KitIngestDeps = {
    listAllBroadcasts: forbidden, fetchAudience: forbidden, getBroadcastStats: forbidden,
    sleep: forbidden, listAllRosterSubscribers: forbidden, readOnboardingExclusion: forbidden,
  };

  for (const [nome, write, logEmConflito, linhas] of [
    ["--write grava exit:1", true, false, 1],
    ["sem --write não toca o log", false, false, 0],
    ["captura-log em conflito fica como está", true, true, 0],
  ] as const) {
    it(nome, () =>
      inTmp(async (dir) => {
        const db = join(dir, "diaria-subscribers.db");
        writeFileSync(`${db}.conflict1`, "");
        const log = join(dir, "captura-log.jsonl");
        if (logEmConflito) writeFileSync(`${log}.conflict1`, "");
        const r = await capture(() => ingestKit(["--db", db, "--captura-log", log, ...(write ? ["--write"] : [])], deps));
        assert.equal(r.exitCode, 1);
        const lidas = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
        assert.equal(lidas.length, linhas);
        if (linhas) assert.equal(JSON.parse(lidas[0]!).exit, 1);
      }));
  }
});

describe("reinscrição após saída: cópias dos logs contam", () => {
  const EXIT = Date.parse("2026-12-20T10:00:00Z");
  const line = JSON.stringify({ ts: "2026-12-24T08:30:00Z", event: "kit_unsubscribed", kit_subscriber_id: 42 }) + "\n";

  async function setup(data: string) {
    for (const d of ["diaria-subscribers", "brevo-diaria", "kit-frio"]) mkdirSync(join(data, d));
    const db = join(data, "diaria-subscribers", "s.db");
    openDiariaSubscribersDb(db).close();
    writeFileSync(join(data, "kit-frio", "reativacao-1.jsonl"), "");
    const read = kitCancellationsFromStore(db);
    const conferir = () =>
      conferirInscricaoAposSaida(
        EXIT,
        { id: 42, state: "active", created_at: "2026-01-01T00:00:00Z", email_address: "a@example.com" },
        async () => [],
        kitCancellationsFromStore(db),
      );
    return { read, conferir, log: join(data, "brevo-diaria", "transactional-unsubs-log.jsonl") };
  }

  it("descadastro nosso só na cópia, sem o original", () =>
    inTmp(async (data) => {
      const { conferir, log } = await setup(data);
      assert.equal(await conferir(), "nao_confirmada");
      writeFileSync(`${log}.conflict1`, line);
      assert.equal(await conferir(), "confirmada");
    }));

  it("original e cópia (rclone e OneDrive) com a mesma linha: um instante só", () =>
    inTmp(async (data) => {
      const { read, log } = await setup(data);
      writeFileSync(log, line);
      writeFileSync(`${log}.conflict1`, line);
      writeFileSync(log.replace(/\.jsonl$/, "-300-safeBackup-0001.jsonl"), line);
      assert.equal(read.descadastrosNossos!(42).length, 1);
    }));

  it("cópia ilegível lança, sem citar a linha", () =>
    inTmp(async (data) => {
      const { conferir, log } = await setup(data);
      writeFileSync(`${log}.conflict1`, '{"email":"a@example.com"');
      await assert.rejects(conferir(), (e: Error) => /conflict1: linha 1 ilegível/.test(e.message) && !e.message.includes("@"));
    }));

  it("reativação em lote só na cópia vale: não sai confirmada", () =>
    inTmp(async (data) => {
      const { conferir, log } = await setup(data);
      writeFileSync(log, line);
      writeFileSync(join(data, "kit-frio", "reativacao-1.jsonl.conflict1"), JSON.stringify({ kit_subscriber_id: 42 }) + "\n");
      assert.equal(await conferir(), "ambigua");
    }));
});

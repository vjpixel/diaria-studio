/**
 * test/conflictn-resto-17767.test.ts (#17767)
 * Cópias de conflito vistas por quem antes lia só o original. Tudo em tmpdir,
 * sem rede: dependência externa que for chamada reprova o teste.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as ingestKit, type KitIngestDeps } from "../scripts/diaria-subscribers-ingest-kit.ts";
import { main as ingestBrevo } from "../scripts/diaria-subscribers-ingest-brevo.ts";
import { main as ingestBeehiiv } from "../scripts/diaria-subscribers-ingest-beehiiv.ts";
import { runEnvioGuard } from "../scripts/clarice-envio-guard.ts";
import { readGroupCampaignsHistory } from "../scripts/clarice-reapply-scheduled-html.ts";
import { groupCampaignsConflictWarnings } from "../scripts/lib/clarice-group-campaigns-store.ts";
import { conferirInscricaoAposSaida, kitCancellationsFromStore } from "../scripts/lib/reinscricao-apos-saida.ts";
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
        assert.match(r.index, /cópia de conflito de group-campaigns\.json/, "título do relatório");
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
      assert.doesNotMatch(`${r.report}${r.index}`, /cópia de conflito/);
    }));

  it("original sumido e cadeia .conflictN.conflictM: avisa uma vez por campanha", () =>
    inTmp((dir) => {
      writeFileSync(join(dir, "group-campaigns.json.conflict1"), copy);
      writeFileSync(join(dir, "group-campaigns.json.conflict2.conflict1"), copy);
      assert.equal(groupCampaignsConflictWarnings(join(dir, "group-campaigns.json")).length, 2);
    }));

  it("reaplicação do HTML avisa; schedule-group chama o mesmo aviso", () =>
    inTmp(async (dir) => {
      writeFileSync(join(dir, "group-campaigns.json"), original);
      writeFileSync(join(dir, "group-campaigns.json.conflict1"), copy);
      const r = await capture(() => assert.equal(readGroupCampaignsHistory("2607-08", dir).length, 1));
      assert.match(r.stderr, /campaignId 20\) está só na cópia/);
      // O main do schedule-group só lê o `data/` real: a ligação é conferida no fonte.
      const src = readFileSync(new URL("../scripts/clarice-schedule-group.ts", import.meta.url), "utf8");
      assert.match(src, /groupCampaignsConflictWarnings\(campaignsPath\)\) console\.error/);
    }));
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

/**
 * #16428: erro de leitura não é "não existe". Para cada item: a leitura falha e
 * nada é gravado, liberado ou removido; a ausência de verdade segue normal.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, type Dirent,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { interpretKvGet, KvReadError, readValidEditions } from "../scripts/lib/poll-kv.ts";
import { run as addValidEdition } from "../scripts/add-valid-edition.ts";
import { run as openVote } from "../scripts/voto-tema-open.ts";
import { loadSyncOptOut, type PrefStoreDeps } from "../scripts/lib/apoio-preferencias-store.ts";
import { APOIO_PREF_RECORD_PREFIX } from "../scripts/lib/shared/apoio-preferencias.ts";
import {
  findNeverImportedWaveEmails, main as unblock, readGroupCsvEmails,
} from "../scripts/clarice-unblock-orphaned-selections.ts";
import { normalizeFactCheckResult } from "../scripts/run-fact-checker.ts";
import {
  evaluateModelPromotionGuard, FABRICATION_CHECK_ATTEMPTS,
} from "../scripts/lib/continuo-model-promotion-guard.ts";
import {
  classifyHuskDirectory, findPartialRemovalOrphans, findWorktreeHusks, isHuskDirectory,
} from "../scripts/lib/worktree-remove.ts";
import { countSubmissionsFromArchive } from "../scripts/sync-coverage-line.ts";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tmps: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "leitura-16428-"));
  tmps.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Saída real do wrangler 4.128.0 (`kv key get --remote`) contra um servidor local.
const wranglerFailure = (status: number, text: string) => ({
  status: 1,
  stdout: "\n\u001b[32mIf you think this is a bug then please create an issue at https://github.com/cloudflare/workers-sdk/issues/new/choose\u001b[0m\n",
  stderr: `\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1mFailed to fetch https://api.cloudflare.com/client/v4/accounts/acc/storage/kv/namespaces/ns/values/valid_editions - ${status}: ${text}\u001b[0m\n\n`,
});

describe("#16428 wranglerKvGet: valor, ausente e erro", () => {
  it("404 da própria chave é ausente; valor volta como está", () => {
    assert.equal(interpretKvGet("valid_editions", wranglerFailure(404, "Not Found")), null);
    assert.equal(interpretKvGet("valid_editions", { status: 0, stdout: '["260101"]' }), '["260101"]');
  });
  it("401, 500, spawn quebrado e exit 0 vazio lançam", () => {
    for (const out of [
      wranglerFailure(401, "Unauthorized"),
      wranglerFailure(500, "Internal Server Error"),
      { status: null, error: new Error("spawn ENOENT") },
      { status: 0, stdout: "" },
      { status: 1, stdout: "", stderr: "getaddrinfo ENOTFOUND api.cloudflare.com" },
    ]) {
      assert.throws(() => interpretKvGet("valid_editions", out), KvReadError);
    }
  });
});

describe("#16428 add-valid-edition / readValidEditions", () => {
  const writes: string[] = [];
  const put = (_k: string, v: string) => void writes.push(v);
  afterEach(() => void writes.splice(0));

  it("leitura falha ou valor ilegível: nada é gravado", () => {
    const failing = () => interpretKvGet("valid_editions", wranglerFailure(500, "Internal Server Error"));
    for (const get of [failing, () => "{quebrado", () => '{"a":1}']) {
      assert.throws(() => addValidEdition({ edition: "260512", remove: false }, { get, put }));
      assert.equal(readValidEditions(get).read_failed, true);
    }
    assert.deepEqual(writes, []);
  });
  it("chave ausente: caso normal", () => {
    addValidEdition({ edition: "260512", remove: false }, { get: () => null, put });
    assert.deepEqual(writes, ['["260512"]']);
    assert.deepEqual(readValidEditions(() => null), { editions: [], read_failed: false });
  });
});

describe("#16428 voto-tema-open sem --force", () => {
  const ENV = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_WORKERS_TOKEN", "KIT_API_KEY"] as const;

  async function openWith(kvStatus: number): Promise<{ error: Error; methods: string[] }> {
    const dataDir = tmp();
    const dir = join(dataDir, "artigo-especial", "votacao", "2610");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ballot.json"), JSON.stringify({
      titulo: "Tema", prazo: "2030-01-01T23:59:00-03:00",
      opcoes: [{ n: 1, titulo: "A", descricao: "a" }, { n: 2, titulo: "B", descricao: "b" }],
    }));
    const saved = ENV.map((k) => process.env[k]);
    const realFetch = globalThis.fetch;
    const methods: string[] = [];
    process.env.CLOUDFLARE_ACCOUNT_ID = "acc";
    process.env.CLOUDFLARE_WORKERS_TOKEN = "fake";
    delete process.env.KIT_API_KEY;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      return new Response("x", { status: kvStatus });
    }) as typeof fetch;
    try {
      await openVote({ ciclo: "2610", dataDir, dryRun: false, force: false, log: () => {} });
      throw new Error("deveria ter recusado");
    } catch (e) {
      return { error: e as Error, methods };
    } finally {
      globalThis.fetch = realFetch;
      ENV.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
    }
  }

  it("erro ao ler a cédula recusa, sem nenhuma escrita", async () => {
    const { error, methods } = await openWith(500);
    assert.match(error.message, /não consegui ler a cédula/);
    assert.deepEqual(methods, ["GET"]);
  });
  it("cédula ausente (404) passa do guard (para só na config do Kit)", async () => {
    const { error } = await openWith(404);
    assert.doesNotMatch(error.message, /cédula/);
  });
});

describe("#16428 preferências do apoio", () => {
  const h = (c: string) => c.repeat(64);
  const values: Record<string, string | null> = {
    [`${APOIO_PREF_RECORD_PREFIX}${h("a")}`]: "{quebrado",
    [`${APOIO_PREF_RECORD_PREFIX}${h("b")}`]: null,
    [`${APOIO_PREF_RECORD_PREFIX}${h("c")}`]: JSON.stringify({ optouts: [], updated_at: "2026-01-01" }),
  };
  const deps: PrefStoreDeps = { listKeys: async () => Object.keys(values), getText: async (k) => values[k] };

  it("registro ilegível conta como opt-out; chave apagada e escolha vazia não; o sync segue", async () => {
    const root = tmp();
    const config = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
    config.apoio_preferencias.enabled = true;
    writeFileSync(join(root, "platform.config.json"), JSON.stringify(config));
    const out = await loadSyncOptOut(root, "stack", () => {}, deps);
    assert.deepEqual([...out!.hashes], [h("a")]);
  });
});

describe("#16428 clarice-unblock: arquivo ilegível não libera nada", () => {
  it("CSV ilegível aborta antes de escrever; ausente segue como []", async () => {
    const base = tmp();
    const { clariceSegmentsDir } = await import("../scripts/lib/clarice-paths.ts");
    const segDir = clariceSegmentsDir("2609-10", base);
    mkdirSync(segDir, { recursive: true });
    const state = join(segDir, "sent-or-queued.json");
    const before = JSON.stringify({ cycle: "2609-10", emails: ["fila@example.com"] });
    writeFileSync(state, before);
    mkdirSync(join(segDir, "d1-seg05-A.csv")); // diretório: a leitura falha (EISDIR)

    await assert.rejects(
      () => unblock(["--cycle", "2609-10", "--base-dir", base, "--lock-root-dir", base, "--apply"]),
      /não consegui ler/,
    );
    assert.equal(readFileSync(state, "utf8"), before);
    assert.throws(() => readGroupCsvEmails(segDir, "d1-seg05-A"), /não consegui ler/);
    assert.deepEqual(readGroupCsvEmails(segDir, "nao-existe"), []);
  });

  it("-lists.json ilegível não marca a onda como liberada", async () => {
    const base = tmp();
    const { clariceSegmentsDir } = await import("../scripts/lib/clarice-paths.ts");
    const segDir = clariceSegmentsDir("2609-10", base);
    mkdirSync(segDir, { recursive: true });
    const old = new Date(Date.now() - 30 * 24 * 3600_000);
    const file = (name: string, content: string) => {
      writeFileSync(join(segDir, name), content);
      utimesSync(join(segDir, name), old, old);
    };
    file("sent-or-queued.json", JSON.stringify({ cycle: "2609-10", emails: ["presa@example.com", "solta@example.com"] }));
    file("d1-seg05-manifest.json", '[{"file":"d1-seg05-A.csv"}]');
    file("d1-seg05-A.csv", "email\npresa@example.com\n");
    file("d2-ter06-manifest.json", "[]");
    file("d2-ter06-lists.json", "{corrompido");

    await unblock(["--cycle", "2609-10", "--base-dir", base, "--lock-root-dir", base, "--apply"]);
    assert.equal(existsSync(join(segDir, "d1-seg05-released.json")), false);
  });

  it("manifest corrompido de onda importada não libera os contatos dela", () => {
    const dir = tmp();
    writeFileSync(join(dir, "d1-seg05-manifest.json"), "[]");
    writeFileSync(join(dir, "d2-ter06-manifest.json"), "{corrompido");
    writeFileSync(join(dir, "d2-ter06-lists.json"), '{"lists":[]}');
    assert.throws(
      () => findNeverImportedWaveEmails(dir, new Set(["x@example.com"]), 0, Date.now() + 1000),
      /não consegui ler/,
    );
  });
});

describe("#16428 fact-check sem claims não passa como aprovado", () => {
  it("sem `claims` lança; lista vazia segue válida", () => {
    assert.throws(() => normalizeFactCheckResult({ summary: {} }, "260101"), /claims/);
    assert.equal(normalizeFactCheckResult({ claims: [] }, "260101").summary.total, 0);
  });

  for (const [name, payload] of [["sem `claims`", '{"ok":true}'], ["só claims inválidos", '{"claims":[{"text":"x"}]}']]) {
  it(`CLI ${name}: aviso visível no stdout, exit 1 (não bloqueante) e nada gravado`, () => {
    const edition = join(tmp(), "260101");
    mkdirSync(join(edition, "_internal"), { recursive: true });
    for (const f of ["02-reviewed.md", "03-social.md"]) writeFileSync(join(edition, f), "texto\n");
    writeFileSync(join(edition, "_internal", "01-approved.json"), "{}");
    const input = join(edition, "_internal", "saida.json");
    writeFileSync(input, payload);
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", join(ROOT, "scripts/run-fact-checker.ts"), "--edition-dir", edition, "--input-json", input, "--check-blocking"],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /Fact-check indisponível/);
    assert.equal(existsSync(join(edition, "_internal", "fact-check.json")), false);
  });
  }

  it("hub (bloqueante): relatório sem `claims` sai 2", () => {
    const dir = tmp();
    const hub = readFileSync(join(ROOT, "test/build-hub-page-fact-check-5102.test.ts"), "utf8").match(/TEST_HUB = "([^"]+)"/)![1];
    const args = ["--import", "tsx", join(ROOT, "scripts/build-hub-page.ts"), "--hub", hub, "--check", "--check-facts", "--fact-check-dir", dir];
    writeFileSync(join(dir, `${hub}-report.json`), '{"contradictions":[]}');
    const future = new Date(Date.now() + 600_000);
    utimesSync(join(dir, `${hub}-report.json`), future, future);
    const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8" });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /sem a lista `claims`/);
  });
});

describe("#16428 guard de promoção do modelo local", () => {
  const from = "model:\n  default: gpt-5.6-luna\n";
  const to = "model:\n  default: qwen-64k:latest\n";
  /** execSync lança em exit ≠ 0 e põe o stdout no erro. */
  const exitWith = (stdout: string) => Object.assign(new Error("Command failed"), { stdout });

  it("erro persistente recusa depois das tentativas", () => {
    let calls = 0;
    const r = evaluateModelPromotionGuard(from, to, "cmd", () => {
      calls++;
      throw new Error("ETIMEDOUT");
    }, () => {});
    assert.equal(r.allowed, false);
    assert.equal(calls, FABRICATION_CHECK_ATTEMPTS);
  });
  it("erro transitório: repete e usa o veredito", () => {
    let calls = 0;
    const r = evaluateModelPromotionGuard(from, to, "cmd", () => {
      if (++calls === 1) throw new Error("ETIMEDOUT");
      return '{"status":"ok"}';
    }, () => {});
    assert.equal(r.allowed, true);
  });
  it("veredito em comando com exit ≠ 0 é lido (o detector sai 2/3/4)", () => {
    const run = (status: string) =>
      evaluateModelPromotionGuard(from, to, "cmd", () => {
        throw exitWith(JSON.stringify({ status }));
      }, () => {});
    assert.equal(run("fabrication_suspected").allowed, false);
    assert.equal(run("indeterminate").allowed, true);
    assert.equal(run("tick_failed_provider").allowed, true);
  });
});

describe("#16428 worktree: pasta ilegível ou funda demais fica", () => {
  it("funda demais: não é casca, é relatada e não vira sobra removível", () => {
    const base = tmp();
    const deep = join(base, "agent-fundo");
    mkdirSync(join(deep, ..."abcdefghij".split("")), { recursive: true });
    const empty = join(base, "agent-vazio");
    mkdirSync(join(empty, "a"), { recursive: true });
    const reports: string[] = [];
    assert.equal(isHuskDirectory(deep), false);
    assert.deepEqual(findWorktreeHusks(base, new Set(), (m) => reports.push(m)), [empty]);
    assert.equal(reports.length, 1);
    assert.match(reports[0], /agent-fundo/);
    assert.deepEqual(findPartialRemovalOrphans(base, new Set(), { minIdleMs: 0 }), []);
  });
  it("ilegível: unverifiable; arquivo real visto em outro ramo prevalece", () => {
    const base = tmp();
    mkdirSync(join(base, "fechada"), { recursive: true });
    const readDir = (dir: string): Dirent[] => {
      if (dir.endsWith("fechada")) throw new Error("EACCES");
      return readdirSync(dir, { withFileTypes: true });
    };
    assert.equal(classifyHuskDirectory(base, readDir).kind, "unverifiable");
    writeFileSync(join(base, "z.txt"), "x");
    assert.equal(classifyHuskDirectory(base, readDir).kind, "not-husk");
  });
});

describe("#16428 inbox arquivado em partes", () => {
  it("a contagem soma o 2º arquivamento do dia", () => {
    const root = tmp();
    const archive = join(root, "inbox-archive");
    const edition = join(root, "260424");
    mkdirSync(join(edition, "_internal"), { recursive: true });
    mkdirSync(archive);
    const block = (subject: string, sender: string) =>
      `## 2026-04-23T10:00:00Z\n- **from:** ${sender}\n- **subject:** ${subject}\n\n`;
    writeFileSync(join(archive, "2026-04-23.md"), block("um", "a@example.com"));
    const before = countSubmissionsFromArchive(edition, archive)!;
    writeFileSync(join(archive, "2026-04-23-2.md"), block("dois", "b@example.com"));
    assert.equal(countSubmissionsFromArchive(edition, archive), before + 1);
  });
});

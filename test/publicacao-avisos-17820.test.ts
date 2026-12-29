/**
 * #17820: envio incompleto nunca passa como sucesso. Publicador que sai 0 sem
 * `summary` e `send_unknown` do `publish-shorts.ts` aparecem para o editor.
 * Nada publica: filhos falsos e registro em pasta temporária.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { concurrentExitCode, planChannels, runConcurrent } from "../scripts/publish-social-concurrent.ts";
import { main as phaseMain, type PhaseCliDeps } from "../scripts/publica-phase.ts";
import { SHORTS_PUBLISHED_FILE } from "../scripts/lib/diaria/short-video.ts";
import { unconfirmedShortDestinations } from "../scripts/lib/diaria/shorts-published-store.ts";

const ED = "261229";
const entry = (destination: string, status: "published" | "send_unknown", extra: object = {}) => ({ destination, status, id: `${destination}-1`, scheduled_at: null, at: "2026-12-29T12:00:00Z", ...extra });

describe("#17820 publish-social-concurrent: saída sem summary", () => {
  const run = (stdout: string) =>
    runConcurrent(planChannels({ facebook: "auto" }, ["facebook"]), "ed/", async () => ({ code: 0, stdout }));

  it("exit 0 com JSON sem summary é resultado desconhecido (falha, exit 1)", async () => {
    for (const out of [{ posts: [] }, { summary: null }]) {
      const r = await run(JSON.stringify(out, null, 2));
      assert.deepEqual(r.failed_channels, ["facebook"]);
      assert.equal(concurrentExitCode(r), 1);
      const first = r.results[0];
      assert.ok(first.dispatched);
      assert.match(first.output_error ?? "", /resultado desconhecido/);
    }
  });

  it("com summary segue sucesso", async () => {
    const r = await run(JSON.stringify({ summary: { scheduled: 1 } }, null, 2));
    assert.deepEqual(r.failed_channels, []);
    assert.equal(concurrentExitCode(r), 0);
  });
});

describe("#17820 send_unknown do vertical", () => {
  it("lista só os send_unknown não cancelados", () => {
    assert.deepEqual(
      unconfirmedShortDestinations({
        aammdd: ED,
        entries: [entry("instagram", "send_unknown"), entry("linkedin_profile", "published"), entry("x", "send_unknown", { cancelled_at: "2026-12-29T13:00:00Z" })],
      }),
      ["instagram"],
    );
  });

  const join_ = async (registry: string | null) => {
    const dir = mkdtempSync(join(tmpdir(), "diaria-join-17820-"));
    try {
      if (registry !== null) {
        const path = join(dir, SHORTS_PUBLISHED_FILE);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, registry);
      }
      let out = "";
      const deps: PhaseCliDeps = {
        log: (l) => void (out += l),
        err: () => {},
        now: () => new Date("2026-12-29T14:00:00Z"),
        env: {},
        host: "h",
        pid: 1,
        isPidAlive: () => false,
        runLog: () => {},
        videoGate: () => ({ status: "link-ready" }) as never,
        spawnCommand: async () => ({ code: 0, signal: null }),
      };
      const code = await phaseMain(["join", ED, "--edition-dir", dir], deps);
      return { code, json: JSON.parse(out) as { ok: boolean; problems: string[]; send_unknown: string[] } };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("o join lê o registro e não fecha com send_unknown", async () => {
    const r = await join_(JSON.stringify({ aammdd: ED, entries: [entry("threads_profile", "send_unknown")] }));
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.send_unknown, ["threads_profile"]);
    assert.ok(r.json.problems.some((p) => /threads_profile.*send_unknown.*NÃO reenviar/.test(p)), r.json.problems.join("\n"));
  });

  it("sem registro ou com tudo publicado não há aviso; registro ilegível é problema", async () => {
    for (const reg of [null, JSON.stringify({ aammdd: ED, entries: [entry("instagram", "published")] })]) {
      const r = await join_(reg);
      assert.deepEqual(r.json.send_unknown, []);
      assert.ok(!r.json.problems.some((p) => /send_unknown|registro do vertical/.test(p)));
    }
    const broken = await join_("{nao json");
    assert.ok(broken.json.problems.some((p) => /registro do vertical ilegível/.test(p)));
  });
});

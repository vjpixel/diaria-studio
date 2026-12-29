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
import { persistShortEntry, readShortsRegistry, unconfirmedShortDestinations } from "../scripts/lib/diaria/shorts-published-store.ts";
import { CORTE_SPEC_FILE } from "../scripts/lib/diaria/short-corte.ts";
import { runMark } from "../scripts/publish-shorts/mark.ts";
import { planCorteLifecycle } from "../scripts/lib/diaria/short-corte-lifecycle.ts";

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

  it("#17863: a mensagem do vertical traz o comando --mark do destino", async () => {
    const r = await join_(JSON.stringify({ aammdd: ED, entries: [entry("facebook:diaria", "send_unknown")] }));
    const cmd = `npx tsx scripts/publish-shorts.ts ${ED} --mark facebook:diaria='URL do post'`;
    assert.ok(r.json.problems.some((p) => p.includes(cmd)), r.json.problems.join("\n"));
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

describe("#17820 send_unknown dos cortes e --mark do Facebook", () => {
  const spec = (slug: string, date: string) => ({ slug, date, hhmm: "12:00", title: "t", hook: "h", video: "v.mp4" });
  const registry = (date: string, destination: string) => JSON.stringify({ aammdd: date, entries: [entry(destination, "send_unknown")] });
  const put = (dir: string, file: string, content: string) => {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };

  it("o join mostra os cortes da edição (inclusive vertical extra de outro dia) e só eles", async () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-join-cortes-"));
    try {
      const cortes = join(root, "cortes");
      for (const [slug, date] of [["aula", ED], [`extra-${ED}`, "261231"], ["antigo", "261201"]]) {
        put(join(cortes, slug), CORTE_SPEC_FILE, JSON.stringify(spec(slug, date)));
        put(join(cortes, slug), SHORTS_PUBLISHED_FILE, registry(date, "facebook:diaria"));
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
        cortesDir: cortes,
      };
      mkdirSync(join(root, "ed"));
      assert.equal(await phaseMain(["join", ED, "--edition-dir", join(root, "ed")], deps), 1);
      assert.deepEqual((JSON.parse(out) as { send_unknown: string[] }).send_unknown, ["aula facebook:diaria", `extra-${ED} facebook:diaria`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("corte.json inválido da edição vira problema no join", async () => {
    const root = mkdtempSync(join(tmpdir(), "diaria-join-ilegivel-"));
    try {
      put(join(root, "cortes", "quebrado"), CORTE_SPEC_FILE, JSON.stringify({ slug: "quebrado", date: ED }));
      put(join(root, "cortes", "velho"), CORTE_SPEC_FILE, JSON.stringify({ slug: "velho", date: "261201" }));
      mkdirSync(join(root, "ed"));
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
        cortesDir: join(root, "cortes"),
      };
      assert.equal(await phaseMain(["join", ED, "--edition-dir", join(root, "ed")], deps), 1);
      const problems = (JSON.parse(out) as { problems: string[] }).problems;
      assert.ok(problems.some((p) => /corte quebrado: envio não verificável/.test(p)), problems.join("\n"));
      assert.ok(!problems.some((p) => /corte velho/.test(p)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--mark de Reel com horário futuro fica `scheduled`, com o video_id, e o --cancel o alcança", () => {
    const dir = mkdtempSync(join(tmpdir(), "diaria-mark-fb-futuro-"));
    try {
      const at = new Date(Date.now() + 86_400_000).toISOString();
      put(dir, SHORTS_PUBLISHED_FILE, JSON.stringify({ aammdd: ED, entries: [entry("facebook:diaria", "send_unknown", { id: "999", scheduled_at: at })] }));
      const { log, error } = console;
      console.log = console.error = () => {};
      try {
        const code = runMark({
          dir,
          aammdd: ED,
          markArg: "facebook:diaria=https://www.facebook.com/reel/999",
          values: {},
          corte: null,
          linkedinTimer: false,
          instagramTimer: false,
          threadsTimer: false,
          published: readShortsRegistry(dir, ED),
          persist: (e) => persistShortEntry(dir, ED, "main", e),
          cleanup: () => {},
        });
        assert.equal(code, 0);
      } finally {
        console.log = log;
        console.error = error;
      }
      const entries = readShortsRegistry(dir, ED).entries;
      assert.deepEqual([entries[0].status, entries[0].id, entries[0].scheduled_at], ["scheduled", "999", at]);
      const plan = planCorteLifecycle({ op: { kind: "cancel" }, spec: spec("aula", "991231"), entries, openMarks: [], now: new Date() });
      assert.deepEqual(plan.items.find((i) => i.destination === "facebook:diaria"), { destination: "facebook:diaria", action: "facebook", slug: "diaria", videoId: "999", currentAt: at });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--mark facebook:{página} resolve o send_unknown, e só ele", () => {
    const dir = mkdtempSync(join(tmpdir(), "diaria-mark-fb-"));
    try {
      put(dir, SHORTS_PUBLISHED_FILE, registry(ED, "facebook:diaria"));
      const mark = (markArg: string) =>
        runMark({
          dir,
          aammdd: ED,
          markArg,
          values: {},
          corte: null,
          linkedinTimer: false,
          instagramTimer: false,
          threadsTimer: false,
          published: readShortsRegistry(dir, ED),
          persist: (e) => persistShortEntry(dir, ED, "main", e),
          cleanup: () => {},
        });
      const { log, error } = console;
      console.log = console.error = () => {};
      try {
        assert.equal(mark("facebook:outra=https://www.facebook.com/reel/1"), 2);
        assert.equal(mark("facebook:diaria=https://www.facebook.com/reel/1"), 0);
      } finally {
        console.log = log;
        console.error = error;
      }
      assert.deepEqual(unconfirmedShortDestinations(readShortsRegistry(dir, ED)), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

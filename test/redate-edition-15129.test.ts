/**
 * #15129 — redatar edição já produzida (scripts/redate-edition.ts +
 * scripts/lib/redate-edition.ts). Disco em diretório temporário, KV mockado:
 * nenhum teste fala com a Cloudflare nem com data/ real.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyRedatePlan,
  countIsoDate,
  planJsonl,
  planKvCleanup,
  planRedate,
  PUBLISH_STATE_FILES,
  RedateApplyError,
  recoverySteps,
  replaceEditionToken,
  rewriteJsonl,
  runKvCleanup,
} from "../scripts/lib/redate-edition.ts";
import { main } from "../scripts/redate-edition.ts";

function fixture(): { root: string; editions: string; jsonl: string; src: string } {
  const root = mkdtempSync(join(tmpdir(), "redate-15129-"));
  const editions = join(root, "editions");
  const src = join(editions, "2612", "261210");
  mkdirSync(join(src, "_internal", "_forensic"), { recursive: true });
  mkdirSync(join(src, "_internal", "02-writer-inputs"), { recursive: true });
  writeFileSync(
    join(src, "_internal", "01-eia-meta.json"),
    JSON.stringify({ edition: "261210", ai_side: "B", wikimedia: { image_date_used: "2026-12-10" } }, null, 2),
  );
  writeFileSync(
    join(src, "_internal", "02-stage2-run-state.json"),
    JSON.stringify({ approved_json_path: "data/editions/2612/261210/_internal/01-approved.json", n: 2612101 }),
  );
  writeFileSync(join(src, "_internal", "02-writer-inputs", "d1.md"), "edição 261210, id 1261210\n");
  writeFileSync(join(src, "02-reviewed.md"), "Texto sem data.\n");
  writeFileSync(join(src, "01-eia-A.jpg"), Buffer.from([0xff, 0xd8, 0x32, 0x36, 0x31, 0x32, 0x31, 0x30]));
  writeFileSync(
    join(src, "06-public-images.json"),
    JSON.stringify({ images: { cover: { url: "https://eia.diar.ia.br/img/img-261210-04-d1-2x1-1c01033e.jpg" } } }),
  );
  writeFileSync(join(src, "_internal", ".close-poll-done.json"), JSON.stringify({ edition: "261210", answer: "B" }));
  writeFileSync(join(src, "_internal", "_forensic", "old.json"), JSON.stringify({ edition: "261210" }));
  const jsonl = join(root, "intentional-errors.jsonl");
  writeFileSync(
    jsonl,
    [
      JSON.stringify({ edition: "261208", error_type: "ortografico" }),
      JSON.stringify({ edition: "261210", error_type: "ortografico", detail: "x" }),
      "",
    ].join("\n"),
  );
  return { root, editions, jsonl, src };
}

test("replaceEditionToken troca só o token isolado", () => {
  const r = replaceEditionToken("a 261210 b 2612101 c 1261210 d/261210/e", "261210", "261209");
  assert.equal(r.text, "a 261209 b 2612101 c 1261210 d/261209/e");
  assert.equal(r.count, 2);
});

test("#15210 replaceEditionToken troca o diretório de mês junto quando o mês vira", () => {
  const r = replaceEditionToken(
    'a data/editions/2612/261201/_internal/x.json b "C:\\\\d\\\\editions\\\\2612\\\\261201\\\\y" c edição 261201 d 2612 e 2612/2612010',
    "261201",
    "261130",
  );
  assert.equal(
    r.text,
    'a data/editions/2611/261130/_internal/x.json b "C:\\\\d\\\\editions\\\\2611\\\\261130\\\\y" c edição 261130 d 2612 e 2612/2612010',
  );
  // contagem segue sendo de tokens AAMMDD (o mês vai junto, não soma)
  assert.equal(r.count, 3);
});

test("#15210 apply na virada de mês deixa os caminhos gravados apontando para a pasta nova", () => {
  const root = mkdtempSync(join(tmpdir(), "redate-15210-"));
  try {
    const editions = join(root, "editions");
    const src = join(editions, "2612", "261201");
    mkdirSync(join(src, "_internal"), { recursive: true });
    writeFileSync(
      join(src, "_internal", "05-social-concurrent.json"),
      JSON.stringify({ edition: "261201", out: "data/editions/2612/261201/_internal/05-social.md" }),
    );
    const plan = planRedate({ from: "261201", to: "261130", editionsRoot: editions, intentionalErrorsPath: join(root, "nope.jsonl") });
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.dstDir, join(editions, "2611", "261130"));
    applyRedatePlan(plan);
    const written = JSON.parse(readFileSync(join(plan.dstDir, "_internal", "05-social-concurrent.json"), "utf8"));
    assert.equal(written.edition, "261130");
    assert.equal(written.out, "data/editions/2611/261130/_internal/05-social.md");
    // o caminho gravado resolve para a pasta que de fato existe
    assert.ok(existsSync(join(root, written.out.replace(/^data\//, ""), "..")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("countIsoDate conta a data ISO sem dígito colado", () => {
  assert.equal(countIsoDate("2026-12-10 e 2026-12-101 e x2026-12-10", "2026-12-10"), 2);
});

test("planJsonl/rewriteJsonl mudam só a linha da data antiga e preservam CRLF", () => {
  const content = '{"edition":"261208"}\r\n{"edition":"261210","k":1}\r\nlixo\r\n';
  const p = planJsonl(content, "261210", "261209");
  assert.deepEqual(p, { lines: [2], toAlreadyPresent: false });
  assert.equal(rewriteJsonl(content, p.lines, "261209"), '{"edition":"261208"}\r\n{"edition":"261209","k":1}\r\nlixo\r\n');
});

test("planRedate (dry-run) não altera nada e descreve o plano completo", () => {
  const f = fixture();
  try {
    const plan = planRedate({ from: "261210", to: "261209", editionsRoot: f.editions, intentionalErrorsPath: f.jsonl });
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.dstDir, join(f.editions, "2612", "261209"));
    const edited = plan.textEdits.map((e) => e.relPath).sort();
    assert.deepEqual(edited, [
      join("_internal", "01-eia-meta.json"),
      join("_internal", "02-stage2-run-state.json"),
      join("_internal", "02-writer-inputs", "d1.md"),
    ]);
    // _forensic e o binário ficam de fora; 06-public-images vai pra quarentena.
    assert.ok(!edited.some((r) => r.includes("_forensic")));
    assert.deepEqual(
      plan.quarantine.map((q) => q.toRel),
      [join("_internal", "_forensic", "06-public-images.261210.json"), join("_internal", "_forensic", "close-poll-done.261210.json")],
    );
    assert.equal(plan.hadClosePoll, true);
    assert.deepEqual(plan.jsonl?.lines, [2]);
    assert.deepEqual(plan.isoMentions.map((e) => e.relPath), [join("_internal", "01-eia-meta.json")]);
    assert.ok(plan.nextSteps.some((s) => s.includes("close-poll.ts --edition 261209")));
    assert.ok(plan.nextSteps.some((s) => s.includes("upload-images-public.ts")));
    // nada mudou no disco
    assert.ok(existsSync(f.src));
    assert.ok(existsSync(join(f.src, "06-public-images.json")));
    assert.match(readFileSync(f.jsonl, "utf8"), /"edition":"261210"/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("applyRedatePlan renomeia a pasta, troca a data, põe em quarentena e corrige o JSONL", () => {
  const f = fixture();
  try {
    const plan = planRedate({ from: "261210", to: "261209", editionsRoot: f.editions, intentionalErrorsPath: f.jsonl });
    const r = applyRedatePlan(plan);
    const dst = join(f.editions, "2612", "261209");
    assert.ok(!existsSync(f.src));
    assert.ok(existsSync(dst));
    const meta = JSON.parse(readFileSync(join(dst, "_internal", "01-eia-meta.json"), "utf8"));
    assert.equal(meta.edition, "261209");
    // ISO não é trocada
    assert.equal(meta.wikimedia.image_date_used, "2026-12-10");
    const state = readFileSync(join(dst, "_internal", "02-stage2-run-state.json"), "utf8");
    assert.match(state, /data\/editions\/2612\/261209\/_internal/);
    assert.match(state, /2612101/);
    assert.equal(readFileSync(join(dst, "_internal", "02-writer-inputs", "d1.md"), "utf8"), "edição 261209, id 1261210\n");
    // quarentena
    assert.ok(!existsSync(join(dst, "06-public-images.json")));
    assert.ok(!existsSync(join(dst, "_internal", ".close-poll-done.json")));
    assert.match(readFileSync(join(dst, "_internal", "_forensic", "06-public-images.261210.json"), "utf8"), /img-261210-/);
    assert.ok(existsSync(join(dst, "_internal", "_forensic", "close-poll-done.261210.json")));
    // _forensic intocado
    assert.match(readFileSync(join(dst, "_internal", "_forensic", "old.json"), "utf8"), /261210/);
    // binário intocado
    assert.deepEqual([...readFileSync(join(dst, "01-eia-A.jpg"))], [0xff, 0xd8, 0x32, 0x36, 0x31, 0x32, 0x31, 0x30]);
    // JSONL
    const lines = readFileSync(f.jsonl, "utf8").split("\n");
    assert.equal(JSON.parse(lines[0]).edition, "261208");
    assert.equal(JSON.parse(lines[1]).edition, "261209");
    assert.equal(r.jsonlLines, 1);
    assert.equal(r.quarantined, 2);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("planRedate bloqueia destino existente, edição publicada e conflito no JSONL", () => {
  const f = fixture();
  try {
    mkdirSync(join(f.editions, "2612", "261209"), { recursive: true });
    writeFileSync(join(f.src, "_internal", ".step-5-done.json"), "{}");
    writeFileSync(f.jsonl, readFileSync(f.jsonl, "utf8") + JSON.stringify({ edition: "261209" }) + "\n");
    const plan = planRedate({ from: "261210", to: "261209", editionsRoot: f.editions, intentionalErrorsPath: f.jsonl });
    assert.equal(plan.blockers.length, 3, plan.blockers.join("\n"));
    assert.throws(() => applyRedatePlan(plan), /bloqueios/);
    assert.ok(existsSync(f.src));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("planRedate recusa data inválida, igual ou pasta ausente", () => {
  const base = { editionsRoot: "/nao/existe", intentionalErrorsPath: "/nao/existe.jsonl" };
  assert.ok(planRedate({ ...base, from: "261232", to: "261209" }).blockers.length > 0);
  assert.ok(planRedate({ ...base, from: "261209", to: "261209" }).blockers.length > 0);
  assert.match(planRedate({ ...base, from: "261210", to: "261209" }).blockers[0], /não existe/);
});

function mockKv(store: Record<string, string>) {
  const deleted: string[] = [];
  return {
    deleted,
    kv: {
      async list(prefix: string) {
        return Object.keys(store).filter((k) => k.startsWith(prefix));
      },
      async get(key: string) {
        return key in store ? store[key] : null;
      },
      async delete(key: string) {
        deleted.push(key);
        delete store[key];
      },
    },
  };
}

test("runKvCleanup: dry-run só lê; apply apaga o gabarito e os agregados da data antiga", async () => {
  const store = { "correct:261210": "B", "eiameta:261210": "{}", "stats:261210": "{}", "correct:261209": "A" };
  const m = mockKv(store);
  const dry = await runKvCleanup(m.kv, "261210", false);
  assert.deepEqual(dry.present, ["correct:261210", "eiameta:261210", "stats:261210"]);
  assert.deepEqual(m.deleted, []);
  const real = await runKvCleanup(m.kv, "261210", true);
  assert.deepEqual(real.deleted, ["correct:261210", "eiameta:261210", "stats:261210"]);
  assert.deepEqual(Object.keys(store), ["correct:261209"]);
});

test("runKvCleanup não apaga nada quando há voto na data antiga", async () => {
  const m = mockKv({ "correct:261210": "B", "web:vote:261210:a@b.c": "{}" });
  const r = await runKvCleanup(m.kv, "261210", true);
  assert.equal(r.skipped, "votes_present");
  assert.deepEqual(r.votes, ["web:vote:261210:a@b.c"]);
  assert.deepEqual(m.deleted, []);
});

test("planKvCleanup cobre gabarito, eiameta e agregados das duas marcas", () => {
  assert.deepEqual(planKvCleanup("261210"), [
    "correct:261210",
    "eiameta:261210",
    "stats:261210",
    "web:stats:261210",
    "stats-do-stale:261210",
    "web:stats-do-stale:261210",
    "stats-do-pending:261210",
    "web:stats-do-pending:261210",
  ]);
});

function captureMain() {
  const out: string[] = [];
  return { out, log: (s: string) => out.push(s), err: (s: string) => out.push(s) };
}

test("CLI: sem --apply é dry-run e não toca disco nem KV", async () => {
  const f = fixture();
  try {
    const m = mockKv({ "correct:261210": "B" });
    const c = captureMain();
    const code = await main(
      ["--from", "261210", "--to", "261209", "--editions-dir", f.editions, "--intentional-errors-jsonl", f.jsonl],
      { kvFactory: () => m.kv, log: c.log, err: c.err },
    );
    assert.equal(code, 0, c.out.join("\n"));
    assert.ok(existsSync(f.src));
    assert.deepEqual(m.deleted, []);
    assert.match(c.out.join("\n"), /DRY-RUN/);
    assert.match(c.out.join("\n"), /apagaria correct:261210/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("CLI --apply: limpa o KV e aplica no disco", async () => {
  const f = fixture();
  try {
    const store: Record<string, string> = { "correct:261210": "B" };
    const m = mockKv(store);
    const c = captureMain();
    const code = await main(
      ["--from", "261210", "--to", "261209", "--apply", "--editions-dir", f.editions, "--intentional-errors-jsonl", f.jsonl],
      { kvFactory: () => m.kv, log: c.log, err: c.err },
    );
    assert.equal(code, 0, c.out.join("\n"));
    assert.deepEqual(m.deleted, ["correct:261210"]);
    assert.ok(existsSync(join(f.editions, "2612", "261209")));
    assert.ok(!existsSync(f.src));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("CLI --apply com voto na data antiga sai 3 sem tocar o disco", async () => {
  const f = fixture();
  try {
    const m = mockKv({ "correct:261210": "B", "vote:261210:x@y.z": "{}" });
    const c = captureMain();
    const code = await main(
      ["--from", "261210", "--to", "261209", "--apply", "--editions-dir", f.editions, "--intentional-errors-jsonl", f.jsonl],
      { kvFactory: () => m.kv, log: c.log, err: c.err },
    );
    assert.equal(code, 3);
    assert.ok(existsSync(f.src));
    assert.deepEqual(m.deleted, []);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("CLI --apply sem credencial de KV sai 1 sem tocar o disco; --skip-kv aplica", async () => {
  const f = fixture();
  try {
    const c = captureMain();
    const args = ["--from", "261210", "--to", "261209", "--apply", "--editions-dir", f.editions, "--intentional-errors-jsonl", f.jsonl];
    assert.equal(await main(args, { kvFactory: () => null, log: c.log, err: c.err }), 1);
    assert.ok(existsSync(f.src));
    assert.equal(await main([...args, "--skip-kv"], { kvFactory: () => null, log: c.log, err: c.err }), 0);
    assert.ok(!existsSync(f.src));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("CLI: flag desconhecida e falta de --to são erro de uso (2)", async () => {
  const c = captureMain();
  assert.equal(await main(["--from", "261210", "--bogus"], { log: c.log, err: c.err }), 2);
  assert.equal(await main(["--from", "261210"], { log: c.log, err: c.err }), 2);
});

// ── #15157 ───────────────────────────────────────────────────────────────────

test("#15157: planRedate bloqueia Etapa 5 interrompida (state de publicação sem .step-5-done.json)", () => {
  for (const rel of PUBLISH_STATE_FILES) {
    const f = fixture();
    try {
      writeFileSync(join(f.src, rel), JSON.stringify({ posts: [] }));
      const plan = planRedate({ from: "261210", to: "261209", editionsRoot: f.editions, intentionalErrorsPath: f.jsonl });
      assert.equal(plan.blockers.length, 1, `${rel}: ${plan.blockers.join("\n")}`);
      assert.ok(plan.blockers[0].includes(rel), plan.blockers[0]);
      assert.throws(() => applyRedatePlan(plan), /bloqueios/);
      assert.ok(existsSync(f.src));
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("#15157: os 4 caminhos de state cobrem 05-published e 06-social-published, em _internal/ e na raiz", () => {
  assert.deepEqual(
    [...PUBLISH_STATE_FILES].sort(),
    ["05-published.json", "06-social-published.json", "_internal/05-published.json", "_internal/06-social-published.json"],
  );
});

test("#15157: CLI --apply com state de publicação sai 1 sem tocar KV nem disco", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.src, "_internal", "06-social-published.json"), "{}");
    const m = mockKv({ "correct:261210": "B" });
    const c = captureMain();
    const code = await main(
      ["--from", "261210", "--to", "261209", "--apply", "--editions-dir", f.editions, "--intentional-errors-jsonl", f.jsonl],
      { kvFactory: () => m.kv, log: c.log, err: c.err },
    );
    assert.equal(code, 1);
    assert.deepEqual(m.deleted, []);
    assert.ok(existsSync(f.src));
    assert.match(c.out.join("\n"), /06-social-published\.json/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

/** fsOps que falha no rename da PASTA da edição (o caso Drive/OneDrive). */
function failingFolderRename(srcDir: string) {
  return {
    renameSync: (a: string, b: string) => {
      if (a === srcDir) throw new Error("EBUSY: resource busy or locked");
      renameSync(a, b);
    },
    writeFileSync: (p: string, d: string, e: "utf8") => writeFileSync(p, d, e),
  };
}

test("#15157: applyRedatePlan com rename falhando lança RedateApplyError com o progresso parcial", () => {
  const f = fixture();
  try {
    const plan = planRedate({ from: "261210", to: "261209", editionsRoot: f.editions, intentionalErrorsPath: f.jsonl });
    let caught: unknown;
    try {
      applyRedatePlan(plan, failingFolderRename(f.src));
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof RedateApplyError, String(caught));
    assert.equal(caught.step, "rename");
    assert.equal(caught.partial.renamed, false);
    assert.equal(caught.partial.quarantined, 2);
    assert.ok(caught.partial.filesRewritten > 0);
    assert.equal(caught.partial.jsonlLines, 0);
    assert.match(recoverySteps(plan, caught).join("\n"), /--apply --skip-kv/);

    // O plano refeito sobre o disco meio migrado conclui com --skip-kv.
    const again = planRedate({ from: "261210", to: "261209", editionsRoot: f.editions, intentionalErrorsPath: f.jsonl });
    assert.deepEqual(again.blockers, []);
    assert.deepEqual(again.quarantine, []);
    assert.deepEqual(again.textEdits, []);
    applyRedatePlan(again);
    assert.ok(existsSync(join(f.editions, "2612", "261209")));
    assert.ok(!existsSync(f.src));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("#15157: recoverySteps depois do rename aponta só o JSONL", () => {
  const f = fixture();
  try {
    const plan = planRedate({ from: "261210", to: "261209", editionsRoot: f.editions, intentionalErrorsPath: f.jsonl });
    const err = new RedateApplyError(
      "jsonl",
      { filesRewritten: 3, replacements: 3, quarantined: 2, jsonlLines: 0, renamed: true },
      new Error("EPERM"),
    );
    const steps = recoverySteps(plan, err).join("\n");
    assert.match(steps, /intentional-errors\.jsonl, linha\(s\) 2/);
    assert.doesNotMatch(steps, /--skip-kv/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("#15157: CLI --apply com rename falhando sai 1 e imprime o que foi feito (KV incluso) e os passos para concluir", async () => {
  const f = fixture();
  try {
    const m = mockKv({ "correct:261210": "B" });
    const c = captureMain();
    const code = await main(
      ["--from", "261210", "--to", "261209", "--apply", "--editions-dir", f.editions, "--intentional-errors-jsonl", f.jsonl],
      { kvFactory: () => m.kv, log: c.log, err: c.err, applyFs: failingFolderRename(f.src) },
    );
    const out = c.out.join("\n");
    assert.equal(code, 1, out);
    assert.deepEqual(m.deleted, ["correct:261210"]);
    assert.match(out, /falha no passo "rename"/);
    assert.match(out, /JÁ foi feito: KV apagado \(correct:261210\)/);
    assert.match(out, /pasta ainda em/);
    assert.match(out, /Para concluir:/);
    assert.match(out, /--apply --skip-kv/);
    // nextSteps do plano saem mesmo na falha (antes não eram impressos).
    assert.match(out, /close-poll\.ts --edition 261209/);
    assert.match(out, /upload-images-public\.ts/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

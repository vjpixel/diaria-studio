/**
 * #16431 parte 2 — um teste de regressão por item. Nada de rede, `data/` real
 * ou publicação: tudo em diretório temporário, com `fetch`/upload fingidos.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { applyReconciledPosts, type PostEntry } from "../scripts/lib/social-published-store.ts";
import { driveLocalPath, ensureCachedFile, type MontageDriveDeps } from "../scripts/lib/diaria/video-montage-drive.ts";
import { resolveOrGenerateNewsCardUrl } from "../scripts/lib/weekly-carousel-news-card.ts";
import { normalizeNumericArrows, stripCtaArrows } from "../scripts/lib/shared/arrow-glyph.ts";
import { cleanSummary, stripFeedBoilerplate, stripHtml } from "../scripts/lib/clean-summary.ts";
import { MAX_DESCRIPTION_INPUT, sanitizeDescriptionBoilerplate } from "../scripts/lib/sanitize-description-boilerplate.ts";
import { detectSponsoredMarkers } from "../scripts/lib/lint-checks/sponsored-source-markers.ts";
import { quoteUrlArg, domainDiversityStepsAfterDestaqueChange } from "../scripts/validate-domain-diversity.ts";
import { applySunsetOne } from "../scripts/sunset-dead-subscribers.ts";
import { ASK_BEFORE_RESTART } from "../scripts/lib/systemd-node-floor-guard.ts";
import { formatReport } from "../scripts/systemd-node-floor-guard.ts";
import { assertMatchesPreview, PREVIEW_HASHES, previewMismatches } from "../scripts/carrossel-rodizio.ts";

import { slideInputsHash, slideRecordPath } from "../scripts/carrossel-narrativo.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "diaria-16431-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("applyReconciledPosts (reconciliadores sob lock)", () => {
  const post = (destaque: string, status: PostEntry["status"]): PostEntry => ({ platform: "twitter", destaque, url: null, status, scheduled_at: null });
  const file = () => join(dir, "06-social-published.json");
  const write = (posts: PostEntry[]) => writeFileSync(file(), JSON.stringify({ posts }));
  const read = () => (JSON.parse(readFileSync(file(), "utf8")) as { posts: PostEntry[] }).posts;

  it("preserva o post gravado enquanto o reconciliador consultava a rede", () => {
    const before = [post("d1", "scheduled"), post("d2", "scheduled")];
    write([...before, post("d3", "scheduled")]); // d3 chegou no meio
    const after = [post("d1", "published"), before[1]];
    assert.deepEqual(applyReconciledPosts(file(), before, after), { applied: 1, skipped: [] });
    assert.deepEqual(read().map((p) => `${p.destaque}:${p.status}`), ["d1:published", "d2:scheduled", "d3:scheduled"]);
    assert.equal(existsSync(file() + ".lock"), false);
  });

  it("não sobrescreve entrada que mudou no arquivo no meio", () => {
    const before = [post("d1", "scheduled")];
    write([{ ...before[0], buffer_post_id: "novo" }]);
    const r = applyReconciledPosts(file(), before, [post("d1", "failed")]);
    assert.equal(r.applied, 0);
    assert.equal(r.skipped.length, 1);
    assert.equal(read()[0].status, "scheduled");
  });

  it("arquivo que sumiu no meio não é recriado vazio", (t) => {
    const warns: string[] = [];
    t.mock.method(console, "warn", (m: string) => void warns.push(m));
    const r = applyReconciledPosts(file(), [post("d1", "scheduled")], [post("d1", "published")]);
    assert.equal(r.applied, 0);
    assert.deepEqual(r.skipped, [post("d1", "published")]);
    assert.equal(existsSync(file()), false);
    assert.equal(existsSync(file() + ".lock"), false);
    assert.match(warns.join("\n"), /sumiu durante a reconciliação/);
  });

  it("os dois reconciliadores gravam por ele, nunca por writeFileSync", () => {
    for (const s of ["verify-social-worker-dispatch.ts", "verify-twitter-posts.ts"]) {
      const src = readFileSync(join(ROOT, "scripts", s), "utf8");
      assert.match(src, /applyReconciledPosts\(publishedPath/);
      assert.doesNotMatch(src, /writeFileSync/);
    }
  });
});

describe("driveLocalPath (nome vindo do Drive)", () => {
  it("aceita acento e espaço", () => {
    assert.equal(driveLocalPath("/c", "Gravação, parte 1 (é).mp4"), join("/c", "Gravação, parte 1 (é).mp4"));
  });

  it("recusa separador, `..` e nome vazio", () => {
    for (const bad of ["a/b.mp4", "../x.mp4", "a\\b.mp4", "..\\x", "..", ".", "", "   ", "x/"]) {
      assert.throws(() => driveLocalPath("/c", bad), /recusado/, JSON.stringify(bad));
    }
  });

  it("ensureCachedFile recusa antes de qualquer chamada ou escrita", async () => {
    let calls = 0;
    const deps = { driveFetch: async () => (calls++, new Response()) } as unknown as MontageDriveDeps;
    await assert.rejects(ensureCachedFile(deps, { id: "x", name: "../fora.mp4" }, join(dir, "cache"), () => {}), /recusado/);
    assert.equal(calls, 0);
    assert.equal(existsSync(join(dir, "cache")), false);
  });
});

describe("cache do card de notícia inclui o título", () => {
  it("título corrigido gera card novo; o mesmo título reaproveita", async () => {
    const titles: string[] = [];
    const gen = async (i: { title: string; kvKey: string }) => (titles.push(i.title), { url: `https://example.com/${i.kvKey}` });
    const base = { editionDate: "260810", editionDir: "/fake", destaque: "d1", category: "NOTÍCIAS", fontSize: 62 };
    const run = (title: string) => resolveOrGenerateNewsCardUrl(dir, "260815-highlights", { ...base, title }, gen);
    const a = await run("Título um");
    const b = await run("Título dois");
    assert.equal((await run("Título um")).url, a.url);
    assert.notEqual(a.url, b.url);
    assert.deepEqual(titles, ["Título um", "Título dois"]);
  });
});

describe("regex da seta sem ambiguidade", () => {
  it("sequência longa de * e _ não explode", () => {
    const t0 = Date.now();
    const s = `1${"**".repeat(40)}x → 2`;
    assert.equal(normalizeNumericArrows(s), s);
    const s2 = `1${"__".repeat(40)}x → [ver](u)`;
    assert.equal(stripCtaArrows(s2), s2.replace(" → ", ": "));
    assert.ok(Date.now() - t0 < 2000);
  });

  it("`</b` repetido sem `>` não custa o quadrado", () => {
    const t0 = Date.now();
    const s = "1</b".repeat(100_000) + " → x";
    assert.equal(normalizeNumericArrows(s), s);
    assert.ok(Date.now() - t0 < 2000);
  });

  it("mesma saída nas formas com ênfase", () => {
    assert.equal(normalizeNumericArrows("**5,4%** → [18%](u)"), "**5,4%** para [18%](u)");
    assert.equal(normalizeNumericArrows("_18%_ → 20"), "_18%_ para 20");
    assert.equal(normalizeNumericArrows("<b>5</b>** → 9"), "<b>5</b>** para 9");
    assert.equal(stripCtaArrows("Leia **3** → [dicas](u)"), "Leia **3** → [dicas](u)".replace(" → ", ": "));
  });
});

describe("limite de tamanho antes das regexes de limpeza", () => {
  const huge = "a".repeat(MAX_DESCRIPTION_INPUT * 3);

  it("texto de tamanho normal passa igual", () => {
    const t = "Modelo novo chega ao Brasil. " + "Detalhe do modelo. ".repeat(200);
    assert.equal(sanitizeDescriptionBoilerplate(t), t);
    assert.equal(stripHtml(`<p>${t}</p>`), t.trim());
    assert.equal(stripFeedBoilerplate(t), t.trim());
  });

  it("entrada gigante é cortada no teto", () => {
    assert.equal(sanitizeDescriptionBoilerplate(huge).length, MAX_DESCRIPTION_INPUT);
    assert.equal(stripHtml(huge).length, MAX_DESCRIPTION_INPUT);
    assert.equal(stripFeedBoilerplate(huge).length, MAX_DESCRIPTION_INPUT);
    assert.ok(cleanSummary("<".repeat(3_000_000), "Título").length === 0);
  });

  it("marcadores: HTML malformado gigante termina logo e o normal segue igual", () => {
    const t0 = Date.now();
    for (const bad of ["<".repeat(2_000_000), "<script ".repeat(200_000), "<article>".repeat(200_000), "<article ".repeat(200_000)]) {
      assert.deepEqual(detectSponsoredMarkers("https://example.com/a", bad), []);
    }
    assert.ok(Date.now() - t0 < 60_000);
    const html =
      "<article><h1>t</h1><script>var x = 'publieditorial'</script><style>.a{}</style><p>Conteúdo de <b>marca</b></p></article>";
    assert.deepEqual(detectSponsoredMarkers("https://example.com/a", html), ["conteúdo de marca"]);
    // `<script>` sem fechamento continua sendo só uma tag.
    assert.deepEqual(detectSponsoredMarkers("https://example.com/a", "<p><script> publieditorial</p>"), ["publieditorial"]);
  });
});

describe("URL alternativa citada no comando sugerido", () => {
  it("aspas simples, com `'` e aspas curvas percent-encoded", () => {
    assert.equal(quoteUrlArg("https://example.com/a?x=1&y=$(z)"), "'https://example.com/a?x=1&y=$(z)'");
    assert.equal(quoteUrlArg("https://example.com/o'reilly\u2019s"), "'https://example.com/o%27reilly%E2%80%99s'");
  });

  it("o comando sugerido leva a URL citada", () => {
    const md = ["https://a.example.org/1", "https://a.example.org/2", "https://a.example.org/3"].join("\n\n");
    const [step] = domainDiversityStepsAfterDestaqueChange({
      md,
      edition: "261224",
      position: 1,
      newUrl: "https://a.example.org/3",
      alternatives: ["https://example.net/x?a=1&b=2"],
      mdPath: "02-reviewed.md",
    });
    assert.ok(step.includes("--url 'https://example.net/x?a=1&b=2'"), step);
  });
});

describe("sunset reconfere o status antes de ingerir na Brevo", () => {
  // Formato de GET subscriptions/by_email ({ data: { status } }):
  // https://developers.beehiiv.com/api-reference/subscriptions/get-by-email
  const run = async (res: () => Response) => {
    const ingested: string[] = [];
    const methods: string[] = [];
    const out = await applySunsetOne({
      input: { email: "a@example.com", status: "active", totalReceived: 30, totalUniqueOpened: 0, totalUniqueClicked: 0, subscribedAt: 1 },
      snapshotDate: "2026-12-20",
      publicationId: "pub_x",
      beehiivApiKey: "k",
      brevoApiKey: "k",
      brevoListId: 1,
      store: { contacts: [] },
      fetchImpl: (async (_u: unknown, init?: RequestInit) => (methods.push(init?.method ?? "GET"), res())) as typeof fetch,
      logPath: join(dir, "log.jsonl"),
      ingest: async (_k, _l, email) => void ingested.push(email),
    });
    return { ...out, ingested, methods };
  };
  const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });

  for (const [name, res] of [
    ["inactive", json(200, { data: { status: "inactive" } })],
    ["paused", json(200, { data: { status: "paused" } })],
    ["404", json(404, {})],
    ["500", json(500, {})],
    ["sem data", json(200, {})],
  ] as const) {
    it(`${name}: não ingere nem descadastra`, async () => {
      const r = await run(res);
      assert.equal(r.result.ok, false);
      // Status mudou = fora da rodada (sem exit 1); sem conseguir conferir = falha.
      assert.equal(!r.result.ok && r.result.skipped === true, name === "inactive" || name === "paused");
      assert.deepEqual(r.ingested, []);
      assert.deepEqual(r.methods, ["GET"]);
      assert.equal(r.nextStore.contacts.length, 0);
    });
  }

  it("active: segue o fluxo", async () => {
    const r = await run(json(200, { data: { status: "active" } }));
    assert.equal(r.result.ok, true);
    assert.deepEqual(r.ingested, ["a@example.com"]);
    assert.deepEqual(r.methods, ["GET", "PUT"]);
  });
});

describe(".gitignore cobre .env*", () => {
  const ignored = (p: string) => {
    try {
      execFileSync("git", ["check-ignore", "-q", "--no-index", p], { cwd: ROOT, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  it("qualquer .env* é ignorado, menos o exemplo versionado", () => {
    for (const p of [".env", ".env.local", ".env.backup-1", ".env.123.tmp", "workers/x/.env.prod"]) assert.equal(ignored(p), true, p);
    assert.equal(ignored(".env.example"), false);
  });
});

describe("ressalva de religar nos avisos do piso do node", () => {
  it("mesmo texto dos outros alarmes, no relatório e no reparo", () => {
    assert.ok(formatReport({ verdict: "below-floor", units: [], detail: "" } as never).includes(ASK_BEFORE_RESTART));
    const alarm = readFileSync(join(ROOT, "scripts/systemd-failed-units-alarm.ts"), "utf8");
    assert.ok(alarm.includes("religar conta \" +") && ASK_BEFORE_RESTART.includes("religar conta como envio: perguntar ao editor antes."));
    assert.match(readFileSync(join(ROOT, "scripts/repair-node-floor-units.ts"), "utf8"), /console\.log\(ASK_BEFORE_RESTART\);\n\s*console\.log\(POST_APPLY_COMMAND\)/);
  });
});

describe("carrossel: aprovar confere os hashes da prévia", () => {
  it("previewMismatches lista trocados, novos e sumidos", () => {
    assert.deepEqual(previewMismatches({ a: "1", b: "2" }, { a: "1", b: "3", c: "4" }), ["b", "c"]);
    assert.deepEqual(previewMismatches({ a: "1" }, {}), ["a"]);
    assert.deepEqual(previewMismatches({ a: "1" }, { a: "1" }), []);
  });

  it("prévia sem hash (gerada antes) passa com aviso", (t) => {
    const warns: string[] = [];
    t.mock.method(console, "warn", (m: string) => void warns.push(m));
    assert.doesNotThrow(() => assertMatchesPreview({ destaque: "d1", dir }));
    assert.match(warns.join("\n"), /sem hash/);
    assert.equal(existsSync(join(dir, PREVIEW_HASHES)), false);
  });

  it("slide trocado depois da prévia é recusado", () => {
    const cena = { titulo: "t", texto: "x", elenco: "e", cena: "c" };
    const spec = { formato: "desenho", source_url: "https://example.com/a", personagens: "p", cenas: [cena, cena, cena, cena, cena] };
    writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
    mkdirSync(join(dir, "pintura"));
    const shown: Record<string, string> = {};
    const put = (name: string) => {
      writeFileSync(join(dir, name), name);
      shown[name] = createHash("sha256").update(name).digest("hex");
    };
    put("convite.jpg");
    spec.cenas.forEach((c, i) => {
      const n = i + 1;
      put(`slide-${n}.jpg`);
      writeFileSync(join(dir, `roteiro-${n}.jpg`), "r");
      writeFileSync(slideRecordPath(dir, n), JSON.stringify({ hash: slideInputsHash(dir, c, n, "desenho"), avisos: "" }));
    });
    writeFileSync(join(dir, PREVIEW_HASHES), JSON.stringify(shown));
    assert.doesNotThrow(() => assertMatchesPreview({ destaque: "d1", dir }));
    writeFileSync(join(dir, "slide-2.jpg"), "outra imagem");
    assert.throws(() => assertMatchesPreview({ destaque: "d1", dir }), /slide-2\.jpg mudou depois da prévia/);
  });

  it("prévia grava os hashes e o aprovar confere antes do 1º upload", () => {
    const src = readFileSync(join(ROOT, "scripts/carrossel-rodizio.ts"), "utf8");
    assert.match(src, /writeJson\(join\(i\.dir, PREVIEW_HASHES\), hashes\)/);
    assert.match(src, /for \(const i of items\) assertMatchesPreview\(i\);\n\s*for \(const i of items\) \{[\s\S]*?"subir"/);
  });
});

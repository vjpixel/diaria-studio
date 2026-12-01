/**
 * test/manual-de-bolso-14545.test.ts (#14545)
 *
 * O Manual de Bolso fica atrás do gate de apoio R$ 25+ (decisão do editor de
 * 01/12/2026), reusando o Worker e o gate de allowlist da Retrospectiva com uma
 * chave própria (`emails-manual-de-bolso`). Cobre:
 *
 *   1. paths e chaves puros (`scripts/lib/shared/manual-de-bolso.ts`);
 *   2. o Worker: form, paywall, 400/404, HTML com link do PDF, PDF decodificado,
 *      e o cenário central — e-mail do Clube (R$ 10, na allowlist `emails` da
 *      Retrospectiva) NÃO abre o guia;
 *   3. a allowlist R$ 25+ (`--manual-de-bolso`) e a trava copy × limiar;
 *   4. as audiências Kit (guia e Hora Prática) e o publisher do KV.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  classifyManualDeBolsoPath,
  decodeManualDeBolsoPdf,
  isManualDeBolsoPath,
  manualDeBolsoKvKey,
  manualDeBolsoUrl,
  MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY,
  MANUAL_DE_BOLSO_NIVEIS,
} from "../scripts/lib/shared/manual-de-bolso.ts";
import { classifyRetrospectivaPath } from "../scripts/lib/shared/retrospectiva-path.ts";
import { handleGet, type Env } from "../workers/retrospectiva/src/index.ts";
import { injectManualPdfLink, renderManualPaywall, renderManualEmailForm } from "../workers/retrospectiva/src/render-manual.ts";
import {
  APOIADOR_ALLOWLIST_KV_KEY,
  RETROSPECTIVA_DO_MES_NIVEIS,
  computeApoiadorAllowlist,
  decideAllowlistPush,
  parseCurrentAllowlist,
  resolveAllowlistTarget,
} from "../scripts/build-apoiador-allowlist.ts";
import { computeRewardGroup, type ContactWithStatus } from "../scripts/lib/apoios-data.ts";
import {
  MANUAL_DE_BOLSO_PUBLICO_CONFIG_KEY,
  MANUAL_DE_BOLSO_PUBLICO_NIVEIS,
  ManualDeBolsoGuardError,
  buildManualDeBolsoBroadcastInput,
  parseManualDeBolsoPublico,
  resolveManualDeBolsoTagName,
  verifyManualDeBolsoAudience,
} from "../scripts/lib/manual-de-bolso-channel.ts";
import { buildTagFilter } from "../scripts/lib/kit-broadcasts.ts";
import {
  ManualDeBolsoInputError,
  folderMonthMismatch,
  pickManualDeBolsoFiles,
  planManualDeBolsoUpload,
} from "../scripts/publish-manual-de-bolso.ts";
import { checkIdempotency, parseManualDeBolsoKitState } from "../scripts/publish-manual-de-bolso-kit.ts";

const ROOT = resolve(import.meta.dirname, "..");

// ── 1. paths e chaves ─────────────────────────────────────────────────────

describe("#14545 — paths e chaves do Manual de Bolso", () => {
  it("classifica HTML e PDF, com ou sem barra final", () => {
    assert.deepEqual(classifyManualDeBolsoPath("/manual-de-bolso/2612"), { aamm: "2612", ano: 2026, mes: 12, formato: "html" });
    assert.deepEqual(classifyManualDeBolsoPath("/manual-de-bolso/2612/"), { aamm: "2612", ano: 2026, mes: 12, formato: "html" });
    assert.deepEqual(classifyManualDeBolsoPath("/manual-de-bolso/2701.pdf"), { aamm: "2701", ano: 2027, mes: 1, formato: "pdf" });
  });

  it("recusa mês fora de 01–12, formato errado e segmentos a mais", () => {
    for (const ruim of ["/manual-de-bolso/2613", "/manual-de-bolso/2600", "/manual-de-bolso/26", "/manual-de-bolso", "/manual-de-bolso/2612/x", "/manual-de-bolso/2612.html", "/2612"]) {
      assert.equal(classifyManualDeBolsoPath(ruim), null, ruim);
    }
  });

  it("isManualDeBolsoPath separa o guia das retrospectivas, válido ou não", () => {
    assert.equal(isManualDeBolsoPath("/manual-de-bolso/2612"), true);
    assert.equal(isManualDeBolsoPath("/manual-de-bolso/lixo"), true);
    assert.equal(isManualDeBolsoPath("/2612"), false);
    // A Retrospectiva de dezembro continua mensal, gate do Clube.
    assert.equal(classifyRetrospectivaPath("/2612")?.kind, "mensal");
  });

  it("chaves do KV e URL pública derivam do mesmo AAMM; AAMM inválido lança", () => {
    assert.equal(manualDeBolsoKvKey("2612", "html"), "manual-de-bolso:2612");
    assert.equal(manualDeBolsoKvKey("2612", "pdf"), "manual-de-bolso:2612:pdf");
    assert.equal(manualDeBolsoUrl("2612"), "https://retrospectiva.diar.ia.br/manual-de-bolso/2612");
    assert.equal(manualDeBolsoUrl("2612", "pdf"), "https://retrospectiva.diar.ia.br/manual-de-bolso/2612.pdf");
    assert.throws(() => manualDeBolsoKvKey("2613", "html"), /AAMM inválido/);
  });

  it("a allowlist do guia tem chave própria, distinta da Retrospectiva", () => {
    assert.notEqual(MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY, APOIADOR_ALLOWLIST_KV_KEY);
  });

  it("decodeManualDeBolsoPdf aceita só base64 de PDF", () => {
    const pdf = Buffer.from("%PDF-1.7\nconteudo");
    assert.deepEqual(Buffer.from(decodeManualDeBolsoPdf(pdf.toString("base64"))!), pdf);
    assert.equal(decodeManualDeBolsoPdf(Buffer.from("<html>").toString("base64")), null);
    assert.equal(decodeManualDeBolsoPdf("não é base64!"), null);
    assert.equal(decodeManualDeBolsoPdf(""), null);
  });
});

// ── 2. Worker ─────────────────────────────────────────────────────────────

const GUIA = "<!doctype html><html><body><h1>MARCADOR-DO-GUIA-PAGO</h1></body></html>";
const PDF = Buffer.from("%PDF-1.7\nMARCADOR-DO-PDF");
const CONSELHO = "conselho@x.com";
const CLUBE = "clube@x.com";

function env(opts: { manualAllowlist?: string | null; throwAllowlist?: boolean; throwArticles?: boolean; guia?: string | null; pdf?: string | null } = {}): Env {
  const allow: Record<string, string | null> = {
    // A Retrospectiva (Clube+) tem as duas pessoas; o guia, só o Conselho.
    emails: JSON.stringify([CLUBE, CONSELHO]),
    [MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY]: opts.manualAllowlist === undefined ? JSON.stringify([CONSELHO]) : opts.manualAllowlist,
  };
  const articles: Record<string, string | null> = {
    "manual-de-bolso:2612": opts.guia === undefined ? GUIA : opts.guia,
    "manual-de-bolso:2612:pdf": opts.pdf === undefined ? PDF.toString("base64") : opts.pdf,
  };
  return {
    ARTICLES: {
      async get(k: string) {
        if (opts.throwArticles) throw new Error("KV fora do ar");
        return articles[k] ?? null;
      },
    },
    ALLOWLIST: {
      async get(k: string) {
        if (opts.throwAllowlist) throw new Error("KV fora do ar");
        return allow[k] ?? null;
      },
    },
  } as unknown as Env;
}

const get = (path: string, e: Env = env()) => handleGet(new Request(`https://retrospectiva.diar.ia.br${path}`), e);

describe("#14545 — gate do Manual de Bolso no Worker da Retrospectiva", () => {
  it("sem e-mail: form de entrada, sem o guia", async () => {
    const res = await get("/manual-de-bolso/2612");
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.match(body, /name="email"/);
    assert.doesNotMatch(body, /MARCADOR-DO-GUIA-PAGO/);
  });

  it("e-mail do Clube (R$ 10, na allowlist da Retrospectiva) NÃO abre o guia", async () => {
    for (const path of ["/manual-de-bolso/2612", "/manual-de-bolso/2612.pdf"]) {
      const res = await get(`${path}?email=${CLUBE}`);
      const body = await res.text();
      assert.equal(res.status, 200, path);
      assert.match(body, /R\$ 25/, path);
      assert.doesNotMatch(body, /MARCADOR-DO-(GUIA|PDF)/, path);
      assert.notEqual(res.headers.get("Content-Type"), "application/pdf", path);
    }
  });

  it("allowlist ilegível ou ausente: paywall (fail-closed), nunca o guia", async () => {
    for (const e of [env({ throwAllowlist: true }), env({ manualAllowlist: null }), env({ manualAllowlist: "{lixo" })]) {
      const body = await (await get(`/manual-de-bolso/2612?email=${CONSELHO}`, e)).text();
      assert.doesNotMatch(body, /MARCADOR-DO-GUIA-PAGO/);
    }
  });

  it("Conselho: recebe o guia com o link do PDF carregando o e-mail", async () => {
    const res = await get(`/manual-de-bolso/2612?email=${encodeURIComponent(" Conselho@X.com ")}`);
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.match(body, /MARCADOR-DO-GUIA-PAGO/);
    assert.match(body, /href="\/manual-de-bolso\/2612\.pdf\?email=conselho%40x\.com"/);
  });

  it("Conselho: o PDF sai decodificado, como application/pdf", async () => {
    const res = await get(`/manual-de-bolso/2612.pdf?email=${CONSELHO}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "application/pdf");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PDF);
  });

  it("404 só para chave ausente; leitura que falha é 503 e PDF corrompido é 500, nunca bytes quebrados", async () => {
    assert.equal((await get(`/manual-de-bolso/2612?email=${CONSELHO}`, env({ guia: null }))).status, 404);
    assert.equal((await get(`/manual-de-bolso/2612?email=${CONSELHO}`, env({ throwArticles: true }))).status, 503);
    const corrompido = env({ pdf: Buffer.from("<html>").toString("base64") });
    const res = await get(`/manual-de-bolso/2612.pdf?email=${CONSELHO}`, corrompido);
    assert.equal(res.status, 500);
    assert.notEqual(res.headers.get("Content-Type"), "application/pdf");
  });

  it("path malformado do guia: 400, sem cair no gate das retrospectivas", async () => {
    const res = await get("/manual-de-bolso/2613");
    assert.equal(res.status, 400);
    assert.match(await res.text(), /manual-de-bolso\/AAMM/);
  });

  it("?entrar=1 mostra o form mesmo com e-mail", async () => {
    const body = await (await get(`/manual-de-bolso/2612?email=${CONSELHO}&entrar=1`)).text();
    assert.match(body, /name="email"/);
    assert.doesNotMatch(body, /MARCADOR-DO-GUIA-PAGO/);
  });

  it("injectManualPdfLink sem </body> devolve o HTML intacto", () => {
    assert.equal(injectManualPdfLink("<p>sem body</p>", "2612", "a@b.c"), "<p>sem body</p>");
  });
});

// ── 3. allowlist R$ 25+ ───────────────────────────────────────────────────

function contact(email: string, monthlyValue: number): ContactWithStatus {
  return {
    id: email,
    name: email,
    emails: [email],
    notes: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    status: { label: "apoiando", monthlyValue, matchedEmail: email },
    openRate: null,
  } as ContactWithStatus;
}

describe("#14545 — allowlist do Manual de Bolso (Conselho e Núcleo)", () => {
  const contatos = [contact("clube@x.com", 10), contact("quase@x.com", 24.99), contact("conselho@x.com", 25), contact("nucleo@x.com", 50)];

  it("só R$ 25+ entra; a Retrospectiva segue com o Clube", () => {
    assert.deepEqual(computeApoiadorAllowlist(contatos, MANUAL_DE_BOLSO_NIVEIS), ["conselho@x.com", "nucleo@x.com"]);
    assert.deepEqual(computeApoiadorAllowlist(contatos), ["clube@x.com", "conselho@x.com", "nucleo@x.com", "quase@x.com"]);
  });

  it("--manual-de-bolso troca níveis e chave; sem flag, a Retrospectiva", () => {
    const m = resolveAllowlistTarget(["--manual-de-bolso", "--push"]);
    assert.equal(m.kvKey, MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY);
    assert.deepEqual(m.niveis, MANUAL_DE_BOLSO_NIVEIS);
    const r = resolveAllowlistTarget(["--push"]);
    assert.equal(r.kvKey, APOIADOR_ALLOWLIST_KV_KEY);
    assert.deepEqual(r.niveis, RETROSPECTIVA_DO_MES_NIVEIS);
  });

  it("zero apoiadores (só editor, ou vazia) recusa o push sem --force-blast-radius, mesmo com a chave ausente", async () => {
    const semLeitura = async () => null;
    for (const next of [[], ["editor@x.com"]]) {
      const d = await decideAllowlistPush({ next, force: false, editors: ["editor@x.com"], readCurrent: semLeitura });
      assert.equal(d.action, "refuse", JSON.stringify(next));
    }
    const forcado = await decideAllowlistPush({ next: ["editor@x.com"], force: true, editors: ["editor@x.com"], readCurrent: semLeitura });
    assert.equal(forcado.action, "push");
    const ok = await decideAllowlistPush({ next: ["conselho@x.com"], force: false, readCurrent: semLeitura });
    assert.equal(ok.action, "push");
  });

  it("a recusa por KV ilegível cita a chave lida, não 'emails' fixo", () => {
    assert.throws(() => parseCurrentAllowlist("{lixo", MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY), /emails-manual-de-bolso/);
    assert.throws(() => parseCurrentAllowlist("{lixo"), /'emails'/);
  });

  it("a copy do gate cita o limiar real da allowlist (R$ 25 = menor nível do guia)", () => {
    assert.equal(computeRewardGroup(25), "mantenedor");
    assert.notEqual(computeRewardGroup(24.99), "mantenedor");
    assert.equal(MANUAL_DE_BOLSO_NIVEIS[0], "mantenedor");
    for (const html of [renderManualPaywall("2612"), renderManualEmailForm("2612")]) {
      assert.match(html, /R\$ 25/);
      assert.doesNotMatch(html, /R\$ ?10/);
    }
  });
});

// ── 4. Kit e publisher do KV ──────────────────────────────────────────────

describe("#14545 — audiências Kit do guia e da Hora Prática", () => {
  it("o público do guia é o mesmo conjunto do gate web; a Hora Prática é só o Núcleo", () => {
    assert.deepEqual([...MANUAL_DE_BOLSO_PUBLICO_NIVEIS.guia], [...MANUAL_DE_BOLSO_NIVEIS]);
    assert.deepEqual([...MANUAL_DE_BOLSO_PUBLICO_NIVEIS["hora-pratica"]], ["patrono"]);
  });

  it("o mapa público → chave do config é único e não está invertido", () => {
    assert.equal(MANUAL_DE_BOLSO_PUBLICO_CONFIG_KEY.guia, "audience_tag");
    assert.equal(MANUAL_DE_BOLSO_PUBLICO_CONFIG_KEY["hora-pratica"], "hora_pratica_audience_tag");
    const cfg = { audience_tag: "tag-do-guia", hora_pratica_audience_tag: "tag-do-nucleo" };
    const hora = resolveManualDeBolsoTagName(cfg, "hora-pratica");
    assert.ok(hora.ok && hora.tagName === "tag-do-nucleo");
    const guia = resolveManualDeBolsoTagName(cfg, "guia");
    assert.ok(guia.ok && guia.tagName === "tag-do-guia");
  });

  it("releitura do filtro em três estados: não ecoado ≠ divergente", () => {
    const f = buildTagFilter(42);
    assert.deepEqual(verifyManualDeBolsoAudience(JSON.parse(JSON.stringify(f)), f), { verified: true });
    assert.equal(verifyManualDeBolsoAudience(undefined, f).verified, null);
    assert.equal(verifyManualDeBolsoAudience(buildTagFilter(7), f).verified, false);
  });

  it("o sync da tag do guia aplica o opt-out do kind \"guia\" da central de preferências (#14537)", () => {
    const src = readFileSync(resolve(ROOT, "scripts/sync-apoio-manual-de-bolso-tag-kit.ts"), "utf8");
    assert.match(src, /loadSyncOptOut\(rootDir, "guia", log\)/);
    assert.match(src, /^\s+optOut,$/m);
  });

  it("público desconhecido é erro, nunca default", () => {
    assert.equal(parseManualDeBolsoPublico("guia"), "guia");
    assert.throws(() => parseManualDeBolsoPublico("conselho"), ManualDeBolsoGuardError);
    assert.throws(() => parseManualDeBolsoPublico(undefined), ManualDeBolsoGuardError);
  });

  it("as duas tags estão no platform.config.json e são distintas", () => {
    const cfg = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")).kit_manual_de_bolso;
    const guia = resolveManualDeBolsoTagName(cfg, "guia");
    const hora = resolveManualDeBolsoTagName(cfg, "hora-pratica");
    assert.ok(guia.ok && hora.ok);
    if (guia.ok && hora.ok) assert.notEqual(guia.tagName, hora.tagName);
    assert.equal(resolveManualDeBolsoTagName({}, "guia").ok, false);
  });

  it("o broadcast é sempre rascunho, não público e filtrado por tag", () => {
    const input = buildManualDeBolsoBroadcastInput({ aamm: "2612", publico: "guia", subject: " Assunto ", html: "<p>x</p>", filter: buildTagFilter(42) });
    assert.equal(input.send_at, null);
    assert.equal(input.public, false);
    assert.equal(input.subject, "Assunto");
    assert.deepEqual(input.subscriber_filter, buildTagFilter(42));
    assert.throws(() => buildManualDeBolsoBroadcastInput({ aamm: "2612", publico: "guia", subject: " ", html: "<p>x</p>", filter: buildTagFilter(42) }), /assunto vazio/);
  });

  it("idempotência: 2º rascunho do mesmo público recusa sem --force; estado corrompido lança", () => {
    const state = parseManualDeBolsoKitState(JSON.stringify({ guia: { broadcastId: 7, tagName: "t", audienceConfirmed: true, createdAt: "x" } }));
    assert.equal(checkIdempotency(state, "guia", false).ok, false);
    assert.equal(checkIdempotency(state, "guia", true).ok, true);
    assert.equal(checkIdempotency(state, "hora-pratica", false).ok, true);
    assert.deepEqual(parseManualDeBolsoKitState(null), {});
    assert.throws(() => parseManualDeBolsoKitState("[]"), ManualDeBolsoGuardError);
    assert.throws(() => parseManualDeBolsoKitState("{lixo"), ManualDeBolsoGuardError);
    assert.throws(() => parseManualDeBolsoKitState(JSON.stringify({ guia: { broadcastId: "7" } })), /broadcastId/);
  });
});

describe("#14545 — publicação do guia no KV", () => {
  it("escolhe exatamente 1 HTML e 1 PDF; ignora desktop.ini", () => {
    assert.deepEqual(
      pickManualDeBolsoFiles(["guia.md", "guia.html", "Manual de Bolso.pdf", "desktop.ini"]),
      { html: "guia.html", pdf: "Manual de Bolso.pdf" },
    );
    assert.throws(() => pickManualDeBolsoFiles(["a.html", "b.html", "c.pdf"]), ManualDeBolsoInputError);
    assert.throws(() => pickManualDeBolsoFiles(["a.html"]), /\.pdf/);
  });

  it("monta as 2 gravações e o PDF volta igual pelo decodificador do Worker", () => {
    const pdf = new Uint8Array(Buffer.from("%PDF-1.4 bytes"));
    // A ordem do plano é a ordem de upload: PDF antes do HTML.
    const [pdfUp, html] = planManualDeBolsoUpload("2612", GUIA, pdf);
    assert.equal(html.key, "manual-de-bolso:2612");
    assert.equal(html.value, GUIA);
    assert.equal(pdfUp.key, "manual-de-bolso:2612:pdf");
    assert.deepEqual(decodeManualDeBolsoPdf(pdfUp.value), pdf);
  });

  it("recusa HTML sem </body>, arquivo que não é PDF e AAMM inválido", () => {
    const pdf = new Uint8Array(Buffer.from("%PDF-1.4"));
    assert.throws(() => planManualDeBolsoUpload("2612", "<p>x</p>", pdf), /<\/body>/);
    assert.throws(() => planManualDeBolsoUpload("2612", GUIA, new Uint8Array(Buffer.from("PK zip"))), /%PDF-/);
    assert.throws(() => planManualDeBolsoUpload("2613", GUIA, pdf), /--aamm inválido/);
  });

  it("avisa quando a pasta é de outro mês", () => {
    assert.equal(folderMonthMismatch("2612", "data/manual-de-bolso/2612-guia-de-prompts"), null);
    assert.match(folderMonthMismatch("2701", "data/manual-de-bolso/2612-guia-de-prompts/") ?? "", /2612/);
    assert.equal(folderMonthMismatch("2612", "data/manual-de-bolso/guia"), null);
  });
});

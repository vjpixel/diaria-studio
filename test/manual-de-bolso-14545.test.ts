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
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  classifyManualDeBolsoPath,
  decodeManualDeBolsoPdf,
  isManualDeBolsoPath,
  manualDeBolsoKvKey,
  manualDeBolsoUrl,
  MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY,
  MANUAL_DE_BOLSO_NIVEIS,
  resolveManualDeBolsoPdfBytes,
} from "../scripts/lib/shared/manual-de-bolso.ts";
import { KV_READBACK_STALE_RETRY_DELAYS_MS } from "../scripts/lib/cloudflare-kv-upload.ts";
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
import {
  checkGateTokensReady,
  checkIdempotency,
  parseManualDeBolsoKitState,
  runPublishManualDeBolsoKit,
  stateFilePath,
  type PublishManualDeBolsoKitDeps,
} from "../scripts/publish-manual-de-bolso-kit.ts";
import { checkManualDeBolsoGuideInKv, runPublishManualDeBolso, type PublishManualDeBolsoDeps } from "../scripts/publish-manual-de-bolso.ts";
import { buildManualDeBolsoTagSyncOptions } from "../scripts/sync-apoio-manual-de-bolso-tag-kit.ts";
import { runKitApoioTagSync } from "../scripts/lib/kit-apoio-tag-sync.ts";
import type { PrefStoreDeps } from "../scripts/lib/apoio-preferencias-store.ts";
import { prefEmailHash, prefRecordKvKey } from "../scripts/lib/shared/apoio-preferencias.ts";

const ROOT = resolve(import.meta.dirname, "..");
const silent = () => {};

/** Raiz temporária com as duas tags do guia e o `apoio_preferencias` dado. */
function rootWith(apoioPreferencias: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "manual-de-bolso-14579-"));
  writeFileSync(
    join(dir, "platform.config.json"),
    JSON.stringify({
      apoio_preferencias: apoioPreferencias,
      kit_manual_de_bolso: { audience_tag: "tag-do-guia", hora_pratica_audience_tag: "tag-do-nucleo" },
    }),
  );
  return dir;
}

async function prefStoreWith(optouts: Record<string, string[]>): Promise<PrefStoreDeps> {
  const entries: Record<string, string> = {};
  for (const [email, kinds] of Object.entries(optouts)) {
    entries[await prefRecordKvKey(email)] = JSON.stringify({ optouts: kinds, updated_at: "2026-12-01T00:00:00.000Z" });
  }
  return {
    listKeys: async (prefix) => Object.keys(entries).filter((k) => k.startsWith(prefix)),
    getText: async (k) => entries[k] ?? null,
  };
}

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

const listCalls: string[] = [];

function env(opts: { manualAllowlist?: string | null; throwAllowlist?: boolean; throwArticles?: boolean; guia?: string | null; pdf?: string | null; pdfBytes?: Uint8Array } = {}): Env {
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
      // #14596: como o KV real, `get(k, "arrayBuffer")` devolve os bytes do valor
      // (os do PDF binário, se `pdfBytes`; senão o texto em UTF-8).
      async get(k: string, type?: string) {
        if (opts.throwArticles) throw new Error("KV fora do ar");
        if (type === "arrayBuffer") {
          const bin = k.endsWith(":pdf") ? opts.pdfBytes : undefined;
          const v = articles[k] ?? null;
          if (bin) return bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength);
          if (v === null) return null;
          const b = Buffer.from(v, "utf-8");
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        }
        return articles[k] ?? null;
      },
      // #15975: o Worker confere a chave :pdf por listagem, sem baixar o valor.
      async list(o: { prefix?: string }) {
        if (opts.throwArticles) throw new Error("KV fora do ar");
        listCalls.push(o.prefix ?? "");
        return { keys: Object.keys(articles).filter((k) => articles[k] !== null && k.startsWith(o.prefix ?? "")).map((name) => ({ name })) };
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

  it("#14596: o PDF gravado em BINÁRIO sai igual, sem decodificar (formato novo)", async () => {
    const bin = new Uint8Array(PDF);
    const res = await get(`/manual-de-bolso/2612.pdf?email=${CONSELHO}`, env({ pdfBytes: bin }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "application/pdf");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PDF);
  });

  it("#14596: binário com bytes não-UTF-8 (PDF real) sai byte a byte; chave ausente = redireciona para a página (#15910); binário que não é PDF = 500", async () => {
    const real = new Uint8Array([...Buffer.from("%PDF-1.7\n"), 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
    const res = await get(`/manual-de-bolso/2612.pdf?email=${CONSELHO}`, env({ pdfBytes: real }));
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), real);
    assert.equal((await get(`/manual-de-bolso/2612.pdf?email=${CONSELHO}`, env({ pdf: null }))).status, 302);
    const lixo = await get(`/manual-de-bolso/2612.pdf?email=${CONSELHO}`, env({ pdfBytes: new Uint8Array([1, 2, 3, 4, 5, 6]) }));
    assert.equal(lixo.status, 500);
  });

  it("#14596: resolveManualDeBolsoPdfBytes aceita os dois formatos e recusa o resto", () => {
    const bin = new Uint8Array(PDF);
    assert.deepEqual(resolveManualDeBolsoPdfBytes(bin), bin);
    assert.deepEqual(resolveManualDeBolsoPdfBytes(new TextEncoder().encode(PDF.toString("base64"))), bin);
    assert.equal(resolveManualDeBolsoPdfBytes(new Uint8Array()), null);
    assert.equal(resolveManualDeBolsoPdfBytes(new TextEncoder().encode("<html>")), null);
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
    assert.equal(injectManualPdfLink("<p>sem body</p>", "2612", { via: "email", email: "a@b.c" }), "<p>sem body</p>");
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

  it("o sync de cada tag aplica o opt-out do próprio kind: \"guia\" e \"hora-pratica\" (#14537, #14579)", async () => {
    const root = rootWith({ enabled: true, piloto_niveis: ["patrono"] });
    const prefStore = await prefStoreWith({ "saiu@x.com": ["guia"], "outro@x.com": ["stack"], "sem-aula@x.com": ["hora-pratica"] });

    // A aula ao vivo entrou na central em 02/12/2026: quem desmarcou sai do
    // conjunto desejado da tag do Núcleo, e só quem desmarcou ELA.
    const hora = await buildManualDeBolsoTagSyncOptions({ rootDir: root, publico: "hora-pratica", push: true, forceBlastRadius: false, log: silent, prefStore });
    assert.equal(hora.optOut?.kind, "hora-pratica");
    assert.deepEqual([...(hora.optOut?.hashes ?? [])], [await prefEmailHash("sem-aula@x.com")]);
    assert.equal(hora.tagName, "tag-do-nucleo");
    assert.deepEqual([...hora.niveis], ["patrono"]);
    const regHora = { added: [] as string[], removed: [] as string[] };
    const rHora = await runKitApoioTagSync({
      ...hora,
      forceBlastRadius: true,
      deps: {
        findTagId: async () => 8,
        createTag: async () => ({ id: 8 }),
        fetchTagMembers: async () => [{ id: 1, email: "sem-aula@x.com" }, { id: 2, email: "saiu@x.com" }],
        fetchDesiredMembers: async () => [
          { id: 1, email: "sem-aula@x.com" },
          { id: 2, email: "saiu@x.com" },
          { id: 3, email: "nova@x.com" },
        ],
        applyAdd: async (m) => {
          regHora.added.push(m.email);
        },
        applyRemove: async (m) => {
          regHora.removed.push(m.email);
        },
      },
    });
    assert.equal(rHora.failed, 0);
    assert.deepEqual(regHora.removed, ["sem-aula@x.com"], "quem desmarcou a aula sai da tag; quem desmarcou só o guia fica");
    assert.deepEqual(regHora.added, ["nova@x.com"]);

    const guia = await buildManualDeBolsoTagSyncOptions({ rootDir: root, publico: "guia", push: true, forceBlastRadius: false, log: silent, prefStore });
    assert.equal(guia.tagName, "tag-do-guia");
    assert.equal(guia.optOut?.kind, "guia");
    assert.deepEqual([...(guia.optOut?.hashes ?? [])], [await prefEmailHash("saiu@x.com")]);

    // Quem saiu e tinha a tag sai dela; quem não pediu fica.
    const reg = { added: [] as string[], removed: [] as string[] };
    const r = await runKitApoioTagSync({
      ...guia,
      forceBlastRadius: true,
      deps: {
        findTagId: async () => 7,
        createTag: async () => ({ id: 7 }),
        fetchTagMembers: async () => [{ id: 1, email: "saiu@x.com" }, { id: 2, email: "fica@x.com" }],
        fetchDesiredMembers: async () => [{ id: 1, email: "saiu@x.com" }, { id: 2, email: "fica@x.com" }],
        applyAdd: async (m) => {
          reg.added.push(m.email);
        },
        applyRemove: async (m) => {
          reg.removed.push(m.email);
        },
      },
    });
    assert.equal(r.failed, 0);
    assert.deepEqual(reg.removed, ["saiu@x.com"]);
    assert.deepEqual(reg.added, []);
  });

  it("o sync com o piloto desligado não lê o store nem para o guia", async () => {
    const root = rootWith({ enabled: false, piloto_niveis: ["patrono"] });
    const guia = await buildManualDeBolsoTagSyncOptions({
      rootDir: root,
      publico: "guia",
      push: false,
      forceBlastRadius: false,
      log: silent,
      prefStore: { listKeys: async () => assert.fail("store lido com o piloto desligado"), getText: async () => null },
    });
    assert.equal(guia.optOut, undefined);
    const hora = await buildManualDeBolsoTagSyncOptions({
      rootDir: root,
      publico: "hora-pratica",
      push: false,
      forceBlastRadius: false,
      log: silent,
      prefStore: { listKeys: async () => assert.fail("store lido com o piloto desligado"), getText: async () => null },
    });
    assert.equal(hora.optOut, undefined);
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

  it("#14596: com pdfBinario o plano leva os bytes do PDF, sem base64", () => {
    const pdf = new Uint8Array(Buffer.from("%PDF-1.4 bytes"));
    const [pdfUp, html] = planManualDeBolsoUpload("2612", GUIA, pdf, { pdfBinario: true });
    assert.deepEqual(pdfUp.bytes, pdf);
    assert.equal(pdfUp.value, "");
    assert.equal(html.bytes, undefined);
    assert.equal(planManualDeBolsoUpload("2612", GUIA, pdf)[0].bytes, undefined, "o default segue base64");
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

// ── 5. main() dos publicadores, com I/O injetado (#14579) ─────────────────

const DIR = "/guias/2612-guia-de-prompts";

function kvDeps(opts: { files?: string[]; kv?: Map<string, string>; corrupt?: boolean; readThrows?: boolean; binCorrupt?: boolean; staleReads?: number } = {}) {
  const sleeps: number[] = [];
  let binReads = 0;
  const calls: string[] = [];
  const kv = opts.kv ?? new Map<string, string>();
  const kvBin = new Map<string, Uint8Array>();
  const logs: string[] = [];
  const outs: string[] = [];
  const deps: PublishManualDeBolsoDeps = {
    rootDir: "/repo",
    exists: (p) => p.replace(/\\/g, "/").endsWith(DIR),
    listDir: () => opts.files ?? ["guia.html", "guia.pdf"],
    readText: () => GUIA,
    readBytes: () => new Uint8Array(PDF),
    fetchSourceHtml: async () => ({ html: "" }),
    loadEnv: () => calls.push("env"),
    namespaceId: () => "ns",
    upload: async (value, key) => {
      calls.push(`upload ${key}`);
      kv.set(key, opts.corrupt && key.endsWith(":pdf") ? "x" : value);
    },
    read: async (key) => {
      calls.push(`read ${key}`);
      if (opts.readThrows) throw new Error("KV fora do ar");
      return kv.get(key) ?? null;
    },
    uploadBinary: async (bytes, key) => {
      calls.push(`uploadBinary ${key}`);
      kvBin.set(key, opts.binCorrupt ? bytes.slice(0, 3) : bytes);
    },
    readBinary: async (key) => {
      calls.push(`readBinary ${key}`);
      if (opts.readThrows) throw new Error("KV fora do ar");
      // #15704: as primeiras N leituras devolvem o valor antigo (base64 do rollout) do cache de borda.
      if (++binReads <= (opts.staleReads ?? 0)) return new Uint8Array(Buffer.from("valor-antigo-em-cache"));
      return kvBin.get(key) ?? null;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (m) => logs.push(m),
    out: (l) => outs.push(l),
  };
  return { deps, calls, kv, kvBin, logs, outs, sleeps };
}

describe("#14579 — publish-manual-de-bolso.ts: main() com I/O injetado", () => {
  it("#14673: o I/O falso reconhece caminhos POSIX e Windows e não busca fontes na rede", async () => {
    const { deps } = kvDeps();
    for (const path of [DIR, "C:\\guias\\2612-guia-de-prompts"]) {
      assert.equal(deps.exists(path), true, path);
    }
    assert.equal(deps.exists("C:\\guias\\outro-guia"), false);
    assert.deepEqual(await deps.fetchSourceHtml!("https://example.com"), { html: "" });
  });

  it("dry-run: 0, sem env, sem upload", async () => {
    const t = kvDeps();
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR], t.deps), 0);
    assert.deepEqual(t.calls, []);
  });

  it("--push: PDF antes do HTML, releitura das duas chaves, 0", async () => {
    const t = kvDeps();
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], t.deps), 0);
    assert.deepEqual(t.calls, [
      "env",
      "upload manual-de-bolso:2612:pdf",
      "upload manual-de-bolso:2612",
      "read manual-de-bolso:2612:pdf",
      "read manual-de-bolso:2612",
    ]);
    assert.equal(JSON.parse(t.outs[0]).url, manualDeBolsoUrl("2612"));
  });

  it("#14596: --push sem --pdf-binario segue base64 (default seguro)", async () => {
    const t = kvDeps();
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], t.deps), 0);
    assert.ok(!t.calls.some((c) => c.startsWith("uploadBinary") || c.startsWith("readBinary")));
    assert.equal(t.kv.get("manual-de-bolso:2612:pdf"), PDF.toString("base64"));
  });

  it("#14596: --push --pdf-binario grava o PDF em bytes e confere por releitura binária", async () => {
    const t = kvDeps();
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push", "--pdf-binario"], t.deps), 0);
    assert.deepEqual(t.calls, [
      "env",
      "uploadBinary manual-de-bolso:2612:pdf",
      "upload manual-de-bolso:2612",
      "readBinary manual-de-bolso:2612:pdf",
      "read manual-de-bolso:2612",
    ]);
    assert.deepEqual(Buffer.from(t.kvBin.get("manual-de-bolso:2612:pdf")!), PDF);
    assert.equal(t.kv.has("manual-de-bolso:2612:pdf"), false);
  });

  it("#14596: --pdf-binario com releitura binária divergente ou falhando: 1; dry-run não grava", async () => {
    const div = kvDeps({ binCorrupt: true });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push", "--pdf-binario"], div.deps), 1);
    assert.match(div.logs.join("\n"), /releitura do KV não bate/);
    const falha = kvDeps({ readThrows: true });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push", "--pdf-binario"], falha.deps), 1);
    const dry = kvDeps();
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--pdf-binario"], dry.deps), 0);
    assert.deepEqual(dry.calls, []);
  });

  it("#15704: --pdf-binario relê com retry quando o KV serve o valor antigo e confere quando o novo chega", async () => {
    const t = kvDeps({ staleReads: 3 });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push", "--pdf-binario"], t.deps), 0);
    assert.equal(t.calls.filter((c) => c === "readBinary manual-de-bolso:2612:pdf").length, 4);
    assert.deepEqual(t.sleeps, KV_READBACK_STALE_RETRY_DELAYS_MS.slice(0, 3));
  });

  it("#15704: --pdf-binario com valor antigo para sempre esgota a janela estendida e falha como antes", async () => {
    const t = kvDeps({ staleReads: 1000 });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push", "--pdf-binario"], t.deps), 1);
    assert.match(t.logs.join("\n"), /releitura do KV não bate/);
    assert.deepEqual(t.sleeps, KV_READBACK_STALE_RETRY_DELAYS_MS);
    assert.equal(t.calls.filter((c) => c === "readBinary manual-de-bolso:2612:pdf").length, KV_READBACK_STALE_RETRY_DELAYS_MS.length + 1);
  });

  it("--push com releitura divergente ou falhando: 1", async () => {
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], kvDeps({ corrupt: true }).deps), 1);
    const falha = kvDeps({ readThrows: true });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], falha.deps), 1);
    assert.match(falha.logs.join("\n"), /releitura falhou/);
  });

  it("entrada inválida sai 2, inclusive --aamm/--dir sem valor (#14579 item 3)", async () => {
    for (const argv of [
      ["--aamm", "--dir", DIR],
      ["--aamm", "2612", "--dir"],
      ["--aamm", "2612", "--aamm", "2612", "--dir", DIR],
      ["--aamm", "2613", "--dir", DIR],
      ["--aamm", "2612", "--dir", "/nao/existe"],
      ["--aamm", "2612"],
      ["--check"],
    ]) {
      const t = kvDeps();
      assert.equal(await runPublishManualDeBolso(argv, t.deps), 2, argv.join(" "));
      assert.ok(!t.calls.some((c) => c.startsWith("upload")), argv.join(" "));
    }
    const doisHtml = kvDeps({ files: ["a.html", "b.html", "c.pdf"] });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], doisHtml.deps), 2);
    assert.deepEqual(doisHtml.calls, []);
  });

  it("--check: 0 com as duas chaves, 1 com alguma ausente; nunca grava", async () => {
    const kv = new Map([["manual-de-bolso:2612", "x"], ["manual-de-bolso:2612:pdf", "y"]]);
    const ok = kvDeps({ kv });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--check"], ok.deps), 0);
    kv.delete("manual-de-bolso:2612:pdf");
    const falta = kvDeps({ kv });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--check"], falta.deps), 1);
    assert.ok(!falta.calls.some((c) => c.startsWith("upload")));
  });

  it("#16286: --check e --push avisam quando o guia no ar falta na lista da página do apoiador", async () => {
    const avisos = (logs: string[]) => logs.filter((l) => l.includes("MANUAL_DE_BOLSO_PUBLICADOS"));
    const kv = new Map([["manual-de-bolso:9901", "x"], ["manual-de-bolso:9901:pdf", "y"]]);
    const check = kvDeps({ kv });
    assert.equal(await runPublishManualDeBolso(["--aamm", "9901", "--check"], check.deps), 0);
    assert.equal(avisos(check.logs).length, 1);
    const push = kvDeps();
    assert.equal(await runPublishManualDeBolso(["--aamm", "9901", "--dir", DIR, "--push"], push.deps), 0);
    assert.equal(avisos(push.logs).length, 1);
    const naLista = kvDeps();
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], naLista.deps), 0);
    assert.equal(avisos(naLista.logs).length, 0);
    const foraDoAr = kvDeps({ kv: new Map() });
    assert.equal(await runPublishManualDeBolso(["--aamm", "9901", "--check"], foraDoAr.deps), 1);
    assert.equal(avisos(foraDoAr.logs).length, 0, "guia fora do ar não pede a lista");
  });
});

type KitSub = { id: number; email_address: string; state?: string; fields?: Record<string, string> };

function kitDeps(
  opts: {
    state?: string;
    tagId?: number | null;
    members?: number;
    reread?: "ok" | "throw" | "diverge";
    body?: string;
    subs?: KitSub[];
    tagEmails?: string[];
    guideInKv?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const written: { path: string; content: string }[] = [];
  const logs: string[] = [];
  const statePath = stateFilePath("/repo", "2612");
  let createdFilter: unknown;
  const deps: PublishManualDeBolsoKitDeps = {
    rootDir: "/repo",
    loadEnv: () => {},
    exists: (p) => p === "/tmp/email.html" || (p === statePath && opts.state !== undefined),
    readText: (p) => (p === statePath ? (opts.state ?? "") : (opts.body ?? "<p>corpo</p>")),
    writeState: (path, content) => {
      written.push({ path, content });
    },
    readConfig: () => ({ audience_tag: "tag-do-guia", hora_pratica_audience_tag: "tag-do-nucleo" }),
    resolveKit: () => ({ ok: true, config: { apiKey: "k" } as never }),
    findTagIdByName: async (name) => {
      calls.push(`findTag ${name}`);
      return opts.tagId === undefined ? 42 : opts.tagId;
    },
    countKitTagMembers: async () => {
      calls.push("count");
      return opts.members ?? 5;
    },
    createBroadcast: async (input) => {
      calls.push("create");
      createdFilter = input.subscriber_filter;
      return { id: 900 };
    },
    getBroadcast: async () => {
      calls.push("reread");
      if (opts.reread === "throw") throw new Error("503");
      return { subscriber_filter: opts.reread === "diverge" ? buildTagFilter(7) : JSON.parse(JSON.stringify(createdFilter)) };
    },
    listKitSubscribers: async () => {
      calls.push("listSubs");
      return (opts.subs ?? []) as never;
    },
    listTagSubscriberEmails: async () => {
      calls.push("listTag");
      return opts.tagEmails ?? [];
    },
    checkGuideInKv: async () => { calls.push("checkGuide"); return { ok: opts.guideInKv !== false, missing: opts.guideInKv === false ? ["manual-de-bolso:2612"] : [] }; },
    now: () => new Date("2026-12-01T12:00:00.000Z"),
    log: (m) => logs.push(m),
    out: () => {},
  };
  return { deps, calls, written, logs, statePath };
}

const KIT_ARGV = ["--aamm", "2612", "--publico", "guia", "--assunto", "Manual de dezembro", "--corpo", "/tmp/email.html"];

describe("#14579 — publish-manual-de-bolso-kit.ts: main() com I/O injetado", () => {
  it("#14537: o rodapé da central de preferências entra no convite da Hora Prática e no aviso do guia, só com o piloto ligado", async () => {
    for (const publico of ["hora-pratica", "guia"] as const) {
      for (const enabled of [true, false]) {
        const t = kitDeps();
        let html = "";
        t.deps.rootDir = rootWith({ enabled, piloto_niveis: ["patrono"] });
        const create = t.deps.createBroadcast;
        t.deps.createBroadcast = async (input, config) => {
          html = input.content;
          return create(input, config);
        };
        const argv = [...KIT_ARGV, "--push"];
        argv[3] = publico;
        assert.equal(await runPublishManualDeBolsoKit(argv, t.deps), 0, `${publico} enabled=${enabled}`);
        assert.equal(html.includes("{% if subscriber.pref_token != blank %}"), enabled, `${publico} enabled=${enabled}`);
        assert.equal(html.includes("/preferencias?t={{ subscriber.pref_token }}"), enabled, `${publico} enabled=${enabled}`);
        assert.ok(html.includes("<p>corpo</p>"));
      }
    }
  });

  it("dry-run: 0 sem tocar no Kit nem gravar estado", async () => {
    const t = kitDeps();
    assert.equal(await runPublishManualDeBolsoKit(KIT_ARGV, t.deps), 0);
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.written, []);
  });

  it("--push: tag, rascunho, releitura e estado confirmado, 0", async () => {
    const t = kitDeps();
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 0);
    assert.deepEqual(t.calls, ["checkGuide", "findTag tag-do-guia", "count", "create", "reread"]);
    assert.equal(t.written.length, 1);
    assert.equal(t.written[0].path, t.statePath);
    assert.deepEqual(JSON.parse(t.written[0].content).guia, {
      broadcastId: 900,
      tagName: "tag-do-guia",
      audienceConfirmed: true,
      createdAt: "2026-12-01T12:00:00.000Z",
    });
  });

  it("#15907: guia fora do KV recusa o --push (2) antes de qualquer chamada ao Kit, sem estado", async () => {
    const t = kitDeps({ guideInKv: false });
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 2);
    assert.deepEqual(t.calls, ["checkGuide"]);
    assert.deepEqual(t.written, []);
    assert.ok(t.logs.some((l) => /não está inteiro no KV/.test(l) && /manual-de-bolso:2612/.test(l)), t.logs.join("\n"));
    // Vale também para o convite da Hora Prática, que leva à mesma página.
    const hora = kitDeps({ guideInKv: false });
    const argv = [...KIT_ARGV, "--push"];
    argv[3] = "hora-pratica";
    assert.equal(await runPublishManualDeBolsoKit(argv, hora.deps), 2);
    assert.deepEqual(hora.calls, ["checkGuide"]);
  });

  it("#15907: dry-run não lê o KV; --sem-pdf chega à conferência", async () => {
    const t = kitDeps({ guideInKv: false });
    assert.equal(await runPublishManualDeBolsoKit(KIT_ARGV, t.deps), 0);
    assert.deepEqual(t.calls, []);
    let semPdf: boolean | undefined;
    const u = kitDeps();
    u.deps.checkGuideInKv = async (_aamm, o) => {
      semPdf = o.semPdf;
      return { ok: true, missing: [] };
    };
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push", "--sem-pdf"], u.deps), 0);
    assert.equal(semPdf, true);
  });

  it("#15907: falha ao ler o KV na trava: 1 (falha fechada), sem Kit e sem estado", async () => {
    const t = kitDeps();
    t.deps.checkGuideInKv = async () => {
      t.calls.push("checkGuide");
      throw new Error("KV 503");
    };
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 1);
    assert.deepEqual(t.calls, ["checkGuide"]);
    assert.deepEqual(t.written, []);
  });

  it("#15907: checkManualDeBolsoGuideInKv confere HTML e PDF (ou só o HTML com semPdf)", async () => {
    const kv = new Map<string, string>([[manualDeBolsoKvKey("2612", "html"), "<html/>"]]);
    const deps = { namespaceId: () => "ns", read: async (key: string) => kv.get(key) ?? null };
    const completo = await checkManualDeBolsoGuideInKv("2612", deps);
    assert.equal(completo.ok, false);
    assert.deepEqual(completo.missing, [manualDeBolsoKvKey("2612", "pdf")]);
    const soLink = await checkManualDeBolsoGuideInKv("2612", deps, { semPdf: true });
    assert.equal(soLink.ok, true);
    assert.deepEqual(soLink.missing, []);
    kv.delete(manualDeBolsoKvKey("2612", "html"));
    assert.equal((await checkManualDeBolsoGuideInKv("2612", deps, { semPdf: true })).ok, false);
  });

  it("#15932: checkManualDeBolsoGuideInKv com keyExists não baixa o valor (nem o PDF)", async () => {
    const lidas: string[] = [];
    const existentes = new Set([manualDeBolsoKvKey("2612", "html"), manualDeBolsoKvKey("2612", "pdf")]);
    const deps = {
      namespaceId: () => "ns",
      read: async (key: string) => { lidas.push(key); return "x"; },
      keyExists: async (key: string) => existentes.has(key),
    };
    const r = await checkManualDeBolsoGuideInKv("2612", deps);
    assert.equal(r.ok, true);
    assert.deepEqual(lidas, []);
    existentes.delete(manualDeBolsoKvKey("2612", "pdf"));
    const falta = await checkManualDeBolsoGuideInKv("2612", deps);
    assert.equal(falta.ok, false);
    assert.deepEqual(falta.missing, [manualDeBolsoKvKey("2612", "pdf")]);
  });

  it("#15932: --sem-pdf recusa corpo que linka a URL .pdf do mês: 2, sem KV nem Kit", async () => {
    const t = kitDeps({ body: '<p><a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612.pdf">PDF</a></p>' });
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push", "--sem-pdf"], t.deps), 2);
    assert.deepEqual(t.calls, []);
    assert.ok(t.logs.some((l) => l.includes("daria 404")));
    // Link da página HTML e outro mês não disparam; sem --sem-pdf o link do PDF é livre.
    const ok = kitDeps({ body: '<a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612">guia</a> <a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2611.pdf">x</a>' });
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push", "--sem-pdf"], ok.deps), 0);
    const comPdf = kitDeps({ body: '<a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612.pdf">PDF</a>' });
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], comPdf.deps), 0);
  });

  it("idempotência é conferida ANTES de qualquer chamada ao Kit: 2", async () => {
    const state = JSON.stringify({ guia: { broadcastId: 7, tagName: "t", audienceConfirmed: true, createdAt: "x" } });
    const t = kitDeps({ state });
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 2);
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.written, []);
    // Outro público do mesmo mês segue livre, e o registro anterior é preservado.
    const hora = kitDeps({ state });
    const argv = [...KIT_ARGV, "--push"];
    argv[3] = "hora-pratica";
    assert.equal(await runPublishManualDeBolsoKit(argv, hora.deps), 0);
    const gravado = JSON.parse(hora.written[0].content);
    assert.equal(gravado.guia.broadcastId, 7);
    assert.equal(gravado["hora-pratica"].tagName, "tag-do-nucleo");
  });

  it("releitura que falha ou diverge: estado gravado com audienceConfirmed false e exit 1", async () => {
    for (const reread of ["throw", "diverge"] as const) {
      const t = kitDeps({ reread });
      assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 1, reread);
      assert.equal(t.written.length, 1, reread);
      const entry = JSON.parse(t.written[0].content).guia;
      assert.equal(entry.broadcastId, 900);
      assert.equal(entry.audienceConfirmed, false);
      assert.match(t.logs.join("\n"), /FOI CRIADO/);
    }
    // Releitura que lança é tentada 2 vezes.
    const t = kitDeps({ reread: "throw" });
    await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps);
    assert.equal(t.calls.filter((c) => c === "reread").length, 2);
  });

  it("tag ausente ou vazia no Kit: 2, sem criar broadcast nem gravar estado", async () => {
    for (const o of [{ tagId: null }, { members: 0 }]) {
      const t = kitDeps(o);
      assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 2, JSON.stringify(o));
      assert.ok(!t.calls.includes("create"));
      assert.deepEqual(t.written, []);
    }
  });

  it("#15951: tag recém-preenchida ainda vazia orienta esperar sem refazer sync", async () => {
    const t = kitDeps({ members: 0 });
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 2);
    const message = t.logs.join(" ");
    assert.match(message, /atraso de propagação do Kit/);
    assert.match(message, /aguarde até 5 minutos/);
    assert.match(message, /repita apenas o publisher, sem refazer o sync/);
    assert.ok(!t.calls.includes("create"));
    assert.deepEqual(t.written, []);
  });

  it("argumento malformado sai 2, nunca 1", async () => {
    for (const argv of [
      ["--aamm", "--publico", "guia", "--assunto", "x", "--corpo", "/tmp/email.html"],
      ["--aamm", "2612", "--publico", "guia", "--assunto", "x", "--corpo"],
      ["--aamm", "2612", "--publico", "conselho", "--assunto", "x", "--corpo", "/tmp/email.html"],
      ["--aamm", "2612", "--publico", "guia", "--assunto", "x", "--corpo", "/nao/existe.html"],
    ]) {
      const t = kitDeps();
      assert.equal(await runPublishManualDeBolsoKit(argv, t.deps), 2, argv.join(" "));
      assert.deepEqual(t.calls, []);
    }
  });
});

describe("#14647 — --push confere campo apoio_token e tokens da tag antes do rascunho", () => {
  const LINK_BODY = '<p><a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612">abrir</a></p>';
  const sub = (id: number, email: string, nivel: string, token: string | null): KitSub => ({
    id,
    email_address: email,
    state: "active",
    fields: { apoio_nivel: nivel, ...(token === null ? {} : { apoio_token: token }) },
  });
  const OK_SUBS = [sub(1, "Ana@x.com", "mantenedor", "tok1"), sub(2, "bia@x.com", "patrono", "tok2")];

  it("campo e tokens em dia: cria o rascunho, 0", async () => {
    const t = kitDeps({ body: LINK_BODY, subs: OK_SUBS, tagEmails: ["ana@x.com", "BIA@x.com"] });
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 0);
    assert.deepEqual(t.calls, ["checkGuide", "findTag tag-do-guia", "count", "listSubs", "listTag", "create", "reread"]);
  });

  it("campo apoio_token inexistente no Kit: 2, sem criar broadcast nem gravar estado", async () => {
    const subs = [sub(1, "ana@x.com", "mantenedor", null), sub(2, "bia@x.com", "patrono", null)];
    const t = kitDeps({ body: LINK_BODY, subs, tagEmails: ["ana@x.com", "bia@x.com"] });
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 2);
    assert.ok(!t.calls.includes("create"));
    assert.deepEqual(t.written, []);
    assert.match(t.logs.join("\n"), /custom field "apoio_token" não existe/);
  });

  it("membro da tag no nível do gate sem token: 2, nomeia o e-mail e manda rodar apoio-gate-tokens", async () => {
    const subs = [...OK_SUBS, sub(3, "caio@x.com", "mantenedor", "")];
    const t = kitDeps({ body: LINK_BODY, subs, tagEmails: ["ana@x.com", "caio@x.com"] });
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 2);
    assert.ok(!t.calls.includes("create"));
    assert.deepEqual(t.written, []);
    const msg = t.logs.join("\n");
    assert.ok(msg.includes("caio@x.com"));
    assert.match(msg, /apoio-gate-tokens\.ts --push/);
    assert.doesNotMatch(t.logs.filter((l) => l.startsWith("ERRO")).join("\n"), /sync-apoio-manual-de-bolso-tag-kit/);
  });

  // #14658: quem caiu de nível (ou não está ativo/listado) segue na tag até o
  // sync rodar; o apoio-gate-tokens.ts nunca grava token para ele, então mandar
  // rodá-lo trava o editor num laço. A recusa precisa mandar rodar o sync da tag.
  it("#14770: syncCommand é obrigatório, sem default de público", () => {
    const requiresSyncCommand: Parameters<typeof checkGateTokensReady> extends [unknown, unknown, string] ? true : false = true;
    assert.equal(requiresSyncCommand, true);
    assert.equal(checkGateTokensReady.length, 3);
  });

  for (const publico of ["guia", "hora-pratica"] as const) {
    it(`membro da tag fora do nível do gate (${publico}): 2, manda rodar o sync do próprio público`, async () => {
      const subs = [...OK_SUBS, sub(4, "duda@x.com", "assinante", "velho")];
      for (const falta of ["duda@x.com", "nunca-listado@x.com"]) {
        const t = kitDeps({ body: LINK_BODY, subs, tagEmails: ["ana@x.com", falta] });
        const argv = [...KIT_ARGV, "--push"];
        argv[3] = publico;
        assert.equal(await runPublishManualDeBolsoKit(argv, t.deps), 2, falta);
        assert.ok(!t.calls.includes("create"), falta);
        assert.deepEqual(t.written, [], falta);
        // Só a linha da recusa: o log informativo do dry-run cita o apoio-gate-tokens de propósito.
        const erro = t.logs.filter((l) => l.startsWith("ERRO")).join("\n");
        assert.ok(erro.includes(falta), falta);
        assert.ok(erro.includes(`sync-apoio-manual-de-bolso-tag-kit.ts --publico ${publico} --push`), falta);
        const outroPublico = publico === "guia" ? "hora-pratica" : "guia";
        assert.ok(!erro.includes(`--publico ${outroPublico}`), erro);
        assert.doesNotMatch(erro, /apoio-gate-tokens\.ts --push/, falta);
      }
    });
  }

  it("os dois grupos juntos: a recusa traz os dois comandos, cada um com o seu e-mail", () => {
    const subs = [...OK_SUBS, sub(3, "caio@x.com", "mantenedor", ""), sub(4, "duda@x.com", "assinante", "velho")];
    const r = checkGateTokensReady(subs, ["caio@x.com", "duda@x.com"], "SYNC-HORA");
    assert.equal(r.ok, false);
    const reason = r.ok ? "" : r.reason;
    const [fora, sem] = [reason.indexOf("duda@x.com"), reason.indexOf("caio@x.com")];
    assert.ok(fora >= 0 && sem >= 0);
    assert.ok(reason.indexOf("SYNC-HORA") > fora && reason.indexOf("SYNC-HORA") < sem, reason);
    assert.ok(reason.indexOf("apoio-gate-tokens.ts --push") > sem, reason);
  });

  it("corpo sem link do gate: não consulta tokens (convite sem link mágico segue livre)", async () => {
    const t = kitDeps({ subs: [], tagEmails: [] });
    assert.equal(await runPublishManualDeBolsoKit([...KIT_ARGV, "--push"], t.deps), 0);
    assert.ok(!t.calls.includes("listSubs"));
  });

  it("dry-run com link do gate: nada lido do Kit", async () => {
    const t = kitDeps({ body: LINK_BODY });
    assert.equal(await runPublishManualDeBolsoKit(KIT_ARGV, t.deps), 0);
    assert.deepEqual(t.calls, []);
  });

  it("checkGateTokensReady é pura e normaliza e-mail", () => {
    assert.deepEqual(checkGateTokensReady(OK_SUBS, [" ANA@X.COM "], "SYNC"), { ok: true });
    assert.equal(checkGateTokensReady(OK_SUBS, ["zeca@x.com"], "SYNC").ok, false);
  });
});

describe("#15910 — Manual de Bolso só com link (sem PDF no KV)", () => {
  it("Worker: sem a chave :pdf, a página não ganha o link 'Baixar o guia em PDF'", async () => {
    const res = await get(`/manual-de-bolso/2612?email=${CONSELHO}`, env({ pdf: null }));
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.match(body, /MARCADOR-DO-GUIA-PAGO/);
    assert.doesNotMatch(body, /Baixar o guia em PDF/);
    assert.doesNotMatch(body, /manual-de-bolso-pdf/);
  });

  it("Worker: com a chave :pdf o link segue injetado (regressão do modo antigo)", async () => {
    const body = await (await get(`/manual-de-bolso/2612?email=${CONSELHO}`)).text();
    assert.match(body, /Baixar o guia em PDF/);
  });

  it("#15975: a página só LISTA a chave :pdf, nunca baixa o PDF inteiro", async () => {
    const base = env();
    const gets: string[] = [];
    const e = {
      ...base,
      ARTICLES: {
        async get(k: string, type?: string) {
          gets.push(`${k}|${type ?? ""}`);
          return (base.ARTICLES as unknown as { get(k: string, t?: string): Promise<unknown> }).get(k, type);
        },
        list: (base.ARTICLES as unknown as { list: unknown }).list,
      },
    } as unknown as Env;
    listCalls.length = 0;
    const body = await (await get(`/manual-de-bolso/2612?email=${CONSELHO}`, e)).text();
    assert.match(body, /Baixar o guia em PDF/);
    assert.deepEqual(listCalls, ["manual-de-bolso:2612:pdf"]);
    assert.ok(!gets.some((g) => g.startsWith("manual-de-bolso:2612:pdf")), gets.join(","));
  });

  it("Worker: leitura da chave :pdf que falha não injeta link quebrado, e a página abre", async () => {
    const base = env();
    const e = {
      ...base,
      ARTICLES: {
        async get(k: string, type?: string) {
          return (base.ARTICLES as unknown as { get(k: string, t?: string): Promise<unknown> }).get(k, type);
        },
        async list() {
          throw new Error("KV fora do ar");
        },
      },
    } as unknown as Env;
    const res = await get(`/manual-de-bolso/2612?email=${CONSELHO}`, e);
    assert.equal(res.status, 200);
    assert.doesNotMatch(await res.text(), /Baixar o guia em PDF/);
  });

  it("Worker: /AAMM.pdf sem a chave redireciona para a página, com a credencial; sem gate não redireciona", async () => {
    const res = await get(`/manual-de-bolso/2612.pdf?email=${CONSELHO}`, env({ pdf: null }));
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("Location"), `/manual-de-bolso/2612?email=${CONSELHO}`);
    const semGate = await get(`/manual-de-bolso/2612.pdf?email=${CLUBE}`, env({ pdf: null }));
    assert.notEqual(semGate.status, 302);
  });

  it("pickManualDeBolsoFiles --sem-pdf: não exige nem devolve PDF", () => {
    assert.deepEqual(pickManualDeBolsoFiles(["guia.html", "guia.md"], { semPdf: true }), { html: "guia.html", pdf: null });
    assert.deepEqual(pickManualDeBolsoFiles(["guia.html", "x.pdf"], { semPdf: true }), { html: "guia.html", pdf: null });
    assert.throws(() => pickManualDeBolsoFiles(["guia.html"]), /\.pdf/);
    assert.throws(() => pickManualDeBolsoFiles(["a.html", "b.html"], { semPdf: true }), ManualDeBolsoInputError);
  });

  it("planManualDeBolsoUpload com pdf null: só a chave do HTML", () => {
    const ups = planManualDeBolsoUpload("2612", GUIA, null);
    assert.deepEqual(ups.map((u) => u.key), ["manual-de-bolso:2612"]);
    assert.throws(() => planManualDeBolsoUpload("2612", "<p>x</p>", null), /<\/body>/);
  });

  it("--push --sem-pdf: grava e relê só o HTML, nunca a chave :pdf", async () => {
    const t = kvDeps({ files: ["guia.html"] });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push", "--sem-pdf"], t.deps), 0);
    assert.deepEqual(t.calls, ["env", "upload manual-de-bolso:2612", "read manual-de-bolso:2612"]);
    assert.equal(JSON.parse(t.outs[0]).pdf_url, null);
  });

  it("--sem-pdf com --pdf-binario é entrada inválida (2)", async () => {
    const t = kvDeps({ files: ["guia.html"] });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--sem-pdf", "--pdf-binario"], t.deps), 2);
  });

  it("--check --sem-pdf: só o HTML basta; sem a flag a falta do PDF segue sendo 1", async () => {
    const kv = new Map([["manual-de-bolso:2612", "x"]]);
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--check", "--sem-pdf"], kvDeps({ kv }).deps), 0);
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--check"], kvDeps({ kv }).deps), 1);
  });
});

/**
 * test/publish-annual-kit-curto-18120.test.ts (#18120)
 *
 * O modo curto não leva o corpo dos temas nem cria página pública; o completo
 * segue igual. `fetch` é stub: nada sai para o Kit.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../scripts/publish-annual-kit.ts";
import { main as lintMain } from "../scripts/lint-annual-draft.ts";
import { contarFrases, lintEmailCurto, EMAIL_CURTO_REDES } from "../scripts/lib/anual/annual-email-curto.ts";

const TEXTO = { assunto: "A retrospectiva começa", preview: "Um tema por dia.", abertura: "O ano em episódios.", apoio: "O texto completo está na página dos apoiadores.", aprovado: true };

function draft(aniversario: boolean): string {
  const theme = (n: number) =>
    [`**TEMA ${n} | TEMA**`, "", `Título ${n}`, "", `CORPO-SECRETO-${n} com [fato](https://exemplo.com/${n}).`, "", "Segundo.", "", "O fio condutor:", "Fio.", ""].join("\n");
  return [
    "**ASSUNTO (3 OPÇÕES)**", "1. Um ano de IA", "2. Outro", "3. Mais um", "",
    "**PREVIEW**", "", "O que mudou.", "", "**INTRO**", "", "O ano foi assim.", "",
    ...(aniversario ? ["**ANIVERSÁRIO**", "", "Saíram 256 edições.", ""] : []),
    theme(1), theme(2), theme(3),
    "**PREVISÕES**", "", "1. Algo acontece.", "", "**PARA ENCERRAR**", "", "Até.", "",
  ].join("\n");
}

function writeConfig(root: string): void {
  const real = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
  writeFileSync(join(root, "platform.config.json"), JSON.stringify({ publishing: { ...real.publishing, series: { "retrospectiva-2026": serie } } }));
}

const serie = {
  nome: "Retrospectiva 2026", pasta: "p", export_prefix: "R", projeto_prefix: "r", horarios: ["15:00"],
  episodios: { "1": { tema: "Dano", data: "2027-01-10" }, "2": { tema: "Trabalho", data: "2027-01-11" } },
};

async function run(slug: string, flags: string[], texto: object = TEXTO, state?: object, rawDestaques?: object) {
  const root = mkdtempSync(join(tmpdir(), "anual-curto-18120-"));
  const dir = join(root, "data/annual", slug);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "draft.md"), draft(slug.endsWith("aniversario")));
  writeFileSync(join(dir, "email-curto.json"), JSON.stringify(texto));
  if (state) writeFileSync(join(dir, "_internal/05-published.json"), JSON.stringify(state));
  if (rawDestaques) {
    // Caches presentes e vazios: nenhuma edição tem URL pública.
    mkdirSync(join(root, "data/beehiiv-cache/posts"), { recursive: true });
    mkdirSync(join(root, "data/kit-cache/broadcasts"), { recursive: true });
    writeFileSync(join(dir, "_internal/raw-destaques.json"), JSON.stringify(rawDestaques));
  }
  writeConfig(root);

  const realFetch = globalThis.fetch;
  const realWrite = process.stderr.write.bind(process.stderr);
  const realKey = process.env.KIT_API_KEY;
  const bodies: Record<string, unknown>[] = [];
  const calls: string[] = [];
  let log = "";
  // Envelope `broadcast.id` (o único campo que o script exige):
  // https://developers.kit.com/api-reference/broadcasts/create-a-broadcast
  // Listagem de tags: https://developers.kit.com/api-reference/tags/list-tags
  globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
    const { pathname } = new URL(String(u));
    calls.push(`${init?.method ?? "GET"} ${pathname}`);
    if (init?.body) bodies.push(JSON.parse(String(init.body)));
    if (pathname.endsWith("/tags")) {
      const tags = { tags: [{ id: 99, name: "diaria-test-email" }], pagination: { has_next_page: false } };
      return new Response(JSON.stringify(tags), { status: 200, headers: { "content-type": "application/json" } });
    }
    // `send_at` nulo = rascunho:
    // https://developers.kit.com/api-reference/broadcasts/get-a-broadcast
    const broadcast = (init?.method ?? "GET") !== "GET" ? { id: 7 } : { id: 3, send_at: null, status: "draft" };
    return new Response(JSON.stringify({ broadcast }), { status: 201, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  process.env.KIT_API_KEY = "chave-falsa";
  process.stderr.write = ((c: string) => ((log += c), true)) as typeof process.stderr.write;
  try {
    await main(["--slug", slug, ...flags], root);
    const preview = join(dir, "_internal", flags.includes("--curto") ? "04-preview-curto.html" : "04-preview.html");
    return { bodies, calls, log, exitCode: process.exitCode, html: existsSync(preview) ? readFileSync(preview, "utf8") : "" };
  } finally {
    process.exitCode = 0;
    globalThis.fetch = realFetch;
    process.stderr.write = realWrite;
    if (realKey === undefined) delete process.env.KIT_API_KEY;
    else process.env.KIT_API_KEY = realKey;
    rmSync(root, { recursive: true, force: true });
  }
}

describe("publish-annual-kit --curto (#18120)", () => {
  it("rascunho só com temas, datas, redes e apoio, sem página pública", async () => {
    const r = await run("2026-janeiro", ["--curto"]);
    assert.equal(r.bodies.length, 1, r.log);
    const b = r.bodies[0]!;
    assert.equal(b.public, false);
    assert.equal(b.send_at, null);
    assert.equal(b.subject, TEXTO.assunto);
    const html = String(b.content);
    assert.doesNotMatch(html, /CORPO-SECRETO|Título 1|exemplo\.com/);
    assert.match(html, /10\/01<\/strong> · Dano/);
    assert.match(html, /11\/01<\/strong> · Trabalho/);
    assert.match(html, /apoia\.se\/diaria/);
    const hrefs = [...html.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]!);
    assert.equal(new Set(hrefs).size, hrefs.length);
    assert.equal(hrefs.length, EMAIL_CURTO_REDES.length + 1);
    assert.match(hrefs[0]!, /instagram/);
    assert.match(hrefs[1]!, /linkedin/);
  });

  it("texto não aprovado: não chama o Kit; o dry-run grava o preview", async () => {
    const texto = { ...TEXTO, aprovado: false };
    const r = await run("2026-janeiro", ["--curto", "--send-test"], texto);
    assert.equal(r.bodies.length, 0);
    assert.equal(r.exitCode, 1);
    const dry = await run("2026-janeiro", ["--curto", "--dry-run"], texto);
    assert.equal(dry.bodies.length, 0);
    assert.match(dry.html, /Dano/);
  });

  it("não sobrescreve um rascunho do modo completo", async () => {
    const r = await run("2026-janeiro", ["--curto"], TEXTO, { broadcast_id: 3 });
    assert.equal(r.bodies.length, 0);
    assert.equal(r.exitCode, 1);
  });

  it("recusa --curto com valor e slug de aniversário, sem chamar o Kit", async () => {
    for (const [slug, flags] of [["2026-aniversario", ["--curto", "true"]], ["2026-aniversario", ["--curto=true"]], ["2026-aniversario", ["--curto"]]] as const) {
      const r = await run(slug, [...flags]);
      assert.equal(r.bodies.length, 0, r.log);
      assert.equal(r.exitCode, 1);
    }
  });

  it("atualiza o rascunho curto existente sem criar página pública", async () => {
    const r = await run("2026-janeiro", ["--curto"], TEXTO, { broadcast_id: 3, modo: "curto" });
    assert.deepEqual(r.calls, ["GET /v4/broadcasts/3", "PATCH /v4/broadcasts/3"], r.log);
    assert.equal(r.bodies[0]!.public, false);
    assert.match(String(r.bodies[0]!.content), /Dano/);
  });

  it("--send-test com texto aprovado: rascunho e teste só para a tag, ambos sem página pública", async () => {
    const r = await run("2026-janeiro", ["--curto", "--send-test"]);
    assert.deepEqual(r.calls, ["POST /v4/broadcasts", "GET /v4/tags", "POST /v4/broadcasts"], r.log);
    const [draftBody, testBody] = r.bodies;
    assert.equal(draftBody!.send_at, null);
    assert.equal(testBody!.public, false);
    assert.equal(testBody!.subject, `[TESTE] ${TEXTO.assunto}`);
    assert.deepEqual(testBody!.subscriber_filter, [{ all: [{ type: "tag", ids: [99] }] }]);
    assert.equal(testBody!.content, draftBody!.content);
  });

  it("o modo completo não sobrescreve um rascunho curto", async () => {
    const r = await run("2026-aniversario", [], TEXTO, { broadcast_id: 3, modo: "curto" });
    assert.equal(r.bodies.length, 0, r.log);
    assert.equal(r.exitCode, 1);
    assert.match(r.log, /é do modo curto, não completo/);
  });

  it("lint: abreviação, inicial e minúscula depois do ponto não contam como fim de frase", () => {
    assert.equal(contarFrases("O Dr. Silva abriu o ano. Veja os temas."), 2);
    assert.equal(contarFrases("A Profa. Ana e J. K. Rowling falaram. Veja."), 2);
    assert.equal(contarFrases("Temas, p. ex. trabalho. diar.ia.br conta.  Veja."), 3);
    assert.equal(contarFrases("Um. Dois. 2027 começa!"), 3);
    // #18204: maiúscula isolada que fecha a frase não é inicial.
    assert.equal(contarFrases("O plano B. Depois C. Fim aqui."), 3);
    assert.equal(contarFrases("Falamos da rede X. Veja os temas. Boa leitura."), 3);
    assert.equal(contarFrases("J. Biden falou de J. Lo. George W. Bush (J. K.) ouviu."), 2);
    assert.deepEqual(lintEmailCurto({ ...TEXTO, abertura: "O Dr. Silva abriu o ano. Veja os temas." }, [{ episodio: 1, tema: "x", data: "2027-01-10" }]), []);
  });

  it("CLI do lint com --curto: 0 íntegro, 1 reprovado, 2 sem o texto", () => {
    const root = mkdtempSync(join(tmpdir(), "anual-lint-curto-18120-"));
    const dir = join(root, "data/annual/2026-janeiro");
    mkdirSync(dir, { recursive: true });
    writeConfig(root);
    const realOut = process.stdout.write.bind(process.stdout);
    const realErr = process.stderr.write.bind(process.stderr);
    const codes: unknown[] = [];
    const lint = () => {
      process.exitCode = 0;
      lintMain(["--curto", "--slug", "2026-janeiro"], root);
      codes.push(process.exitCode);
    };
    // O runner do node escreve no stdout entre testes, então o stub vale só no trecho síncrono.
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      lint();
      writeFileSync(join(dir, "email-curto.json"), JSON.stringify(TEXTO));
      lint();
      writeFileSync(join(dir, "email-curto.json"), JSON.stringify({ ...TEXTO, apoio: "" }));
      lint();
    } finally {
      process.exitCode = 0;
      process.stdout.write = realOut;
      process.stderr.write = realErr;
      rmSync(root, { recursive: true, force: true });
    }
    assert.deepEqual(codes, [2, 0, 1]);
  });

  it("lint: seta ou URL no tema", () => {
    assert.equal(lintEmailCurto(TEXTO, [{ episodio: 1, tema: "IA \u2192 x", data: "2027-01-10" }]).length, 1);
  });

  it("lint: tema ou data faltando e abertura longa", () => {
    const errors = lintEmailCurto({ ...TEXTO, abertura: "Um. Dois. Três." }, [{ episodio: 1, tema: null, data: null }]);
    assert.equal(errors.length, 3, errors.join("; "));
  });
});

describe("publish-annual-kit — modo completo não mudou (#18120)", () => {
  it("corpo inteiro, public: true, rascunho", async () => {
    const r = await run("2026-aniversario", []);
    assert.equal(r.bodies.length, 1, r.log);
    const b = r.bodies[0]!;
    assert.equal(b.public, true);
    assert.equal(b.send_at, null);
    assert.equal(b.subject, "Um ano de IA");
    assert.match(String(b.content), /CORPO-SECRETO-1/);
  });

  it("avisa destaque cuja edição não tem URL pública (semUrlEdicao)", async () => {
    const raw = { destaques: [{ url: "https://exemplo.com/1", edition: "261105" }] };
    const r = await run("2026-aniversario", ["--dry-run"], TEXTO, undefined, raw);
    assert.equal(r.bodies.length, 0);
    assert.match(r.log, /1 link\(s\) de destaque ficam na fonte, edição sem URL pública \(261105\)/);
  });
});

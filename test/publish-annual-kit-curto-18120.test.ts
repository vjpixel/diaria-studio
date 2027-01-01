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
import { lintEmailCurto, EMAIL_CURTO_REDES } from "../scripts/lib/anual/annual-email-curto.ts";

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

const serie = {
  nome: "Retrospectiva 2026", pasta: "p", export_prefix: "R", projeto_prefix: "r", horarios: ["15:00"],
  episodios: { "1": { tema: "Dano", data: "2027-01-10" }, "2": { tema: "Trabalho", data: "2027-01-11" } },
};

async function run(slug: string, flags: string[], texto: object = TEXTO, state?: object) {
  const root = mkdtempSync(join(tmpdir(), "anual-curto-18120-"));
  const dir = join(root, "data/annual", slug);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "draft.md"), draft(slug.endsWith("aniversario")));
  writeFileSync(join(dir, "email-curto.json"), JSON.stringify(texto));
  if (state) writeFileSync(join(dir, "_internal/05-published.json"), JSON.stringify(state));
  const real = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
  writeFileSync(join(root, "platform.config.json"), JSON.stringify({ publishing: { ...real.publishing, series: { "retrospectiva-2026": serie } } }));

  const realFetch = globalThis.fetch;
  const realWrite = process.stderr.write.bind(process.stderr);
  const realKey = process.env.KIT_API_KEY;
  const bodies: Record<string, unknown>[] = [];
  let log = "";
  // Envelope `broadcast.id` (o único campo que o script exige):
  // https://developers.kit.com/api-reference/broadcasts/create-a-broadcast
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    if (init?.body) bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ broadcast: { id: 7 } }), { status: 201, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  process.env.KIT_API_KEY = "chave-falsa";
  process.stderr.write = ((c: string) => ((log += c), true)) as typeof process.stderr.write;
  try {
    await main(["--slug", slug, ...flags], root);
    const preview = join(dir, "_internal/04-preview.html");
    return { bodies, log, exitCode: process.exitCode, html: existsSync(preview) ? readFileSync(preview, "utf8") : "" };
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
});

/**
 * test/publish-annual-kit-agendado-18197.test.ts (#18197, #18200)
 *
 * Rodar de novo com o broadcast agendado ou enviado não pode escrever nele
 * (o PATCH zera o agendamento, #6181). `fetch` é stub: nada sai para o Kit.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classificarBroadcast, main } from "../scripts/publish-annual-kit.ts";
import { parseAnnualDraft, textCharCount } from "../scripts/lib/anual/annual-parse.ts";
import { renderAnnualWebPage } from "../scripts/lib/anual/annual-web-render.ts";

const FUTURO = "2999-01-10T09:00:00Z";
const STATE = { slug: "x", broadcast_id: 3, subject: "Assunto antigo", status: "draft", test_broadcast_ids: [] };

const DRAFT = [
  "**ASSUNTO (3 OPÇÕES)**", "1. Um ano de IA", "2. Outro", "3. Mais um", "",
  "**PREVIEW**", "", "O que mudou.", "", "**INTRO**", "", "O ano foi assim.", "",
  "**ANIVERSÁRIO**", "", "Saíram 256 edições.", "",
  ...[1, 2, 3].flatMap((n) => [`**TEMA ${n} | TEMA**`, "", `Título ${n}`, "", "Corpo.", "", "O fio condutor:", "Fio.", ""]),
  "**PREVISÕES**", "", "1. Algo acontece.", "", "**PARA ENCERRAR**", "", "Até.", "",
].join("\n");

const TEXTO = { assunto: "A retrospectiva começa", preview: "Um tema por dia.", abertura: "O ano em episódios.", apoio: "O texto completo está na página dos apoiadores.", aprovado: true };

const serie = {
  nome: "Retrospectiva 2026", pasta: "p", export_prefix: "R", projeto_prefix: "r", horarios: ["15:00"],
  episodios: { "1": { tema: "Dano", data: "2027-01-10" } },
};

/** Resposta do GET: https://developers.kit.com/api-reference/broadcasts/get-a-broadcast
 *  (`send_at` obrigatório e anulável; `status` opcional, sem enum). */
async function run(flags: string[], live: object | 404, slug = "2026-aniversario", seed?: string, patchThrows = false) {
  const curto = flags.includes("--curto");
  const root = mkdtempSync(join(tmpdir(), "anual-agendado-18197-"));
  const internal = join(root, "data/annual", slug, "_internal");
  mkdirSync(internal, { recursive: true });
  writeFileSync(join(internal, "../draft.md"), DRAFT);
  writeFileSync(join(internal, "../email-curto.json"), JSON.stringify(TEXTO));
  writeFileSync(join(internal, "05-published.json"), JSON.stringify({ ...STATE, modo: curto ? "curto" : "completo" }));
  if (seed !== undefined) writeFileSync(join(internal, "04-preview.html"), seed);
  const real = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
  writeFileSync(join(root, "platform.config.json"), JSON.stringify({ publishing: { ...real.publishing, series: { "retrospectiva-2026": serie } } }));

  const saved = { fetch: globalThis.fetch, err: process.stderr.write, out: process.stdout.write, key: process.env.KIT_API_KEY };
  const calls: string[] = [];
  let log = "";
  const json = (body: object, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
    const { pathname } = new URL(String(u));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${pathname}`);
    // https://developers.kit.com/api-reference/tags/list-tags
    if (pathname.endsWith("/tags")) return json({ tags: [{ id: 99, name: "diaria-test-email" }], pagination: { has_next_page: false } });
    if (method === "PATCH" && patchThrows) throw new Error("timeout simulado");
    if (method !== "GET") return json({ broadcast: { id: method === "POST" ? 8 : 3 } }, 201);
    if (live === 404) return json({ errors: ["Not Found"] }, 404);
    return json({ broadcast: { id: 3, ...live } });
  }) as typeof fetch;
  process.env.KIT_API_KEY = "chave-falsa";
  process.stderr.write = ((c: string) => ((log += c), true)) as typeof process.stderr.write;
  try {
    let erro = "";
    await main(["--slug", slug, ...flags], root).catch((e: Error) => { erro = e.message; });
    const read = (f: string) => (existsSync(join(internal, f)) ? readFileSync(join(internal, f), "utf8") : null);
    return {
      calls, log, erro, exitCode: process.exitCode,
      state: JSON.parse(read("05-published.json")!),
      preview: read("04-preview.html"), previewCurto: read("04-preview-curto.html"),
    };
  } finally {
    process.exitCode = 0;
    globalThis.fetch = saved.fetch;
    process.stderr.write = saved.err;
    process.stdout.write = saved.out;
    if (saved.key === undefined) delete process.env.KIT_API_KEY;
    else process.env.KIT_API_KEY = saved.key;
    rmSync(root, { recursive: true, force: true });
  }
}

const GET = "GET /v4/broadcasts/3";
const MODOS = [["completo", [], "2026-aniversario"], ["curto", ["--curto"], "2026-janeiro"]] as const;

describe("broadcast agendado ou enviado (#18197)", () => {
  for (const [modo, flags, slug] of MODOS) {
    it(`${modo}: agendado recusa sem PATCH nem escrita local`, async () => {
      const r = await run([...flags], { send_at: FUTURO, status: "scheduled" }, slug);
      assert.deepEqual(r.calls, [GET], r.log);
      assert.equal(r.exitCode, 5);
      assert.equal(r.state.subject, "Assunto antigo");
      assert.equal(r.preview, null);
      assert.equal(r.previewCurto, null);
      assert.match(r.log, /--atualizar-agendado/);
    });

    it(`${modo}: --atualizar-agendado faz o PATCH e manda reagendar`, async () => {
      const r = await run([...flags, "--atualizar-agendado"], { send_at: FUTURO }, slug);
      assert.deepEqual(r.calls, [GET, "PATCH /v4/broadcasts/3"], r.log);
      assert.match(r.log, /REAGENDE/);
    });

    it(`${modo}: já enviado recusa mesmo com a flag e com --send-test`, async () => {
      const r = await run([...flags, "--atualizar-agendado", "--send-test"], { send_at: "2020-01-10T09:00:00Z", status: "completed" }, slug);
      assert.deepEqual(r.calls, [GET], r.log);
      assert.equal(r.exitCode, 5);
    });

    it(`${modo}: --send-test com agendado só cria o broadcast de teste`, async () => {
      const r = await run([...flags, "--send-test"], { send_at: FUTURO, status: "scheduled" }, slug);
      assert.deepEqual(r.calls, [GET, "GET /v4/tags", "POST /v4/broadcasts"], r.log);
      assert.deepEqual(r.state.test_broadcast_ids, [8]);
      assert.equal(r.state.subject, "Assunto antigo");
    });
  }

  it("abortado: a recusa diz como recomeçar; enviado e em envio não (#18204)", async () => {
    const a = await run(["--atualizar-agendado"], { send_at: null, status: "aborted" });
    assert.deepEqual(a.calls, [GET], a.log);
    assert.equal(a.exitCode, 5);
    assert.match(a.log, /apague .*05-published\.json e rode de novo/);
    for (const status of ["completed", "sending"]) {
      const r = await run([], { send_at: null, status });
      assert.equal(r.exitCode, 5);
      assert.doesNotMatch(r.log, /apague/);
    }
  });

  it("--atualizar-agendado com PATCH que lança ainda manda reagendar (#18204)", async () => {
    const r = await run(["--atualizar-agendado"], { send_at: FUTURO }, "2026-aniversario", undefined, true);
    assert.match(r.erro, /timeout simulado/);
    assert.match(r.log, new RegExp(`ATENÇÃO: REAGENDE o broadcast 3 .*estava em ${FUTURO}`));
    const draft = await run([], { send_at: null, status: "draft" }, "2026-aniversario", undefined, true);
    assert.match(draft.erro, /timeout simulado/);
    assert.doesNotMatch(draft.log, /REAGENDE/);
  });

  it("leitura que falha recusa (fail-closed), mesmo com a flag", async () => {
    for (const live of [404, {}] as const) {
      const r = await run(["--atualizar-agendado"], live);
      assert.deepEqual(r.calls, [GET], r.log);
      assert.equal(r.exitCode, 5);
    }
  });

  it("rascunho segue atualizando", async () => {
    const r = await run([], { send_at: null, status: "draft" });
    assert.deepEqual(r.calls, [GET, "PATCH /v4/broadcasts/3"], r.log);
  });

  it("classificação: o horário decide quando o status falta ou é desconhecido", () => {
    const agora = new Date("2027-01-01T00:00:00Z");
    const estado = (b: object) => classificarBroadcast(b, agora).estado;
    assert.equal(estado({ send_at: FUTURO }), "agendado");
    assert.equal(estado({ send_at: FUTURO, status: "queued" }), "agendado");
    assert.equal(estado({ send_at: null, status: "scheduled" }), "agendado");
    assert.equal(estado({ send_at: null }), "rascunho");
    assert.equal(estado({ send_at: "2026-12-31T00:00:00Z", status: "draft" }), "fechado");
    for (const status of ["completed", "sending", "aborted"]) assert.equal(estado({ send_at: null, status }), "fechado");
    assert.equal(estado({ send_at: "amanhã" }), "ilegivel");
    assert.equal(estado({}), "ilegivel");
  });
});

describe("achados do review (#18200)", () => {
  it("--curto --dry-run não sobrescreve o preview do e-mail completo", async () => {
    const r = await run(["--curto", "--dry-run"], 404, "2026-janeiro", "COMPLETO");
    assert.equal(r.preview, "COMPLETO");
    assert.match(r.previewCurto!, /Dano/);
    assert.deepEqual(r.calls, []);
  });

  it("URL com parênteses não é cortada na contagem, no <title> nem no alt", () => {
    const link = "[t](https://a.com/b_(c))";
    assert.equal(textCharCount(link), 1);
    const draft = parseAnnualDraft(DRAFT.replace("Título 1", `Título ${link}`).replace("Um ano de IA", `Ano ${link}`));
    const { html } = renderAnnualWebPage(draft, { windowLabel: "2026", tipo: "aniversario", images: { 1: "https://img.example/1.jpg" } });
    assert.match(html, /alt="Título t"/);
    assert.match(html, /<title>Ano t<\/title>/);
  });
});

/**
 * #14537, fatia 2 — a página de preferências no Worker `diaria-artigos`, o
 * link no rodapé dos e-mails do apoio e o relatório de opt-outs.
 *
 * O cenário da issue ponta a ponta: a pessoa do piloto abre o link do rodapé,
 * desmarca um e-mail, e o próximo sync daquele e-mail lê a escolha no mesmo
 * formato que a página gravou (sem isso, a página gravaria algo que nenhum
 * sync respeita). Mais os guards: GET nunca grava, token fora do piloto não
 * grava, e o rodapé só aparece com o piloto ligado e só para quem tem token.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTrackedKvNamespace } from "./_helpers/make-tracked-kv.ts";
import {
  visibleApoioEmailKinds,
  APOIO_PREF_PAGE_ORIGIN,
  APOIO_PREF_PAGE_PATH,
  KIT_PREF_TOKEN_MERGE_TAG,
  appendApoioPrefFooter,
  buildApoioPrefFooterHtml,
  computePrefToken,
  isUnsubstitutedPrefToken,
  maskEmail,
  prefRecordKvKey,
  prefTokenKvKey,
  prefEmailHash,
} from "../scripts/lib/shared/apoio-preferencias.ts";
import {
  optOutHashesFor,
  readOptOutReport,
  readPrefStore,
  withApoioPrefFooter,
  type PrefStoreDeps,
} from "../scripts/lib/apoio-preferencias-store.ts";
import { handlePreferenciasGet, handlePreferenciasPost, prefTokenGuardError } from "../workers/artigos/src/preferencias.ts";
import worker, { type Env } from "../workers/artigos/src/index.ts";
import { renderStackEmail } from "../scripts/lib/circle-stack-email-render.ts";
import { EMAIL_DARK_MODE_ENABLED } from "../scripts/lib/shared/email-dark-mode.ts";
import { formatOptOutReport, main as relatorioMain } from "../scripts/apoio-preferencias-relatorio.ts";
import { resolveStackEmailPaths, runCircleStackEmail, type StackEmailDeps } from "../scripts/publish-circle-stack-email-kit.ts";
import { buildTagFilter, type CreateBroadcastInput } from "../scripts/lib/kit-broadcasts.ts";
import { resolveWeeklyLinkedinCycle } from "../scripts/lib/weekly-linkedin-cycle.ts";
import type { CircleStackSelection } from "../scripts/lib/circle-stack-render.ts";
import { renderClaudeSemanalEmail, resolveClaudeSemanalWeek, type ClaudeSemanalDraft } from "../scripts/lib/claude-semanal.ts";
import { draftToEmailApoiadoresKit } from "../scripts/lib/mensal/monthly-apoiadores-kit-render.ts";

const ROOT = join(import.meta.dirname, "..");
const SECRET = "segredo-de-teste";
const EMAIL = "Patrono.Nucleo@Example.com";

async function seededKv(email = EMAIL) {
  const token = await computePrefToken(SECRET, email);
  const POLL = makeTrackedKvNamespace({ [prefTokenKvKey(token)]: email.toLowerCase() });
  return { POLL, token, env: { POLL } };
}

// #15389: o que a página mostra com o Worker padrão (PREF_DIARIA_ATIVA != "1"),
// ou seja, todos os kinds menos a diária.
const MOSTRADOS = visibleApoioEmailKinds({ diariaAtiva: false });

function formPost(
  token: string,
  receber: string[],
  enviado = true,
  mostrados: readonly string[] = MOSTRADOS,
): Request {
  const body = new URLSearchParams();
  if (enviado) body.set("enviado", "1");
  for (const k of mostrados) body.append("mostrado", k);
  for (const k of receber) body.append("receber", k);
  return new Request(`https://especial.diar.ia.br/preferencias?t=${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
}

/** O que os syncs usam para ler o store, por cima do KV fake da página. */
function storeDepsFrom(POLL: { _map: Map<string, string> }): PrefStoreDeps {
  return {
    listKeys: async (prefix) => [...POLL._map.keys()].filter((k) => k.startsWith(prefix)),
    getText: async (key) => POLL._map.get(key) ?? null,
  };
}

describe("página /preferencias no Worker (#14537)", () => {
  it("cenário da issue: desmarcar um e-mail na página vira opt-out que o sync daquele e-mail lê", async () => {
    const { POLL, token, env } = await seededKv();
    const res = await handlePreferenciasPost(
      formPost(token, ["retrospectiva", "stack", "guia", "hora-pratica"]),
      env,
      () => new Date("2026-12-02T10:00:00Z"),
    );
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Escolhas salvas/);

    const raw = POLL._map.get(await prefRecordKvKey(EMAIL));
    assert.deepEqual(JSON.parse(raw!), { optouts: ["claude-semanal"], updated_at: "2026-12-02T10:00:00.000Z" });

    const snapshot = await readPrefStore(storeDepsFrom(POLL));
    const hash = await prefEmailHash(EMAIL);
    assert.ok(optOutHashesFor(snapshot, "claude-semanal").has(hash));
    assert.ok(!optOutHashesFor(snapshot, "stack").has(hash));
  });

  it("#14648: a caixa do Manual de Bolso avisa que desmarcar tira o link do guia", async () => {
    const { token, env } = await seededKv();
    const res = await handlePreferenciasGet(new Request(`https://especial.diar.ia.br/preferencias?t=${token}`), env);
    const html = await res.text();
    const caixaGuia = html.slice(html.indexOf('value="guia"'));
    assert.ok(html.includes('value="guia"'));
    assert.match(caixaGuia.slice(0, 400), /link que abre o guia/);
    assert.match(caixaGuia.slice(0, 400), /deixa de receber esse link/);
  });

  it("aula ao vivo (Hora Prática): a caixa aparece no GET e desmarcá-la grava o opt-out que o sync dela lê", async () => {
    const { POLL, token, env } = await seededKv();
    const get = await handlePreferenciasGet(new Request(`https://especial.diar.ia.br/preferencias?t=${token}`), env);
    const html = await get.text();
    assert.match(html, /value="hora-pratica" checked>/, "sem registro, a caixa vem marcada");
    const caixa = html.slice(html.indexOf('value="hora-pratica"'));
    assert.match(caixa.slice(0, 400), /Hora Prática/);
    assert.match(caixa.slice(0, 400), /aula ao vivo/);

    const post = await handlePreferenciasPost(
      formPost(token, ["retrospectiva", "claude-semanal", "stack", "guia"]),
      env,
      () => new Date("2026-12-02T11:00:00Z"),
    );
    assert.equal(post.status, 200);
    assert.deepEqual(JSON.parse(POLL._map.get(await prefRecordKvKey(EMAIL))!).optouts, ["hora-pratica"]);
    const snapshot = await readPrefStore(storeDepsFrom(POLL));
    assert.ok(optOutHashesFor(snapshot, "hora-pratica").has(await prefEmailHash(EMAIL)));
    assert.ok(!optOutHashesFor(snapshot, "guia").has(await prefEmailHash(EMAIL)));

    // E o GET seguinte mostra a caixa desmarcada.
    const depois = await (await handlePreferenciasGet(new Request(`https://especial.diar.ia.br/preferencias?t=${token}`), env)).text();
    assert.match(depois, /value="hora-pratica">/);
  });

  it("registro gravado antes da Hora Prática existir: o GET mostra a caixa dela marcada (default = recebe)", async () => {
    const { POLL, token, env } = await seededKv();
    await POLL.put(
      await prefRecordKvKey(EMAIL),
      JSON.stringify({ optouts: ["retrospectiva", "claude-semanal", "stack", "guia"], updated_at: "2026-12-01T10:00:00.000Z" }),
    );
    const html = await (await handlePreferenciasGet(new Request(`https://especial.diar.ia.br/preferencias?t=${token}`), env)).text();
    assert.match(html, /value="hora-pratica" checked>/);
    assert.match(html, /value="guia">/);
  });

  it("GET mostra as caixas pelo estado gravado e nunca grava (scanner de link)", async () => {
    const { POLL, token, env } = await seededKv();
    await POLL.put(await prefRecordKvKey(EMAIL), JSON.stringify({ optouts: ["stack"], updated_at: "x" }));
    const before = [...POLL._map];
    const res = await handlePreferenciasGet(new Request(`https://especial.diar.ia.br/preferencias?t=${token}`), env);
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    assert.deepEqual([...POLL._map], before);
    for (const k of MOSTRADOS) assert.ok(body.includes(`value="${k}"`), `caixa de ${k}`);
    assert.match(body, /value="stack">/);
    assert.match(body, /value="retrospectiva" checked>/);
    assert.match(body, /name="enviado" value="1"/);
    assert.ok(body.includes(`action="${APOIO_PREF_PAGE_PATH}?t=${token}"`));
    assert.ok(body.includes("pa***@example.com"));
    assert.ok(!body.toLowerCase().includes("patrono.nucleo@"), "a página nunca mostra o e-mail inteiro");
    assert.doesNotMatch(body, /→|←/);
  });

  it("desmarcar tudo é escolha legítima, mas POST sem o campo do formulário não grava", async () => {
    const { POLL, token, env } = await seededKv();
    const semForm = await handlePreferenciasPost(formPost(token, [], false), env);
    assert.equal(semForm.status, 400);
    assert.equal(POLL._map.has(await prefRecordKvKey(EMAIL)), false);

    const tudo = await handlePreferenciasPost(formPost(token, []), env);
    assert.equal(tudo.status, 200);
    assert.deepEqual(JSON.parse(POLL._map.get(await prefRecordKvKey(EMAIL))!).optouts, [...MOSTRADOS]);
  });

  it("valor desconhecido no form é ignorado, nunca vira opt-out de algo que a página não mostrou", async () => {
    const { POLL, token, env } = await seededKv();
    await handlePreferenciasPost(formPost(token, ["retrospectiva", "claude-semanal", "stack", "guia", "hora-pratica", "diaria"]), env);
    assert.deepEqual(JSON.parse(POLL._map.get(await prefRecordKvKey(EMAIL))!).optouts, []);
  });

  it("kind que a página não mostrou nunca vira opt-out e o opt-out anterior dele fica (#14679 item 6)", async () => {
    const { POLL, token, env } = await seededKv();
    // Escolha anterior: saiu da aula ao vivo.
    await handlePreferenciasPost(formPost(token, ["retrospectiva", "claude-semanal", "stack", "guia"]), env);
    // Página "antiga" mostrou só 3 caixas e a pessoa desmarcou o stack: guia
    // (não mostrado) não vira opt-out, hora-pratica (não mostrado) segue fora.
    const r = await handlePreferenciasPost(
      formPost(token, ["retrospectiva", "claude-semanal"], true, ["retrospectiva", "claude-semanal", "stack"]),
      env,
    );
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(POLL._map.get(await prefRecordKvKey(EMAIL))!).optouts, ["stack", "hora-pratica"]);
  });

  it("POST sem o campo mostrado (página do Worker antigo) não grava e pede para recarregar (#14679 item 6)", async () => {
    const { POLL, token, env } = await seededKv();
    const r = await handlePreferenciasPost(formPost(token, ["stack"], true, []), env);
    assert.equal(r.status, 409);
    assert.match(await r.text(), /Recarregue/);
    assert.equal(POLL._map.has(await prefRecordKvKey(EMAIL)), false);
  });

  it("a página manda um campo mostrado por caixa exibida (#14679 item 6)", async () => {
    const { token, env } = await seededKv();
    const body = await (await handlePreferenciasGet(new Request(`https://especial.diar.ia.br/preferencias?t=${token}`), env)).text();
    for (const k of MOSTRADOS) assert.ok(body.includes(`name="mostrado" value="${k}"`), `falta mostrado ${k}`);
  });

  for (const method of ["GET", "POST"] as const) {
    it(`${method}: token fora do piloto, merge tag crua e token malformado não gravam nada`, async () => {
      const { POLL, env } = await seededKv();
      const before = [...POLL._map];
      const fora = await computePrefToken(SECRET, "comunidade@example.com");
      for (const [token, status, msg] of [
        [fora, 403, /não é reconhecido/],
        [KIT_PREF_TOKEN_MERGE_TAG, 400, /tag de e-mail não resolvida/],
        ["xyz", 400, /malformado/],
      ] as const) {
        const req =
          method === "GET"
            ? new Request(`https://x/preferencias?t=${encodeURIComponent(token)}`)
            : formPost(encodeURIComponent(token), ["stack"]);
        const res = await (method === "GET" ? handlePreferenciasGet(req, env) : handlePreferenciasPost(req, env));
        assert.equal(res.status, status, `${token}`);
        assert.match(await res.text(), msg);
      }
      assert.deepEqual([...POLL._map], before);
    });
  }

  it("sem ?t= é 400 com a mensagem de link sem identificação", () => {
    assert.match(prefTokenGuardError(null) ?? "", /falta a identificação/);
    assert.equal(isUnsubstitutedPrefToken("{{ subscriber.pref_token }}"), true);
    assert.equal(isUnsubstitutedPrefToken("a".repeat(24)), false);
  });

  it("o roteador do Worker entrega /preferencias às rotas novas (GET e POST)", async () => {
    const { POLL, token } = await seededKv();
    const env = {
      POLL,
      ASSETS: { fetch: async () => new Response("asset", { status: 404 }) },
      ARTIGOS_APOIO_NIVEL: makeTrackedKvNamespace(),
      COOKIE_HMAC_SECRET: "c",
    } as unknown as Env;
    const get = await worker.fetch(new Request(`https://especial.diar.ia.br/preferencias?t=${token}`), env);
    assert.equal(get.status, 200);
    assert.match(await get.text(), /Seus e-mails do apoio/);
    const post = await worker.fetch(formPost(token, ["stack"]), env);
    assert.equal(post.status, 200);
    assert.ok(POLL._map.has(await prefRecordKvKey(EMAIL)));
  });

  it("maskEmail não expõe o endereço inteiro", () => {
    assert.equal(maskEmail(" Ana.Silva@Exemplo.com "), "an***@exemplo.com");
    assert.equal(maskEmail("ab@x.com"), "a***@x.com");
    assert.equal(maskEmail("semarroba"), "***");
  });
});

// ── link no rodapé dos e-mails do apoio ────────────────────────────────────

const CYCLE = resolveWeeklyLinkedinCycle("261109")!.cycle;
function selection(): CircleStackSelection {
  return {
    cycle: CYCLE,
    contentWindow: ["261102", "261103", "261104", "261105", "261106"],
    destaques: [
      {
        editionDate: "261102",
        url: "https://openai.com/index/anuncio",
        title: "Modelo novo chega com preço menor",
        body: "A OpenAI lançou um modelo. Ele custa menos.",
        why: "Muda a conta de quem constrói.",
        destaqueN: 1,
      },
    ],
    lancamentos: [],
    useMelhor: [],
    radar: [
      {
        editionDate: "261103",
        url: "https://exemplo.com.br/noticia",
        title: "Cursor ganha agentes em segundo plano",
        body: "texto da newsletter",
        why: "",
        stackNote: "Agora o agente roda em segundo plano.",
      },
    ],
    weeklyEditions: [{ editionDate: "261104", url: "https://diar.ia.br/p/edicao-x", destaques: ["Outro assunto"] }],
    video: { title: "Vídeo da semana", url: "https://www.youtube.com/watch?v=abc", editionDate: "261102" },
  };
}

describe("rodapé de preferências nos e-mails do apoio (#14537)", () => {
  it("o bloco é Liquid condicional ao pref_token e aponta para a página com a merge tag", () => {
    const block = buildApoioPrefFooterHtml();
    assert.ok(block.startsWith("{% if subscriber.pref_token != blank %}"));
    assert.ok(block.endsWith("{% endif %}"));
    assert.ok(block.includes(`href="${APOIO_PREF_PAGE_ORIGIN}${APOIO_PREF_PAGE_PATH}?t={{ subscriber.pref_token }}"`));
    assert.doesNotMatch(block, /→|←/);
  });

  it("piloto desligado: HTML intacto", () => {
    const html = renderStackEmail(selection()).html;
    assert.deepEqual(appendApoioPrefFooter(html, { enabled: false }), { html, placement: "skipped" });
  });

  it("piloto ligado: o bloco entra dentro do cartão do e-mail real da Stack, uma vez só", () => {
    const html = renderStackEmail(selection()).html;
    const out = appendApoioPrefFooter(html, { enabled: true });
    assert.equal(out.placement, "card");
    const at = out.html.indexOf("{% if subscriber.pref_token");
    const lastTable = out.html.lastIndexOf("</table>");
    const innerTable = out.html.lastIndexOf("</table>", lastTable - 1);
    assert.ok(at > 0 && at < innerTable, "dentro da tabela do cartão");
    assert.ok(at > out.html.indexOf("Obrigado por sustentar"), "depois do texto do rodapé existente");
    assert.deepEqual(appendApoioPrefFooter(out.html, { enabled: true }), { html: out.html, placement: "skipped" });
  });

  // Review da PR #14635: a posição "dentro do cartão" só era testada na Stack.
  function assertInsideCard(html: string, lastContent: string) {
    const out = appendApoioPrefFooter(html, { enabled: true });
    assert.equal(out.placement, "card");
    const at = out.html.indexOf("{% if subscriber.pref_token");
    const lastTable = out.html.lastIndexOf("</table>");
    const innerTable = out.html.lastIndexOf("</table>", lastTable - 1);
    assert.ok(at > 0 && at < innerTable, "dentro da tabela do cartão");
    assert.ok(at > out.html.lastIndexOf(lastContent, at), "depois do último conteúdo do cartão");
    assert.ok(out.html.lastIndexOf(lastContent) < at, "nenhum conteúdo do cartão depois do bloco");
    return out.html;
  }

  it("piloto ligado: o bloco entra dentro do cartão do e-mail real do Claude em Dia", () => {
    const items = Array.from({ length: 8 }, (_, i) => ({
      title: `Recurso novo ${i + 1}`,
      resumo: "O app ganhou um recurso.",
      como_usar: "Abra um projeto e ative o recurso.",
      url: `https://claude.com/blog/item-${i + 1}`,
    }));
    const d: ClaudeSemanalDraft = {
      week: "261129",
      subject: "Claude ganha memória nos projetos",
      subject_options: ["Claude ganha memória nos projetos"],
      intro: "A semana trouxe memória nos projetos.",
      sections: [
        { id: "lancamentos", items: items.slice(0, 4) },
        { id: "aprenda", items: items.slice(4) },
      ],
    };
    const footer = "Rodapé de teste do Claude em Dia.";
    const html = renderClaudeSemanalEmail(d, resolveClaudeSemanalWeek("261129", 0), { previewText: null, footerNote: footer }).html;
    assertInsideCard(html, footer);
  });

  it("piloto ligado: o bloco entra dentro do cartão da Retrospectiva real, com a cor do modo escuro", () => {
    const draft = [
      "**ASSUNTO (3 OPÇÕES)**", "1. Assunto", "", "**PREVIEW**", "", "Preview.", "",
      "**INTRO**", "", "Resumo do mês.", "",
      "**DESTAQUE 1 | BRASIL**", "", "Título do destaque", "", "Parágrafo com [fonte](https://exemplo.com/a).", "",
      "**PARA ENCERRAR**", "", "Até o mês que vem, com a diar.ia.br.",
    ].join("\n");
    const html = draftToEmailApoiadoresKit(draft, "Assunto", "2607").html;
    const out = assertInsideCard(html, "Até o mês que vem");
    // A Retrospectiva passa por markEmailDarkMode ANTES do rodapé entrar
    // (#13525): com o modo escuro ligado, o bloco precisa trazer as próprias
    // classes dm-*, senão o texto #171411 fica escuro sobre o cartão
    // escurecido no Mail do iOS. #14834: com ele desligado, nem a Retrospectiva
    // nem o bloco carregam regras ou classes de modo escuro.
    const block = out.slice(out.indexOf("{% if subscriber.pref_token"), out.indexOf("{% endif %}") + "{% endif %}".length);
    if (EMAIL_DARK_MODE_ENABLED) {
      assert.ok(out.includes(".dm-c-171411"), "a Retrospectiva emite as regras de modo escuro");
      assert.match(block, /<p [^>]*class="[^"]*dm-c-171411/);
      assert.match(block, /<a [^>]*class="[^"]*dm-c-00a0a0/);
    } else {
      assert.doesNotMatch(out, /dm-(c|bg|bd)-/);
      assert.doesNotMatch(out, /prefers-color-scheme/);
    }
  });

  it("HTML sem cartão (corpo livre do Manual de Bolso) cai antes do </body>, ou no fim", () => {
    const body = appendApoioPrefFooter("<html><body><p>oi</p></body></html>", { enabled: true });
    assert.equal(body.placement, "body");
    assert.match(body.html, /<p>oi<\/p>\{% if [\s\S]*\{% endif %\}\n<\/body>/);
    assert.equal(appendApoioPrefFooter("<p>oi</p>", { enabled: true }).placement, "end");
  });

  it("withApoioPrefFooter lê a config do repo: ligado desde 02/12/2026, o e-mail ganha o rodapé uma vez só", () => {
    const html = renderStackEmail(selection()).html;
    const out = withApoioPrefFooter(ROOT, html, () => {});
    assert.notEqual(out, html);
    assert.equal(out.split("{% if subscriber.pref_token != blank %}").length, 2);
    assert.equal(withApoioPrefFooter(ROOT, out, () => {}), out, "segunda passada não duplica");
  });

  it("os publicadores dos e-mails cobertos passam pelo rodapé", () => {
    for (const f of [
      "scripts/publish-circle-stack-email-kit.ts",
      "scripts/publish-claude-semanal-kit.ts",
      "scripts/render-monthly-apoiadores-kit.ts",
      "scripts/publish-manual-de-bolso-kit.ts",
    ]) {
      assert.match(readFileSync(join(ROOT, f), "utf8"), /withApoioPrefFooter\(/, f);
    }
  });

  it("e-mail da Stack com o piloto ligado: o broadcast criado leva o link com a merge tag intacta", async () => {
    const root = mkdtempSync(join(tmpdir(), "pref-stack-"));
    writeFileSync(
      join(root, "platform.config.json"),
      JSON.stringify({ kit_stack: { audience_tag: "apoio-stack" }, apoio_preferencias: { enabled: true, piloto_niveis: ["patrono"] } }),
    );
    const paths = resolveStackEmailPaths(root, "261109");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(paths.selectionPath, ".."), { recursive: true });
    writeFileSync(paths.selectionPath, JSON.stringify(selection()));
    const created: CreateBroadcastInput[] = [];
    const deps: Partial<StackEmailDeps> = {
      findTagId: async () => 42,
      countTagMembers: async () => 3,
      createBroadcast: async (input) => {
        created.push(input);
        return { id: 901 };
      },
      getBroadcast: async () => ({ subscriber_filter: buildTagFilter(42), status: "scheduled", send_at: "2026-11-09T09:05:00.000Z" }),
      deleteBroadcast: async () => {},
      resolveKitConfig: () => ({ ok: true, config: { apiKey: "k" } }) as ReturnType<StackEmailDeps["resolveKitConfig"]>,
      sleep: async () => {},
    };
    const res = await runCircleStackEmail({
      rootDir: root,
      dataRoot: root,
      publishMonday: "261109",
      mode: { kind: "send", force: false },
      log: () => {},
      now: () => new Date("2026-11-09T09:00:00.000Z"),
      deps,
    });
    assert.equal(res.kind, "enviado");
    assert.equal(created.length, 1);
    assert.ok(created[0].content.includes("?t={{ subscriber.pref_token }}"));
    assert.ok(created[0].content.includes("{% if subscriber.pref_token != blank %}"));
  });
});

// ── medição ────────────────────────────────────────────────────────────────

describe("relatório de opt-outs (#14537)", () => {
  it("conta por e-mail a partir do que a página gravou, com ilegíveis à parte", async () => {
    const POLL = makeTrackedKvNamespace({
      [await prefRecordKvKey("a@x.com")]: JSON.stringify({ optouts: ["stack", "claude-semanal"], updated_at: "t" }),
      [await prefRecordKvKey("b@x.com")]: JSON.stringify({ optouts: ["stack"], updated_at: "t" }),
      [await prefRecordKvKey("c@x.com")]: "{quebrado",
    });
    const report = await readOptOutReport(storeDepsFrom(POLL));
    assert.equal(report.total, 2);
    assert.deepEqual(report.porEmail, { retrospectiva: 0, "claude-semanal": 1, stack: 2, guia: 0, "hora-pratica": 0, semanal: 0, diaria: 0 });
    assert.equal(report.invalid.length, 1);

    const text = formatOptOutReport(report);
    assert.match(text, /Atualiza AI \| 2/);
    assert.match(text, /Registros ilegíveis \(.*opt-out.*\): 1/);
    assert.deepEqual(JSON.parse(await relatorioMain(["--json"], storeDepsFrom(POLL))).porEmail.stack, 2);
  });
});

// #15389 (review da PR #15413): os handlers com a diária LIGADA no Worker e o
// POST que traz `mostrado=diaria` com ela oculta.
describe("#15389 — handlers com PREF_DIARIA_ATIVA", () => {
  const COM_DIARIA = visibleApoioEmailKinds({ diariaAtiva: true });

  it("ligada: o GET mostra a caixa da diária e o POST grava o opt-out dela", async () => {
    const { POLL, token, env } = await seededKv();
    const on = { ...env, PREF_DIARIA_ATIVA: "1" };
    const html = await (await handlePreferenciasGet(new Request(`https://especial.diar.ia.br/preferencias?t=${token}`), on)).text();
    assert.match(html, /value="diaria"/);
    const receber = COM_DIARIA.filter((k) => k !== "diaria");
    await handlePreferenciasPost(formPost(token, receber, true, COM_DIARIA), on);
    assert.deepEqual(JSON.parse(POLL._map.get(await prefRecordKvKey(EMAIL))!).optouts, ["diaria"]);
  });

  it("desligada: o GET não mostra a diária e `mostrado=diaria` forjado não vira opt-out", async () => {
    const { POLL, token, env } = await seededKv();
    const html = await (await handlePreferenciasGet(new Request(`https://especial.diar.ia.br/preferencias?t=${token}`), env)).text();
    assert.doesNotMatch(html, /value="diaria"/);
    await handlePreferenciasPost(formPost(token, [...MOSTRADOS], true, COM_DIARIA), env);
    assert.deepEqual(JSON.parse(POLL._map.get(await prefRecordKvKey(EMAIL))!).optouts, []);
  });
});

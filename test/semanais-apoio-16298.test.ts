/**
 * test/semanais-apoio-16298.test.ts (#16298)
 *
 * Arquivo web do Atualiza AI e do Claude em Dia: o que vira edição, a limpeza do
 * HTML do e-mail, o gate por nível e a lista na página do apoiador.
 *
 * Forma dos broadcasts: `GET /v4/broadcasts` lido em 22/12/2026 (ids e assuntos
 * reais 27748756, 27610641 e 27748758; corpo encurtado, com o rodapé literal).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { RETROSPECTIVA_DO_MES_NIVEIS, APOIADOR_ALLOWLIST_KV_KEY } from "../scripts/build-apoiador-allowlist.ts";
import { APOIADOR_BENEFICIOS, BENEFICIO_SEMANAL } from "../scripts/lib/shared/apoiador-beneficios.ts";
import { apoioLevelKvKey } from "../scripts/lib/shared/apoio-level-verify.ts";
import { apoiadorConteudoKvKey, apoiadorTokenKvKey, type ApoiadorToken } from "../scripts/lib/shared/apoiador-token.ts";
import { MANUAL_DE_BOLSO_NIVEIS } from "../scripts/lib/shared/manual-de-bolso.ts";
import { SEMANAIS, parseSemanalIndex, semanalDataDoPath, semanalProdutoDoPath } from "../scripts/lib/shared/semanais-apoio.ts";
import { dataBrasilia, edicoesEnviadas, paginaDoEmail, syncSemanaisApoio, type SyncSemanaisDeps } from "../scripts/sync-semanais-apoio.ts";
import { GRUPO_NUCLEO_KV_KEY, grupoNucleoUrl, handleGet as apoiadorGet, type Env as ApoiadorEnv } from "../workers/apoiador/src/index.ts";
import { ARQUIVO_VISIVEIS, renderApoiadorPage } from "../workers/apoiador/src/pagina.ts";
import { handleGet as retroGet, type Env as RetroEnv } from "../workers/retrospectiva/src/index.ts";

const EMAIL = `<!doctype html>
<html lang="pt-BR">
<body style="margin:0;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">Exclusivo para apoiadores</div>
  <table><tr><td>
    <table><tr><td style="padding:36px;">
      <h1 style="margin:0">Nubank deixa assistentes lerem sua conta</h1>
      <p>Corpo da edição.</p>
      <p style="margin:28px 0 0;">Voc&ecirc; recebe este e-mail porque apoia a diar.ia.br a partir do Clube. Obrigado por sustentar o projeto.</p>
    {% if subscriber.pref_token != blank %}<p>Não quer receber? <a href="https://especial.diar.ia.br/preferencias?t={{ subscriber.pref_token }}">Escolha</a>.</p>{% endif %}
</td></tr></table>
  </td></tr></table>
</body>
</html>`;

const b = (id: number, subject: string, description: string, send_at: string, status = "completed") =>
  ({ id, subject, description, send_at, published_at: send_at, status }) as Parameters<typeof edicoesEnviadas>[1][number];

const ENVIADOS = [
  b(27748756, "Atualiza AI: Nubank deixa assistentes lerem sua conta", "diar.ia.br Stack — 26w51 (apoio Núcleo)", "2026-12-19T20:55:41Z"),
  b(27610641, "Stack da semana: Alibaba abre o Qwen 4", "diar.ia.br Stack — 26w50 (apoio Núcleo)", "2026-12-12T16:05:16Z"),
  b(27748758, "Claude em Dia: Claude Sheets chega a todos os planos", "diar.ia.br Claude na semana — 261220", "2026-12-20T11:00:00Z"),
];

function deps(over: Partial<SyncSemanaisDeps> = {}) {
  const kv = new Map<string, string>();
  const logs: string[] = [];
  const d: SyncSemanaisDeps = {
    listarEnviados: async () => ENVIADOS,
    lerConteudo: async () => EMAIL,
    lerKv: async (k) => kv.get(k) ?? null,
    gravarKv: async (k, v) => void kv.set(k, v),
    sleep: async () => {},
    log: (m) => logs.push(m),
    ...over,
  };
  return { d, kv, logs };
}

describe("#16298 — edições enviadas", () => {
  it("separa por produto, tira o nome do assunto e usa a data de Brasília", () => {
    assert.deepEqual(
      edicoesEnviadas("atualiza-ai", ENVIADOS).map((e) => [e.data, e.titulo, e.ciclo]),
      [
        ["261219", "Nubank deixa assistentes lerem sua conta", "26w51"],
        ["261212", "Alibaba abre o Qwen 4", "26w50"],
      ],
    );
    assert.deepEqual(edicoesEnviadas("claude-em-dia", ENVIADOS).map((e) => e.data), ["261220"]);
    assert.equal(dataBrasilia("2026-12-20T01:30:00Z"), "261219");
  });

  it("agendado, teste e envio de outro produto ficam fora; reenvio do ciclo substitui", () => {
    const d = "diar.ia.br Stack — 26w52 (apoio Núcleo)";
    const r = edicoesEnviadas("atualiza-ai", [
      b(1, "Atualiza AI: agendada", d, "2026-12-26T15:00:00Z", "scheduled"),
      b(2, "[teste] Atualiza AI: x", d, "2026-12-26T15:00:00Z"),
      b(3, "Edição diária", "diar.ia.br mensal apoiadores — 2611-12", "2026-12-26T15:00:00Z"),
      b(5, "Atualiza AI: corrigida", d, "2026-12-26T18:00:00Z"),
      b(4, "Atualiza AI: original", d, "2026-12-26T15:00:00Z"),
    ]);
    assert.deepEqual(r.map((e) => [e.broadcastId, e.titulo]), [[5, "corrigida"]]);
  });
});

describe("#16298 — página a partir do e-mail", () => {
  it("tira preheader, rodapé e link pessoal; põe noindex, título e data", () => {
    const p = paginaDoEmail("atualiza-ai", { data: "261219", titulo: "A & B" }, EMAIL);
    for (const fora of ["recebe este e-mail", "Exclusivo para apoiadores", "preferencias", "{{", "{%"]) assert.ok(!p.includes(fora), fora);
    assert.match(p, /name="robots" content="noindex, nofollow"/);
    assert.match(p, /<title>A &amp; B · Atualiza AI<\/title>/);
    assert.match(p, /Atualiza AI · 19\/12\/2026<\/p>\s*<h1/);
    assert.ok(p.includes("Corpo da edição."));
    assert.equal((p.match(/<td/g) ?? []).length, (p.match(/<\/td>/g) ?? []).length);
  });

  it("recusa HTML sem o rodapé esperado ou com merge tag no corpo", () => {
    const e = { data: "261219", titulo: "x" };
    assert.throws(() => paginaDoEmail("atualiza-ai", e, "<body><h1>x</h1></body>"), /rodapé/);
    assert.throws(() => paginaDoEmail("atualiza-ai", e, EMAIL.replace("<p>Corpo", '<span style="display: none">oculto</span><p>Corpo')), /preheader/);
    for (const p of ['<div style="visibility:hidden">Exclusivo para apoiadores</div>', '<div style="display:none">a<div>b</div>Exclusivo para apoiadores</div>']) {
      assert.throws(() => paginaDoEmail("atualiza-ai", e, EMAIL.replace(/<div style="display:none[^>]*>[^<]*<\/div>/, p)), /preheader/);
    }
    assert.throws(() => paginaDoEmail("atualiza-ai", e, EMAIL.replace("Corpo", "{{ subscriber.email_address }}")), /merge tag/);
  });
});

describe("#16298 — sincronização", () => {
  it("rodapé com 'Você' literal, como no Claude em Dia, também sai", () => {
    const p = paginaDoEmail("claude-em-dia", { data: "261220", titulo: "x" }, EMAIL.replace("Voc&ecirc;", "Você"));
    assert.ok(!p.includes("recebe este e-mail"));
    assert.ok(!p.includes("Claude em Dia · 20/12/2026"), "o e-mail já traz o nome");
  });

  it("índice ilegível é erro, não é regravado, e o outro produto segue", async () => {
    const { d, kv, logs } = deps();
    kv.set("semanal:atualiza-ai:index", "{");
    assert.deepEqual(await syncSemanaisApoio({ push: true }, d), { novas: 1, falhas: 1 });
    assert.equal(kv.get("semanal:atualiza-ai:index"), "{");
    assert.ok(logs.some((l) => /ilegível/.test(l)));
    const parcial = JSON.stringify([{ data: "261219" }, ...JSON.parse(INDICE(1))]);
    kv.set("semanal:atualiza-ai:index", parcial);
    assert.equal((await syncSemanaisApoio({ push: true }, d)).falhas, 1);
    assert.equal(kv.get("semanal:atualiza-ai:index"), parcial, "item malformado não some numa regravação");
  });

  it("Kit vazio com índice cheio, status ausente e duas edições na mesma data são falhas", async () => {
    const { d } = deps();
    await syncSemanaisApoio({ push: true }, d);
    assert.deepEqual(await syncSemanaisApoio({ push: true }, { ...d, listarEnviados: async () => [] }), { novas: 0, falhas: 2 });
    const semStatus = { ...ENVIADOS[0], status: undefined } as unknown as (typeof ENVIADOS)[number];
    const r1 = deps({ listarEnviados: async () => [semStatus, ENVIADOS[1]] });
    assert.deepEqual(await syncSemanaisApoio({ push: false }, r1.d), { novas: 1, falhas: 1 });
    const mesmoDia = b(9, "Atualiza AI: outra", "diar.ia.br Stack — 26w52 (apoio Núcleo)", ENVIADOS[0].send_at!);
    const r2 = deps({ listarEnviados: async () => [ENVIADOS[0], mesmoDia] });
    assert.deepEqual(await syncSemanaisApoio({ push: true }, r2.d), { novas: 1, falhas: 1 });
    assert.equal(parseSemanalIndex(r2.kv.get("semanal:atualiza-ai:index"))?.length, 1);
  });

  it("erro passageiro de leitura do KV é tentado de novo", async () => {
    let n = 0;
    const { d } = deps();
    const ler = d.lerKv;
    d.lerKv = async (k) => { if (n++ === 0) throw new Error("timeout"); return ler(k); };
    assert.equal((await syncSemanaisApoio({ push: true }, d)).falhas, 0);
  });

  it("dry-run não grava; push grava páginas e índices; repetir não faz nada", async () => {
    const { d, kv } = deps();
    assert.deepEqual(await syncSemanaisApoio({ push: false }, d), { novas: 3, falhas: 0 });
    assert.equal(kv.size, 0);
    assert.deepEqual(await syncSemanaisApoio({ push: true }, d), { novas: 3, falhas: 0 });
    assert.deepEqual([...kv.keys()].sort(), [
      "semanal:atualiza-ai:261212", "semanal:atualiza-ai:261219", "semanal:atualiza-ai:index",
      "semanal:claude-em-dia:261220", "semanal:claude-em-dia:index",
    ]);
    assert.deepEqual(parseSemanalIndex(kv.get("semanal:atualiza-ai:index"))?.map((e) => e.data), ["261219", "261212"]);
    assert.deepEqual(await syncSemanaisApoio({ push: true }, d), { novas: 0, falhas: 0 });
  });

  it("edição com problema fica fora do índice e não impede as outras", async () => {
    const { d, kv } = deps({ lerConteudo: async (id) => (id === 27748756 ? "<body>formato novo</body>" : EMAIL) });
    assert.deepEqual(await syncSemanaisApoio({ push: true }, d), { novas: 2, falhas: 1 });
    assert.deepEqual(parseSemanalIndex(kv.get("semanal:atualiza-ai:index"))?.map((e) => e.data), ["261212"]);
  });

  it("página que não confere na releitura não entra no índice; edição fora do Kit não some dele", async () => {
    const { d, kv } = deps();
    await syncSemanaisApoio({ push: true }, d);
    await syncSemanaisApoio({ push: true, refazer: true }, { ...d, listarEnviados: async () => ENVIADOS.slice(0, 1) });
    assert.equal(parseSemanalIndex(kv.get("semanal:atualiza-ai:index"))?.length, 2);
    const ruim = deps({ lerKv: async () => null });
    assert.equal((await syncSemanaisApoio({ push: true }, ruim.d)).falhas, 3);
    assert.ok(![...ruim.kv.keys()].some((k) => k.endsWith(":index")));
  });
});

// ── Workers ───────────────────────────────────────────────────────────────

const CLUBE = "clube@x.com";
const CONSELHO = "conselho@x.com";
const TOKEN: Record<string, string> = { [CLUBE]: "c".repeat(32), [CONSELHO]: "d".repeat(32) };
const INDICE = (n: number) =>
  JSON.stringify(Array.from({ length: n }, (_, i) => ({ data: `2612${String(i + 1).padStart(2, "0")}`, titulo: `Edição <${i + 1}>`, ciclo: `c${i}`, broadcastId: i })));
const ns = (m: Record<string, string>, quebra = false) =>
  ({ get: async (k: string) => { if (quebra) throw new Error("KV fora do ar"); return m[k] ?? null; }, list: async () => ({ keys: [], list_complete: true }) }) as unknown as KVNamespace;
const tokens = Object.fromEntries(Object.entries(TOKEN).map(([e, t]) => [apoiadorConteudoKvKey(t as ApoiadorToken), e]));

function retro(over: Partial<RetroEnv> = {}): RetroEnv {
  return {
    ARTICLES: ns({ "semanal:atualiza-ai:261219": "<p>EDIÇÃO</p>", "semanal:claude-em-dia:261220": "<p>EDIÇÃO</p>" }),
    ALLOWLIST: ns({ ...tokens, emails: JSON.stringify([CLUBE, CONSELHO]), "emails-manual-de-bolso": JSON.stringify([CONSELHO]) }),
    ...over,
  };
}
const abre = async (path: string, email: string | null, e = retro()) => {
  const r = await retroGet(new Request(`https://retrospectiva.diar.ia.br${path}${email ? `?t=${TOKEN[email]}` : ""}`), e);
  return { status: r.status, html: await r.text(), headers: r.headers };
};

describe("#16298 — gate das páginas", () => {
  it("níveis: a allowlist de cada produto é a do mesmo grupo, e a tabela de bônus concorda", () => {
    assert.equal(SEMANAIS["atualiza-ai"].allowlistKey, APOIADOR_ALLOWLIST_KV_KEY);
    assert.deepEqual([...SEMANAIS["atualiza-ai"].niveis].sort(), [...RETROSPECTIVA_DO_MES_NIVEIS].sort());
    assert.deepEqual(SEMANAIS["claude-em-dia"].niveis, MANUAL_DE_BOLSO_NIVEIS);
    for (const x of APOIADOR_BENEFICIOS) {
      const p = BENEFICIO_SEMANAL[x.id];
      if (p) assert.deepEqual([...SEMANAIS[p].niveis].sort(), [...x.niveis].sort(), x.id);
    }
  });

  it("o Clube abre o Atualiza AI e não abre o Claude em Dia; o Conselho abre os dois", async () => {
    const ok = await abre("/atualiza-ai/261219", CLUBE);
    assert.ok(ok.html.includes("EDIÇÃO"));
    assert.equal(ok.headers.get("cache-control"), "private, no-store");
    assert.match(ok.headers.get("x-robots-tag") ?? "", /noindex/);
    const nao = await abre("/claude-em-dia/261220", CLUBE);
    assert.ok(!nao.html.includes("EDIÇÃO") && nao.html.includes("R$ 25/mês"));
    assert.ok((await abre("/claude-em-dia/261220", CONSELHO)).html.includes("EDIÇÃO"));
  });

  it("sem identificação, allowlist ilegível ou KV fora do ar nunca servem a edição", async () => {
    const anon = await abre("/atualiza-ai/261219", null);
    assert.ok(!anon.html.includes("EDIÇÃO") && anon.html.includes('type="email"'));
    const semForm = await abre("/atualiza-ai/261219", null, retro({ APOIO_GATE_ACCEPT_EMAIL: "false" }));
    assert.ok(!semForm.html.includes('type="email"'));
    const ruim = await abre("/atualiza-ai/261219", CLUBE, retro({ ALLOWLIST: ns({ ...tokens, emails: "{" }) }));
    assert.ok(!ruim.html.includes("EDIÇÃO"));
    assert.equal(ruim.status, 503);
    assert.ok(!ruim.html.includes("apoio ativo"), "falha nossa não vira 'você não apoia'");
    assert.equal((await abre("/atualiza-ai/261219", CLUBE, retro({ ARTICLES: ns({}, true) }))).status, 503);
  });

  it("edição inexistente e endereço malformado dão 404, sem cair em outro gate", async () => {
    for (const p of ["/atualiza-ai/261218", "/atualiza-ai", "/atualiza-ai/index", "/claude-em-dia/261399"]) {
      assert.equal((await abre(p, CONSELHO)).status, 404, p);
    }
    assert.equal(semanalProdutoDoPath("/2611"), null);
    assert.equal(semanalDataDoPath("/atualiza-ai/261219/"), "261219");
  });
});

describe("#16298 — lista na página do apoiador", () => {
  const env = async (articles: KVNamespace | undefined): Promise<ApoiadorEnv> => ({
    POLL: ns(tokens),
    ARTIGOS_APOIO_NIVEL: ns({ [await apoioLevelKvKey(CLUBE)]: "apoiador", [await apoioLevelKvKey(CONSELHO)]: "mantenedor" }),
    ARTICLES: articles,
  });
  const ver = async (email: string, articles: KVNamespace | undefined) => {
    const r = await apoiadorGet(new Request(`https://apoiador.diar.ia.br/?t=${TOKEN[email]}`), await env(articles));
    assert.equal(r.status, 200);
    return r.text();
  };
  const kv = ns({ "semanal:atualiza-ai:index": INDICE(2), "semanal:claude-em-dia:index": INDICE(1) });

  it("cada nível vê as edições a que tem direito, com data e título escapado", async () => {
    const clube = await ver(CLUBE, kv);
    assert.ok(clube.includes(`https://retrospectiva.diar.ia.br/atualiza-ai/261202?t=${TOKEN[CLUBE]}`));
    assert.ok(clube.includes("Edição &lt;2&gt; (02/12/2026)"));
    assert.ok(!clube.includes("/claude-em-dia/"));
    assert.ok((await ver(CONSELHO, kv)).includes("/claude-em-dia/261201"));
  });

  it("índice ausente, ilegível ou KV fora do ar: a página abre sem a lista", async () => {
    for (const a of [undefined, ns({}), ns({ "semanal:atualiza-ai:index": "{" }), ns({}, true)]) {
      const h = await ver(CLUBE, a);
      assert.ok(h.includes("Atualiza AI") && !h.includes("/atualiza-ai/"));
    }
  });

  it("acima do limite, as mais antigas ficam em Edições anteriores", () => {
    const html = renderApoiadorPage({
      emailMascarado: "x", nivel: "apoiador", token: "a".repeat(32), tokenConteudo: "b".repeat(32), optouts: [], kinds: [], salvo: false,
      semanais: { "atualiza-ai": parseSemanalIndex(INDICE(ARQUIVO_VISIVEIS + 3))! },
    });
    assert.ok(html.includes("Edições anteriores (3)"));
    assert.ok(html.indexOf("/atualiza-ai/261211") < html.indexOf("<details>"));
    assert.ok(html.indexOf("/atualiza-ai/261201") > html.indexOf("<details>"));
  });
});

describe("grupo da Sala do Núcleo", () => {
  const NUCLEO = "nucleo@x.com";
  const [ESCRITA, CONTEUDO] = ["e".repeat(32), "f".repeat(32)];
  const CONVITE = "https://chat.whatsapp.com/ExemploDeConvite";
  const abrir = async (t: string, nivel: string, convite: string | null) => {
    const r = await apoiadorGet(new Request(`https://apoiador.diar.ia.br/?t=${t}`), {
      POLL: ns({ [apoiadorTokenKvKey(ESCRITA as ApoiadorToken)]: NUCLEO, [apoiadorConteudoKvKey(CONTEUDO as ApoiadorToken)]: NUCLEO }),
      ARTIGOS_APOIO_NIVEL: ns({ [await apoioLevelKvKey(NUCLEO)]: nivel }),
      ARTICLES: ns(convite === null ? {} : { [GRUPO_NUCLEO_KV_KEY]: convite }),
    });
    assert.equal(r.status, 200);
    return r.text();
  };

  it("sai só para o Núcleo e só no link de escrita", async () => {
    assert.ok((await abrir(ESCRITA, "patrono", CONVITE)).includes(`<a href="${CONVITE}">Entrar no grupo</a>`));
    assert.ok(!(await abrir(CONTEUDO, "patrono", CONVITE)).includes("chat.whatsapp.com"), "o link de leitura é encaminhável");
    assert.ok(!(await abrir(ESCRITA, "mantenedor", CONVITE)).includes("chat.whatsapp.com"));
  });

  it("convite ausente ou de outro endereço não vira link", async () => {
    for (const c of [null, "https://exemplo.com/x", "javascript:alert(1)"]) {
      const h = await abrir(ESCRITA, "patrono", c);
      assert.ok(h.includes("Sala do Núcleo") && !h.includes("Entrar no grupo"));
    }
    assert.equal(grupoNucleoUrl(` ${CONVITE}?mode=ac_t\n`), CONVITE);
  });
});

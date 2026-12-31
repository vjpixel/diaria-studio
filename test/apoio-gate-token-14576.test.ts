/**
 * test/apoio-gate-token-14576.test.ts (#14576)
 *
 * Link mágico do gate de apoio de `retrospectiva.diar.ia.br`. O bug: o gate
 * liberava a Retrospectiva do Mês e o Manual de Bolso a quem passasse um
 * `?email=` da allowlist, sem prova de posse do endereço. Cobre:
 *
 *   1. o token (`scripts/lib/shared/apoio-gate-token.ts`): determinístico,
 *      normalizado, com domínio próprio (não colide com voto nem preferências);
 *   2. o Worker: `?t=` abre o produto do nível certo, token desconhecido,
 *      malformado ou com KV fora do ar não abre nada, o PDF herda o token (nunca
 *      o e-mail), e com `APOIO_GATE_ACCEPT_EMAIL = "false"` o `?email=` deixa
 *      de abrir — o cenário central da issue;
 *   3. a reescrita dos links do e-mail de entrega e o publisher do guia;
 *   4. o script que grava os tokens (KV antes do Kit, seleção por nível, guard
 *      do custom field ausente).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  APOIO_GATE_TOKEN_KIT_FIELD,
  APOIO_GATE_TOKEN_MERGE_TAG,
  APOIO_GATE_TOKEN_NIVEIS,
  apoioGateMagicLink,
  apoioGateTokenKvKey,
  computeApoioGateToken,
  isValidApoioGateTokenFormat,
  parseAcceptEmailFlag,
  withApoioGateTokenLinks,
  type ApoioGateToken,
} from "../scripts/lib/shared/apoio-gate-token.ts";
import { fetchKitCustomFieldKeys } from "../scripts/lib/kit-worker-custom-fields-guard.ts";
import { computePrefToken } from "../scripts/lib/shared/apoio-preferencias.ts";
import { MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY, MANUAL_DE_BOLSO_NIVEIS } from "../scripts/lib/shared/manual-de-bolso.ts";
import { RETROSPECTIVA_DO_MES_NIVEIS } from "../scripts/build-apoiador-allowlist.ts";
import { handleGet, type Env } from "../workers/retrospectiva/src/index.ts";
import { injectManualPdfLink } from "../workers/retrospectiva/src/render-manual.ts";
import {
  assertGateTokenFieldReady,
  kitHasGateTokenField,
  selectGateTokenMembers,
  writeGateTokens,
} from "../scripts/apoio-gate-tokens.ts";
import {
  runPublishManualDeBolsoKit,
  stateFilePath,
  type PublishManualDeBolsoKitDeps,
} from "../scripts/publish-manual-de-bolso-kit.ts";
import { buildTagFilter } from "../scripts/lib/kit-broadcasts.ts";
import type { SelectableKitSubscriber } from "../scripts/lib/shared/kit-apoio-tag.ts";

const SECRET = "segredo-de-teste-com-tamanho-suficiente-123";
const CLUBE = "clube@x.com";
const CONSELHO = "conselho@x.com";
const FORA = "fora@x.com";

// ── 1. o token ────────────────────────────────────────────────────────────

describe("#14576 — token do link mágico", () => {
  it("é determinístico, 32 hex, e normaliza o e-mail", async () => {
    const a = await computeApoioGateToken(SECRET, "Conselho@X.com ");
    const b = await computeApoioGateToken(SECRET, "conselho@x.com");
    assert.equal(a, b);
    assert.ok(isValidApoioGateTokenFormat(a));
    assert.equal(a.length, 32);
    assert.notEqual(a, await computeApoioGateToken(SECRET, CLUBE));
    assert.notEqual(a, await computeApoioGateToken(`${SECRET}-outro`, CONSELHO));
  });

  it("domínio próprio: o mesmo segredo não dá o token das preferências", async () => {
    const gate = await computeApoioGateToken(SECRET, CONSELHO);
    const pref = await computePrefToken(SECRET, CONSELHO);
    assert.ok(!gate.startsWith(pref), "token do gate não pode derivar do pref_token");
  });

  it("recusa segredo ou e-mail vazios", async () => {
    await assert.rejects(() => computeApoioGateToken("", CONSELHO), /segredo vazio/);
    await assert.rejects(() => computeApoioGateToken("  ", CONSELHO), /segredo vazio/);
    await assert.rejects(() => computeApoioGateToken(SECRET, "  "), /e-mail vazio/);
  });

  it("formato: só 32 hex minúsculos", () => {
    assert.ok(!isValidApoioGateTokenFormat("abc"));
    assert.ok(!isValidApoioGateTokenFormat("G".repeat(32)));
    assert.ok(!isValidApoioGateTokenFormat("a".repeat(33)));
    assert.ok(!isValidApoioGateTokenFormat(null));
  });

  it("parseAcceptEmailFlag: ausente aceita (transição), ilegível fecha", () => {
    assert.deepEqual(parseAcceptEmailFlag(undefined), { accept: true, recognized: true });
    assert.deepEqual(parseAcceptEmailFlag("true"), { accept: true, recognized: true });
    assert.deepEqual(parseAcceptEmailFlag(" FALSE "), { accept: false, recognized: true });
    assert.deepEqual(parseAcceptEmailFlag("não"), { accept: false, recognized: true });
    assert.deepEqual(parseAcceptEmailFlag("fasle"), { accept: false, recognized: false });
  });

  it("níveis com token cobrem as audiências dos dois gates", () => {
    for (const n of [...RETROSPECTIVA_DO_MES_NIVEIS, ...MANUAL_DE_BOLSO_NIVEIS]) {
      assert.ok((APOIO_GATE_TOKEN_NIVEIS as readonly string[]).includes(n), n);
    }
    assert.ok(!(APOIO_GATE_TOKEN_NIVEIS as readonly string[]).includes("amigo"));
  });
});

// ── 2. o Worker ───────────────────────────────────────────────────────────

const GUIA = "<html><body><p>MARCADOR-DO-GUIA-PAGO</p></body></html>";
const RETRO = "<html><body><p>MARCADOR-DA-RETROSPECTIVA-PAGA</p></body></html>";

interface WorkerFixture {
  env: Env;
  allowlistReads: string[];
}

async function fixture(opts: { acceptEmail?: string; throwOnToken?: boolean } = {}): Promise<WorkerFixture> {
  const tokens: Record<string, string> = {
    [apoioGateTokenKvKey(await computeApoioGateToken(SECRET, CLUBE))]: CLUBE,
    [apoioGateTokenKvKey(await computeApoioGateToken(SECRET, CONSELHO))]: CONSELHO,
    // Token válido de alguém que saiu dos níveis: a entrada reversa ficou, a allowlist não.
    [apoioGateTokenKvKey(await computeApoioGateToken(SECRET, FORA))]: FORA,
  };
  const allow: Record<string, string> = {
    emails: JSON.stringify([CLUBE, CONSELHO]),
    [MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY]: JSON.stringify([CONSELHO]),
    ...tokens,
  };
  const articles: Record<string, string> = {
    "manual-de-bolso:2612": GUIA,
    "manual-de-bolso:2612:pdf": Buffer.from("%PDF-1.4 MARCADOR-DO-PDF").toString("base64"),
    "article:2611": RETRO,
  };
  const allowlistReads: string[] = [];
  const env = {
    ARTICLES: {
      // #14596: como o KV real, `get(k, "arrayBuffer")` devolve os bytes do valor.
      async get(k: string, type?: string) {
        const v = articles[k] ?? null;
        if (type === "arrayBuffer") {
          if (v === null) return null;
          const b = Buffer.from(v, "utf-8");
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        }
        return v;
      },
      // #15975: a chave :pdf é conferida por listagem.
      async list(o: { prefix?: string }) {
        return { keys: Object.keys(articles).filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })) };
      },
    },
    ALLOWLIST: {
      async get(k: string) {
        allowlistReads.push(k);
        if (opts.throwOnToken && k.startsWith("apoiotoken:")) throw new Error("KV fora do ar");
        return allow[k] ?? null;
      },
    },
    ...(opts.acceptEmail === undefined ? {} : { APOIO_GATE_ACCEPT_EMAIL: opts.acceptEmail }),
  } as unknown as Env;
  return { env, allowlistReads };
}

const get = async (path: string, env: Env) => {
  const res = await handleGet(new Request(`https://retrospectiva.diar.ia.br${path}`), env);
  return { status: res.status, type: res.headers.get("Content-Type"), body: await res.text() };
};

describe("#14576 — Worker: link mágico", () => {
  it("token do Conselho abre o guia, e o link do PDF leva o token, nunca o e-mail", async () => {
    const f = await fixture();
    const t = await computeApoioGateToken(SECRET, CONSELHO);
    const r = await get(`/manual-de-bolso/2612?t=${t}`, f.env);
    assert.equal(r.status, 200);
    assert.match(r.body, /MARCADOR-DO-GUIA-PAGO/);
    assert.match(r.body, new RegExp(`href="/manual-de-bolso/2612\\.pdf\\?t=${t}"`));
    assert.doesNotMatch(r.body, /email=/);
    const pdf = await get(`/manual-de-bolso/2612.pdf?t=${t}`, f.env);
    assert.equal(pdf.type, "application/pdf");
  });

  it("token do Clube abre a Retrospectiva, mas não o guia (a allowlist decide o nível)", async () => {
    const f = await fixture();
    const t = await computeApoioGateToken(SECRET, CLUBE);
    assert.match((await get(`/2611?t=${t}`, f.env)).body, /MARCADOR-DA-RETROSPECTIVA-PAGA/);
    assert.doesNotMatch((await get(`/manual-de-bolso/2612?t=${t}`, f.env)).body, /MARCADOR-DO-GUIA-PAGO/);
  });

  it("token de quem saiu da allowlist, desconhecido, malformado ou com KV fora do ar: nada abre", async () => {
    const f = await fixture();
    const fora = await computeApoioGateToken(SECRET, FORA);
    const desconhecido = await computeApoioGateToken(SECRET, "ninguem@x.com");
    for (const t of [fora, desconhecido, "nao-e-token", "A".repeat(32)]) {
      assert.doesNotMatch((await get(`/manual-de-bolso/2612?t=${t}`, f.env)).body, /MARCADOR-DO-GUIA-PAGO/, t);
      assert.doesNotMatch((await get(`/2611?t=${t}`, f.env)).body, /MARCADOR-DA-RETROSPECTIVA-PAGA/, t);
    }
    // Token malformado nem chega a consultar o KV.
    f.allowlistReads.length = 0;
    await get(`/2611?t=nao-e-token`, f.env);
    assert.ok(!f.allowlistReads.some((k) => k.startsWith("apoiotoken:")));

    const caiu = await fixture({ throwOnToken: true });
    const t = await computeApoioGateToken(SECRET, CONSELHO);
    assert.doesNotMatch((await get(`/manual-de-bolso/2612?t=${t}`, caiu.env)).body, /MARCADOR-DO-GUIA-PAGO/);
  });

  it("com APOIO_GATE_ACCEPT_EMAIL = \"false\", o ?email= de um apoiador não abre mais nada (o bug da issue)", async () => {
    for (const flag of ["false", "valor-ilegivel"]) {
      const f = await fixture({ acceptEmail: flag });
      const guia = await get(`/manual-de-bolso/2612?email=${CONSELHO}`, f.env);
      assert.doesNotMatch(guia.body, /MARCADOR-DO-GUIA-PAGO/, flag);
      assert.doesNotMatch(guia.body, /name="email"/, `${flag}: sem form que submete ?email=`);
      assert.match(guia.body, /link do e-mail/, flag);
      const retro = await get(`/2611?email=${CLUBE}`, f.env);
      assert.doesNotMatch(retro.body, /MARCADOR-DA-RETROSPECTIVA-PAGA/, flag);
      const entrar = await get(`/2611?entrar=1`, f.env);
      assert.doesNotMatch(entrar.body, /name="email"/, flag);
      assert.match(entrar.body, /link do e-mail/, flag);
      // O token segue abrindo.
      const t = await computeApoioGateToken(SECRET, CONSELHO);
      assert.match((await get(`/manual-de-bolso/2612?t=${t}`, f.env)).body, /MARCADOR-DO-GUIA-PAGO/, flag);
    }
  });

  it("transição: sem a var (ou \"true\"), o ?email= antigo segue abrindo, com o form de entrada", async () => {
    for (const acceptEmail of [undefined, "true"]) {
      const f = await fixture({ acceptEmail });
      const guia = await get(`/manual-de-bolso/2612?email=${CONSELHO}`, f.env);
      assert.match(guia.body, /MARCADOR-DO-GUIA-PAGO/);
      assert.match(guia.body, /\.pdf\?email=conselho%40x\.com/);
      assert.match((await get(`/2611?email=${CLUBE}`, f.env)).body, /MARCADOR-DA-RETROSPECTIVA-PAGA/);
      assert.match((await get(`/2611?entrar=1`, f.env)).body, /name="email"/);
    }
  });

  it("token válido vence o ?email= da mesma URL", async () => {
    const f = await fixture();
    const clube = await computeApoioGateToken(SECRET, CLUBE);
    // e-mail do Conselho na query, token do Clube: vale o token, e o Clube não abre o guia.
    const r = await get(`/manual-de-bolso/2612?t=${clube}&email=${CONSELHO}`, f.env);
    assert.doesNotMatch(r.body, /MARCADOR-DO-GUIA-PAGO/);
  });

  it("injectManualPdfLink nunca põe o e-mail no link quando a entrada foi por token", () => {
    const html = injectManualPdfLink("<html><body>x</body></html>", "2612", { via: "token", token: "ab".repeat(16) });
    assert.match(html, /\.pdf\?t=abab/);
    assert.doesNotMatch(html, /email=/);
  });
});

// ── 3. links do e-mail de entrega ─────────────────────────────────────────

describe("#14576 — links do e-mail de entrega levam o token", () => {
  it("apoioGateMagicLink troca ?email= pelo token e preserva o resto da query e o hash", () => {
    assert.equal(
      apoioGateMagicLink("https://retrospectiva.diar.ia.br/manual-de-bolso/2612?utm_source=kit&email=a%40b.c#topo"),
      `https://retrospectiva.diar.ia.br/manual-de-bolso/2612?utm_source=kit&t=${APOIO_GATE_TOKEN_MERGE_TAG}#topo`,
    );
    assert.equal(
      apoioGateMagicLink("https://retrospectiva.diar.ia.br/2611"),
      `https://retrospectiva.diar.ia.br/2611?t=${APOIO_GATE_TOKEN_MERGE_TAG}`,
    );
  });

  it("withApoioGateTokenLinks reescreve só os produtos atrás do gate de apoio, e é idempotente", () => {
    const corpo = [
      `<a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612">guia</a>`,
      `<a href='https://retrospectiva.diar.ia.br/manual-de-bolso/2612.pdf?email=a@b.c&amp;utm_source=kit'>pdf</a>`,
      `<a href="https://retrospectiva.diar.ia.br/2611?email=a@b.c">retro</a>`,
      `<a href="https://retrospectiva.diar.ia.br/2026">anual de apoiadores (#18119)</a>`,
      `<a href="https://retrospectiva.diar.ia.br/aniversario2026">anual (cadastro grátis)</a>`,
      `<a href="https://retrospectiva.diar.ia.br/">índice</a>`,
      `<a href="https://apoia.se/diaria">apoia.se</a>`,
    ].join("\n");
    const { html, rewritten } = withApoioGateTokenLinks(corpo);
    assert.equal(rewritten, 4);
    assert.ok(html.includes(`href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612?t=${APOIO_GATE_TOKEN_MERGE_TAG}"`));
    assert.ok(html.includes(`href='https://retrospectiva.diar.ia.br/manual-de-bolso/2612.pdf?utm_source=kit&amp;t=${APOIO_GATE_TOKEN_MERGE_TAG}'`));
    assert.ok(html.includes(`href="https://retrospectiva.diar.ia.br/2611?t=${APOIO_GATE_TOKEN_MERGE_TAG}"`));
    assert.ok(html.includes(`href="https://retrospectiva.diar.ia.br/2026?t=${APOIO_GATE_TOKEN_MERGE_TAG}"`));
    assert.ok(html.includes(`href="https://retrospectiva.diar.ia.br/aniversario2026"`));
    assert.ok(html.includes(`href="https://retrospectiva.diar.ia.br/"`));
    assert.doesNotMatch(html, /email=a@b\.c/);
    const again = withApoioGateTokenLinks(html);
    assert.equal(again.rewritten, 0);
    assert.equal(again.html, html);
  });

  it("publish-manual-de-bolso-kit cria o rascunho com o link mágico no corpo", async () => {
    const statePath = stateFilePath("/repo", "2612");
    let content = "";
    const logs: string[] = [];
    let filter: unknown;
    const deps: PublishManualDeBolsoKitDeps = {
      rootDir: "/repo",
      loadEnv: () => {},
      exists: (p) => p === "/tmp/email-14576.html",
      readText: () => `<p><a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612?email=x@y.z">Abrir o guia</a></p>`,
      writeState: () => {},
      readConfig: () => ({ audience_tag: "tag-do-guia", hora_pratica_audience_tag: "tag-do-nucleo" }),
      resolveKit: () => ({ ok: true, config: { apiKey: "k" } as never }),
      findTagIdByName: async () => 42,
      countKitTagMembers: async () => 5,
      createBroadcast: async (input) => {
        content = String((input as { content?: string }).content);
        filter = input.subscriber_filter;
        return { id: 900 };
      },
      getBroadcast: async () => ({ subscriber_filter: JSON.parse(JSON.stringify(filter ?? buildTagFilter(42))) }),
      // #14647: o --push confere campo e tokens da tag antes do rascunho.
      listKitSubscribers: async () => [
        { id: 1, email_address: "x@y.z", state: "active", fields: { apoio_nivel: "mantenedor", [APOIO_GATE_TOKEN_KIT_FIELD]: "tok" } },
      ],
      listTagSubscriberEmails: async () => ["x@y.z"],
      checkGuideInKv: async () => ({ ok: true, missing: [] }),
      now: () => new Date("2026-12-02T12:00:00.000Z"),
      log: (m) => logs.push(m),
      out: () => {},
    };
    const argv = ["--aamm", "2612", "--publico", "guia", "--assunto", "Guia", "--corpo", "/tmp/email-14576.html", "--push"];
    assert.equal(await runPublishManualDeBolsoKit(argv, deps), 0);
    assert.ok(statePath.endsWith("2612.json"));
    assert.ok(content.includes(`manual-de-bolso/2612?t=${APOIO_GATE_TOKEN_MERGE_TAG}`), content);
    assert.doesNotMatch(content, /email=x@y\.z/);
    assert.match(logs.join("\n"), /apoio-gate-tokens\.ts --push/);
  });
});

// ── 4. o script que grava os tokens ───────────────────────────────────────

describe("#14576 — scripts/apoio-gate-tokens.ts", () => {
  const subs: SelectableKitSubscriber[] = [
    { id: 1, email_address: " Clube@X.com", state: "active", fields: { apoio_nivel: "apoiador", [APOIO_GATE_TOKEN_KIT_FIELD]: "" } },
    { id: 2, email_address: CONSELHO, state: "active", fields: { apoio_nivel: "mantenedor", [APOIO_GATE_TOKEN_KIT_FIELD]: "" } },
    { id: 3, email_address: "amigo@x.com", state: "active", fields: { apoio_nivel: "amigo", [APOIO_GATE_TOKEN_KIT_FIELD]: "" } },
    { id: 4, email_address: "inativo@x.com", state: "inactive", fields: { apoio_nivel: "patrono", [APOIO_GATE_TOKEN_KIT_FIELD]: "" } },
    { id: 5, email_address: "sem-nivel@x.com", state: "active", fields: { [APOIO_GATE_TOKEN_KIT_FIELD]: "" } },
  ];

  it("seleciona só ativos de Clube, Conselho e Núcleo, com o e-mail normalizado", () => {
    assert.deepEqual(
      selectGateTokenMembers(subs).map((m) => [m.id, m.email]),
      [[1, CLUBE], [2, CONSELHO]],
    );
  });

  it("#15951: campo recém-criado ausente orienta esperar e mantém a recusa", () => {
    assert.throws(() => assertGateTokenFieldReady(["apoio_nivel"]), (error: Error) => {
      assert.match(error.message, /atraso de propagação do Kit/);
      assert.match(error.message, /aguarde até 5 minutos/);
      assert.match(error.message, /apenas apoio-gate-tokens.ts --push, sem recriar o campo nem refazer o sync/);
      return true;
    });
    assert.doesNotThrow(() => assertGateTokenFieldReady([APOIO_GATE_TOKEN_KIT_FIELD]));
  });

  it("detecta o custom field ausente no Kit (PATCH seria descartado em silêncio)", () => {
    assert.ok(kitHasGateTokenField(subs));
    assert.ok(!kitHasGateTokenField([{ id: 1, email_address: CLUBE, state: "active", fields: { apoio_nivel: "apoiador" } }]));
    assert.ok(kitHasGateTokenField([]));
  });

  it("#16027: fields vazios ou token omitido não impedem o push com campo no catálogo", async () => {
    const inscritos: SelectableKitSubscriber[] = [
      { id: 1, email_address: CLUBE, state: "active", fields: {} },
      { id: 2, email_address: CONSELHO, state: "active", fields: { apoio_nivel: "mantenedor" } },
    ];
    assert.deepEqual(selectGateTokenMembers(inscritos), [
      { id: 2, email: CONSELHO, currentToken: "" },
    ]);
    const keys = await fetchKitCustomFieldKeys(async (path) => {
      assert.equal(path, "/custom_fields?per_page=500");
      return { custom_fields: [{ key: "apoio_nivel" }, { key: APOIO_GATE_TOKEN_KIT_FIELD }] };
    });
    assert.doesNotThrow(() => assertGateTokenFieldReady(keys));
    assert.throws(() => assertGateTokenFieldReady([]), /ainda não aparece no Kit/);
  });

  it("grava KV antes do Kit, pula o PATCH de quem já está em dia, e conta falhas sem parar", async () => {
    const tClube = await computeApoioGateToken(SECRET, CLUBE);
    const members = [
      { id: 1, email: CLUBE, currentToken: tClube },
      { id: 2, email: CONSELHO, currentToken: "" },
      { id: 9, email: "quebra@x.com", currentToken: "" },
    ];
    const order: string[] = [];
    const result = await writeGateTokens(
      members,
      SECRET,
      {
        putReverse: async (token: ApoioGateToken, email) => {
          order.push(`kv ${email} ${apoioGateTokenKvKey(token)}`);
        },
        patchKit: async (id) => {
          if (id === 9) throw new Error("Kit 500");
          order.push(`kit ${id}`);
        },
      },
      () => {},
    );
    assert.deepEqual(result, { written: 1, skipped: 1, failed: 1 });
    const tConselho = await computeApoioGateToken(SECRET, CONSELHO);
    assert.deepEqual(order.slice(0, 3), [
      `kv ${CLUBE} apoiotoken:${tClube}`,
      `kv ${CONSELHO} apoiotoken:${tConselho}`,
      "kit 2",
    ]);
  });
});

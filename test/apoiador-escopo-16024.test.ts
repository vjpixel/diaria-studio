/**
 * test/apoiador-escopo-16024.test.ts (#16024)
 *
 * Dois escopos para o token do apoiador. O token único dá ESCRITA nas
 * preferências de e-mail (e no voto) de quem o tem, e link de conteúdo é
 * encaminhável: um amigo com `?t=<apoiador_token>` desligaria os e-mails do dono.
 * Decisão do editor (briefing 261220c): token de CONTEÚDO só de leitura, distinto
 * do de escrita. Regressões travadas aqui:
 *
 *   1. o token de conteúdo é outro token (domínio próprio) e o escopo sai de uma
 *      lista de origens de escrita (fail-closed);
 *   2. o Worker `apoiador`: com token de conteúdo ou `apoio_token` legado a
 *      página lê e NUNCA grava (POST de preferência e de voto recusados, 403);
 *   3. o token de escrita segue gravando, e a página dele leva o token de conteúdo
 *      (nunca o de escrita) nos links do arquivo;
 *   4. o link de conteúdo do e-mail de entrega nunca carrega o token de escrita;
 *   5. o gate do Retrospectiva abre com o token de conteúdo;
 *   6. o script grava o token de conteúdo (reversa, direta e campo do Kit).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  APOIADOR_CONTEUDO_KIT_FIELD,
  apoiadorConteudoKvKey,
  apoiadorConteudoPorEmailKvKey,
  apoiadorTokenKvKey,
  computeApoiadorConteudoToken,
  computeApoiadorToken,
  isValidApoiadorTokenFormat,
  podeEscreverPreferencias,
  resolveApoiadorIdentity,
  type ApoiadorTokenOrigem,
} from "../scripts/lib/shared/apoiador-token.ts";
import { withConteudoOuGateLinks } from "../scripts/lib/shared/apoiador-links.ts";
import { APOIO_GATE_TOKEN_KIT_FIELD, apoioGateTokenKvKey, computeApoioGateToken } from "../scripts/lib/shared/apoio-gate-token.ts";
import { apoioLevelKvKey } from "../scripts/lib/shared/apoio-level-verify.ts";
import { prefRecordKvKey } from "../scripts/lib/shared/apoio-preferencias.ts";
import { apoioDesdeKvKey } from "../scripts/lib/shared/apoiador-meses.ts";
import { handleGet, handlePost, handleVotar, type Env as ApoiadorEnv } from "../workers/apoiador/src/index.ts";
import { handleGet as retroGet, type Env as RetroEnv } from "../workers/retrospectiva/src/index.ts";
import {
  assertApoiadorTokenFieldReady,
  selectApoiadorTokenMembers,
  writeApoiadorTokens,
} from "../scripts/apoiador-tokens.ts";
import type { SelectableKitSubscriber } from "../scripts/lib/shared/kit-apoio-tag.ts";

const SECRET = "segredo-de-teste-com-tamanho-suficiente-123";
const DONO = "dono@x.com";
const AGORA = new Date("2026-12-21T15:00:00Z");

const escrita = (email = DONO) => computeApoiadorToken(SECRET, email);
const conteudo = (email = DONO) => computeApoiadorConteudoToken(SECRET, email);

interface Fixture {
  env: ApoiadorEnv;
  poll: Map<string, string>;
  puts: string[];
}

/** KV com o dono já provisionado: os dois tokens, a entrada direta e o legado. */
async function fixture(opts: { semEntradaDireta?: boolean; desde?: string; semNivel?: boolean } = {}): Promise<Fixture> {
  const poll = new Map<string, string>();
  const nivel = new Map<string, string>();
  poll.set(apoiadorTokenKvKey(await escrita()), DONO);
  poll.set(apoiadorConteudoKvKey(await conteudo()), DONO);
  if (!opts.semEntradaDireta) poll.set(await apoiadorConteudoPorEmailKvKey(DONO), await conteudo());
  if (!opts.semNivel) nivel.set(await apoioLevelKvKey(DONO), "patrono");
  if (opts.desde) nivel.set(await apoioDesdeKvKey(DONO), opts.desde);
  const legado = await computeApoioGateToken(SECRET, DONO);
  const puts: string[] = [];
  const env = {
    POLL: {
      async get(k: string) {
        return poll.get(k) ?? null;
      },
      async put(k: string, v: string) {
        puts.push(k);
        poll.set(k, v);
      },
      async list() {
        return { keys: [], list_complete: true };
      },
    },
    ARTIGOS_APOIO_NIVEL: {
      async get(k: string) {
        return nivel.get(k) ?? null;
      },
    },
    ALLOWLIST: {
      async get(k: string) {
        return k === apoioGateTokenKvKey(legado) ? DONO : null;
      },
    },
    PREF_DIARIA_ATIVA: "1",
  } as unknown as ApoiadorEnv;
  return { env, poll, puts };
}

const url = (t: string, path = "/") => `https://apoiador.diar.ia.br${path}?t=${t}`;
const FORM_EMAIL: Array<[string, string]> = [
  ["enviado", "1"],
  ["mostrado", "diaria"],
];
const postPref = (t: string, env: ApoiadorEnv) =>
  handlePost(new Request(url(t), { method: "POST", body: new URLSearchParams(FORM_EMAIL) }), env, () => AGORA);
const postVoto = (t: string, env: ApoiadorEnv) =>
  handleVotar(
    new Request(url(t, "/votar"), { method: "POST", body: new URLSearchParams([["ciclo", "2701"], ["opcao", "1"]]) }),
    env,
    () => AGORA,
  );

describe("#16024 — o token de conteúdo é outro token", () => {
  it("é determinístico, tem 32 hex e nunca coincide com o de escrita", async () => {
    const c = await conteudo();
    assert.ok(isValidApoiadorTokenFormat(c));
    assert.equal(c, await conteudo());
    assert.notEqual(c, await escrita());
    assert.notEqual(c, await conteudo("outro@x.com"));
  });

  it("recusa segredo e e-mail vazios (token forjável / link para ninguém)", async () => {
    await assert.rejects(computeApoiadorConteudoToken("", DONO), /segredo vazio/);
    await assert.rejects(computeApoiadorConteudoToken(SECRET, "  "), /e-mail vazio/);
  });

  it("só o token único e o pref_token escrevem; conteúdo, apoio_token legado e origem nova só leem", () => {
    const todas: ApoiadorTokenOrigem[] = ["unico", "conteudo", "pref", "gate"];
    assert.deepEqual(
      todas.filter(podeEscreverPreferencias),
      ["unico", "pref"],
    );
    assert.equal(podeEscreverPreferencias("futura" as ApoiadorTokenOrigem), false, "origem desconhecida nasce sem escrita");
  });

  it("a resolução devolve a origem 'conteudo' para o token de conteúdo", async () => {
    const c = await conteudo();
    const r = await resolveApoiadorIdentity(c, {
      unico: async () => null,
      conteudo: async (t) => (t === c ? DONO : null),
    });
    assert.deepEqual(r, { ok: true, email: DONO, origem: "conteudo" });
  });
});

describe("#16024 — Worker apoiador: token de conteúdo e legado só leem", () => {
  it("POST de preferência com o token de conteúdo é recusado (403) e não grava nada", async () => {
    const f = await fixture();
    const r = await postPref(await conteudo(), f.env);
    assert.equal(r.status, 403);
    assert.match(await r.text(), /só de leitura/);
    assert.deepEqual(f.puts, []);
    assert.equal(f.poll.get(await prefRecordKvKey(DONO)) ?? null, null);
  });

  it("POST de voto com o token de conteúdo é recusado (403) e não grava nada", async () => {
    const f = await fixture();
    const r = await postVoto(await conteudo(), f.env);
    assert.equal(r.status, 403);
    assert.deepEqual(f.puts, []);
  });

  it("o apoio_token legado em link de conteúdo também só lê: GET abre, POSTs recusados", async () => {
    const f = await fixture();
    const legado = await computeApoioGateToken(SECRET, DONO);
    const g = await handleGet(new Request(url(legado)), f.env, () => AGORA);
    assert.equal(g.status, 200);
    assert.match(await g.text(), /Retrospectiva do Mês/);
    assert.equal((await postPref(legado, f.env)).status, 403);
    assert.equal((await postVoto(legado, f.env)).status, 403);
    assert.deepEqual(f.puts, []);
  });

  it("GET com o token de conteúdo mostra os bônus e o arquivo, sem formulário, voto nem e-mail", async () => {
    const f = await fixture();
    const c = await conteudo();
    const res = await handleGet(new Request(url(c)), f.env, () => AGORA);
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.match(body, /class="nivel">Núcleo</);
    assert.match(body, new RegExp(`retrospectiva\\.diar\\.ia\\.br/manual-de-bolso/2612\\?t=${c}`));
    assert.doesNotMatch(body, /<form/, "sem formulário de preferência nem de voto");
    assert.doesNotMatch(body, /name="receber"|name="opcao"/);
    assert.doesNotMatch(body, /dono@x\.com|do\*\*\*@x\.com/, "sem e-mail, nem mascarado");
    assert.doesNotMatch(body, /<h2>Voto do tema do mês<\/h2>/, "sem a seção de voto");
    assert.match(body, /só de leitura/);
    assert.match(body, /rodapé/);
  });
  it("#16057: sem nível, o token de conteúdo não promete formulário; o de escrita segue prometendo", async () => {
    const f = await fixture({ semNivel: true });
    const leitura = await (await handleGet(new Request(url(await conteudo())), f.env, () => AGORA)).text();
    assert.match(leitura, /Ainda não encontrei o seu nível/);
    assert.doesNotMatch(leitura, /escolhas de e-mail abaixo já funcionam/);
    assert.match(leitura, /use o link do rodapé dos e-mails/);
    assert.doesNotMatch(leitura, /<form/);
    const dono = await (await handleGet(new Request(url(await escrita())), f.env, () => AGORA)).text();
    assert.match(dono, /Ainda não encontrei o seu nível/);
    assert.match(dono, /escolhas de e-mail abaixo já funcionam/);
    assert.match(dono, /<form/);
  });
  it("GET com o token de conteúdo não mostra a data de entrada no Núcleo (dado pessoal do dono)", async () => {
    const f = await fixture({ desde: "2026-10-05" });
    const leitura = await (await handleGet(new Request(url(await conteudo())), f.env, () => AGORA)).text();
    assert.doesNotMatch(leitura, /Núcleo desde|class="contagem"/);
    const dono = await (await handleGet(new Request(url(await escrita())), f.env, () => AGORA)).text();
    assert.match(dono, /Você está no Núcleo desde/, "o dono, com o token de escrita, segue vendo a contagem");
  });
});

describe("#16024 — token de escrita segue funcionando e não vaza para o arquivo", () => {
  it("POST com o token de escrita grava a escolha", async () => {
    const f = await fixture();
    const r = await postPref(await escrita(), f.env);
    assert.equal(r.status, 200);
    assert.ok(f.puts.includes(await prefRecordKvKey(DONO)));
  });

  it("a página do token de escrita tem o formulário e leva o token de conteúdo nos links do arquivo", async () => {
    const f = await fixture();
    const w = await escrita();
    const c = await conteudo();
    const body = await (await handleGet(new Request(url(w)), f.env, () => AGORA)).text();
    assert.match(body, /<form method="POST" action="\/\?t=/);
    assert.match(body, new RegExp(`retrospectiva\\.diar\\.ia\\.br/\\d{4}\\?t=${c}`));
    assert.doesNotMatch(body, new RegExp(`retrospectiva\\.diar\\.ia\\.br[^"]*${w}`), "o token de escrita nunca vai para a URL do arquivo");
  });

  it("sem a entrada direta (push ainda não rodado) a página não monta link do arquivo, em vez de usar o de escrita", async () => {
    const f = await fixture({ semEntradaDireta: true });
    const w = await escrita();
    const body = await (await handleGet(new Request(url(w)), f.env, () => AGORA)).text();
    assert.doesNotMatch(body, /retrospectiva\.diar\.ia\.br/);
    assert.doesNotMatch(body, new RegExp(`retrospectiva[^"]*${w}`));
    assert.match(body, /Retrospectiva do Mês/, "o bônus segue listado");
  });
});

describe("#16024 — link de conteúdo do e-mail nunca leva o token de escrita", () => {
  it("o link de conteúdo usa o campo de conteúdo com o apoio_token de reserva, nunca o apoiador_token", () => {
    const { html } = withConteudoOuGateLinks(`<a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612">guia</a>`);
    assert.match(html, new RegExp(`subscriber\\.${APOIADOR_CONTEUDO_KIT_FIELD} != blank`));
    assert.match(html, new RegExp(`\\{% else %\\}<a href="[^"]*\\?t=\\{\\{ subscriber\\.${APOIO_GATE_TOKEN_KIT_FIELD} \\}\\}"`));
    assert.doesNotMatch(html, /subscriber\.apoiador_token\b/);
  });
});

describe("#16024 — gate do Retrospectiva abre com o token de conteúdo", () => {
  it("o token de conteúdo abre o arquivo; token desconhecido não", async () => {
    const c = await conteudo();
    const env = {
      ARTICLES: {
        async get(k: string) {
          return k === "article:2611" ? "<html><body><p>MARCADOR-PAGO</p></body></html>" : null;
        },
        async list() {
          return { keys: [] };
        },
      },
      ALLOWLIST: {
        async get(k: string) {
          if (k === apoiadorConteudoKvKey(c)) return DONO;
          if (k === "emails") return JSON.stringify([DONO]);
          return null;
        },
      },
      APOIO_GATE_ACCEPT_EMAIL: "false",
    } as unknown as RetroEnv;
    const g = async (t: string) => (await retroGet(new Request(`https://retrospectiva.diar.ia.br/2611?t=${t}`), env)).text();
    assert.match(await g(c), /MARCADOR-PAGO/);
    assert.doesNotMatch(await g("0".repeat(32)), /MARCADOR-PAGO/);
  });
});

describe("#16024 — scripts/apoiador-tokens.ts grava o token de conteúdo", () => {
  const sub = (fields: Record<string, string | null>) =>
    [{ id: 1, email_address: DONO, state: "active", fields: { apoio_nivel: "patrono", ...fields } }] as unknown as SelectableKitSubscriber[];

  it("o membro carrega os dois valores atuais", () => {
    const [m] = selectApoiadorTokenMembers(sub({ apoiador_token: "a", [APOIADOR_CONTEUDO_KIT_FIELD]: "b" }));
    assert.equal(m.currentToken, "a");
    assert.equal(m.currentConteudoToken, "b");
  });

  it("o --push exige os DOIS custom fields no Kit", () => {
    assert.throws(() => assertApoiadorTokenFieldReady(["apoiador_token"]), /apoiador_conteudo_token.*não existe/);
    assert.throws(() => assertApoiadorTokenFieldReady(["apoiador_conteudo_token"]), /apoiador_token.*não existe/);
    assert.doesNotThrow(() => assertApoiadorTokenFieldReady(["apoiador_token", "apoiador_conteudo_token"]));
  });

  it("grava reversa e direta do conteúdo antes do Kit e o PATCH leva os dois tokens", async () => {
    const ordem: string[] = [];
    let patched: { escrita: string; conteudo: string } | null = null;
    const r = await writeApoiadorTokens(
      [{ id: 1, email: DONO, currentToken: "", currentConteudoToken: "" }],
      SECRET,
      {
        putReverse: async () => {
          ordem.push("kv-escrita");
        },
        putConteudo: async () => {
          ordem.push("kv-conteudo");
        },
        patchKit: async (_id, tokens) => {
          ordem.push("kit");
          patched = tokens;
        },
      },
      () => {},
    );
    assert.deepEqual(r, { written: 1, skipped: 0, failed: 0 });
    assert.deepEqual(ordem, ["kv-escrita", "kv-conteudo", "kit"]);
    assert.deepEqual(patched, { escrita: await escrita(), conteudo: await conteudo() });
  });

  it("quem já tem o de escrita mas não o de conteúdo ainda recebe o PATCH (rodada de migração)", async () => {
    let patches = 0;
    const r = await writeApoiadorTokens(
      [{ id: 1, email: DONO, currentToken: await escrita(), currentConteudoToken: "" }],
      SECRET,
      { putReverse: async () => {}, putConteudo: async () => {}, patchKit: async () => { patches++; } },
      () => {},
    );
    assert.deepEqual(r, { written: 1, skipped: 0, failed: 0 });
    assert.equal(patches, 1);
  });

  it("falha no KV do conteúdo nunca toca o Kit", async () => {
    let patches = 0;
    const r = await writeApoiadorTokens(
      [{ id: 1, email: DONO, currentToken: "", currentConteudoToken: "" }],
      SECRET,
      {
        putReverse: async () => {},
        putConteudo: async () => {
          throw new Error("KV 500");
        },
        patchKit: async () => {
          patches++;
        },
      },
      () => {},
    );
    assert.deepEqual(r, { written: 0, skipped: 0, failed: 1 });
    assert.equal(patches, 0);
  });
});

describe("#16046 — POST de preferências com o KV de nível fora do ar", () => {
  it("responde 503 e não grava nada (nem opt-out da diária)", async () => {
    const f = await fixture();
    (f.env as unknown as { ARTIGOS_APOIO_NIVEL: unknown }).ARTIGOS_APOIO_NIVEL = {
      async get() {
        throw new Error("KV de nível fora");
      },
    };
    const res = await postPref(await escrita(), f.env);
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /Escolhas salvas/);
    assert.deepEqual(f.puts, []);
  });

  it("o GET com o mesmo KV fora segue abrindo a página (degradação certa)", async () => {
    const f = await fixture();
    (f.env as unknown as { ARTIGOS_APOIO_NIVEL: unknown }).ARTIGOS_APOIO_NIVEL = {
      async get() {
        throw new Error("KV de nível fora");
      },
    };
    const res = await handleGet(new Request(url(await escrita())), f.env, () => AGORA);
    assert.equal(res.status, 200);
  });
});

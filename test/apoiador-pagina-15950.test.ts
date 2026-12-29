/**
 * test/apoiador-pagina-15950.test.ts (#15950)
 *
 * Página do apoiador (`apoiador.diar.ia.br`): bônus do nível e preferências de
 * e-mail num link só, com um token único no lugar de `apoio_token`,
 * `pref_token` e `voto_token`. Cobre:
 *
 *   1. o token único (`apoiador-token.ts`): determinístico, normalizado, com
 *      domínio próprio, e a resolução com compatibilidade (os tokens antigos
 *      continuam valendo; o `voto_token` não abre a página);
 *   2. a tabela de bônus por nível, travada contra os canais de entrega;
 *   3. o Worker novo: GET nunca grava, POST grava só o que o nível vê, e o
 *      requisito de quem apoia com um e-mail e lê com outro;
 *   4. o gate de `retrospectiva` aceitando o token único;
 *   5. o script que grava os tokens (KV antes do Kit, todos os níveis);
 *   6. a central fora do piloto do Núcleo e o rollout sem deploy nem DNS.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  APOIADOR_TOKEN_NIVEIS,
  apoiadorPageUrl,
  apoiadorConteudoKvKey,
  apoiadorConteudoPorEmailKvKey,
  apoiadorTokenKvKey,
  computeApoiadorConteudoToken,
  computeApoiadorToken,
  isNivelComToken,
  isValidApoiadorTokenFormat,
  resolveApoiadorIdentity,
  type ApoiadorTokenReaders,
} from "../scripts/lib/shared/apoiador-token.ts";
import { computeApoioGateToken, apoioGateTokenKvKey } from "../scripts/lib/shared/apoio-gate-token.ts";
import {
  computePrefToken,
  prefRecordKvKey,
  prefTokenKvKey,
  resolveApoioPreferenciasConfig,
} from "../scripts/lib/shared/apoio-preferencias.ts";
import {
  APOIADOR_BENEFICIOS,
  APOIADOR_EMAIL_KIND_NIVEIS,
  APOIADOR_NIVEIS_ORDEM,
  arquivoDoBeneficio,
  beneficiosDoNivel,
  kindsDoNivel,
  proximoNivel,
} from "../scripts/lib/shared/apoiador-beneficios.ts";
import { apoioLevelKvKey } from "../scripts/lib/shared/apoio-level-verify.ts";
import { MANUAL_DE_BOLSO_NIVEIS, MANUAL_DE_BOLSO_PUBLICADOS } from "../scripts/lib/shared/manual-de-bolso.ts";
import { RETROSPECTIVA_DO_MES_NIVEIS } from "../scripts/build-apoiador-allowlist.ts";
import { STACK_EMAIL_NIVEIS } from "../scripts/lib/circle-stack-email-channel.ts";
import { VOTO_TEMA_NIVEIS } from "../scripts/lib/voto-tema-channel.ts";
import { MANUAL_DE_BOLSO_PUBLICO_NIVEIS } from "../scripts/lib/manual-de-bolso-channel.ts";
import { handleGet, handlePost, type Env as ApoiadorEnv } from "../workers/apoiador/src/index.ts";
import { handleGet as retroGet, type Env as RetroEnv } from "../workers/retrospectiva/src/index.ts";
import {
  assertApoiadorTokenFieldReady,
  kitHasApoiadorTokenField,
  selectApoiadorTokenMembers,
  writeApoiadorTokens,
} from "../scripts/apoiador-tokens.ts";
import { fetchKitCustomFieldKeys } from "../scripts/lib/kit-worker-custom-fields-guard.ts";
import type { SelectableKitSubscriber } from "../scripts/lib/shared/kit-apoio-tag.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "segredo-de-teste-com-tamanho-suficiente-123";
const NUCLEO = "nucleo@x.com";
const CONSELHO = "conselho@x.com";
const CLUBE = "clube@x.com";
const AMIGO = "amigo@x.com";
/** Hugo (Kit) × apoia.se: apoia com `hugo-apoia@`, lê a newsletter com `hugo-kit@`. */
const HUGO_KIT = "hugo-kit@x.com";
const HUGO_APOIA = "hugo-apoia@x.com";

const sorted = <T>(xs: readonly T[]) => [...xs].sort();

// ── 1. o token e a compatibilidade ────────────────────────────────────────

describe("#15950 — token único", () => {
  it("é determinístico, 32 hex, normaliza o e-mail e recusa vazios", async () => {
    const a = await computeApoiadorToken(SECRET, " Nucleo@X.com ");
    assert.equal(a, await computeApoiadorToken(SECRET, NUCLEO));
    assert.ok(isValidApoiadorTokenFormat(a));
    assert.notEqual(a, await computeApoiadorToken(SECRET, CLUBE));
    assert.notEqual(a, await computeApoiadorToken(`${SECRET}-outro`, NUCLEO));
    await assert.rejects(() => computeApoiadorToken("", NUCLEO), /segredo vazio/);
    await assert.rejects(() => computeApoiadorToken(SECRET, "  "), /e-mail vazio/);
  });

  it("domínio próprio: não coincide com o apoio_token nem com o pref_token do mesmo e-mail", async () => {
    const unico = await computeApoiadorToken(SECRET, NUCLEO);
    assert.notEqual(unico, await computeApoioGateToken(SECRET, NUCLEO));
    assert.ok(!unico.startsWith(await computePrefToken(SECRET, NUCLEO)));
  });

  it("todos os níveis recebem token (a central saiu do piloto do Núcleo)", () => {
    assert.deepEqual(sorted(APOIADOR_TOKEN_NIVEIS), sorted(["amigo", "apoiador", "mantenedor", "patrono"]));
    assert.ok(isNivelComToken("amigo") && isNivelComToken(" Patrono "));
    assert.ok(!isNivelComToken("") && !isNivelComToken(undefined) && !isNivelComToken("desconhecido"));
  });

  it("apoiadorPageUrl aponta para o domínio decidido pelo editor", () => {
    assert.equal(apoiadorPageUrl("abc"), "https://apoiador.diar.ia.br/?t=abc");
  });
});

interface Reads {
  unico: string[];
  pref: string[];
  gate: string[];
}

function readersFrom(tables: { unico?: Record<string, string>; pref?: Record<string, string>; gate?: Record<string, string> }, reads?: Reads, down = false): ApoiadorTokenReaders {
  const make = (name: keyof Reads, table: Record<string, string> = {}) => async (t: string) => {
    reads?.[name].push(t);
    if (down) throw new Error("KV fora do ar");
    return table[t] ?? null;
  };
  return { unico: make("unico", tables.unico), pref: make("pref", tables.pref), gate: make("gate", tables.gate) };
}

describe("#15950 — resolução com compatibilidade", () => {
  it("token único resolve; apoio_token e pref_token antigos continuam valendo", async () => {
    const unico = await computeApoiadorToken(SECRET, NUCLEO);
    const gate = await computeApoioGateToken(SECRET, CONSELHO);
    const pref = await computePrefToken(SECRET, CLUBE);
    const readers = readersFrom({ unico: { [unico]: NUCLEO }, gate: { [gate]: CONSELHO }, pref: { [pref]: CLUBE } });
    assert.deepEqual(await resolveApoiadorIdentity(unico, readers), { ok: true, email: NUCLEO, origem: "unico" });
    assert.deepEqual(await resolveApoiadorIdentity(gate, readers), { ok: true, email: CONSELHO, origem: "gate" });
    assert.deepEqual(await resolveApoiadorIdentity(pref, readers), { ok: true, email: CLUBE, origem: "pref" });
  });

  it("o formato escolhe o leitor: 24 hex nunca consulta as chaves de 32 hex, e vice-versa", async () => {
    const reads: Reads = { unico: [], pref: [], gate: [] };
    const readers = readersFrom({}, reads);
    await resolveApoiadorIdentity(await computePrefToken(SECRET, CLUBE), readers);
    assert.deepEqual([reads.unico.length, reads.gate.length, reads.pref.length], [0, 0, 1]);
    await resolveApoiadorIdentity(await computeApoiadorToken(SECRET, CLUBE), readers);
    assert.deepEqual([reads.unico.length, reads.gate.length, reads.pref.length], [1, 1, 1]);
  });

  it("ausente, merge tag crua, malformado e desconhecido nunca identificam ninguém", async () => {
    const readers = readersFrom({});
    assert.deepEqual(await resolveApoiadorIdentity(null, readers), { ok: false, reason: "ausente" });
    assert.deepEqual(await resolveApoiadorIdentity("  ", readers), { ok: false, reason: "ausente" });
    assert.deepEqual(await resolveApoiadorIdentity("{{ subscriber.apoiador_token }}", readers), {
      ok: false,
      reason: "nao-substituido",
    });
    assert.deepEqual(await resolveApoiadorIdentity("nao-e-token", readers), { ok: false, reason: "malformado" });
    assert.deepEqual(await resolveApoiadorIdentity("a".repeat(32), readers), { ok: false, reason: "desconhecido" });
  });

  it("KV fora do ar é fail-closed e se distingue de token desconhecido", async () => {
    const unico = await computeApoiadorToken(SECRET, NUCLEO);
    const r = await resolveApoiadorIdentity(unico, readersFrom({ unico: { [unico]: NUCLEO } }, undefined, true));
    assert.deepEqual(r, { ok: false, reason: "kv-indisponivel" });
  });

  it("token único com entrada só no leitor antigo cai para o antigo (janela de compatibilidade)", async () => {
    const gate = await computeApoioGateToken(SECRET, CONSELHO);
    const r = await resolveApoiadorIdentity(gate.toUpperCase(), readersFrom({ gate: { [gate]: CONSELHO } }));
    assert.deepEqual(r, { ok: true, email: CONSELHO, origem: "gate" });
  });
});

// ── 2. a tabela de bônus ──────────────────────────────────────────────────

describe("#15950 — bônus por nível", () => {
  const niveisDe = (id: string) => APOIADOR_BENEFICIOS.find((b) => b.id === id)!.niveis;

  it("trava a tabela contra os canais de entrega (mudar um sem o outro reprova)", () => {
    assert.deepEqual(sorted(niveisDe("retrospectiva")), sorted(RETROSPECTIVA_DO_MES_NIVEIS));
    assert.deepEqual(sorted(niveisDe("stack")), sorted(STACK_EMAIL_NIVEIS));
    assert.deepEqual(sorted(niveisDe("manual-de-bolso")), sorted(MANUAL_DE_BOLSO_NIVEIS));
    assert.deepEqual(sorted(niveisDe("hora-pratica")), sorted(MANUAL_DE_BOLSO_PUBLICO_NIVEIS["hora-pratica"]));
    assert.deepEqual(sorted(niveisDe("voto-tema")), sorted(VOTO_TEMA_NIVEIS));
    const config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as {
      kit_claude_semanal: { audience_niveis: string[] };
    };
    assert.deepEqual(sorted(niveisDe("claude-semanal")), sorted(config.kit_claude_semanal.audience_niveis));
    assert.deepEqual(sorted(niveisDe("caneca")), ["patrono"]);
  });

  it("cada nível tem os bônus dos de baixo e o próximo só acrescenta (nunca esconde o que já tem)", () => {
    const ids = (n: (typeof APOIADOR_NIVEIS_ORDEM)[number]) => beneficiosDoNivel(n).map((b) => b.id);
    const base = ["nome-na-lista", "desconto-curso"]; // #16286: todo nível tem
    assert.deepEqual(ids("amigo"), base);
    assert.deepEqual(ids("apoiador"), ["retrospectiva", "stack", ...base]);
    assert.deepEqual(ids("mantenedor"), ["retrospectiva", "stack", "claude-semanal", "manual-de-bolso", "voto-tema", ...base]);
    assert.ok(ids("patrono").includes("hora-pratica") && ids("patrono").includes("caneca"));
    for (const n of APOIADOR_NIVEIS_ORDEM) {
      const prox = proximoNivel(n);
      if (!prox) continue;
      const tem = new Set(ids(n));
      assert.ok(prox.novos.length > 0);
      for (const b of prox.novos) assert.ok(!tem.has(b.id), `${n}: ${b.id} já é dele`);
    }
    assert.equal(proximoNivel("patrono"), null);
    assert.equal(proximoNivel("amigo")?.label, "Clube");
    assert.deepEqual(proximoNivel("apoiador")?.novos.map((b) => b.id), ["claude-semanal", "manual-de-bolso", "voto-tema"]);
  });

  it("os e-mails da central por nível seguem os bônus; a diária é de todos", () => {
    const todos = ["retrospectiva", "claude-semanal", "stack", "guia", "hora-pratica", "semanal", "diaria"] as const;
    // #17315: o resumo semanal é de todos os níveis (a caixa depende da chave).
    assert.deepEqual(kindsDoNivel("amigo", todos), ["semanal", "diaria"]);
    assert.deepEqual(kindsDoNivel("apoiador", todos), ["retrospectiva", "stack", "semanal", "diaria"]);
    assert.deepEqual(kindsDoNivel("patrono", todos), [...todos]);
    assert.deepEqual(kindsDoNivel("patrono", todos.filter((k) => k !== "diaria")), todos.filter((k) => k !== "diaria"));
    assert.deepEqual(Object.keys(APOIADOR_EMAIL_KIND_NIVEIS).sort(), [...todos].sort());
  });

  it("o arquivo leva o token e só lista publicados (retrospectiva mensal e guia)", () => {
    const retro = arquivoDoBeneficio("retrospectiva", "tok");
    assert.ok(retro.length > 0);
    for (const l of retro) assert.match(l.url, /^https:\/\/retrospectiva\.diar\.ia\.br\/\d{4}\?t=tok$/);
    const guia = arquivoDoBeneficio("manual-de-bolso", "tok");
    assert.equal(guia.length, MANUAL_DE_BOLSO_PUBLICADOS.length);
    assert.match(guia[0].url, /^https:\/\/retrospectiva\.diar\.ia\.br\/manual-de-bolso\/\d{4}\?t=tok$/);
    assert.deepEqual(arquivoDoBeneficio("caneca", "tok"), []);
  });
});

// ── 3. o Worker ───────────────────────────────────────────────────────────

interface Fixture {
  env: ApoiadorEnv;
  poll: Map<string, string>;
  puts: string[];
}

async function fixture(opts: { diaria?: boolean; levelDown?: boolean } = {}): Promise<Fixture> {
  const poll = new Map<string, string>();
  const nivel = new Map<string, string>();
  const add = async (kitEmail: string, lvl: string, emailsDoContato: string[] = [kitEmail]) => {
    poll.set(apoiadorTokenKvKey(await computeApoiadorToken(SECRET, kitEmail)), kitEmail);
    // #16024: o token de conteúdo (leitura) e a entrada direta e-mail → token.
    const conteudo = await computeApoiadorConteudoToken(SECRET, kitEmail);
    poll.set(apoiadorConteudoKvKey(conteudo), kitEmail);
    poll.set(await apoiadorConteudoPorEmailKvKey(kitEmail), conteudo);
    for (const e of emailsDoContato) nivel.set(await apoioLevelKvKey(e), lvl);
  };
  await add(NUCLEO, "patrono");
  await add(CONSELHO, "mantenedor");
  await add(CLUBE, "apoiador");
  await add(AMIGO, "amigo");
  // O vínculo: o sync grava o nível para os DOIS e-mails do contato.
  await add(HUGO_KIT, "mantenedor", [HUGO_KIT, HUGO_APOIA]);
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
    },
    ARTIGOS_APOIO_NIVEL: {
      async get(k: string) {
        if (opts.levelDown) throw new Error("KV de nível fora do ar");
        return nivel.get(k) ?? null;
      },
    },
    ...(opts.diaria === false ? {} : { PREF_DIARIA_ATIVA: "1" }),
  } as unknown as ApoiadorEnv;
  return { env, poll, puts };
}

const url = (t: string) => `https://apoiador.diar.ia.br/?t=${t}`;
const getPage = async (t: string, env: ApoiadorEnv) => {
  const res = await handleGet(new Request(url(t)), env);
  return { status: res.status, headers: res.headers, body: await res.text() };
};
const post = async (t: string, form: Array<[string, string]>, env: ApoiadorEnv) => {
  const body = new URLSearchParams(form);
  const res = await handlePost(new Request(url(t), { method: "POST", body }), env, () => new Date("2026-12-21T10:00:00Z"));
  return { status: res.status, body: await res.text() };
};
const tokenOf = (email: string) => computeApoiadorToken(SECRET, email);

describe("#15950 — Worker apoiador: GET", () => {
  it("Núcleo vê os bônus todos, o arquivo com o token e as 7 caixas; nada de próximo nível", async () => {
    const f = await fixture();
    const t = await tokenOf(NUCLEO);
    const r = await getPage(t, f.env);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("X-Robots-Tag") ?? "", /noindex/);
    assert.match(r.headers.get("Cache-Control") ?? "", /no-store/);
    assert.match(r.body, /class="nivel">Núcleo</);
    for (const titulo of ["Retrospectiva do Mês", "Manual de Bolso", "Hora Prática", "Caneca do Núcleo", "Voto do tema do mês"]) {
      assert.ok(r.body.includes(titulo), titulo);
    }
    // #16024: o arquivo leva o token de CONTEÚDO, nunca o de escrita da URL.
    const c = await computeApoiadorConteudoToken(SECRET, NUCLEO);
    assert.match(r.body, new RegExp(`retrospectiva\\.diar\\.ia\\.br/manual-de-bolso/2612\\?t=${c}`));
    assert.doesNotMatch(r.body, new RegExp(`retrospectiva\\.diar\\.ia\\.br[^"]*${t}`));
    assert.equal((r.body.match(/name="receber"/g) ?? []).length, 7);
    assert.doesNotMatch(r.body, /você também recebe/);
    assert.doesNotMatch(r.body, /nucleo@x\.com/, "o e-mail só aparece mascarado");
    assert.match(r.body, /nu\*\*\*@x\.com/);
    assert.doesNotMatch(r.body, /→|←/, "sem seta na copy");
  });

  it("Clube vê só o que tem e o que o Conselho acrescenta; não vê a caixa do guia", async () => {
    const f = await fixture();
    const r = await getPage(await tokenOf(CLUBE), f.env);
    assert.match(r.body, /class="nivel">Clube</);
    assert.ok(r.body.includes("Retrospectiva do Mês") && r.body.includes("Atualiza AI"));
    assert.match(r.body, /No Conselho você também recebe/);
    assert.doesNotMatch(r.body, /value="guia"/);
    assert.doesNotMatch(r.body, /Caneca do Núcleo<\/strong><span>/, "a caneca não é do Clube");
    assert.equal((r.body.match(/name="receber"/g) ?? []).length, 4); // retrospectiva, stack, semanal, diária
  });

  it("Comunidade (amigo): sem bônus, o Clube como próximo degrau e só o resumo semanal e a diária nas preferências", async () => {
    const f = await fixture();
    const r = await getPage(await tokenOf(AMIGO), f.env);
    assert.match(r.body, /class="nivel">Comunidade</);
    assert.match(r.body, /No Clube você também recebe/);
    assert.deepEqual([...r.body.matchAll(/name="receber" value="([^"]+)"/g)].map((m) => m[1]), ["semanal", "diaria"]);
  });

  it("sem PREF_DIARIA_ATIVA a diária some, e a Comunidade fica sem formulário", async () => {
    const f = await fixture({ diaria: false });
    const nucleo = await getPage(await tokenOf(NUCLEO), f.env);
    assert.doesNotMatch(nucleo.body, /value="diaria"/);
    const amigo = await getPage(await tokenOf(AMIGO), f.env);
    assert.doesNotMatch(amigo.body, /<form/);
  });

  it("requisito: quem apoia com um e-mail e lê com outro abre pelo e-mail do Kit e vê o nível do apoio", async () => {
    const f = await fixture();
    const r = await getPage(await tokenOf(HUGO_KIT), f.env);
    assert.equal(r.status, 200);
    assert.match(r.body, /class="nivel">Conselho</);
    assert.ok(r.body.includes("Manual de Bolso"));
    // O e-mail do apoia.se não tem token: não abre por conta própria.
    const semToken = await getPage(await tokenOf(HUGO_APOIA), f.env);
    assert.equal(semToken.status, 403);
  });

  it("nível ainda fora do sync (ou KV de nível fora do ar): sem bônus, com aviso, nunca bônus não confirmado", async () => {
    const f = await fixture();
    f.poll.set(apoiadorTokenKvKey(await tokenOf("novo@x.com")), "novo@x.com");
    const novo = await getPage(await tokenOf("novo@x.com"), f.env);
    assert.equal(novo.status, 200);
    assert.match(novo.body, /Ainda não encontrei o seu nível/);
    assert.doesNotMatch(novo.body, /O que você tem/);

    const down = await fixture({ levelDown: true });
    const r = await getPage(await tokenOf(NUCLEO), down.env);
    assert.equal(r.status, 200);
    assert.match(r.body, /Ainda não encontrei o seu nível/);
    assert.doesNotMatch(r.body, /Manual de Bolso/);
  });

  it("token desconhecido, malformado, ausente ou merge tag crua: erro, sem dado de ninguém", async () => {
    const f = await fixture();
    assert.equal((await getPage("a".repeat(32), f.env)).status, 403);
    assert.equal((await getPage("lixo", f.env)).status, 400);
    assert.equal((await getPage("", f.env)).status, 400);
    const cru = await getPage(encodeURIComponent("{{ subscriber.apoiador_token }}"), f.env);
    assert.equal(cru.status, 400);
    assert.match(cru.body, /tag de e-mail não resolvida/);
  });

  it("o voto_token (polltoken) NÃO abre a página: o token encaminhável nunca grava preferência", async () => {
    const f = await fixture();
    const votoToken = (await tokenOf("voto@x.com")).slice(0, 24);
    f.poll.set(`polltoken:${votoToken}`, NUCLEO);
    assert.equal((await getPage(votoToken, f.env)).status, 403);
  });

  it("compatibilidade: pref_token antigo (24 hex, preftoken:) abre a mesma página", async () => {
    const f = await fixture();
    const pref = await computePrefToken(SECRET, CONSELHO);
    f.poll.set(prefTokenKvKey(pref), CONSELHO);
    const r = await getPage(pref, f.env);
    assert.equal(r.status, 200);
    assert.match(r.body, /class="nivel">Conselho</);
  });

  it("#16022/#16024: pref_token (24 hex) nunca vai para a URL do arquivo; o arquivo leva o token de conteúdo", async () => {
    const f = await fixture();
    const pref = await computePrefToken(SECRET, CONSELHO);
    assert.match(pref, /^[0-9a-f]{24}$/);
    f.poll.set(prefTokenKvKey(pref), CONSELHO);
    const r = await getPage(pref, f.env);
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.body, /retrospectiva\.diar\.ia\.br\/[^"]*\?t=[0-9a-f]{24}\b/);
    assert.doesNotMatch(r.body, new RegExp(`retrospectiva\\.diar\\.ia\\.br[^"]*${pref}`));
    const c = await computeApoiadorConteudoToken(SECRET, CONSELHO);
    assert.match(r.body, new RegExp(`retrospectiva\\.diar\\.ia\\.br/\\d{4}\\?t=${c}`));
    assert.match(r.body, /Retrospectiva do Mês/);
    // o formulário segue funcionando com o token antigo
    assert.match(r.body, /<form method="POST"/);
  });

  it("#16022/#16024: token único leva o de conteúdo no arquivo; o token do gate (leitura) leva o próprio", async () => {
    const f = await fixture();
    const unico = await tokenOf(CONSELHO);
    const c = await computeApoiadorConteudoToken(SECRET, CONSELHO);
    const ru = await getPage(unico, f.env);
    assert.match(ru.body, new RegExp(`retrospectiva\\.diar\\.ia\\.br/\\d{4}\\?t=${c}`));
    assert.doesNotMatch(ru.body, new RegExp(`retrospectiva\\.diar\\.ia\\.br[^"]*${unico}`));
    assert.doesNotMatch(ru.body, /e-mail mais recente/);

    const gate = await computeApoioGateToken(SECRET, CONSELHO);
    const env = {
      ...f.env,
      ALLOWLIST: { async get(k: string) { return k === apoioGateTokenKvKey(gate) ? CONSELHO : null; } },
    } as unknown as ApoiadorEnv;
    const rg = await getPage(gate, env);
    assert.equal(rg.status, 200);
    assert.match(rg.body, new RegExp(`retrospectiva\\.diar\\.ia\\.br/\\d{4}\\?t=${gate}`));
  });

  it("KV de token fora do ar responde 503, não 'link desconhecido'", async () => {
    const f = await fixture();
    const env = { ...f.env, POLL: { get: async () => { throw new Error("fora"); }, put: async () => {} } } as unknown as ApoiadorEnv;
    assert.equal((await getPage(await tokenOf(NUCLEO), env)).status, 503);
  });

  it("GET nunca grava (scanner de link de e-mail)", async () => {
    const f = await fixture();
    await getPage(await tokenOf(NUCLEO), f.env);
    assert.deepEqual(f.puts, []);
  });
});

describe("#15950 — Worker apoiador: POST", () => {
  const recordOf = async (f: Fixture, email: string) =>
    JSON.parse(f.poll.get(await prefRecordKvKey(email)) ?? "null") as { optouts: string[]; updated_at: string } | null;

  it("desmarcar vira opt-out só do que a pessoa viu, no store que os syncs já leem", async () => {
    const f = await fixture();
    const t = await tokenOf(CONSELHO);
    const r = await post(
      t,
      [
        ["enviado", "1"],
        ...["retrospectiva", "claude-semanal", "stack", "guia", "diaria"].map((k): [string, string] => ["mostrado", k]),
        ["receber", "retrospectiva"],
        ["receber", "guia"],
        ["receber", "diaria"],
      ],
      f.env,
    );
    assert.equal(r.status, 200);
    assert.match(r.body, /Escolhas salvas/);
    assert.deepEqual((await recordOf(f, CONSELHO))?.optouts, ["claude-semanal", "stack"]);
    assert.equal((await recordOf(f, CONSELHO))?.updated_at, "2026-12-21T10:00:00.000Z");
  });

  it("caixa de bônus que o nível não tem nunca vira opt-out, nem forjando o campo mostrado", async () => {
    const f = await fixture();
    const r = await post(
      await tokenOf(CLUBE),
      [
        ["enviado", "1"],
        ["mostrado", "retrospectiva"],
        ["mostrado", "hora-pratica"], // o Clube não vê a Hora Prática
        ["mostrado", "guia"],
      ],
      f.env,
    );
    assert.equal(r.status, 200);
    assert.deepEqual((await recordOf(f, CLUBE))?.optouts, ["retrospectiva"]);
  });

  it("preserva o opt-out de e-mail que a página não mostrou (rebaixou de nível, diária desligada)", async () => {
    const f = await fixture({ diaria: false });
    f.poll.set(
      await prefRecordKvKey(CLUBE),
      JSON.stringify({ optouts: ["hora-pratica", "diaria"], updated_at: "2026-12-01T00:00:00.000Z" }),
    );
    await post(await tokenOf(CLUBE), [["enviado", "1"], ["mostrado", "retrospectiva"], ["mostrado", "stack"], ["receber", "stack"]], f.env);
    assert.deepEqual((await recordOf(f, CLUBE))?.optouts, ["retrospectiva", "hora-pratica", "diaria"]);
  });

  it("POST vazio, sem 'enviado' ou sem caixa mostrada nunca grava", async () => {
    const f = await fixture();
    const t = await tokenOf(CONSELHO);
    assert.equal((await post(t, [], f.env)).status, 400);
    assert.equal((await post(t, [["mostrado", "retrospectiva"]], f.env)).status, 400);
    assert.equal((await post(t, [["enviado", "1"]], f.env)).status, 409);
    assert.equal((await post(t, [["enviado", "1"], ["mostrado", "hora-pratica"]], f.env)).status, 409);
    assert.deepEqual(f.puts, []);
  });

  it("token desconhecido nunca grava", async () => {
    const f = await fixture();
    const r = await post("a".repeat(32), [["enviado", "1"], ["mostrado", "retrospectiva"]], f.env);
    assert.equal(r.status, 403);
    assert.deepEqual(f.puts, []);
  });

  it("a escolha vale para quem lê com outro e-mail: grava sob o e-mail do Kit, o que o sync lê", async () => {
    const f = await fixture();
    await post(await tokenOf(HUGO_KIT), [["enviado", "1"], ["mostrado", "stack"]], f.env);
    assert.deepEqual((await recordOf(f, HUGO_KIT))?.optouts, ["stack"]);
    assert.equal(await recordOf(f, HUGO_APOIA), null);
  });
});

// ── 4. o gate de retrospectiva aceita o token único ───────────────────────

describe("#15950 — gate de retrospectiva com o token único", () => {
  const RETRO = "<html><body><p>MARCADOR-DA-RETROSPECTIVA-PAGA</p></body></html>";
  const GUIA = "<html><body><p>MARCADOR-DO-GUIA-PAGO</p></body></html>";

  async function retroEnv(): Promise<RetroEnv> {
    const allow: Record<string, string> = {
      emails: JSON.stringify([HUGO_KIT, HUGO_APOIA, CLUBE]),
      "emails-manual-de-bolso": JSON.stringify([HUGO_KIT, HUGO_APOIA]),
      [apoiadorTokenKvKey(await tokenOf(HUGO_KIT))]: HUGO_KIT,
      [apoiadorTokenKvKey(await tokenOf(CLUBE))]: CLUBE,
      [apoiadorTokenKvKey(await tokenOf("fora@x.com"))]: "fora@x.com",
      [apoioGateTokenKvKey(await computeApoioGateToken(SECRET, CLUBE))]: CLUBE,
    };
    const articles: Record<string, string> = { "manual-de-bolso:2612": GUIA, "article:2611": RETRO };
    return {
      ARTICLES: {
        async get(k: string, type?: string) {
          const v = articles[k] ?? null;
          if (type === "arrayBuffer" && v !== null) {
            const b = Buffer.from(v, "utf-8");
            return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
          }
          return v;
        },
        async list(o: { prefix?: string }) {
          return { keys: Object.keys(articles).filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })) };
        },
      },
      ALLOWLIST: { async get(k: string) { return allow[k] ?? null; } },
      APOIO_GATE_ACCEPT_EMAIL: "false",
    } as unknown as RetroEnv;
  }
  const g = async (path: string, env: RetroEnv) =>
    (await retroGet(new Request(`https://retrospectiva.diar.ia.br${path}`), env)).text();

  it("o token único abre a Retrospectiva e o guia, pela allowlist do e-mail do Kit (que inclui o do apoia.se)", async () => {
    const env = await retroEnv();
    const t = await tokenOf(HUGO_KIT);
    assert.match(await g(`/2611?t=${t}`, env), /MARCADOR-DA-RETROSPECTIVA-PAGA/);
    assert.match(await g(`/manual-de-bolso/2612?t=${t}`, env), /MARCADOR-DO-GUIA-PAGO/);
  });

  it("o nível continua vindo da allowlist: token único do Clube não abre o guia, e quem saiu da allowlist não abre nada", async () => {
    const env = await retroEnv();
    const clube = await tokenOf(CLUBE);
    assert.match(await g(`/2611?t=${clube}`, env), /MARCADOR-DA-RETROSPECTIVA-PAGA/);
    assert.doesNotMatch(await g(`/manual-de-bolso/2612?t=${clube}`, env), /MARCADOR-DO-GUIA-PAGO/);
    assert.doesNotMatch(await g(`/2611?t=${await tokenOf("fora@x.com")}`, env), /MARCADOR-DA-RETROSPECTIVA-PAGA/);
  });

  it("o apoio_token antigo segue abrindo (janela de compatibilidade)", async () => {
    const env = await retroEnv();
    const antigo = await computeApoioGateToken(SECRET, CLUBE);
    assert.match(await g(`/2611?t=${antigo}`, env), /MARCADOR-DA-RETROSPECTIVA-PAGA/);
  });
});

// ── 5. o script dos tokens ────────────────────────────────────────────────

const sub = (id: number, email: string, nivel: string | null, extra: Record<string, string | null> = {}, state = "active") =>
  ({ id, email_address: email, state, fields: { apoio_nivel: nivel, ...extra } }) as unknown as SelectableKitSubscriber;

describe("#15950 — scripts/apoiador-tokens.ts", () => {
  it("seleciona assinantes ativos de TODOS os níveis; ignora inativo, sem nível e nível inválido", () => {
    const members = selectApoiadorTokenMembers([
      sub(1, "A@x.com", "amigo"),
      sub(2, "b@x.com", "patrono", { apoiador_token: "tok-atual" }),
      sub(3, "c@x.com", "apoiador", {}, "unsubscribed"),
      sub(4, "d@x.com", null),
      sub(5, "e@x.com", "outro"),
    ]);
    assert.deepEqual(members, [
      { id: 1, email: "a@x.com", currentToken: "", currentConteudoToken: "" },
      { id: 2, email: "b@x.com", currentToken: "tok-atual", currentConteudoToken: "" },
    ]);
  });

  // Formato de GET /v4/custom_fields: exemplo oficial de "List custom fields"
  // (https://developers.kit.com/api-reference/custom-fields/list-custom-fields,
  // lido em 20/12/2026): custom_fields[{id,name,key,label}] + pagination.
  // fetchKitCustomFieldKeys lê `key` de cada item (mesma rota do #9663).
  const customFieldsPage = (keys: string[]) => ({
    custom_fields: keys.map((key, i) => ({ id: i + 1, name: `ck_field_${i + 1}_${key}`, key, label: key })),
    pagination: { has_previous_page: false, has_next_page: false, start_cursor: "WzFd", end_cursor: "WzFd", per_page: 500 },
  });

  it("recusa o --push quando o custom field apoiador_token não existe na conta do Kit", async () => {
    const sem = await fetchKitCustomFieldKeys(async () => customFieldsPage(["apoio_nivel", "voto_token"]));
    assert.equal(kitHasApoiadorTokenField(sem), false);
    assert.throws(() => assertApoiadorTokenFieldReady(sem), /apoiador_token.*não existe/);
  });

  it("#16023: inscritos com fields: {} e o campo existente em /custom_fields NÃO abortam", async () => {
    // Exemplo oficial de List subscribers: campo vazio pode vir omitido (`fields: {}`).
    const inscritos = [{ id: 1, email_address: "a@x.com", state: "active", fields: {} }] as unknown as SelectableKitSubscriber[];
    assert.equal(selectApoiadorTokenMembers(inscritos).length, 0);
    const keys = await fetchKitCustomFieldKeys(async () => customFieldsPage(["apoio_nivel", "apoiador_token", "apoiador_conteudo_token"]));
    assert.equal(kitHasApoiadorTokenField(keys), true);
    assert.doesNotThrow(() => assertApoiadorTokenFieldReady(keys));
  });

  it("grava a entrada reversa ANTES do Kit, pula o PATCH de quem está em dia e conta falhas", async () => {
    const ordem: string[] = [];
    const em_dia = await computeApoiadorToken(SECRET, "b@x.com");
    const conteudo_em_dia = await computeApoiadorConteudoToken(SECRET, "b@x.com");
    const r = await writeApoiadorTokens(
      [
        { id: 1, email: "a@x.com", currentToken: "", currentConteudoToken: "" },
        { id: 2, email: "b@x.com", currentToken: em_dia, currentConteudoToken: conteudo_em_dia },
        { id: 3, email: "c@x.com", currentToken: "", currentConteudoToken: "" },
      ],
      SECRET,
      {
        putReverse: async (_t, email) => {
          ordem.push(`kv:${email}`);
        },
        putConteudo: async () => {},
        patchKit: async (id) => {
          ordem.push(`kit:${id}`);
          if (id === 3) throw new Error("Kit fora");
        },
      },
      () => {},
    );
    assert.deepEqual(r, { written: 1, skipped: 1, failed: 1 });
    assert.deepEqual(ordem, ["kv:a@x.com", "kit:1", "kv:b@x.com", "kv:c@x.com", "kit:3"]);
  });

  it("#16343: rodar de novo não troca o token de ninguém nem volta ao Kit (roda em toda projeção)", async () => {
    const kit = new Map<number, { escrita: string; conteudo: string }>();
    const emails = ["a@x.com", "b@x.com"];
    const rodar = () =>
      writeApoiadorTokens(
        emails.map((email, i) => ({
          id: i + 1,
          email,
          currentToken: kit.get(i + 1)?.escrita ?? "",
          currentConteudoToken: kit.get(i + 1)?.conteudo ?? "",
        })),
        SECRET,
        {
          putReverse: async () => {},
          putConteudo: async () => {},
          patchKit: async (id, tokens) => {
            kit.set(id, tokens);
          },
        },
        () => {},
      );
    assert.deepEqual(await rodar(), { written: 2, skipped: 0, failed: 0 });
    const primeiro = structuredClone([...kit]);
    assert.deepEqual(await rodar(), { written: 0, skipped: 2, failed: 0 });
    assert.deepEqual([...kit], primeiro);
    // E o token não depende do que está no Kit: campo apagado recebe o mesmo de antes.
    kit.clear();
    await rodar();
    assert.deepEqual([...kit], primeiro);
  });

  it("falha na entrada reversa nunca deixa o link no e-mail sem KV: o Kit não é tocado", async () => {
    let patched = 0;
    const r = await writeApoiadorTokens(
      [{ id: 1, email: "a@x.com", currentToken: "", currentConteudoToken: "" }],
      SECRET,
      { putReverse: async () => { throw new Error("KV 500"); }, putConteudo: async () => {}, patchKit: async () => { patched++; } },
      () => {},
    );
    assert.deepEqual(r, { written: 0, skipped: 0, failed: 1 });
    assert.equal(patched, 0);
  });
});

// ── 6. a central para todos os níveis e o rollout sem deploy nem DNS ──────

describe("#15950 — central de preferências fora do piloto, rollout seguro", () => {
  it("platform.config.json: o piloto cobre os quatro níveis e a config segue válida", () => {
    const cfg = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as { apoio_preferencias: unknown };
    const r = resolveApoioPreferenciasConfig(cfg.apoio_preferencias);
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual(sorted(r.config.pilotoNiveis), sorted(["amigo", "apoiador", "mantenedor", "patrono"]));
  });

  it("o Worker novo declara o domínio decidido e tem workflow de deploy (caller fino de deploy-worker.yml)", () => {
    const toml = readFileSync(resolve(ROOT, "workers/apoiador/wrangler.toml"), "utf8");
    assert.match(toml, /pattern = "apoiador\.diar\.ia\.br"\s*\ncustom_domain = true/);
    assert.match(toml, /\[observability\]\s*\nenabled = true/);
    const wf = readFileSync(resolve(ROOT, ".github/workflows/deploy-apoiador.yml"), "utf8");
    assert.match(wf, /uses: \.\/\.github\/workflows\/deploy-worker\.yml/);
    assert.match(wf, /worker: apoiador/);
  });

  it("os KVs do Worker novo são os mesmos dos Workers de origem (POLL, nível, allowlist)", () => {
    const novo = readFileSync(resolve(ROOT, "workers/apoiador/wrangler.toml"), "utf8");
    const artigos = readFileSync(resolve(ROOT, "workers/artigos/wrangler.toml"), "utf8");
    const retro = readFileSync(resolve(ROOT, "workers/retrospectiva/wrangler.toml"), "utf8");
    const idOf = (toml: string, binding: string) =>
      new RegExp(`binding = "${binding}"\\s*\\nid = "([0-9a-f]{32})"`).exec(toml)?.[1];
    assert.ok(idOf(novo, "POLL"));
    assert.equal(idOf(novo, "POLL"), idOf(artigos, "POLL"));
    assert.equal(idOf(novo, "ARTIGOS_APOIO_NIVEL"), idOf(artigos, "ARTIGOS_APOIO_NIVEL"));
    assert.equal(idOf(novo, "ALLOWLIST"), idOf(retro, "ALLOWLIST"));
  });
});

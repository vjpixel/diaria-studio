/**
 * test/apoiador-residuo-15950.test.ts (#15950, fatia do resíduo)
 *
 * O que a 1ª fatia (#16017) e o rodapé (#16029) deixaram:
 *
 *   1. links de ENTREGA dos e-mails de bônus com o token único (e o
 *      `apoio_token` de reserva durante a compatibilidade);
 *   2. voto do tema dentro da página (`POST /votar`), na mesma urna do link do
 *      e-mail (`voto_token`);
 *   3. contagem de meses da Hora Prática e da caneca (Núcleo).
 */
import { runInNewContext } from "node:vm";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  APOIADOR_CONTEUDO_MERGE_TAG,
  withConteudoOuGateLinks,
} from "../scripts/lib/shared/apoiador-links.ts";
import { APOIO_GATE_TOKEN_MERGE_TAG } from "../scripts/lib/shared/apoio-gate-token.ts";
import {
  APOIO_GATE_TOKEN_KIT_FIELD,
  withApoioGateTokenLinks,
} from "../scripts/lib/shared/apoio-gate-token.ts";
import { APOIADOR_CONTEUDO_KIT_FIELD, apoiadorTokenKvKey, computeApoiadorToken } from "../scripts/lib/shared/apoiador-token.ts";
import {
  APOIO_DESDE_KV_PREFIX,
  apoioDesdeKvKey,
  canecaDueOn,
  mesesCompletos,
  nucleoContagem,
  parseApoioDesde,
} from "../scripts/lib/shared/apoiador-meses.ts";
import { nucleoMugDueOn } from "../scripts/lib/apoio-contacts-store.ts";
import { apoioLevelKvKey } from "../scripts/lib/shared/apoio-level-verify.ts";
import { ballotKey, eleitorHash, resultKey, voteKey, type BallotTema } from "../scripts/lib/shared/voto-tema-core.ts";
import {
  APOIADOR_TOKENS_PUSH_COMMAND,
  checkApoiadorLinkTokensReady,
  runPublishManualDeBolsoKit,
  type PublishManualDeBolsoKitDeps,
} from "../scripts/publish-manual-de-bolso-kit.ts";
import { buildTagFilter } from "../scripts/lib/kit-broadcasts.ts";
import {
  readApoioNivelNamespaceId,
  selectNucleoDesdeRows,
  writeNucleoDesde,
} from "../scripts/apoiador-nucleo-desde.ts";
import apoiadorWorker, { handleGet, handleVotar, type Env as ApoiadorEnv } from "../workers/apoiador/src/index.ts";
import type { SelectableKitSubscriber } from "../scripts/lib/shared/kit-apoio-tag.ts";

const SECRET = "segredo-de-teste-com-tamanho-suficiente-123";
const NUCLEO = "nucleo@x.com";
const CONSELHO = "conselho@x.com";
const CLUBE = "clube@x.com";
const AGORA = new Date("2026-12-21T15:00:00Z"); // 12h em Brasília

// ── 1. links de entrega ───────────────────────────────────────────────────

describe("#15950 resíduo — link de entrega com o token único", () => {
  const corpo = `<a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612?email=a@b.c">guia</a>`;

  /** Liquid mínimo do teste: só o `{% if subscriber.X != blank %}A{% else %}B{% endif %}` e `{{ subscriber.X }}`. */
  function renderLiquid(html: string, subscriber: Record<string, string>): string {
    const cond = /\{% if subscriber\.(\w+) != blank %\}([\s\S]*?)\{% else %\}([\s\S]*?)\{% endif %\}/g;
    const semCond = html.replace(cond, (_m, campo: string, a: string, b: string) => ((subscriber[campo] ?? "") !== "" ? a : b));
    return semCond.replace(/\{\{ subscriber\.(\w+) \}\}/g, (_m, campo: string) => subscriber[campo] ?? "");
  }
  const hrefs = (html: string): string[] => [...html.matchAll(/href=(["'])(.*?)\1/g)].map((m) => m[2]);

  it("o link de entrega envolve o <a> inteiro na condicional: nenhum href leva {% %}, um <a> por ramo (nunca o de escrita)", () => {
    const { html, rewritten } = withConteudoOuGateLinks(corpo);
    assert.equal(rewritten, 1);
    for (const h of hrefs(html)) assert.doesNotMatch(h, /\{%|%\}/, `href com tag condicional: ${h}`);
    assert.equal(hrefs(html).length, 2, "um <a> por ramo");
    assert.ok(html.startsWith(`{% if subscriber.${APOIADOR_CONTEUDO_KIT_FIELD} != blank %}<a `), html);
    assert.ok(html.includes(`manual-de-bolso/2612?t=${APOIADOR_CONTEUDO_MERGE_TAG}"`), html);
    assert.ok(html.includes(`{% else %}<a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612?t=${APOIO_GATE_TOKEN_MERGE_TAG}"`), html);
    assert.ok(html.endsWith("{% endif %}"), html);
    assert.doesNotMatch(html, /email=a@b\.c/);
    // #16024: link de conteúdo é encaminhável, então nunca leva o token de escrita.
    assert.doesNotMatch(html, /subscriber\.apoiador_token\b/);
  });

  it("renderizado com o campo preenchido ou vazio: exatamente um link visível, com o token certo e o mesmo texto/UTMs", () => {
    const comUtm = `<p>Olá <a class="b" href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612?utm_source=kit&amp;utm_medium=email&amp;email=a@b.c" target="_blank">Abrir o guia</a>!</p>`;
    const { html } = withConteudoOuGateLinks(comUtm);
    const com = renderLiquid(html, { [APOIADOR_CONTEUDO_KIT_FIELD]: "tok-novo", [APOIO_GATE_TOKEN_KIT_FIELD]: "tok-velho" });
    const sem = renderLiquid(html, { [APOIADOR_CONTEUDO_KIT_FIELD]: "", [APOIO_GATE_TOKEN_KIT_FIELD]: "tok-velho" });
    for (const [saida, token] of [[com, "tok-novo"], [sem, "tok-velho"]] as const) {
      assert.equal(hrefs(saida).length, 1, saida);
      assert.equal((saida.match(/Abrir o guia/g) ?? []).length, 1, saida);
      assert.equal(hrefs(saida)[0], `https://retrospectiva.diar.ia.br/manual-de-bolso/2612?utm_source=kit&amp;utm_medium=email&amp;t=${token}`);
      assert.match(saida, /^<p>Olá <a class="b" href=".*" target="_blank">Abrir o guia<\/a>!<\/p>$/);
    }
  });

  it("links que não são do gate ficam intactos, e a reescrita é idempotente", () => {
    const outro = `<a href="https://diar.ia.br/p/x">fora</a> ${corpo}`;
    const um = withConteudoOuGateLinks(outro);
    assert.equal(um.rewritten, 1);
    assert.ok(um.html.startsWith(`<a href="https://diar.ia.br/p/x">fora</a> {% if`), um.html);
    const dois = withConteudoOuGateLinks(um.html);
    assert.equal(dois.rewritten, 0);
    assert.equal(dois.html, um.html);
    assert.equal(withConteudoOuGateLinks("<p>sem link</p>").rewritten, 0);
  });

  it("#16128: href do gate fora de <a> fechado (VML) ou em bloco condicional sem ?t= é contado em semToken", () => {
    const vml = `<!--[if mso]><v:roundrect href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612"></v:roundrect><![endif]-->`;
    const a = withConteudoOuGateLinks(vml);
    assert.equal(a.rewritten, 0);
    assert.equal(a.semToken, 1, "botão VML sem token");

    const blocoSemToken = `{% if subscriber.${APOIADOR_CONTEUDO_KIT_FIELD} != blank %}<a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612">guia</a>{% else %}x{% endif %}`;
    const b = withConteudoOuGateLinks(blocoSemToken);
    assert.equal(b.rewritten, 0);
    assert.equal(b.semToken, 1, "link do gate em bloco condicional sem ?t=");

    // corpo normal: tudo reescrito, nada sobra
    assert.equal(withConteudoOuGateLinks(corpo).semToken, 0);
    // misto: <a> comum é reescrito, o VML sobra
    assert.equal(withConteudoOuGateLinks(`${corpo}${vml}`).semToken, 1);
  });

  it("o default de withApoioGateTokenLinks (sem 3º argumento) continua o apoio_token de antes", () => {
    const antigo = withApoioGateTokenLinks(corpo);
    assert.ok(antigo.html.includes(`?t={{ subscriber.${APOIO_GATE_TOKEN_KIT_FIELD} }}"`));
    assert.doesNotMatch(antigo.html, /apoiador_token/);
  });

  const subs: SelectableKitSubscriber[] = [
    { id: 1, email_address: CLUBE, state: "active", fields: { apoio_nivel: "apoiador", [APOIADOR_CONTEUDO_KIT_FIELD]: "novo" } },
    { id: 2, email_address: CONSELHO, state: "active", fields: { apoio_nivel: "mantenedor", [APOIO_GATE_TOKEN_KIT_FIELD]: "velho" } },
    { id: 3, email_address: NUCLEO, state: "active", fields: { apoio_nivel: "patrono" } },
  ];

  it("recusa quando o custom field apoiador_conteudo_token não existe na conta do Kit", () => {
    const r = checkApoiadorLinkTokensReady(subs, [CLUBE], ["apoio_nivel", "apoio_token"]);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.reason, /apoiador_conteudo_token/);
    assert.ok((r.ok ? "" : r.reason).includes(APOIADOR_TOKENS_PUSH_COMMAND));
  });

  it("passa com o token único OU só com o apoio_token (reserva); recusa quem não tem nenhum", () => {
    const campos = ["apoio_nivel", "apoio_token", "apoiador_token", "apoiador_conteudo_token"];
    assert.deepEqual(checkApoiadorLinkTokensReady(subs, [CLUBE, CONSELHO], campos), { ok: true });
    const r = checkApoiadorLinkTokensReady(subs, [CLUBE, NUCLEO], campos);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.reason, /nucleo@x\.com/);
    assert.match(r.ok ? "" : r.reason, /1 membro/);
  });

  describe("publish-manual-de-bolso-kit com pagina_apoiador ligado", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pmb-15950-"));
    writeFileSync(
      join(tmp, "platform.config.json"),
      JSON.stringify({ apoio_preferencias: { enabled: true, piloto_niveis: ["patrono"], pagina_apoiador: true } }),
    );
    // Config sem a página: o link fica como antes.
    const tmpOff = mkdtempSync(join(tmpdir(), "pmb-15950-off-"));

    function deps(rootDir: string, fields: string[], out: { content: string; logs: string[] }): PublishManualDeBolsoKitDeps {
      let filter: unknown;
      return {
        rootDir,
        loadEnv: () => {},
        exists: (p) => p === "/tmp/email-15950.html",
        readText: () => `<p><a href="https://retrospectiva.diar.ia.br/manual-de-bolso/2612?email=x@y.z">Abrir o guia</a></p>`,
        writeState: () => {},
        readConfig: () => ({ audience_tag: "tag-do-guia", hora_pratica_audience_tag: "tag-do-nucleo" }),
        resolveKit: () => ({ ok: true, config: { apiKey: "k" } as never }),
        findTagIdByName: async () => 42,
        countKitTagMembers: async () => 1,
        createBroadcast: async (input) => {
          out.content = String((input as { content?: string }).content);
          filter = input.subscriber_filter;
          return { id: 901 };
        },
        getBroadcast: async () => ({ subscriber_filter: JSON.parse(JSON.stringify(filter ?? buildTagFilter(42))) }),
        listKitSubscribers: async () => [
          { id: 1, email_address: "x@y.z", state: "active", fields: { apoio_nivel: "mantenedor", [APOIADOR_CONTEUDO_KIT_FIELD]: "tok" } },
        ],
        listTagSubscriberEmails: async () => ["x@y.z"],
        fetchCustomFieldKeys: async () => fields,
        checkGuideInKv: async () => ({ ok: true, missing: [] }),
        now: () => new Date("2026-12-02T12:00:00.000Z"),
        log: (m) => out.logs.push(m),
        out: () => {},
      };
    }
    const argv = ["--aamm", "2612", "--publico", "guia", "--assunto", "Guia", "--corpo", "/tmp/email-15950.html", "--push"];

    it("cria o rascunho com o token de conteúdo e confere o campo antes", async () => {
      const out = { content: "", logs: [] as string[] };
      assert.equal(await runPublishManualDeBolsoKit(argv, deps(tmp, ["apoiador_conteudo_token"], out)), 0);
      assert.ok(out.content.includes(`manual-de-bolso/2612?t=${APOIADOR_CONTEUDO_MERGE_TAG}`), out.content);
      assert.ok(out.content.includes(`manual-de-bolso/2612?t=${APOIO_GATE_TOKEN_MERGE_TAG}`), out.content);
      for (const h of out.content.matchAll(/href=(["'])(.*?)\1/g)) assert.doesNotMatch(h[2], /\{%/, `href com {%: ${h[2]}`);
      assert.match(out.logs.join("\n"), /token de conteúdo/);
      // #16045: o rodapé de preferências sai junto com o link do gate reescrito.
      assert.ok(out.content.includes("diaria-apoio-pref-footer"), "rodapé presente");
      assert.ok(out.content.includes("Seus benefícios e preferências de e-mail"));
      assert.equal(out.content.split("diaria-apoio-pref-footer").length - 1 >= 1, true);
    });

    it("recusa (exit 2) o --push sem o campo apoiador_conteudo_token no Kit, antes de criar o broadcast", async () => {
      const out = { content: "", logs: [] as string[] };
      assert.equal(await runPublishManualDeBolsoKit(argv, deps(tmp, ["apoio_token"], out)), 2);
      assert.equal(out.content, "", "nenhum broadcast criado");
      assert.match(out.logs.join("\n"), /apoiador_conteudo_token/);
    });

    it("sem fetchCustomFieldKeys no publicador, recusa em vez de assumir o campo", async () => {
      const out = { content: "", logs: [] as string[] };
      const d = deps(tmp, ["apoiador_conteudo_token"], out);
      delete d.fetchCustomFieldKeys;
      assert.equal(await runPublishManualDeBolsoKit(argv, d), 2);
      assert.equal(out.content, "");
    });

    it("com a página desligada (config ausente), o link continua o apoio_token de antes", async () => {
      const out = { content: "", logs: [] as string[] };
      const d = deps(tmpOff, [], out);
      d.listKitSubscribers = async () => [
        { id: 1, email_address: "x@y.z", state: "active", fields: { apoio_nivel: "mantenedor", [APOIO_GATE_TOKEN_KIT_FIELD]: "tok" } },
      ];
      assert.equal(await runPublishManualDeBolsoKit(argv, d), 0);
      assert.ok(out.content.includes(`manual-de-bolso/2612?t={{ subscriber.${APOIO_GATE_TOKEN_KIT_FIELD} }}`), out.content);
      assert.doesNotMatch(out.content, /apoiador_token/);
    });

    it("limpeza", () => {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(tmpOff, { recursive: true, force: true });
    });
  });
});

// ── 2. meses do Núcleo ────────────────────────────────────────────────────

describe("#15950 resíduo — contagem de meses (Núcleo)", () => {
  it("canecaDueOn repete nucleoMugDueOn (a regra mora em dois lugares, o teste trava)", () => {
    for (const d of ["2026-12-01", "2026-08-31", "2026-07-31", "2026-09-30", "2024-08-31", "2026-12-31", "2025-01-31"]) {
      assert.equal(canecaDueOn(d), nucleoMugDueOn(d), d);
    }
    assert.equal(canecaDueOn("2026-12-01"), "2027-06-01");
    // Início anterior ao lançamento conta como 01/12/2026 (a regra do CRM).
    assert.equal(canecaDueOn("2026-10-15"), "2027-06-01");
  });

  it("parseApoioDesde aceita só data real AAAA-MM-DD", () => {
    assert.equal(parseApoioDesde("2026-12-01"), "2026-12-01");
    assert.equal(parseApoioDesde(" 2026-12-01 "), "2026-12-01");
    for (const ruim of ["2026-02-30", "2026-13-01", "01/12/2026", "", null, undefined, "2026-12-1"]) {
      assert.equal(parseApoioDesde(ruim as string), null, String(ruim));
    }
  });

  it("mesesCompletos conta meses de calendário fechados, nunca negativo", () => {
    assert.equal(mesesCompletos("2026-12-01", "2026-12-21"), 0);
    assert.equal(mesesCompletos("2026-12-01", "2027-01-01"), 1);
    assert.equal(mesesCompletos("2026-12-15", "2027-01-14"), 0);
    assert.equal(mesesCompletos("2026-12-15", "2027-01-15"), 1);
    assert.equal(mesesCompletos("2026-12-01", "2027-06-01"), 6);
    assert.equal(mesesCompletos("2027-01-01", "2026-12-01"), 0);
  });

  it("nucleoContagem: caneca fecha em 6 meses; sem início válido não há contagem", () => {
    const antes = nucleoContagem("2026-12-01", "2027-05-31");
    assert.deepEqual(antes, { desde: "2026-12-01", meses: 5, canecaEm: "2027-06-01", canecaFechada: false });
    const dia = nucleoContagem("2026-12-01", "2027-06-01");
    assert.equal(dia?.canecaFechada, true);
    assert.equal(dia?.meses, 6);
    assert.equal(nucleoContagem(null, "2026-12-21"), null);
    assert.equal(nucleoContagem("lixo", "2026-12-21"), null);
  });

  it("a chave do início não colide com o prefixo `apoio:` que o sync do nível lista e apaga", async () => {
    const k = await apoioDesdeKvKey(" Nucleo@X.com ");
    assert.ok(k.startsWith(APOIO_DESDE_KV_PREFIX));
    assert.ok(!k.startsWith("apoio:"));
    assert.equal(k, await apoioDesdeKvKey("nucleo@x.com"));
    // mesmo hash do nível, prefixo diferente
    assert.equal(k.slice(APOIO_DESDE_KV_PREFIX.length), (await apoioLevelKvKey("nucleo@x.com")).slice("apoio:".length));
  });

  describe("scripts/apoiador-nucleo-desde.ts", () => {
    it("uma linha por e-mail do contato com início válido; duplicata fica com a data mais antiga", () => {
      const rows = selectNucleoDesdeRows([
        { emails: ["A@x.com", "a2@x.com"], nucleoStartedOn: "2026-12-01" },
        { emails: ["a@x.com"], nucleoStartedOn: "2026-10-05" },
        { emails: ["b@x.com"] },
        { emails: ["c@x.com"], nucleoStartedOn: "lixo" },
      ]);
      assert.deepEqual(
        rows.sort((p, q) => (p.email < q.email ? -1 : 1)),
        [
          { email: "a2@x.com", desde: "2026-12-01" },
          { email: "a@x.com", desde: "2026-10-05" },
        ],
      );
    });

    it("lê o id do binding ARTIGOS_APOIO_NIVEL do wrangler.toml do Worker novo", () => {
      assert.equal(
        readApoioNivelNamespaceId('[[kv_namespaces]]\nbinding = "ARTIGOS_APOIO_NIVEL"\nid = "abc123"\n'),
        "abc123",
      );
      assert.equal(readApoioNivelNamespaceId('binding = "ARTIGOS_APOIO_NIVEL"\nid = "PLACEHOLDER_X"'), undefined);
      assert.equal(readApoioNivelNamespaceId("nada"), undefined);
    });

    it("grava chave a chave, conta falhas sem parar e nunca apaga", async () => {
      const puts: Array<[string, string]> = [];
      const r = await writeNucleoDesde(
        [
          { email: "a@x.com", desde: "2026-12-01" },
          { email: "quebra@x.com", desde: "2026-12-01" },
          { email: "c@x.com", desde: "2026-11-01" },
        ],
        {
          put: async (k, v) => {
            if (k === (await apoioDesdeKvKey("quebra@x.com"))) throw new Error("KV 500");
            puts.push([k, v]);
          },
        },
        () => {},
      );
      assert.deepEqual(r, { written: 2, failed: 1 });
      assert.deepEqual(puts.map(([, v]) => v), ["2026-12-01", "2026-11-01"]);
    });
  });
});

// ── 3. Worker: voto e contagem ────────────────────────────────────────────

/** KV com `get`/`put`/`list` por prefixo (o que o Worker usa no `POLL`). */
class FakeKv {
  readonly data = new Map<string, string>();
  readonly puts: string[] = [];
  /** Só o `list` cai (a votação some, o resto da página segue). */
  listDown = false;
  /** Quantas vezes o `list` foi chamado (cobrado como escrita no KV). */
  lists = 0;
  async get(k: string) {
    return this.data.get(k) ?? null;
  }
  async put(k: string, v: string) {
    this.puts.push(k);
    this.data.set(k, v);
  }
  async list(opts: { prefix?: string }) {
    this.lists++;
    if (this.listDown) throw new Error("KV fora do ar");
    const keys = [...this.data.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).map((name) => ({ name }));
    return { keys, list_complete: true };
  }
}

interface WorkerFixture {
  env: ApoiadorEnv;
  poll: FakeKv;
  nivel: FakeKv;
}

async function worker(opts: { ballot?: Partial<BallotTema> | null; ciclo?: string; resultado?: boolean } = {}): Promise<WorkerFixture> {
  const poll = new FakeKv();
  const nivel = new FakeKv();
  const add = async (email: string, lvl: string) => {
    poll.data.set(apoiadorTokenKvKey(await computeApoiadorToken(SECRET, email)), email);
    nivel.data.set(await apoioLevelKvKey(email), lvl);
  };
  await add(NUCLEO, "patrono");
  await add(CONSELHO, "mantenedor");
  await add(CLUBE, "apoiador");
  const ciclo = opts.ciclo ?? "2701";
  if (opts.ballot !== null) {
    const ballot: BallotTema = {
      titulo: "Tema de janeiro",
      opcoes: [
        { n: 1, titulo: "Agentes no dia a dia", descricao: "Como usar agentes sem se perder." },
        { n: 2, titulo: "Prompts de bolso", descricao: "Modelos prontos para o trabalho." },
      ],
      // Fechado na abertura: o Clube não está no eleitorado.
      eleitores: [await eleitorHash(NUCLEO), await eleitorHash(CONSELHO)],
      aberta_em: "2026-12-20T12:00:00-03:00",
      prazo: "2026-12-28T09:00:00-03:00",
      ...opts.ballot,
    };
    poll.data.set(ballotKey(ciclo), JSON.stringify(ballot));
  }
  if (opts.resultado) poll.data.set(resultKey(ciclo), JSON.stringify({ vencedor: 1 }));
  const env = { POLL: poll, ARTIGOS_APOIO_NIVEL: nivel, PREF_DIARIA_ATIVA: "1" } as unknown as ApoiadorEnv;
  return { env, poll, nivel };
}

const tokenOf = (email: string) => computeApoiadorToken(SECRET, email);
const getPage = async (t: string, env: ApoiadorEnv, agora: Date = AGORA) => {
  const res = await handleGet(new Request(`https://apoiador.diar.ia.br/?t=${t}`), env, () => agora);
  return { status: res.status, body: await res.text() };
};
const votar = async (t: string, form: Array<[string, string]>, env: ApoiadorEnv) => {
  const res = await handleVotar(
    new Request(`https://apoiador.diar.ia.br/votar?t=${t}`, { method: "POST", body: new URLSearchParams(form) }),
    env,
    () => AGORA,
  );
  return { status: res.status, body: await res.text() };
};

describe("#15950 resíduo — voto do tema na página", () => {
  it("eleitor vê a cédula aberta, com o prazo e a contagem parcial; GET nunca grava", async () => {
    const f = await worker();
    const r = await getPage(await tokenOf(CONSELHO), f.env);
    assert.equal(r.status, 200);
    assert.match(r.body, /Tema de janeiro/);
    assert.match(r.body, /Agentes no dia a dia/);
    assert.match(r.body, /28\/12\/2026 às 09:00/);
    assert.match(r.body, /action="\/votar\?t=[0-9a-f]{32}&amp;cedula=2701#voto"/);
    assert.match(r.body, /name="ciclo" value="2701"/);
    assert.match(r.body, />Votar</);
    assert.doesNotMatch(r.body, /→|←/);
    assert.deepEqual(f.poll.puts, []);
  });

  const clicar = async (email: string, env: ApoiadorEnv, ciclo: string, opcao: string, agora: Date = AGORA) => {
    const url = `https://apoiador.diar.ia.br/?t=${await tokenOf(email)}&ciclo=${ciclo}&opcao=${opcao}`;
    const res = await handleGet(new Request(url), env, () => agora);
    return res.text();
  };

  it("link do e-mail: a opção vem marcada e o formulário se envia; o GET não grava", async () => {
    const f = await worker();
    const body = await clicar(CONSELHO, f.env, "2701", "2");
    assert.match(body, /value="2" checked/);
    assert.doesNotMatch(body, /value="1" checked/);
    assert.match(body, /f\.submit\(\)/);
    assert.match(body, /history\.replaceState/);
    assert.deepEqual(f.poll.puts, []);
  });

  it("sem link de voto a página nunca vota sozinha, nem depois de votar", async () => {
    const f = await worker();
    const t = await tokenOf(CONSELHO);
    assert.doesNotMatch((await getPage(t, f.env)).body, /<script>/);
    assert.doesNotMatch((await votar(t, [["ciclo", "2701"], ["opcao", "2"]], f.env)).body, /<script>/);
    // Mesmo link de novo: o voto já é esse, nada a reenviar.
    assert.doesNotMatch(await clicar(CONSELHO, f.env, "2701", "2"), /<script>/);
    // Outra opção do e-mail troca o voto.
    const troca = await clicar(CONSELHO, f.env, "2701", "1");
    assert.match(troca, /value="1" checked/);
    assert.match(troca, /<script>/);
  });

  it("voto que não pode ser dado avisa e nunca se envia", async () => {
    const aviso = /Seu voto não foi registrado/;
    const f = await worker();
    for (const [ciclo, opcao] of [["2612", "1"], ["2701", "9"], ["2701", "1x"]]) {
      const body = await clicar(CONSELHO, f.env, ciclo, opcao);
      assert.match(body, aviso, `${ciclo}/${opcao}`);
      assert.match(body, /<div id="voto"><div class="erro">/);
      assert.doesNotMatch(body, /<script>/);
    }
    assert.match(await clicar(CONSELHO, f.env, "2701", "9"), /a opção do link não existe/);
    assert.match(await clicar(CLUBE, f.env, "2701", "1"), aviso);
    const vencida = await clicar(CONSELHO, f.env, "2701", "1", new Date("2026-12-29T12:00:00-03:00"));
    assert.match(vencida, aviso);
    assert.doesNotMatch(vencida, /<script>/);
    assert.doesNotMatch((await getPage(await tokenOf(CLUBE), f.env)).body, aviso);
  });

  it("falha do KV no link de voto nunca se passa por votação encerrada", async () => {
    const f = await worker();
    f.poll.listDown = true;
    const body = await clicar(CONSELHO, f.env, "2701", "1");
    assert.match(body, /não consegui abrir a votação agora/);
    assert.doesNotMatch(body, /já ter encerrado|<script>/);
  });

  it("eleitor da cédula vota pelo link mesmo sem o nível sincronizado, como no link antigo", async () => {
    const f = await worker();
    f.nivel.data.clear();
    const body = await clicar(CONSELHO, f.env, "2701", "1");
    assert.match(body, /value="1" checked/);
    assert.match(body, /<script>/);
  });

  it("link só de leitura com opção: avisa, não mostra a cédula e não vota", async () => {
    const f = await worker();
    const t = "d".repeat(32);
    f.poll.data.set(`apoiadorconteudo:${t}`, CONSELHO);
    const res = await handleGet(new Request(`https://apoiador.diar.ia.br/?t=${t}&ciclo=2701&opcao=1`), f.env, () => AGORA);
    const body = await res.text();
    assert.match(body, /este link é só de leitura/);
    assert.doesNotMatch(body, /Tema de janeiro|<script>|action="\/votar/);
  });

  it("GET /votar volta à página sem votar", async () => {
    const f = await worker();
    const res = await apoiadorWorker.fetch(new Request(`https://apoiador.diar.ia.br/votar?t=${"e".repeat(32)}`), f.env);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), `/?t=${"e".repeat(32)}#voto`);
    assert.deepEqual(f.poll.puts, []);
  });

  it("#16344: aba reaberta depois do voto mantém a cédula de quem não tem nível sincronizado", async () => {
    const f = await worker();
    f.nivel.data.clear();
    const t = await tokenOf(CONSELHO);
    await votar(t, [["ciclo", "2701"], ["opcao", "2"]], f.env);
    const res = await apoiadorWorker.fetch(new Request(`https://apoiador.diar.ia.br/votar?t=${t}&cedula=2701`), f.env);
    assert.equal(res.headers.get("location"), `/?t=${t}&cedula=2701#voto`);
    const url = new URL(res.headers.get("location") as string, "https://apoiador.diar.ia.br");
    const body = await (await handleGet(new Request(url), f.env, () => AGORA)).text();
    assert.match(body, /value="2" checked/);
    assert.doesNotMatch(body, /Seu voto não foi registrado|<script>/);
    // `cedula` não abre a cédula para quem não é eleitor, nem em link só de leitura.
    const fora = await handleGet(new Request(`https://apoiador.diar.ia.br/?t=${await tokenOf(CLUBE)}&cedula=2701`), f.env, () => AGORA);
    assert.doesNotMatch(await fora.text(), /Tema de janeiro|Seu voto não foi registrado/);
  });

  it("#16344: link com opção e sem ciclo não diz que a votação fechou", async () => {
    const f = await worker();
    const url = `https://apoiador.diar.ia.br/?t=${await tokenOf(CONSELHO)}&opcao=1`;
    const body = await (await handleGet(new Request(url), f.env, () => AGORA)).text();
    assert.match(body, /o link veio incompleto/);
    assert.doesNotMatch(body, /já ter encerrado|<script>/);
    assert.match(body, /Tema de janeiro/);
  });

  it("#16344: com duas cédulas abertas o link abre e grava a do próprio ciclo", async () => {
    const f = await worker();
    const ballot = JSON.parse(f.poll.data.get(ballotKey("2701")) as string) as BallotTema;
    f.poll.data.set(ballotKey("2702"), JSON.stringify({ ...ballot, titulo: "Tema de fevereiro" }));
    const t = await tokenOf(CONSELHO);
    assert.match((await getPage(t, f.env)).body, /Tema de fevereiro/);
    const doLink = await clicar(CONSELHO, f.env, "2701", "1");
    assert.match(doLink, /Tema de janeiro/);
    assert.doesNotMatch(doLink, /Tema de fevereiro/);
    assert.match(doLink, /name="ciclo" value="2701"/);
    await votar(t, [["ciclo", "2701"], ["opcao", "1"]], f.env);
    assert.ok(f.poll.data.has(voteKey("2701", CONSELHO)));
    assert.ok(!f.poll.data.has(voteKey("2702", CONSELHO)));
  });

  it("#16344: o script de autoenvio envia uma vez e tira a intenção de voto da URL", async () => {
    const f = await worker();
    const body = await clicar(CONSELHO, f.env, "2701", "2");
    const script = /<script>([\s\S]*?)<\/script>/.exec(body)?.[1] as string;
    const rodar = (temForm: boolean) => {
      let envios = 0;
      const urls: string[] = [];
      runInNewContext(script, {
        URL,
        location: { href: "https://apoiador.diar.ia.br/?t=abc&ciclo=2701&opcao=2#voto" },
        history: { replaceState: (_s: unknown, _t: string, u: string) => urls.push(u) },
        document: { getElementById: (id: string) => (temForm && id === "form-voto" ? { submit: () => envios++ } : null) },
      });
      return { envios, urls };
    };
    assert.deepEqual(rodar(true), { envios: 1, urls: ["/?t=abc&cedula=2701#voto"] });
    assert.deepEqual(rodar(false), { envios: 0, urls: [] });
  });

  it("quem não é do eleitorado nunca vê a seção (nem que existe votação)", async () => {
    const f = await worker();
    const r = await getPage(await tokenOf(CLUBE), f.env);
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.body, /Tema de janeiro/);
    assert.doesNotMatch(r.body, /action="\/votar/);
  });

  it("GET de quem não pode ser eleitor (Clube, nível ilegível) não chama `list` no KV (#16040)", async () => {
    const f = await worker();
    const r = await getPage(await tokenOf(CLUBE), f.env);
    assert.equal(r.status, 200);
    assert.equal(f.poll.lists, 0);
    // Nível ilegível: o ARTIGOS_APOIO_NIVEL falha, a página abre sem votação e sem list.
    const g = await worker();
    (g.env as unknown as { ARTIGOS_APOIO_NIVEL: unknown }).ARTIGOS_APOIO_NIVEL = {
      get: async () => {
        throw new Error("KV fora");
      },
    };
    const r2 = await getPage(await tokenOf(CONSELHO), g.env);
    assert.equal(r2.status, 200);
    assert.equal(g.poll.lists, 0);
    // Eleitor (Conselho) segue listando: a seção continua aparecendo.
    const h = await worker();
    const r3 = await getPage(await tokenOf(CONSELHO), h.env);
    assert.match(r3.body, /action="\/votar/);
    assert.ok(h.poll.lists > 0);
  });

  it("sem cédula, com resultado final ou depois do prazo: sem seção", async () => {
    for (const cenario of [{ ballot: null }, { resultado: true }, { ballot: { prazo: "2026-12-20T09:00:00-03:00" } }]) {
      const f = await worker(cenario);
      const r = await getPage(await tokenOf(CONSELHO), f.env);
      assert.equal(r.status, 200);
      assert.doesNotMatch(r.body, /action="\/votar/, JSON.stringify(cenario));
    }
  });

  it("KV de votação fora do ar: a página abre sem a seção, com os bônus e as preferências", async () => {
    const f = await worker();
    f.poll.listDown = true;
    const r = await getPage(await tokenOf(CONSELHO), f.env);
    assert.equal(r.status, 200);
    assert.match(r.body, /O que você tem/);
    assert.doesNotMatch(r.body, /action="\/votar/);
  });

  it("o voto cai na MESMA chave do voto pelo e-mail (último clique vence) e a página mostra o voto", async () => {
    const f = await worker();
    const t = await tokenOf(CONSELHO);
    const r = await votar(t, [["ciclo", "2701"], ["opcao", "2"]], f.env);
    assert.equal(r.status, 200);
    assert.match(r.body, /Voto registrado/);
    const gravado = JSON.parse(f.poll.data.get(voteKey("2701", CONSELHO)) ?? "null") as { opcao: number; ts: string };
    assert.equal(gravado.opcao, 2);
    assert.equal(gravado.ts, AGORA.toISOString());
    assert.deepEqual(f.poll.puts, [voteKey("2701", CONSELHO)]);
    assert.match(r.body, /value="2" checked/);
    assert.match(r.body, /Parcial: 1 voto\./);
    assert.match(r.body, />Trocar meu voto</);

    // Troca: sobrescreve a mesma chave, sem somar.
    const troca = await votar(t, [["ciclo", "2701"], ["opcao", "1"]], f.env);
    assert.equal(troca.status, 200);
    assert.equal((JSON.parse(f.poll.data.get(voteKey("2701", CONSELHO))!) as { opcao: number }).opcao, 1);
    assert.match(troca.body, /Parcial: 1 voto\./);
  });

  it("o voto vale para quem lê com outro e-mail: grava sob o e-mail do Kit, o do token", async () => {
    const f = await worker();
    const t = await tokenOf(NUCLEO);
    await votar(t, [["ciclo", "2701"], ["opcao", "1"]], f.env);
    assert.ok(f.poll.data.has(voteKey("2701", NUCLEO)));
  });

  it("recusa sem gravar: fora do eleitorado, encerrada, depois do prazo, opção ou ciclo inválidos", async () => {
    const casos: Array<{ nome: string; email: string; cenario?: Parameters<typeof worker>[0]; form: Array<[string, string]>; status: number }> = [
      { nome: "fora do eleitorado", email: CLUBE, form: [["ciclo", "2701"], ["opcao", "1"]], status: 403 },
      { nome: "resultado final", email: CONSELHO, cenario: { resultado: true }, form: [["ciclo", "2701"], ["opcao", "1"]], status: 409 },
      { nome: "prazo vencido", email: CONSELHO, cenario: { ballot: { prazo: "2026-12-20T09:00:00-03:00" } }, form: [["ciclo", "2701"], ["opcao", "1"]], status: 409 },
      { nome: "opção que não existe", email: CONSELHO, form: [["ciclo", "2701"], ["opcao", "9"]], status: 400 },
      { nome: "opção malformada", email: CONSELHO, form: [["ciclo", "2701"], ["opcao", "1; drop"]], status: 400 },
      { nome: "ciclo malformado", email: CONSELHO, form: [["ciclo", "../x"], ["opcao", "1"]], status: 400 },
      { nome: "ciclo sem cédula", email: CONSELHO, form: [["ciclo", "2601"], ["opcao", "1"]], status: 409 },
      { nome: "sem opção", email: CONSELHO, form: [["ciclo", "2701"]], status: 400 },
    ];
    for (const c of casos) {
      const f = await worker(c.cenario);
      const r = await votar(await tokenOf(c.email), c.form, f.env);
      assert.equal(r.status, c.status, c.nome);
      assert.deepEqual(f.poll.puts, [], `${c.nome}: nada gravado`);
    }
  });

  it("token desconhecido, merge tag crua e pref_token de outro formato nunca gravam voto", async () => {
    const f = await worker();
    for (const t of ["0".repeat(32), "{{ subscriber.apoiador_token }}", "xyz"]) {
      const r = await votar(encodeURIComponent(t), [["ciclo", "2701"], ["opcao", "1"]], f.env);
      assert.ok(r.status >= 400, t);
    }
    assert.deepEqual(f.poll.puts, []);
  });

  it("falha do KV ao gravar responde 503, nunca 200 com voto perdido", async () => {
    const f = await worker();
    const ok = f.poll;
    (f.env as unknown as { POLL: unknown }).POLL = {
      get: (k: string) => ok.get(k),
      list: (o: { prefix?: string }) => ok.list(o),
      put: async () => {
        throw new Error("KV 500");
      },
    };
    const r = await votar(await tokenOf(CONSELHO), [["ciclo", "2701"], ["opcao", "1"]], f.env);
    assert.equal(r.status, 503);
    assert.doesNotMatch(r.body, /Voto registrado/);
  });

  it("#16047: put ok e releitura (list) que lança: responde voto registrado, não 503", async () => {
    const f = await worker();
    f.poll.listDown = true;
    const r = await votar(await tokenOf(CONSELHO), [["ciclo", "2701"], ["opcao", "2"]], f.env);
    assert.equal(r.status, 200);
    assert.match(r.body, /Voto registrado/);
    assert.doesNotMatch(r.body, /Não consegui registrar/);
    assert.match(r.body, /value="2" checked/);
    assert.deepEqual(f.poll.puts, [voteKey("2701", CONSELHO)]);
  });

  it("#16047: put ok e get de um voto alheio que lança: também é sucesso", async () => {
    const f = await worker();
    const base = f.poll;
    let gravou = false;
    (f.env as unknown as { POLL: unknown }).POLL = {
      get: async (k: string) => {
        if (gravou && k.startsWith("vote:") && k !== voteKey("2701", CONSELHO)) throw new Error("KV 500");
        return base.get(k);
      },
      list: async (o: { prefix?: string }) => {
        const r = await base.list(o);
        return { ...r, keys: [...r.keys, { name: voteKey("2701", "alheio@x.com") }] };
      },
      put: async (k: string, v: string) => {
        gravou = true;
        return base.put(k, v);
      },
    };
    const r = await votar(await tokenOf(CONSELHO), [["ciclo", "2701"], ["opcao", "1"]], f.env);
    assert.equal(r.status, 200);
    assert.match(r.body, /Voto registrado/);
  });
});

describe("#15950 resíduo — meses da caneca na página", () => {
  const comDesde = async (desde: string | null, nivelEmail = NUCLEO) => {
    const f = await worker({ ballot: null });
    if (desde) f.nivel.data.set(await apoioDesdeKvKey(nivelEmail), desde);
    return f;
  };

  const FEV = new Date("2027-02-21T15:00:00Z");

  it("Núcleo com início gravado: N de 6 na caneca, sem a data de entrada", async () => {
    const f = await comDesde("2026-12-15");
    const r = await getPage(await tokenOf(NUCLEO), f.env, FEV);
    assert.doesNotMatch(r.body, /Núcleo desde|15\/12\/2026|meses de Hora Prática/);
    assert.match(r.body, /2 de 6 meses\. Você completa os 6 meses em 15\/06\/2027\./);
  });

  it("caneca fechada depois dos 6 meses", async () => {
    const seis = await getPage(await tokenOf(NUCLEO), (await comDesde("2026-12-01")).env, new Date("2027-06-21T15:00:00Z"));
    assert.match(seis.body, /Os 6 meses fecharam em 01\/06\/2027: a caneca é sua\./);
  });

  it("sem início gravado, ou lixo no KV: os bônus aparecem sem contagem inventada", async () => {
    for (const desde of [null, "lixo"]) {
      const f = await comDesde(desde);
      const r = await getPage(await tokenOf(NUCLEO), f.env);
      assert.match(r.body, /Hora Prática/);
      assert.match(r.body, /Caneca do Núcleo/);
      assert.doesNotMatch(r.body, /de Hora Prática\./);
      assert.doesNotMatch(r.body, /de 6 meses|fecharam/);
    }
  });

  it("só o Núcleo: início gravado para outro nível não aparece, e a chave nem é lida", async () => {
    const f = await comDesde("2026-12-15", CONSELHO);
    const lidas: string[] = [];
    const original = f.nivel.get.bind(f.nivel);
    f.nivel.get = async (k: string) => {
      lidas.push(k);
      return original(k);
    };
    const r = await getPage(await tokenOf(CONSELHO), f.env);
    assert.doesNotMatch(r.body, /class="contagem"/);
    assert.ok(!lidas.some((k) => k.startsWith(APOIO_DESDE_KV_PREFIX)));
  });

  it("KV do início fora do ar: a página abre sem a contagem", async () => {
    const f = await comDesde("2026-12-15");
    const original = f.nivel.get.bind(f.nivel);
    f.nivel.get = async (k: string) => {
      if (k.startsWith(APOIO_DESDE_KV_PREFIX)) throw new Error("KV 500");
      return original(k);
    };
    const r = await getPage(await tokenOf(NUCLEO), f.env);
    assert.equal(r.status, 200);
    assert.match(r.body, /Caneca do Núcleo/);
    assert.doesNotMatch(r.body, /class="contagem"/);
  });
});

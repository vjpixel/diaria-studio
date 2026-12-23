/**
 * test/kit-cursos-turma-16356.test.ts (#16356)
 *
 * A aula de 14/01 reusa o form 10285964 da de 17/12 e separa as turmas pelo
 * campo `aula`. As leituras somavam as duas.
 *
 * Contrato: `GET /v4/forms/{form_id}/subscribers` devolve `fields` (objeto) em
 * cada inscrito.
 * https://developers.kit.com/api-reference/forms/list-subscribers-for-a-form
 * A doc ilustra `fields` com outra chave (`category`, string ou null); as
 * chaves são os campos personalizados da conta. Na resposta real desta conta
 * (23/12/2026, só GET) `aula` veio presente com `null` em todos os inscritos
 * anteriores ao campo.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildInscritosPayload, fetchKitCursosInscritos, filtrarTurma, type KitFormSubscriber } from "../scripts/lib/kit-cursos-inscritos.ts";
import { turmaDoInscrito, type KitCursosConfig } from "../scripts/lib/kit-cursos-utm.ts";
import { fetchKitCursosForms, formatKitCursosSection } from "../scripts/count-subscriptions-by-utm.ts";
import { parseListInscritosArgs } from "../scripts/list-kit-cursos-inscritos.ts";
import { coletarKit } from "../scripts/lib/anuncios-coleta.ts";
import { parseAnunciosConfig } from "../scripts/lib/anuncios-produtos-config.ts";
import { resolverFimDaAula } from "../scripts/lib/aula-inscritos-atualizacao.ts";
import { linhaDoKit } from "../scripts/lib/anuncios-snapshot.ts";
import { CLI_SPEC, parseCountArgs } from "../scripts/count-subscriptions-by-utm.ts";
import { resolveCliAction } from "../scripts/lib/cli-args.ts";

const CFG: KitCursosConfig = { apiKeyEnv: "KIT_CURSOS_API_KEY", forms: [{ id: 10285964, label: "Aulas" }] };
const ENV = { KIT_CURSOS_API_KEY: "k" };
const sub = (email: string, aula?: string | null): KitFormSubscriber => ({
  email_address: email,
  state: "active",
  created_at: "2026-12-10T12:00:00Z",
  added_at: "2026-12-10T12:00:00Z",
  ...(aula === undefined ? {} : { fields: { aula } }),
});
const SUBS = [sub("a@x.com", null), sub("b@x.com"), sub("c@x.com", ""), sub("d@x.com", "2027-01-14")];

describe("#16356 turma pelo campo aula", () => {
  it("null, ausente e vazio são a turma sem-campo, explícita", () => {
    assert.deepEqual(SUBS.map(turmaDoInscrito), ["sem-campo", "sem-campo", "sem-campo", "2027-01-14"]);
  });

  it("listagem filtra por turma e mantém por_turma do form inteiro", async () => {
    const p = await fetchKitCursosInscritos({ loadConfig: () => CFG, env: ENV, listForm: async () => SUBS, turma: "2027-01-14" });
    assert.deepEqual(p.inscritos.map((i) => i.email), ["d@x.com"]);
    assert.equal(p.total, 1);
    assert.deepEqual(p.por_turma, { "sem-campo": 3, "2027-01-14": 1 });
    assert.match(p.aviso_turma ?? "", /só o último valor/);
    const antiga = filtrarTurma(buildInscritosPayload(CFG.forms[0], SUBS), "sem-campo");
    assert.equal(antiga.total, 3);
    assert.deepEqual(antiga.por_estado, { active: 3 });
  });

  it("contagem por UTM aceita a turma e diz o que ficou de fora", async () => {
    const r = await fetchKitCursosForms({ loadConfig: () => CFG, env: ENV, listForm: async () => SUBS, turma: "2027-01-14" });
    assert.equal(r.forms[0].total, 1);
    assert.deepEqual(r.forms[0].porTurma, { "sem-campo": 3, "2027-01-14": 1 });
    assert.match(formatKitCursosSection(r), /turma 2027-01-14[\s\S]*sem-campo=3/);
  });

  it("--turma com erro de digitação é recusada", () => {
    assert.equal(parseListInscritosArgs(["--turma", "sem-campo"]).turma, "sem-campo");
    assert.throws(() => parseListInscritosArgs(["--turma", "14/01"]), /AAAA-MM-DD/);
  });

  it("dois produtos no mesmo form: sem soma em dobro, cada um com a sua turma", async () => {
    const produto = (id: string, turma: string | undefined, fim: string): Record<string, unknown> => ({
      id,
      nome: id,
      resultado: "inscricao_kit",
      kit: { form_id: 10285964, ...(turma ? { turma } : {}) },
      campanhas: { prefixo_nome: id },
      teste: { inicio: "2026-12-08", fim },
    });
    const { config } = parseAnunciosConfig({
      produtos: [produto("janeiro", "2027-01-14", "2027-01-14"), produto("dezembro", undefined, "2026-12-17")],
    });
    assert.ok(config);
    assert.equal(resolverFimDaAula(config, 10285964), "2026-12-17", "a task de 17/12 não herda o fim da outra aula");

    let leituras = 0;
    const r = await coletarKit(
      { listarFormulario: async () => (leituras++, SUBS), listarEmailsDaTag: async () => [] },
      config,
      { de: "2026-12-01", ate: "2026-12-31" },
    );
    assert.ok(r.ok);
    assert.equal(leituras, 1);
    for (const [i, esperado] of [[0, 1], [1, 4]] as const) {
      const kit = config.produtos[i].kit!;
      const n: number = r.dados.linhas.filter((l) => linhaDoKit(l, kit)).reduce((a, l) => a + l.inscricoes + l.organicas, 0);
      assert.equal(n, esperado, config.produtos[i].id);
    }
  });

  it("count-subscriptions aceita --turma=T e --turma T, e nunca cai no form inteiro", () => {
    for (const argv of [["--turma=2027-01-14"], ["--turma", "2027-01-14"]]) {
      assert.equal(resolveCliAction(argv, CLI_SPEC).kind, "run");
      assert.equal(parseCountArgs(argv).turma, "2027-01-14");
    }
    for (const argv of [["--turma"], ["--turma="], ["--turma", "--json"], ["--turmas=2027-01-14"], ["2027-01-14"]]) {
      assert.equal(resolveCliAction(argv, CLI_SPEC).kind, "error", argv.join(" "));
    }
    assert.throws(() => parseCountArgs(["--turma=14/01"]), /AAAA-MM-DD/);
    assert.equal(parseListInscritosArgs(["--turma=2027-01-14"]).turma, "2027-01-14");
    assert.throws(() => parseListInscritosArgs(["--turma="]), /AAAA-MM-DD/);
    assert.throws(() => parseListInscritosArgs(["--turma"]), /exige um valor/);
  });

  it("dois produtos na mesma (form, turma) com tags diferentes descontam as duas equipes", async () => {
    const produto = (id: string, tag: number): Record<string, unknown> => ({
      id,
      nome: id,
      resultado: "inscricao_kit",
      kit: { form_id: 10285964, tag_equipe_id: tag },
      campanhas: { prefixo_nome: id },
      teste: { inicio: "2026-12-08", fim: "2026-12-17" },
    });
    const { config } = parseAnunciosConfig({ produtos: [produto("um", 1), produto("dois", 2)] });
    assert.ok(config);
    const r = await coletarKit(
      { listarFormulario: async () => SUBS, listarEmailsDaTag: async (tag) => (tag === 1 ? ["a@x.com"] : ["B@x.com"]) },
      config,
      { de: "2026-12-01", ate: "2026-12-31" },
    );
    assert.ok(r.ok);
    assert.equal(r.dados.equipeDescontada, 2);
  });
});

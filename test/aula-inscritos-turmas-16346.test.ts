/**
 * #16346: uma aula por vez. O form 10285964 serve a de 17/12 (`sem-campo`) e a
 * de 14/01; a lista, a task agendada e o ranking não podem misturar as duas, e
 * a lista de dezembro não pode ser regravada depois da aula. Só fixtures em
 * diretório temporário.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AULA_INSCRITOS_PATHS,
  atualizarInscritos,
  aulaAtual,
  caminhosDaTurma,
  lerInscritosSnapshot,
  lerInscritosStatus,
} from "../scripts/lib/aula-inscritos-atualizacao.ts";
import { parseAnunciosConfig } from "../scripts/lib/anuncios-produtos-config.ts";
import { buildInscritosPayload, type InscritosPayload } from "../scripts/lib/kit-cursos-inscritos.ts";
import { parseAdsColetaArgs, parseInscritosArgs } from "../scripts/lib/aula-delegue.ts";
import { decidirRodadaAgendada } from "../scripts/aula-delegue/inscritos.ts";
import { aplicarMarcacaoGrupo, buildAulaInscritosPage } from "../scripts/studio-ui/studio-aula-inscritos.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FORM = 10285964;
const HOJE = new Date("2026-12-24T15:00:00Z");

const produto = (id: string, turma: string | undefined, inicio: string, fim: string) => ({
  id,
  nome: id,
  resultado: "inscricao_kit",
  kit: { form_id: FORM, ...(turma ? { turma } : {}) },
  campanhas: { prefixo_nome: id },
  teste: { inicio, fim },
});
const DEZ = produto("aula-1712", undefined, "2026-12-08", "2026-12-17");
const JAN = produto("aula-1401", "2027-01-14", "2026-12-22", "2027-01-14");
const loadConfig = () => ({ apiKeyEnv: "X", forms: [{ id: FORM, label: "Aulas" }] });

function payload(): InscritosPayload {
  const sub = (id: number, aula: string | null) => ({
    id,
    first_name: `Pessoa ${id}`,
    email_address: `p${id}@example.com`,
    state: "active",
    created_at: "2026-12-10T12:00:00Z",
    fields: { aula },
    referrer: null,
  });
  return buildInscritosPayload({ id: FORM, label: "Aulas" }, [sub(1, null), sub(2, "2027-01-14"), sub(3, "2027-01-14")]);
}

let root: string;
const produtos = (...p: unknown[]): void =>
  writeFileSync(join(root, "data/anuncios/produtos.json"), JSON.stringify({ produtos: p }));
/** Lista de dezembro já gravada, como a que existe no servidor. */
const DEZEMBRO = JSON.stringify({ account: "kit-cursos", form_id: FORM, inscritos: [] });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aula-turmas-16346-"));
  for (const d of ["data/aula-delegue", "data/anuncios", "scripts/aula-delegue"]) mkdirSync(join(root, d), { recursive: true });
  copyFileSync(join(REPO, "scripts/aula-delegue/template.html"), join(root, "scripts/aula-delegue/template.html"));
  writeFileSync(join(root, AULA_INSCRITOS_PATHS.grupo), JSON.stringify({ "1": true }));
  writeFileSync(join(root, AULA_INSCRITOS_PATHS.snapshot), DEZEMBRO);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("#16346 aula atual", () => {
  const cfg = (...p: unknown[]) => parseAnunciosConfig({ produtos: p }).config;

  it("é a próxima; todas passadas, a mais recente; sem produto, sem-campo", () => {
    assert.equal(aulaAtual(cfg(DEZ, JAN), FORM, "2026-12-12").turma, "sem-campo");
    assert.equal(aulaAtual(cfg(DEZ, JAN), FORM, "2026-12-17").turma, "sem-campo");
    assert.equal(aulaAtual(cfg(DEZ, JAN), FORM, "2026-12-18").turma, "2027-01-14");
    assert.equal(aulaAtual(cfg(DEZ, JAN), FORM, "2027-02-01").turma, "2027-01-14");
    assert.deepEqual(aulaAtual(cfg(), FORM, "2026-12-24"), { turma: "sem-campo", fim: null });
  });

  it("a task agendada volta a rodar quando o produto de 14/01 existe", () => {
    produtos(DEZ);
    assert.equal(decidirRodadaAgendada({}, root, HOJE, loadConfig as never).rodar, false);
    produtos(DEZ, JAN);
    assert.deepEqual(decidirRodadaAgendada({}, root, HOJE, loadConfig as never), { rodar: true, fim: "2027-01-14" });
  });

  it("--turma é validada", () => {
    assert.equal(parseInscritosArgs(["--turma", "2027-01-14"]).turma, "2027-01-14");
    assert.equal(parseAdsColetaArgs(["--turma=sem-campo"]).turma, "sem-campo");
    assert.throws(() => parseInscritosArgs(["--turma", "../x"]), /AAAA-MM-DD/);
  });
});

describe("#16346 listas separadas", () => {
  it("14/01 grava arquivos próprios, sem o grupo de dezembro, e não toca a lista de 17/12", async () => {
    produtos(DEZ, JAN);
    const r = await atualizarInscritos({ root, origem: "agendado", formId: FORM, agora: HOJE, buscar: async () => payload() });
    assert.equal(r.estado, "ok");
    assert.equal(r.estado === "ok" && r.total, 2);
    assert.equal(r.estado === "ok" && r.noGrupo, 0);
    assert.equal(lerInscritosSnapshot(root, "2027-01-14").snapshot?.total, 2);
    assert.ok(lerInscritosStatus(root, "2027-01-14").coletadoEm);
    assert.equal(readFileSync(join(root, AULA_INSCRITOS_PATHS.snapshot), "utf8"), DEZEMBRO);
    assert.match(readFileSync(join(root, caminhosDaTurma("2027-01-14").html), "utf8"), /aula de 14\/01/);
  });

  it("aula passada não é buscada de novo, com ou sem o produto de 14/01", async () => {
    for (const [ps, turma] of [[[DEZ], undefined], [[DEZ, JAN], "sem-campo"], [[], undefined]] as const) {
      produtos(...ps);
      const r = await atualizarInscritos({
        root,
        origem: "terminal",
        formId: FORM,
        turma,
        agora: HOJE,
        buscar: async () => assert.fail("não devia buscar"),
      });
      assert.equal(r.estado === "pulado" && r.motivo, "encerrada");
    }
    assert.equal(readFileSync(join(root, AULA_INSCRITOS_PATHS.snapshot), "utf8"), DEZEMBRO);
  });

  it("Studio mostra uma aula por vez e marca o grupo na turma certa", async () => {
    produtos(DEZ, JAN);
    await atualizarInscritos({ root, origem: "studio", formId: FORM, agora: HOJE, buscar: async () => payload() });
    const jan = await buildAulaInscritosPage({ rootDir: root, atualizacao: { agora: HOJE } });
    assert.match(jan, /Inscritos da aula de 14\/01/);
    assert.match(jan, /href="\?turma=sem-campo">17\/12/);
    assert.match(jan, /p2@example\.com/);
    assert.doesNotMatch(jan, /p1@example\.com/);
    const dez = await buildAulaInscritosPage({ rootDir: root, turma: "sem-campo", atualizacao: { agora: HOJE } });
    assert.match(dez, /Inscritos da aula de 17\/12/);
    assert.doesNotMatch(dez, /p2@example\.com/);
    assert.doesNotMatch(dez, /Atualizar agora<\/a>/);

    assert.equal(aplicarMarcacaoGrupo(root, { id: "2", noGrupo: true, turma: "2027-01-14" }).status, 200);
    assert.equal(existsSync(join(root, caminhosDaTurma("2027-01-14").grupo)), true);
    assert.equal(readFileSync(join(root, AULA_INSCRITOS_PATHS.grupo), "utf8"), JSON.stringify({ "1": true }));
    assert.equal(aplicarMarcacaoGrupo(root, { id: "2", noGrupo: true, turma: "../x" }).status, 400);
  });
});

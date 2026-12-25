/**
 * test/anuncios-coleta-agendada-15349.test.ts (#15349, coleta agendada)
 *
 * A coleta das 8h e das 20h do `/painel/anuncios`
 * (`scripts/anuncios-coleta-agendada.ts`): grava o mesmo snapshot do
 * "Atualizar agora" (`coletarEGravar`), fonte que falha mantém o último dado
 * bom, e o código de saída só vira 1 sem `data/`, sem configuração ou com
 * todas as fontes fora. Também trava as duas entradas do registro (horário,
 * script, guard, sem retry de rede). Só fakes: nenhum teste toca rede.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { exitDaColeta, querDryRun, RODADAS_PARA_AVISAR, runColetaAgendada } from "../scripts/anuncios-coleta-agendada.ts";
import { coletarEGravar } from "../scripts/lib/anuncios-atualizacao.ts";
import { parseAnunciosConfig, type AnunciosConfig } from "../scripts/lib/anuncios-produtos-config.ts";
import { gravarSnapshot, lerSnapshot, snapshotVazio } from "../scripts/lib/anuncios-snapshot.ts";
import type { FontesColeta } from "../scripts/lib/anuncios-coleta.ts";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks.ts";

const CONFIG_RAW = {
  conta_meta: "act_123",
  produtos: [
    {
      id: "aula-delegue",
      nome: "Aula Delegue ao Claude",
      resultado: "inscricao_kit",
      kit: { form_id: 777 },
      campanhas: { prefixo_nome: "Delegue ao Claude" },
      teste: { inicio: "2026-12-08", fim: "2026-12-17" },
    },
  ],
};

function config(): AnunciosConfig {
  const r = parseAnunciosConfig(CONFIG_RAW);
  assert.ok(r.config);
  return r.config;
}

const AGORA = new Date("2026-12-13T11:25:00Z");

/** Meta fora, Kit respondendo: falha parcial. */
const fontesParciais = (): FontesColeta => ({
  meta: { indisponivel: "META_ADS_ACCESS_TOKEN ausente" },
  hotmart: { indisponivel: "HOTMART_VENDAS_TOKEN ausente" },
  kit: { listarFormulario: async () => [], listarEmailsDaTag: async () => [] },
});

const fontesForaDoAr = (): FontesColeta => ({
  meta: { indisponivel: "x" },
  hotmart: { indisponivel: "y" },
  kit: { indisponivel: "z" },
});

describe("#15349 exitDaColeta", () => {
  it("falha parcial sai 0; todas fora ou nenhuma tentada sai 1", () => {
    assert.equal(exitDaColeta({ tentadas: ["meta", "kit"], falhas: [] }), 0);
    assert.equal(exitDaColeta({ tentadas: ["meta", "kit"], falhas: ["meta"] }), 0);
    assert.equal(exitDaColeta({ tentadas: ["meta", "kit"], falhas: ["meta", "kit"] }), 1);
    assert.equal(exitDaColeta({ tentadas: [], falhas: [] }), 1);
  });
});

describe("#16948 --dry-run na linha de comando", () => {
  it("é reconhecido", () => {
    assert.equal(querDryRun(["--dry-run"]), true);
    assert.equal(querDryRun([]), false);
  });
});

describe("#15349 coleta agendada", () => {
  let root: string;
  let linhas: string[];
  const log = (l: string): void => {
    linhas.push(l);
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "anuncios-agendada-"));
    linhas = [];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function comConfig(): void {
    mkdirSync(join(root, "data", "anuncios"), { recursive: true });
    writeFileSync(join(root, "data", "anuncios", "produtos.json"), JSON.stringify(CONFIG_RAW));
  }

  const nuncaColetar = async (): Promise<never> => {
    throw new Error("não pode coletar");
  };

  it("sem data/ sai 1 e não coleta", async () => {
    const code = await runColetaAgendada({ rootDir: root, agora: AGORA, dryRun: false, env: {}, coletar: nuncaColetar, log });
    assert.equal(code, 1);
    assert.match(linhas.join("\n"), /data\/ ausente/);
  });

  it("sem configuração válida sai 1 e não coleta", async () => {
    mkdirSync(join(root, "data"), { recursive: true });
    const code = await runColetaAgendada({ rootDir: root, agora: AGORA, dryRun: false, env: {}, coletar: nuncaColetar, log });
    assert.equal(code, 1);
    assert.match(linhas.join("\n"), /sem configuração de produtos válida/);
  });

  it("--dry-run não liga fontes nem coleta", async () => {
    comConfig();
    const code = await runColetaAgendada({
      rootDir: root,
      agora: AGORA,
      dryRun: true,
      env: {},
      coletar: nuncaColetar,
      fontes: () => {
        throw new Error("dry-run não liga fontes");
      },
      log,
    });
    assert.equal(code, 0);
    assert.match(linhas.join("\n"), /dry-run/);
    assert.ok(!existsSync(join(root, "data", "anuncios", "snapshot.json")));
  });

  it("falha parcial: grava o snapshot, mantém o dado bom da fonte que falhou e sai 0", async () => {
    comConfig();
    const anterior = snapshotVazio();
    anterior.meta = { dados: { de: "2026-12-01", ate: "2026-12-12", linhas: [] }, coletadoEm: "2026-12-12T23:25:00Z", tentativaEm: "2026-12-12T23:25:00Z", erro: null };
    gravarSnapshot(root, anterior);
    const code = await runColetaAgendada({ rootDir: root, agora: AGORA, dryRun: false, env: {}, fontes: fontesParciais, log });
    assert.equal(code, 0);
    const s = lerSnapshot(root).snapshot!;
    assert.equal(s.meta.coletadoEm, "2026-12-12T23:25:00Z", "Meta fora mantém o último dado bom");
    assert.equal(s.meta.tentativaEm, AGORA.toISOString());
    assert.match(s.meta.erro ?? "", /META_ADS_ACCESS_TOKEN ausente/);
    assert.equal(s.kit.coletadoEm, AGORA.toISOString());
    const texto = linhas.join("\n");
    assert.match(texto, /falha em dados da Meta: META_ADS_ACCESS_TOKEN ausente/);
    assert.match(texto, /snapshot gravado: 1 de 3 fonte\(s\) com dado novo \(inscrições do Kit\)/);
  });

  it("todas as fontes fora: sai 1, mas o snapshot registra a tentativa", async () => {
    comConfig();
    const code = await runColetaAgendada({ rootDir: root, agora: AGORA, dryRun: false, env: {}, fontes: fontesForaDoAr, log });
    assert.equal(code, 1);
    const gravado = JSON.parse(readFileSync(join(root, "data", "anuncios", "snapshot.json"), "utf8"));
    assert.equal(gravado.kit.tentativaEm, AGORA.toISOString());
    assert.equal(gravado.kit.coletadoEm, null);
  });

  it("exceção inesperada na coleta vira exit 1 com a mensagem, sem lançar", async () => {
    comConfig();
    const code = await runColetaAgendada({
      rootDir: root,
      agora: AGORA,
      dryRun: false,
      env: {},
      fontes: fontesParciais,
      coletar: async () => {
        throw new Error("disco cheio");
      },
      log,
    });
    assert.equal(code, 1);
    assert.match(linhas.join("\n"), /ERRO: disco cheio/);
  });

  const rodada = (n: number, fontes = fontesParciais): Promise<0 | 1> =>
    runColetaAgendada({ rootDir: root, agora: new Date(AGORA.getTime() + n * 12 * 3_600_000), dryRun: false, env: {}, fontes, log });

  const tudoBom = (): FontesColeta => ({
    ...fontesParciais(),
    meta: { fetchImpl: async () => new Response(JSON.stringify({ data: [] })), accessToken: "t", contaId: "123" },
  });

  it("#16948: fonte falhando há 4 rodadas seguidas sai 1 e nomeia a fonte e a seção", async () => {
    comConfig();
    assert.equal(RODADAS_PARA_AVISAR, 4);
    for (let n = 0; n < 3; n++) assert.equal(await rodada(n), 0, `rodada ${n + 1}`);
    assert.doesNotMatch(linhas.join("\n"), /AVISO:/);
    assert.equal(await rodada(3), 1);
    const texto = linhas.join("\n");
    assert.match(texto, /AVISO: dados da Meta falhando há 4 rodadas seguidas/);
    assert.match(texto, /AVISO: anúncios da Meta falhando há 4 rodadas seguidas/);
    assert.doesNotMatch(texto, /AVISO: inscrições do Kit/);
    assert.equal(await rodada(4), 1, "segue avisando enquanto persistir");
  });

  it("#16948: uma rodada boa zera a sequência", async () => {
    comConfig();
    for (let n = 0; n < 3; n++) await rodada(n);
    assert.equal(await rodada(3, tudoBom), 0);
    for (let n = 4; n < 7; n++) assert.equal(await rodada(n), 0, `rodada ${n + 1}`);
    assert.equal(await rodada(7), 1);
  });

  it("#16948: 'Atualizar agora' que falha não conta, e o que dá certo zera", async () => {
    comConfig();
    for (let n = 0; n < 3; n++) await rodada(n);
    await coletarEGravar(root, config(), fontesParciais(), new Date(AGORA.getTime() + 25 * 3_600_000));
    const contagem = JSON.parse(readFileSync(join(root, "data", "anuncios", "coleta-falhas.json"), "utf8"));
    assert.equal(contagem.porFonte.meta, 3);
    await coletarEGravar(root, config(), tudoBom(), new Date(AGORA.getTime() + 26 * 3_600_000));
    assert.equal(await rodada(3), 0);
  });

  it("#16948: contagem ilegível avisa no log e recomeça", async () => {
    comConfig();
    writeFileSync(join(root, "data", "anuncios", "coleta-falhas.json"), "{quebrado");
    assert.equal(await rodada(0), 0);
    assert.match(linhas.join("\n"), /coleta-falhas\.json ilegível/);
  });

  it("coletarEGravar devolve tentadas, falhas e o erro de cada uma", async () => {
    comConfig();
    const r = await coletarEGravar(root, config(), fontesParciais(), AGORA);
    assert.ok(r.tentadas.includes("meta") && r.tentadas.includes("kit"));
    assert.ok(r.falhas.includes("meta"));
    assert.ok(!r.falhas.includes("kit"));
    assert.equal(r.erros.meta, "META_ADS_ACCESS_TOKEN ausente");
  });
});

describe("#15349 registro das tasks da coleta", () => {
  const tasks = SCHEDULED_TASKS.filter((t) => t.name === "Diaria-Anuncios-Coleta" || t.name === "Diaria-Anuncios-Coleta-Noite");

  it("duas entradas, 08:25 e 20:25, no script da coleta, com guard da config", () => {
    assert.equal(tasks.length, 2);
    const horarios = tasks.map((t) => (t.schedule.kind === "daily" ? `${t.schedule.hour}:${t.schedule.minute}` : t.schedule.kind)).sort();
    assert.deepEqual(horarios, ["20:25", "8:25"]);
    for (const t of tasks) {
      assert.deepEqual(
        t.steps.map((s) => s.script),
        ["scripts/anuncios-coleta-agendada.ts"],
      );
      assert.equal(t.guard?.requiredFile, "anuncios/produtos.json");
      assert.ok(!t.retryOnTransientNetwork, "sem retry de rede: limite da Meta compartilhado");
    }
    assert.notEqual(tasks[0].logPath, tasks[1].logPath);
  });
});

/**
 * #15447 (inscritos da aula: atualizar sozinho e sob demanda) e #15438
 * (página de inscritos no Studio). Tudo com fixtures em diretório temporário:
 * nenhuma chamada ao Kit.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AULA_INSCRITOS_PATHS,
  FRESH_MIN_INTERVAL_MS,
  TRAVA_VENCIDA_MS,
  adquirirTrava,
  atualizarInscritos,
  decidirAgendado,
  decidirIntervalo,
  lerInscritosSnapshot,
  lerInscritosStatus,
  marcarNoGrupo,
  parseInscritosStatus,
  proximoStatus,
  resolverFimDaAula,
} from "../scripts/lib/aula-inscritos-atualizacao.ts";
import { buildInscritosPayload, type InscritosPayload } from "../scripts/lib/kit-cursos-inscritos.ts";
import { parseAnunciosConfig } from "../scripts/lib/anuncios-produtos-config.ts";
import type { RunLogEvent } from "../scripts/lib/run-log.ts";
import { decidirRodadaAgendada, runInscritos } from "../scripts/aula-delegue/inscritos.ts";
import {
  _resetAulaInscritosAtualizacao,
  aplicarMarcacaoGrupo,
  atualizarPeloStudio,
  buildAulaInscritosPage,
} from "../scripts/studio-ui/studio-aula-inscritos.ts";
import { parseInscritosArgs } from "../scripts/lib/aula-delegue.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AGORA = new Date("2026-12-12T15:00:00Z");

function payload(n = 2, fetchedAt = "2026-12-12T14:00:00Z"): InscritosPayload {
  const subs = Array.from({ length: n }, (_, i) => ({
    id: 900001 + i,
    first_name: `Pessoa ${i + 1}`,
    email_address: `p${i + 1}@example.com`,
    state: "active",
    created_at: "2026-12-10T12:00:00Z",
    added_at: `2026-12-1${i}T12:00:00Z`,
    fields: { whatsapp: "5511999990000" },
    referrer: null,
  }));
  return buildInscritosPayload({ id: 10285964, label: "Aula" }, subs, fetchedAt);
}

let root: string;

function montarRoot(opts: { grupo?: unknown } = {}): string {
  const r = mkdtempSync(join(tmpdir(), "aula-inscritos-15447-"));
  mkdirSync(join(r, "data", "aula-delegue"), { recursive: true });
  mkdirSync(join(r, "scripts", "aula-delegue"), { recursive: true });
  copyFileSync(join(REPO, "scripts/aula-delegue/template.html"), join(r, "scripts/aula-delegue/template.html"));
  if (opts.grupo !== null) {
    writeFileSync(join(r, AULA_INSCRITOS_PATHS.grupo), JSON.stringify(opts.grupo ?? { "900001": true }));
  }
  return r;
}

const ler = (rel: string): string => readFileSync(join(root, rel), "utf8");

beforeEach(() => {
  root = montarRoot();
  _resetAulaInscritosAtualizacao();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("#15447 status e intervalo (puro)", () => {
  it("status ilegível vira vazio; campos inválidos caem para null", () => {
    assert.deepEqual(parseInscritosStatus("x"), { tentativaEm: null, coletadoEm: null, erro: null, origem: null });
    assert.deepEqual(parseInscritosStatus({ tentativaEm: "ontem", coletadoEm: "2026-12-12T10:00:00Z", erro: "", origem: "outro" }), {
      tentativaEm: null,
      coletadoEm: "2026-12-12T10:00:00Z",
      erro: null,
      origem: null,
    });
  });

  it("falha preserva a hora do último dado bom; sucesso limpa o erro", () => {
    const antes = { tentativaEm: "2026-12-12T10:00:00Z", coletadoEm: "2026-12-12T10:00:00Z", erro: null, origem: "agendado" as const };
    const falhou = proximoStatus(antes, { ok: false, erro: "Kit 401" }, "2026-12-12T20:00:00Z", "agendado");
    assert.equal(falhou.coletadoEm, "2026-12-12T10:00:00Z");
    assert.equal(falhou.erro, "Kit 401");
    const ok = proximoStatus(falhou, { ok: true }, "2026-12-12T21:00:00Z", "studio");
    assert.deepEqual(ok, { tentativaEm: "2026-12-12T21:00:00Z", coletadoEm: "2026-12-12T21:00:00Z", erro: null, origem: "studio" });
  });

  it("intervalo mínimo: dentro de 5 min pula, depois não; 0 nunca pula", () => {
    const s = parseInscritosStatus({ tentativaEm: "2026-12-12T14:58:00Z" });
    assert.deepEqual(decidirIntervalo(s, AGORA.getTime(), FRESH_MIN_INTERVAL_MS), { pular: true, minutos: 2 });
    assert.deepEqual(decidirIntervalo(s, AGORA.getTime() + 3 * 60_000, FRESH_MIN_INTERVAL_MS), { pular: false });
    assert.deepEqual(decidirIntervalo(s, AGORA.getTime(), 0), { pular: false });
  });
});

describe("#15447 fim automático da task agendada", () => {
  const cfg = parseAnunciosConfig({
    produtos: [
      { id: "conteudo-autentico", nome: "CA", resultado: "venda_hotmart", hotmart: { produto_id: 1 }, campanhas: { prefixo_nome: "CA" }, teste: { inicio: "2026-11-13", fim: null } },
      { id: "aula-delegue-claude", nome: "Aula", resultado: "inscricao_kit", kit: { form_id: 10285964 }, campanhas: { prefixo_nome: "Delegue" }, teste: { inicio: "2026-12-08", fim: "2026-12-17" } },
    ],
  });

  it("acha o teste.fim do produto inscricao_kit do form", () => {
    assert.ok(cfg.config, JSON.stringify(cfg.avisos));
    assert.equal(resolverFimDaAula(cfg.config, 10285964), "2026-12-17");
    assert.equal(resolverFimDaAula(cfg.config, 1), null);
    assert.equal(resolverFimDaAula(null, 10285964), null);
  });

  it("roda até o dia da aula, inclusive; depois para; sem fim recusa", () => {
    assert.deepEqual(decidirAgendado("2026-12-17", "2026-12-17", 1), { rodar: true, fim: "2026-12-17" });
    const depois = decidirAgendado("2026-12-17", "2026-12-18", 1);
    assert.equal(depois.rodar, false);
    assert.equal(!depois.rodar && depois.motivo, "encerrada");
    const semFim = decidirAgendado(null, "2026-12-12", 1);
    assert.equal(!semFim.rodar && semFim.motivo, "sem-fim");
  });

  it("decidirRodadaAgendada lê data/anuncios/produtos.json do root e o dia em Brasília", () => {
    mkdirSync(join(root, "data", "anuncios"), { recursive: true });
    writeFileSync(
      join(root, "data/anuncios/produtos.json"),
      JSON.stringify({ produtos: [{ id: "aula", nome: "Aula", resultado: "inscricao_kit", kit: { form_id: 10285964 }, campanhas: { prefixo_nome: "Delegue" }, teste: { inicio: "2026-12-08", fim: "2026-12-17" } }] }),
    );
    const loadConfig = () => ({ accountId: 1, apiKeyEnv: "X", forms: [{ id: 10285964, label: "Aula" }] }) as never;
    // 18/12 01:00 UTC ainda é 17/12 em Brasília: roda.
    assert.equal(decidirRodadaAgendada({}, root, new Date("2026-12-18T01:00:00Z"), loadConfig).rodar, true);
    assert.equal(decidirRodadaAgendada({}, root, new Date("2026-12-18T04:00:00Z"), loadConfig).rodar, false);
    rmSync(join(root, "data/anuncios/produtos.json"));
    const d = decidirRodadaAgendada({}, root, AGORA, loadConfig);
    assert.equal(!d.rodar && d.motivo, "sem-fim");
  });

  it("parseInscritosArgs aceita --agendado", () => {
    assert.equal(parseInscritosArgs(["--agendado"]).agendado, true);
  });
});

describe("#15447 atualizarInscritos", () => {
  it("sucesso grava snapshot, página e status", async () => {
    const r = await atualizarInscritos({ root, origem: "terminal", agora: AGORA, buscar: async () => payload(3) });
    assert.equal(r.estado, "ok");
    assert.equal(r.estado === "ok" && r.total, 3);
    assert.equal(r.estado === "ok" && r.noGrupo, 1);
    assert.equal(lerInscritosSnapshot(root).snapshot?.total, 3);
    assert.match(ler(AULA_INSCRITOS_PATHS.html), /p3@example\.com/);
    assert.deepEqual(lerInscritosStatus(root), { tentativaEm: AGORA.toISOString(), coletadoEm: AGORA.toISOString(), erro: null, origem: "terminal" });
    assert.equal(existsSync(join(root, AULA_INSCRITOS_PATHS.trava)), false, "trava liberada no fim");
  });

  it("falha do Kit não apaga a última lista boa; erro vai para status e run-log", async () => {
    await atualizarInscritos({ root, origem: "agendado", agora: AGORA, buscar: async () => payload(2) });
    const snapAntes = ler(AULA_INSCRITOS_PATHS.snapshot);
    const htmlAntes = ler(AULA_INSCRITOS_PATHS.html);
    const eventos: RunLogEvent[] = [];
    const depois = new Date(AGORA.getTime() + 12 * 3600_000);
    const r = await atualizarInscritos({
      root,
      origem: "agendado",
      agora: depois,
      buscar: async () => {
        throw new Error("Kit 401: key vencida");
      },
      registrar: (ev) => eventos.push(ev),
    });
    assert.deepEqual(r, { estado: "falhou", erro: "Kit 401: key vencida" });
    assert.equal(ler(AULA_INSCRITOS_PATHS.snapshot), snapAntes);
    assert.equal(ler(AULA_INSCRITOS_PATHS.html), htmlAntes);
    const st = lerInscritosStatus(root);
    assert.equal(st.erro, "Kit 401: key vencida");
    assert.equal(st.coletadoEm, AGORA.toISOString());
    assert.equal(st.tentativaEm, depois.toISOString());
    assert.equal(eventos.length, 1);
    assert.equal(eventos[0].level, "error");
    assert.match(eventos[0].message, /key vencida/);
    assert.equal(existsSync(join(root, AULA_INSCRITOS_PATHS.trava)), false);
  });

  it("mapa do grupo inválido também falha sem tocar a lista boa", async () => {
    await atualizarInscritos({ root, origem: "terminal", agora: AGORA, buscar: async () => payload(2) });
    const snapAntes = ler(AULA_INSCRITOS_PATHS.snapshot);
    writeFileSync(join(root, AULA_INSCRITOS_PATHS.grupo), JSON.stringify({ abc: true }));
    let buscou = false;
    const r = await atualizarInscritos({
      root,
      origem: "terminal",
      agora: AGORA,
      buscar: async () => {
        buscou = true;
        return payload(5);
      },
      registrar: () => undefined,
    });
    assert.equal(r.estado, "falhou");
    assert.equal(buscou, false, "mapa inválido recusa antes de gastar requisição");
    assert.equal(ler(AULA_INSCRITOS_PATHS.snapshot), snapAntes);
  });

  it("trava viva de outro processo: pula sem buscar; trava vencida é retomada", async () => {
    writeFileSync(join(root, AULA_INSCRITOS_PATHS.trava), JSON.stringify({ token: "x", desde: new Date(AGORA.getTime() - 60_000).toISOString() }));
    let buscou = 0;
    const buscar = async () => {
      buscou++;
      return payload(1);
    };
    const r = await atualizarInscritos({ root, origem: "terminal", agora: AGORA, buscar });
    assert.equal(r.estado, "pulado");
    assert.equal(r.estado === "pulado" && r.motivo, "trava");
    assert.equal(buscou, 0);
    writeFileSync(join(root, AULA_INSCRITOS_PATHS.trava), JSON.stringify({ token: "x", desde: new Date(AGORA.getTime() - TRAVA_VENCIDA_MS - 1).toISOString() }));
    const r2 = await atualizarInscritos({ root, origem: "terminal", agora: AGORA, buscar });
    assert.equal(r2.estado, "ok");
    assert.equal(buscou, 1);
  });

  it("adquirirTrava: segunda trava falha até a primeira ser liberada", () => {
    const a = adquirirTrava(root, AGORA);
    assert.equal(a.ok, true);
    assert.equal(adquirirTrava(root, AGORA).ok, false);
    if (a.ok) a.liberar();
    assert.equal(adquirirTrava(root, AGORA).ok, true);
  });

  it("runInscritos lança quando a atualização falha (CLI sai 1)", async () => {
    await assert.rejects(
      runInscritos({ semGrupo: false, agendado: true, help: false }, root, {
        agora: AGORA,
        buscar: async () => {
          throw new Error("Kit fora");
        },
        registrar: () => undefined,
      }),
      /Kit fora/,
    );
    assert.equal(lerInscritosStatus(root).origem, "agendado");
  });
});

describe("#15438 marcar no grupo", () => {
  const ids = new Set(["900001", "900002"]);

  it("troca só a chave pedida e preserva o resto do arquivo", () => {
    writeFileSync(join(root, AULA_INSCRITOS_PATHS.grupo), JSON.stringify({ "900001": true, "900003": false }));
    const r = marcarNoGrupo(root, "900002", true, ids);
    assert.equal(r.ok, true);
    assert.deepEqual(JSON.parse(ler(AULA_INSCRITOS_PATHS.grupo)), { "900001": true, "900003": false, "900002": true });
    marcarNoGrupo(root, "900001", false, ids);
    assert.deepEqual(JSON.parse(ler(AULA_INSCRITOS_PATHS.grupo)), { "900001": false, "900003": false, "900002": true });
  });

  it("re-renderiza o inscritos.html avulso a partir do snapshot, sem API", () => {
    writeFileSync(join(root, AULA_INSCRITOS_PATHS.snapshot), JSON.stringify(payload(2)));
    const htmlPath = join(root, AULA_INSCRITOS_PATHS.html);
    assert.equal(existsSync(htmlPath), false);
    const r = marcarNoGrupo(root, "900002", true, ids);
    assert.equal(r.ok, true);
    assert.equal(existsSync(htmlPath), true, "html regerado com o grupo novo");
    assert.match(readFileSync(htmlPath, "utf8"), /Pessoa 2/);
  });

  it("sem snapshot, marcar grava o grupo e não cria html", () => {
    const r = marcarNoGrupo(root, "900002", true, ids);
    assert.equal(r.ok, true);
    assert.equal(existsSync(join(root, AULA_INSCRITOS_PATHS.html)), false);
  });

  it("recusa id inválido, id fora do snapshot e arquivo ilegível (sem sobrescrever)", () => {
    assert.equal(marcarNoGrupo(root, "abc", true, ids).ok, false);
    const fora = marcarNoGrupo(root, "123", true, ids);
    assert.equal(!fora.ok && fora.status, 400);
    writeFileSync(join(root, AULA_INSCRITOS_PATHS.grupo), "{ quebrado");
    const r = marcarNoGrupo(root, "900001", true, ids);
    assert.equal(!r.ok && r.status, 409);
    assert.equal(ler(AULA_INSCRITOS_PATHS.grupo), "{ quebrado");
  });

  it("aplicarMarcacaoGrupo valida o corpo e exige snapshot", async () => {
    assert.equal(aplicarMarcacaoGrupo(root, { id: "900001", noGrupo: true }).status, 409, "sem snapshot");
    await atualizarInscritos({ root, origem: "terminal", agora: AGORA, buscar: async () => payload(2) });
    assert.equal(aplicarMarcacaoGrupo(root, { id: 900001, noGrupo: true }).status, 400);
    assert.equal(aplicarMarcacaoGrupo(root, []).status, 400);
    const ok = aplicarMarcacaoGrupo(root, { id: "900002", noGrupo: true });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.grupo, { "900001": true, "900002": true });
  });
});

describe("#15438 página do Studio", () => {
  it("sessão sem data/ mostra sem dados e não busca", async () => {
    const semData = mkdtempSync(join(tmpdir(), "aula-inscritos-nodata-"));
    try {
      let buscou = false;
      const html = await buildAulaInscritosPage({
        rootDir: semData,
        fresh: true,
        atualizacao: {
          buscar: async () => {
            buscou = true;
            return payload();
          },
        },
      });
      assert.match(html, /id="aula-nodata"/);
      assert.equal(buscou, false);
    } finally {
      rmSync(semData, { recursive: true, force: true });
    }
  });

  it("abrir lê o snapshot sem chamar o Kit e marca a página no menu", async () => {
    await atualizarInscritos({ root, origem: "agendado", agora: AGORA, buscar: async () => payload(2) });
    const html = await buildAulaInscritosPage({
      rootDir: root,
      atualizacao: {
        buscar: async () => {
          throw new Error("não devia buscar");
        },
      },
    });
    assert.match(html, /window\.STUDIO_PAGE = "aula-inscritos";/);
    assert.match(html, /p2@example\.com/);
    assert.match(html, /Nenhuma chamada ao Kit nesta abertura/);
    assert.match(html, /"900001":true/);
    assert.doesNotMatch(html, /<\/script><script>alert/);
  });

  it("nome com </script> não fecha o bloco de dados", async () => {
    const p = payload(1);
    p.inscritos[0].nome = "</script><script>alert(1)</script>";
    await atualizarInscritos({ root, origem: "terminal", agora: AGORA, buscar: async () => p });
    const html = await buildAulaInscritosPage({ rootDir: root });
    assert.doesNotMatch(html, /<\/script><script>alert/);
  });

  it("Atualizar agora: busca, respeita os 5 min e mostra a falha com o último dado bom", async () => {
    let buscas = 0;
    const html1 = await buildAulaInscritosPage({
      rootDir: root,
      fresh: true,
      atualizacao: {
        agora: AGORA,
        buscar: async () => {
          buscas++;
          return payload(2);
        },
      },
    });
    assert.equal(buscas, 1);
    assert.match(html1, /Lista atualizada agora: 2 inscritos, 1 no grupo/);
    const html2 = await buildAulaInscritosPage({
      rootDir: root,
      fresh: true,
      atualizacao: { agora: new Date(AGORA.getTime() + 60_000), buscar: async () => (buscas++, payload(9)) },
    });
    assert.equal(buscas, 1, "dentro de 5 minutos não busca de novo");
    assert.match(html2, /nova busca só depois de 5 minutos/);
    const html3 = await buildAulaInscritosPage({
      rootDir: root,
      fresh: true,
      atualizacao: {
        agora: new Date(AGORA.getTime() + 10 * 60_000),
        buscar: async () => {
          throw new Error("Kit fora do ar");
        },
        registrar: () => undefined,
      },
    });
    assert.match(html3, /A atualização falhou: Kit fora do ar/);
    assert.match(html3, /mostrando o último dado bom/);
    assert.match(html3, /p2@example\.com/, "a lista anterior continua na página");
  });

  it("cliques simultâneos esperam a mesma atualização", async () => {
    let buscas = 0;
    let soltar!: () => void;
    const barreira = new Promise<void>((r) => (soltar = r));
    const buscar = async () => {
      buscas++;
      await barreira;
      return payload(1);
    };
    const a = atualizarPeloStudio(root, { agora: AGORA, buscar });
    const b = atualizarPeloStudio(root, { agora: AGORA, buscar });
    soltar();
    const [na, nb] = await Promise.all([a, b]);
    assert.equal(buscas, 1);
    assert.match(na, /Lista atualizada agora/);
    assert.match(nb, /Outra atualização já estava em andamento/);
  });
});

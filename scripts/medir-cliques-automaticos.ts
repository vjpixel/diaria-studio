/**
 * @uso-manual: medição sob demanda, rodada à mão (#17332).
 *
 * Mede o padrão de clique automático (#17332). Só leitura: abre o store
 * unificado em modo somente leitura e, com `--fetch`, faz GET em
 * `/v4/subscribers/{id}/stats` do Kit. Imprime só contagens e percentuais.
 *
 *   npx tsx scripts/medir-cliques-automaticos.ts [--db P] [--cache P] [--fetch]
 *     [--kit-cache DIR] [--env-root DIR] [--timing-edicoes 20] [--controle 30] [--json]
 *     [--gravar-desconto] [--desconto-path P]
 *
 * `--gravar-desconto` grava o artefato (só contagens por edição e URL) que as
 * análises de clique por link leem. Recusa se faltar horário de alguma consulta.
 *
 * Os cliques únicos por link do Kit (denominador conservador) vêm de
 * `clicks[].unique_clicks` em `data/kit-cache/broadcasts/{id}.json`, cópia de
 * https://developers.kit.com/api-reference/broadcasts/get-link-clicks-for-a-broadcast
 *
 * Sem `--fetch` usa só o que já está no `--cache` (sem cache, ninguém tem
 * horário e nada é marcado). O cache guarda id de assinante: manter em `data/`
 * ou na pasta temporária da rodada e apagar depois.
 *
 * Horário: `email_sent_after=D&email_sent_before=D+1` devolve só o envio do dia
 * D (after inclui, before exclui; conferido ao vivo em 28/12/2026). Campos:
 * https://developers.kit.com/api-reference/subscribers/list-stats-for-a-subscriber
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { applyCliAction, getIntArg, getStringArg, hasFlag, isMainModule, type CliSpec } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { kitFetch } from "./lib/kit-client.ts";
import { createRequestPacer } from "./kit-provider-split.ts";
import { loadInternalSubscriberEmails } from "./lib/internal-subscribers.ts";
import {
  DEFAULT_DB_PATH,
  getAllAliasesBySubscriber,
  getAllEventsBySubscriber,
  getAllSubscriptionsBySubscriber,
} from "./lib/diaria-subscribers-db.ts";
import {
  computeStoreLeitorInputCanonicalDedupBatched,
  detectPlatformCapabilities,
  LEITOR_DIARIA_PLATFORMS,
} from "./lib/leitor-store.ts";
import { buildCanonicalEdicaoMapFromEvents } from "./lib/diaria-subscribers-edicao-canonica.ts";
import {
  avaliarNivel,
  distribuirRapidos,
  marcar,
  NIVEIS,
  RECEBIDAS_MIN,
  temComportamento,
  classificarTempo,
  type Nivel,
  HORARIOS_MIN,
  type PessoaCliques,
  type ResultadoNivel,
} from "./lib/cliques-automaticos.ts";
import { DEFAULT_DESCONTO_PATH, montarDesconto, URLS_MIN_EDICAO } from "./lib/desconto-cliques-automaticos.ts";

const DEFAULT_KIT_CACHE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "data/kit-cache/broadcasts");

export const CLI_SPEC: CliSpec = {
  script: "scripts/medir-cliques-automaticos.ts",
  booleans: ["fetch", "json", "gravar-desconto"],
  values: ["db", "cache", "kit-cache", "env-root", "timing-edicoes", "controle", "desconto-path"],
  numeric: ["timing-edicoes", "controle"],
};

/** Edição diária: broadcast com 10+ URLs clicadas (avisos e reenvios têm 1 ou 2). */
export { URLS_MIN_EDICAO };
/** Nível recomendado em `docs/definicao-leitor.md`. */
export const NIVEL_DO_DESCONTO = "intermediario";

export interface Coleta {
  pessoas: PessoaCliques[];
  /** Ids de broadcast, do mais antigo ao mais novo. */
  edicoes: string[];
  /** Data de envio (AAAA-MM-DD, UTC) por edição. */
  datas: Map<string, string>;
  /** key → id do assinante no Kit. */
  kitIds: Map<string, string>;
  internos: number;
}

export function coletar(db: DatabaseSync): Coleta {
  const datas = new Map<string, string>(
    (
      db
        .prepare(
          `SELECT edicao, MIN(ts) AS ts FROM event WHERE platform='kit' AND type='click' AND url IS NOT NULL
           GROUP BY edicao HAVING COUNT(DISTINCT url) >= ? ORDER BY ts`,
        )
        .all(URLS_MIN_EDICAO) as { edicao: string; ts: string }[]
    ).map((r) => [r.edicao, r.ts.slice(0, 10)]),
  );
  const events = getAllEventsBySubscriber(db);
  const aliases = getAllAliasesBySubscriber(db);
  const subs = getAllSubscriptionsBySubscriber(db);
  const canonical = buildCanonicalEdicaoMapFromEvents(db);
  const caps = detectPlatformCapabilities(db, LEITOR_DIARIA_PLATFORMS);
  // A linha em lote não traz `url`: o link por clique sai numa consulta própria.
  const porLink = new Map<string, Map<string, number>>();
  for (const r of db
    .prepare(
      `SELECT subscriber_id AS id, edicao, COUNT(DISTINCT url) AS n FROM event
       WHERE platform='kit' AND type='click' AND url IS NOT NULL GROUP BY subscriber_id, edicao`,
    )
    .all() as { id: number; edicao: string; n: number }[]) {
    if (!datas.has(r.edicao)) continue;
    const k = String(r.id);
    porLink.set(k, (porLink.get(k) ?? new Map()).set(r.edicao, r.n));
  }
  // Pessoa com QUALQUER e-mail interno/teste sai (#17849).
  const internal = loadInternalSubscriberEmails(db);
  const pessoas: PessoaCliques[] = [];
  const kitIds = new Map<string, string>();
  let internos = 0;
  for (const [id, al] of aliases) {
    const email = al.find((a) => a.platform === "kit" && a.email)?.email ?? al.find((a) => a.email)?.email ?? "";
    if (internal.has(id)) {
      internos++;
      continue;
    }
    const recebidas = new Set<string>();
    const clicadas = new Set<string>();
    const ev = events.get(id) ?? [];
    for (const e of ev) {
      if (e.platform !== "kit" || !e.edicao || !datas.has(e.edicao)) continue;
      if (e.type === "delivered") recebidas.add(e.edicao);
      if (e.type === "click") clicadas.add(e.edicao);
    }
    const key = String(id);
    const kitId = al.find((a) => a.platform === "kit" && a.external_id)?.external_id;
    if (kitId) kitIds.set(key, kitId);
    pessoas.push({
      key,
      dominio: email.split("@")[1]?.toLowerCase() ?? "",
      recebidas,
      clicadas,
      links: porLink.get(key) ?? new Map(),
      minutos: new Map(),
      leitor: computeStoreLeitorInputCanonicalDedupBatched(ev, al, subs.get(id) ?? [], caps, canonical),
    });
  }
  return { pessoas, edicoes: [...datas.keys()], datas, kitIds, internos };
}

/** Frequentes (clicam em 50%+) e uma amostra fixa dos demais que clicam. */
export function selecionarAmostra(pessoas: readonly PessoaCliques[], controle: number) {
  const elegiveis = pessoas.filter((p) => p.recebidas.size >= RECEBIDAS_MIN && p.clicadas.size > 0);
  const taxa = (p: PessoaCliques) => [...p.clicadas].filter((e) => p.recebidas.has(e)).length / p.recebidas.size;
  const frequentes = elegiveis.filter((p) => taxa(p) >= 0.5);
  const demais = elegiveis.filter((p) => taxa(p) < 0.5).sort((a, b) => Number(a.key) - Number(b.key));
  const passo = Math.max(1, Math.floor(demais.length / Math.max(1, controle)));
  return { frequentes, controle: controle > 0 ? demais.filter((_, i) => i % passo === 0).slice(0, controle) : [] };
}

export function diaSeguinte(data: string): string {
  return new Date(Date.parse(`${data}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

interface KitStats {
  subscriber?: { stats?: { sent?: number; last_sent?: string | null; last_clicked?: string | null } };
}

/** Minutos do envio ao último clique; `null` quando o Kit não permite dizer. */
export function minutosDoStats(res: KitStats): number | null {
  const s = res.subscriber?.stats;
  // Dois envios no mesmo dia: não dá para saber de qual é o clique.
  if (!s || s.sent !== 1 || !s.last_sent || !s.last_clicked) return null;
  const m = (Date.parse(s.last_clicked) - Date.parse(s.last_sent)) / 60_000;
  return Number.isFinite(m) && m >= 0 ? m : null;
}

/** Soma os cliques únicos por link; edição sem arquivo legível é contada à parte. */
export function somarCliquesKit(dir: string, edicoes: readonly string[]) {
  let cliques = 0;
  let semCache = 0;
  for (const e of edicoes) {
    try {
      const b = JSON.parse(readFileSync(join(dir, `${e}.json`), "utf8")) as { clicks?: { unique_clicks?: number }[] };
      if (!Array.isArray(b.clicks)) throw new Error("sem clicks");
      cliques += b.clicks.reduce((s, l) => s + (l.unique_clicks ?? 0), 0);
    } catch {
      semCache++;
    }
  }
  return { cliques, semCache };
}

/** Um registro por (edição, URL, assinante) com clique no store. */
export function cliquesPorAssinante(db: DatabaseSync) {
  return db
    .prepare(
      `SELECT DISTINCT edicao, url, CAST(subscriber_id AS TEXT) AS key FROM event
       WHERE platform='kit' AND type='click' AND url IS NOT NULL`,
    )
    .all() as { edicao: string; url: string; key: string }[];
}

const TIMING_EDICOES_PADRAO = 20;

/** Medição incompleta ou vazia não pode sobrescrever um artefato bom. */
export function motivoParaNaoGravar(
  consultas: readonly Consulta[],
  cache: Record<string, number | null>,
  medida: { pessoas: readonly PessoaCliques[]; nivel: Nivel; timingEdicoes: number; janela: ReadonlySet<string> },
): string | null {
  const { pessoas, nivel, timingEdicoes, janela } = medida;
  if (timingEdicoes < TIMING_EDICOES_PADRAO) return `--timing-edicoes abaixo do padrão (${TIMING_EDICOES_PADRAO})`;
  if (consultas.length === 0) return "nenhuma consulta de horário a fazer";
  const faltam = consultas.filter((q) => !(q.chave in cache)).length;
  if (faltam > 0) return `${faltam} de ${consultas.length} consulta(s) sem horário (rodar com --fetch)`;
  // `null` no cache é resposta do Kit sem horário utilizável, não medida.
  const semMedida = pessoas.filter((p) => temComportamento(p, nivel) && classificarTempo(p, nivel) === "sem-medida");
  if (semMedida.length > 0) {
    // Janela maior só ajuda quem tem cliques fora dela o bastante para chegar ao mínimo.
    const naJanela = semMedida.filter(
      (p) => p.minutos.size + [...p.clicadas].filter((e) => !janela.has(e)).length >= HORARIOS_MIN,
    ).length;
    const semKit = semMedida.length - naJanela;
    const partes = [
      naJanela > 0 ? `${naJanela} por faltarem edições na janela de horários (aumentar --timing-edicoes resolve)` : "",
      semKit > 0 ? `${semKit} porque o Kit não informa o horário (aumentar --timing-edicoes não resolve)` : "",
    ].filter(Boolean);
    return `${semMedida.length} frequente(s) sem horário medido: ${partes.join("; ")}`;
  }
  return marcar(pessoas, nivel).size === 0 ? "nenhum assinante marcado" : null;
}

export interface Consulta {
  /** `idDoKit:edição`. */
  chave: string;
  buscar: () => Promise<number | null>;
  gravar: (minutos: number) => void;
}

/**
 * Preenche os horários a partir do cache e, com `consultar`, do Kit. Consulta
 * que falha fica sem horário e fora do cache, para ser refeita na próxima.
 */
export async function medirHorarios(
  consultas: readonly Consulta[],
  cache: Record<string, number | null>,
  consultar: boolean,
  aCada: () => void = () => {},
) {
  let chamadas = 0;
  let falhas = 0;
  let primeiraFalha: string | undefined;
  for (const q of consultas) {
    if (!(q.chave in cache)) {
      if (!consultar) continue;
      if (++chamadas % 100 === 0) aCada();
      try {
        cache[q.chave] = await q.buscar();
      } catch (e) {
        falhas++;
        // A mensagem do Kit pode trazer o id do assinante no caminho.
        primeiraFalha ??= (e instanceof Error ? e.message : String(e)).replace(/\d{4,}/g, "N");
        continue;
      }
    }
    const m = cache[q.chave];
    if (m !== null && m !== undefined) q.gravar(m);
  }
  return { chamadas, falhas, primeiraFalha };
}

const resumoMinutos = (ps: readonly PessoaCliques[]) => {
  const xs = ps.flatMap((p) => [...p.minutos.values()]);
  const ate = (n: number) => (xs.length ? Math.round((xs.filter((m) => m <= n).length / xs.length) * 1000) / 10 : 0);
  return { pessoas: ps.length, cliques_medidos: xs.length, ate_10_min_pct: ate(10), ate_30_min_pct: ate(30), ate_60_min_pct: ate(60) };
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  const db = new DatabaseSync(getStringArg(argv, "db") ?? DEFAULT_DB_PATH, { readOnly: true });
  const c = coletar(db);
  const cliques = hasFlag(argv, "gravar-desconto") ? cliquesPorAssinante(db) : [];
  db.close();
  const amostra = selecionarAmostra(c.pessoas, getIntArg(argv, "controle", { min: 0 }) ?? 30);
  const timingEdicoes = getIntArg(argv, "timing-edicoes", { min: 1 }) ?? TIMING_EDICOES_PADRAO;
  const recentes = new Set(c.edicoes.slice(-timingEdicoes));

  const cachePath = getStringArg(argv, "cache");
  const cache: Record<string, number | null> =
    cachePath && existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {};
  const fetch = hasFlag(argv, "fetch");
  if (fetch) loadProjectEnv(getStringArg(argv, "env-root"));
  const pace = createRequestPacer(600);
  const consultas: Consulta[] = [];
  for (const p of [...amostra.frequentes, ...amostra.controle]) {
    const kitId = c.kitIds.get(p.key);
    if (!kitId) continue;
    const minutos = p.minutos as Map<string, number>;
    for (const e of p.clicadas) {
      if (!recentes.has(e)) continue;
      consultas.push({
        chave: `${kitId}:${e}`,
        buscar: async () => {
          await pace();
          const d = c.datas.get(e)!;
          return minutosDoStats(
            await kitFetch<KitStats>(`/subscribers/${kitId}/stats?email_sent_after=${d}&email_sent_before=${diaSeguinte(d)}`),
          );
        },
        gravar: (m) => minutos.set(e, m),
      });
    }
  }
  const salvar = () => {
    if (cachePath) writeFileAtomic(cachePath, JSON.stringify(cache));
  };
  const horarios = await medirHorarios(consultas, cache, fetch, salvar);
  if (horarios.chamadas > 0) salvar();
  if (horarios.falhas > 0) {
    console.error(`[cliques-automaticos] ${horarios.falhas} consulta(s) falharam; 1ª: ${horarios.primeiraFalha}`);
    // Tudo falhou (chave, rede): o resultado não vale.
    if (horarios.falhas === horarios.chamadas) process.exitCode = 1;
  }

  if (hasFlag(argv, "gravar-desconto")) {
    const nivel = NIVEIS.find((n) => n.nome === NIVEL_DO_DESCONTO)!;
    const motivo = motivoParaNaoGravar(consultas, cache, { pessoas: c.pessoas, nivel, timingEdicoes, janela: recentes });
    if (motivo) {
      console.error(`[cliques-automaticos] desconto NÃO gravado: ${motivo}.`);
      process.exitCode = 1;
    } else {
      const artefato = montarDesconto({
        geradoEm: new Date().toISOString(),
        nivel: nivel.nome,
        marcados: marcar(c.pessoas, nivel),
        datas: c.datas,
        cliques,
      });
      const destino = getStringArg(argv, "desconto-path") ?? DEFAULT_DESCONTO_PATH;
      writeFileAtomic(destino, JSON.stringify(artefato));
      console.error(
        `[cliques-automaticos] desconto gravado: ${artefato.assinantes_marcados} assinante(s), ${c.datas.size} edição(ões).`,
      );
    }
  }

  const niveis: ResultadoNivel[] = NIVEIS.map((n) => avaliarNivel(c.pessoas, c.edicoes, n));
  const kit = somarCliquesKit(getStringArg(argv, "kit-cache") ?? DEFAULT_KIT_CACHE, c.edicoes);
  const saida = {
    consultas_falhas: horarios.falhas,
    cliques_unicos_por_link_no_kit: kit.cliques,
    edicoes_sem_cache_do_kit: kit.semCache,
    frequentes_por_fracao_ate_10_min: distribuirRapidos(amostra.frequentes, 10),
    edicoes: c.edicoes.length,
    janela: [c.datas.get(c.edicoes[0]), c.datas.get(c.edicoes.at(-1)!)],
    edicoes_com_horario: recentes.size,
    assinantes_com_entrega: c.pessoas.filter((p) => p.recebidas.size > 0).length,
    assinantes_elegiveis: c.pessoas.filter((p) => p.recebidas.size >= RECEBIDAS_MIN).length,
    internos_fora: c.internos,
    horario: { frequentes: resumoMinutos(amostra.frequentes), controle: resumoMinutos(amostra.controle) },
    niveis: niveis.map((r) => ({
      ...r,
      dosCliquesDoKitPct:
        kit.semCache === 0 && kit.cliques > 0 ? (r.impacto.paresDosMarcados / kit.cliques) * 100 : null,
    })),
  };
  if (hasFlag(argv, "json")) {
    console.log(JSON.stringify(saida, null, 2));
    return;
  }
  const f = (n: number) => n.toFixed(2);
  console.log(JSON.stringify({ ...saida, niveis: undefined }, null, 2));
  for (const r of saida.niveis) {
    const linha = (rotulo: string, n: number, i: ResultadoNivel["impacto"]) =>
      console.log(
        `  ${rotulo}: ${n} fora | leitores ${i.leitores} -> ${i.leitoresSemMarcados} | CTR base ${f(i.ctrBasePct)} -> ` +
          `${f(i.ctrBaseSemMarcadosPct)} | CTR por edição ${f(i.ctrEdicaoPct)} -> ${f(i.ctrEdicaoSemMarcadosPct)} | ` +
          `cliques por link dos marcados ${f(i.cliquesPorLinkDosMarcadosPct)}%`,
      );
    console.log(
      `\n${r.nivel.nome}: comportamento ${r.comportamento} (rápidos ${r.tempo.rapido}, lentos ${r.tempo.lento}, ` +
        `sem horário ${r.tempo["sem-medida"]}); concentração ${JSON.stringify(r.concentracao)}`,
    );
    linha("todos os marcados", r.marcados, r.impacto);
    console.log(
      `  pares dos marcados ${r.impacto.paresDosMarcados} de ${r.impacto.paresCapturados} capturados; ` +
        `sobre os cliques únicos do Kit: ${r.dosCliquesDoKitPct === null ? "indisponível" : `${f(r.dosCliquesDoKitPct)}%`}`,
    );
    linha("só em grupo de domínio", r.marcadosEmGrupo, r.impactoSoEmGrupo);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[cliques-automaticos] erro: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}

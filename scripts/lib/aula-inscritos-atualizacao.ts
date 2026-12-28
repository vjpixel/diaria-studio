/**
 * aula-inscritos-atualizacao.ts (#15447, #15438)
 *
 * Atualização da lista de inscritos da aula de 17/12 (Delegue ao Claude) por
 * três caminhos que dividem o mesmo núcleo:
 *
 *   - terminal: `npm run inscritos` (`scripts/aula-delegue/inscritos.ts`);
 *   - agendado: as tasks `Diaria-Aula-Inscritos` (08:00) e
 *     `Diaria-Aula-Inscritos-Noite` (20:00) no `300`, com `--agendado`, que
 *     param sozinhas depois da data de fim da aula (`resolverFimDaAula`);
 *   - clique: "Atualizar agora" na página `/painel/anuncios/inscritos` do
 *     Studio (`scripts/studio-ui/studio-aula-inscritos.ts`).
 *
 * Uma aula por vez (#16346): o mesmo form recebe várias, separadas pelo campo
 * `aula` (turma). A turma padrão é a da próxima aula pelos produtos de
 * `data/anuncios/produtos.json` (`aulaAtual`). Cada turma tem os seus arquivos
 * (`caminhosDaTurma`); os sem sufixo são da aula de 17/12 (`sem-campo`).
 * Depois do dia da aula a lista dela congela: o campo guarda só o último
 * valor, então uma nova busca perderia quem se inscreveu na aula seguinte.
 *
 * O que cada atualização grava, sempre em `data/aula-delegue/` (fora do git,
 * a lista tem dado pessoal):
 *   - `inscritos.json`: o payload do Kit (`InscritosPayload`), que a página do
 *     Studio lê sem chamar API nenhuma. Só a turma pedida (#16356);
 *   - `inscritos.html`: a página avulsa de sempre (template do #15346);
 *   - `inscritos-status.json`: hora da última tentativa, do último dado bom e
 *     o erro da última tentativa, quando houve.
 *
 * Falha (Kit fora, key vencida, mapa do grupo inválido) nunca apaga a última
 * página boa: os dois arquivos de dado só são escritos depois de tudo dar
 * certo, e a falha vai para o status e para o `run-log` (#15447 item 4).
 *
 * Proteções: uma trava em arquivo (`.inscritos.lock`) deixa uma atualização
 * por vez entre processos (timer, terminal e Studio); o Studio também pede
 * um intervalo mínimo de 5 minutos desde a última tentativa
 * (`intervaloMinimoMs`), o mesmo do `/painel/anuncios`.
 */

import { existsSync, mkdirSync, openSync, readFileSync, closeSync, unlinkSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import { writeFileAtomic } from "./atomic-write.ts";
import { logEvent, type RunLogEvent } from "./run-log.ts";
import { brtDay } from "./shared/hotmart-abandono.ts";
import { loadAnunciosConfig, type AnunciosConfig } from "./anuncios-produtos-config.ts";
import {
  DEFAULTS,
  chavesOrfasDoGrupo,
  parseGrupoWhatsapp,
  renderInscritosHtml,
  toContatos,
} from "./aula-delegue.ts";
import { TURMA_SEM_CAMPO, loadKitCursosConfig } from "./kit-cursos-utm.ts";
import { fetchKitCursosInscritos, filtrarTurma, pickForm, resolveInscritosOutPath, type InscritosPayload } from "./kit-cursos-inscritos.ts";

/** Caminhos relativos à raiz do repo. */
export const AULA_INSCRITOS_PATHS = {
  snapshot: "data/aula-delegue/inscritos.json",
  status: "data/aula-delegue/inscritos-status.json",
  trava: "data/aula-delegue/.inscritos.lock",
  grupo: DEFAULTS.grupo,
  html: DEFAULTS.inscritosHtml,
  template: DEFAULTS.template,
} as const;

/** Dia da aula `sem-campo`: vale para congelar a lista mesmo sem o produto na configuração. */
export const FIM_AULA_SEM_CAMPO = "2026-12-17";

/** Sufixo de turma num caminho de `data/aula-delegue/`; `sem-campo` fica sem sufixo. @pure */
export function comTurma(caminho: string, turma: string): string {
  return turma === TURMA_SEM_CAMPO ? caminho : caminho.replace(/(\.[a-z]+)$/, `-${turma}$1`);
}

/** Arquivos da lista de uma turma (a trava é uma só para todas). @pure */
export function caminhosDaTurma(turma: string): { snapshot: string; status: string; grupo: string; html: string } {
  return {
    snapshot: comTurma(AULA_INSCRITOS_PATHS.snapshot, turma),
    status: comTurma(AULA_INSCRITOS_PATHS.status, turma),
    grupo: comTurma(AULA_INSCRITOS_PATHS.grupo, turma),
    html: comTurma(AULA_INSCRITOS_PATHS.html, turma),
  };
}

/** Nome curto da aula na tela: `dd/mm`. @pure */
export function rotuloDaTurma(turma: string): string {
  const dia = turma === TURMA_SEM_CAMPO ? FIM_AULA_SEM_CAMPO : turma;
  return `${dia.slice(8, 10)}/${dia.slice(5, 7)}`;
}

/** Intervalo mínimo entre duas atualizações pedidas pelo Studio (mesmo do `/painel/anuncios`). */
export const FRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;

/** Trava mais velha que isso é de um processo que morreu no meio: pode ser retomada. */
export const TRAVA_VENCIDA_MS = 10 * 60 * 1000;

export type OrigemAtualizacao = "terminal" | "agendado" | "studio";

export interface InscritosStatus {
  /** ISO da última tentativa, boa ou não. */
  tentativaEm: string | null;
  /** ISO do último dado bom gravado. */
  coletadoEm: string | null;
  /** Erro da última tentativa; `null` quando ela deu certo. */
  erro: string | null;
  origem: OrigemAtualizacao | null;
}

const STATUS_VAZIO: InscritosStatus = { tentativaEm: null, coletadoEm: null, erro: null, origem: null };
const ORIGENS: readonly OrigemAtualizacao[] = ["terminal", "agendado", "studio"];

const isoOuNull = (v: unknown): string | null => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);

/** Lê o status gravado; formato inesperado vira status vazio, nunca exceção. @pure */
export function parseInscritosStatus(raw: unknown): InscritosStatus {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return { ...STATUS_VAZIO };
  const o = raw as Record<string, unknown>;
  return {
    tentativaEm: isoOuNull(o.tentativaEm),
    coletadoEm: isoOuNull(o.coletadoEm),
    erro: typeof o.erro === "string" && o.erro.trim() !== "" ? o.erro : null,
    origem: ORIGENS.includes(o.origem as OrigemAtualizacao) ? (o.origem as OrigemAtualizacao) : null,
  };
}

/** Status depois de uma tentativa. Falha preserva `coletadoEm` (o último dado bom segue valendo). @pure */
export function proximoStatus(
  anterior: InscritosStatus,
  resultado: { ok: true } | { ok: false; erro: string },
  agoraIso: string,
  origem: OrigemAtualizacao,
): InscritosStatus {
  return resultado.ok
    ? { tentativaEm: agoraIso, coletadoEm: agoraIso, erro: null, origem }
    : { tentativaEm: agoraIso, coletadoEm: anterior.coletadoEm, erro: resultado.erro, origem };
}

/**
 * Pula a atualização quando a última tentativa foi há menos de `minMs`
 * (proteção contra cliques repetidos). `minMs <= 0` nunca pula.
 *
 * @pure
 */
export function decidirIntervalo(
  status: InscritosStatus,
  agoraMs: number,
  minMs: number,
): { pular: false } | { pular: true; minutos: number } {
  if (minMs <= 0 || !status.tentativaEm) return { pular: false };
  const ultima = Date.parse(status.tentativaEm);
  if (Number.isNaN(ultima) || agoraMs - ultima >= minMs) return { pular: false };
  return { pular: true, minutos: Math.max(0, Math.round((agoraMs - ultima) / 60_000)) };
}

export interface AulaDoForm {
  turma: string;
  /** `teste.fim` do produto (AAAA-MM-DD), ou `null`. */
  fim: string | null;
}

/**
 * Aulas do form: um item por turma dos produtos `inscricao_kit` com esse
 * `kit.form_id` em `data/anuncios/produtos.json` (#15349). Sem `kit.turma` o
 * produto é da aula `sem-campo` (#16356).
 *
 * @pure
 */
export function aulasDoForm(config: AnunciosConfig | null, formId: number): AulaDoForm[] {
  const aulas = new Map<string, AulaDoForm>();
  for (const p of config?.produtos ?? []) {
    if (p.resultado !== "inscricao_kit" || p.kit?.formId !== formId) continue;
    const turma = p.kit.turma ?? TURMA_SEM_CAMPO;
    if (!aulas.has(turma)) aulas.set(turma, { turma, fim: p.teste?.fim ?? null });
  }
  return [...aulas.values()];
}

/**
 * A aula que a lista mostra por padrão: a de fim mais próximo que ainda não
 * passou; todas passadas, a mais recente; sem produto com data, `sem-campo`.
 *
 * @pure
 */
export function aulaAtual(config: AnunciosConfig | null, formId: number, hoje: string): AulaDoForm {
  const comFim = aulasDoForm(config, formId)
    .filter((a): a is { turma: string; fim: string } => a.fim !== null)
    .sort((a, b) => a.fim.localeCompare(b.fim));
  return comFim.find((a) => a.fim >= hoje) ?? comFim.at(-1) ?? { turma: TURMA_SEM_CAMPO, fim: null };
}

/**
 * Data de fim (AAAA-MM-DD) da aula `turma` do form `formId`; `null` quando não
 * há produto dela ou ele não tem data de fim.
 *
 * @pure
 */
export function resolverFimDaAula(config: AnunciosConfig | null, formId: number, turma: string = TURMA_SEM_CAMPO): string | null {
  return aulasDoForm(config, formId).find((a) => a.turma === turma)?.fim ?? null;
}

/** A aula já passou? A lista gravada dela não é mais regravada. @pure */
export function aulaEncerrada(config: AnunciosConfig | null, formId: number, turma: string, hoje: string): boolean {
  const fim = resolverFimDaAula(config, formId, turma) ?? (turma === TURMA_SEM_CAMPO ? FIM_AULA_SEM_CAMPO : null);
  return fim !== null && hoje > fim;
}

/** Turma padrão do repo em `root` (lê a configuração dos produtos). */
export function turmaAtualDoRepo(root: string, formId?: number, agora: Date = new Date()): string {
  const id = formId ?? pickForm(loadKitCursosConfig()).id;
  return aulaAtual(loadAnunciosConfig(root).config, id, hojeBrt(agora)).turma;
}

export type DecisaoAgendado =
  | { rodar: true; fim: string }
  | { rodar: false; motivo: "encerrada" | "sem-fim"; mensagem: string };

/**
 * A task agendada só roda até o dia da aula (inclusive). Sem data de fim
 * conhecida ela NÃO chama a API: uma task sem fim seria a task órfã que a
 * #15447 proíbe, e a falha alta (exit 1) leva o alarme de units falhas a
 * avisar.
 *
 * @pure
 */
export function decidirAgendado(fim: string | null, hoje: string, formId: number): DecisaoAgendado {
  if (!fim) {
    return {
      rodar: false,
      motivo: "sem-fim",
      mensagem:
        `sem data de fim para o form ${formId}: a task agendada só roda com o teste.fim do produto inscricao_kit desse form em ` +
        "data/anuncios/produtos.json. Preencha a data ou retire a task (docs/scheduled-tasks-registry.md).",
    };
  }
  if (hoje > fim) {
    return {
      rodar: false,
      motivo: "encerrada",
      mensagem: `aula encerrada em ${fim} (hoje ${hoje}): nada a atualizar. Retire as tasks Diaria-Aula-Inscritos* (docs/scheduled-tasks-registry.md).`,
    };
  }
  return { rodar: true, fim };
}

// ── leitura dos arquivos ──────────────────────────────────────────────────

export function lerInscritosStatus(root: string, turma: string = TURMA_SEM_CAMPO): InscritosStatus {
  const path = resolve(root, caminhosDaTurma(turma).status);
  if (!existsSync(path)) return { ...STATUS_VAZIO };
  try {
    return parseInscritosStatus(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return { ...STATUS_VAZIO };
  }
}

/** Valida o mínimo do payload gravado (`inscritos` lista com e-mail em cada item). @pure */
export function parseInscritosSnapshot(raw: unknown): InscritosPayload {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("snapshot não é objeto");
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.inscritos)) throw new Error("snapshot sem a lista inscritos");
  for (const i of o.inscritos) {
    if (i == null || typeof i !== "object" || typeof (i as Record<string, unknown>).email !== "string") {
      throw new Error("snapshot com inscrito sem e-mail");
    }
    const origem = (i as Record<string, unknown>).origem;
    if (origem == null || typeof origem !== "object") throw new Error("snapshot com inscrito sem origem");
  }
  return raw as InscritosPayload;
}

/** Último snapshot gravado. Ausente → `null` sem aviso; ilegível → `null` com aviso. */
export function lerInscritosSnapshot(
  root: string,
  turma: string = TURMA_SEM_CAMPO,
): { snapshot: InscritosPayload | null; aviso: string | null } {
  const rel = caminhosDaTurma(turma).snapshot;
  const path = resolve(root, rel);
  if (!existsSync(path)) return { snapshot: null, aviso: null };
  try {
    return { snapshot: parseInscritosSnapshot(JSON.parse(readFileSync(path, "utf8"))), aviso: null };
  } catch (e) {
    return { snapshot: null, aviso: `${rel} ilegível (${e instanceof Error ? e.message : String(e)})` };
  }
}

/**
 * Mapa do grupo do WhatsApp. `semGrupo` devolve vazio; arquivo ausente
 * lança: a página diria que ninguém entrou. Turma com data e sem `--grupo`
 * começa vazia: a aula é nova e ninguém foi marcado ainda.
 */
export function carregarGrupo(
  root: string,
  opts: { grupo?: string; semGrupo?: boolean; turma?: string } = {},
): Record<string, boolean> {
  if (opts.semGrupo) return {};
  const turma = opts.turma ?? TURMA_SEM_CAMPO;
  const path = resolve(root, opts.grupo ?? caminhosDaTurma(turma).grupo);
  if (!existsSync(path)) {
    if (!opts.grupo && turma !== TURMA_SEM_CAMPO) return {};
    throw new Error(
      `mapa do grupo do WhatsApp não encontrado em ${path}. Crie a partir de scripts/aula-delegue/grupo-whatsapp.example.json ou passe --sem-grupo.`,
    );
  }
  return parseGrupoWhatsapp(JSON.parse(readFileSync(path, "utf8")));
}

// ── trava entre processos ─────────────────────────────────────────────────

export type Trava = { ok: true; liberar: () => void } | { ok: false; desde: string | null };

/**
 * Cria `.inscritos.lock` com `wx` (falha se já existe). Trava mais velha que
 * `TRAVA_VENCIDA_MS` é de processo morto: é removida e retomada uma vez.
 */
export function adquirirTrava(root: string, agora: Date): Trava {
  const path = resolve(root, AULA_INSCRITOS_PATHS.trava);
  mkdirSync(dirname(path), { recursive: true });
  const token = randomUUID();
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    try {
      const fd = openSync(path, "wx");
      try {
        writeSync(fd, JSON.stringify({ token, pid: process.pid, desde: agora.toISOString() }));
      } finally {
        closeSync(fd);
      }
      return {
        ok: true,
        liberar: () => {
          try {
            const atual = JSON.parse(readFileSync(path, "utf8")) as { token?: string };
            if (atual.token === token) unlinkSync(path);
          } catch {
            // trava já removida (ou retomada por outro processo depois de vencer): nada a liberar.
          }
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let desde: string | null = null;
      try {
        desde = isoOuNull((JSON.parse(readFileSync(path, "utf8")) as { desde?: unknown }).desde);
      } catch {
        desde = null;
      }
      const idade = desde ? agora.getTime() - Date.parse(desde) : Infinity;
      if (tentativa === 0 && idade >= TRAVA_VENCIDA_MS) {
        try {
          unlinkSync(path);
        } catch {
          // outro processo removeu antes: a 2ª tentativa decide.
        }
        continue;
      }
      return { ok: false, desde };
    }
  }
  return { ok: false, desde: null };
}

// ── atualização ───────────────────────────────────────────────────────────

export interface AtualizarInscritosOpts {
  root: string;
  origem: OrigemAtualizacao;
  agora?: Date;
  /** `0` (default) = sem intervalo mínimo; o Studio passa `FRESH_MIN_INTERVAL_MS`. */
  intervaloMinimoMs?: number;
  formId?: number;
  /** `AAAA-MM-DD` ou `sem-campo`; default: a aula atual (`aulaAtual`). */
  turma?: string;
  grupo?: string;
  semGrupo?: boolean;
  template?: string;
  out?: string;
  /** Payload salvo em vez da API (`--de-json`). */
  deJson?: string;
  /** Injetável para teste; o default chama a API v4 do Kit dos cursos. */
  buscar?: (formId?: number) => Promise<InscritosPayload>;
  /** Injetável para teste; o default grava no `run-log` do repo. */
  registrar?: (ev: RunLogEvent) => void;
}

export type ResultadoAtualizacao =
  | { estado: "ok"; total: number; deOutrasTurmas: number; noGrupo: number; orfas: string[]; outPath: string; coletadoEm: string }
  | { estado: "pulado"; motivo: "intervalo" | "trava" | "encerrada"; nota: string }
  | { estado: "falhou"; erro: string };

/** Inscritos do form que não são da turma do snapshot (0 em snapshot anterior ao #16356). @pure */
export function deOutrasTurmas(payload: InscritosPayload): number {
  const noForm = Object.values(payload.por_turma ?? {}).reduce((a, b) => a + b, 0);
  return Math.max(0, noForm - payload.inscritos.length);
}

/** @pure */
export function textoOutrasTurmas(n: number): string {
  return n > 0
    ? `${n} inscrito(s) do form são de outra turma e não entram nesta lista (quem se inscreveu nas duas aparece só na mais nova).`
    : "";
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Busca o form no Kit e regrava snapshot, página e status. Nunca lança:
 * o resultado diz o que aconteceu. Em falha, o snapshot e a página anteriores
 * ficam intactos e o erro vai para o status e para o `run-log`.
 */
export async function atualizarInscritos(opts: AtualizarInscritosOpts): Promise<ResultadoAtualizacao> {
  const agora = opts.agora ?? new Date();
  const registrar = opts.registrar ?? ((ev: RunLogEvent) => void logEvent(ev, opts.root));
  let turma: string;
  let congelada: boolean;
  try {
    const formId = opts.formId ?? pickForm(loadKitCursosConfig()).id;
    const config = loadAnunciosConfig(opts.root).config;
    turma = opts.turma ?? aulaAtual(config, formId, hojeBrt(agora)).turma;
    congelada =
      !opts.deJson && aulaEncerrada(config, formId, turma, hojeBrt(agora)) && existsSync(resolve(opts.root, caminhosDaTurma(turma).snapshot));
  } catch (e) {
    return { estado: "falhou", erro: msg(e) };
  }
  if (congelada) {
    return {
      estado: "pulado",
      motivo: "encerrada",
      nota: `A aula de ${rotuloDaTurma(turma)} já passou: a lista dela fica como estava, sem nova busca no Kit.`,
    };
  }
  const caminhos = caminhosDaTurma(turma);
  const anterior = lerInscritosStatus(opts.root, turma);

  const intervalo = decidirIntervalo(anterior, agora.getTime(), opts.intervaloMinimoMs ?? 0);
  if (intervalo.pular) {
    return {
      estado: "pulado",
      motivo: "intervalo",
      nota: `A última atualização foi há ${intervalo.minutos} min: nova busca só depois de 5 minutos (proteção contra cliques repetidos).`,
    };
  }

  let trava: Trava;
  try {
    trava = adquirirTrava(opts.root, agora);
  } catch (e) {
    return { estado: "falhou", erro: `não deu para criar a trava ${AULA_INSCRITOS_PATHS.trava}: ${msg(e)}` };
  }
  if (!trava.ok) {
    return {
      estado: "pulado",
      motivo: "trava",
      nota: `Outra atualização já está em andamento${trava.desde ? ` (desde ${trava.desde})` : ""}; a página mostra o último dado gravado.`,
    };
  }

  const agoraIso = agora.toISOString();
  const gravarStatus = (s: InscritosStatus): void => {
    try {
      writeFileAtomic(resolve(opts.root, caminhos.status), JSON.stringify(s, null, 2) + "\n");
    } catch (e) {
      process.stderr.write(`[aula-inscritos] não deu para gravar o status: ${msg(e)}\n`);
    }
  };

  try {
    const outPath = resolveInscritosOutPath(opts.out ?? caminhos.html, opts.root);
    const grupo = carregarGrupo(opts.root, { grupo: opts.grupo, semGrupo: opts.semGrupo, turma });
    const template = readFileSync(resolve(opts.root, opts.template ?? AULA_INSCRITOS_PATHS.template), "utf8");
    const buscar = opts.buscar ?? ((formId?: number) => fetchKitCursosInscritos({ formId }));
    const lido = opts.deJson
      ? parseInscritosSnapshot(JSON.parse(readFileSync(resolve(opts.root, opts.deJson), "utf8")))
      : await buscar(opts.formId);
    const payload = filtrarTurma(lido, turma);
    const contatos = toContatos(payload);
    const html = renderInscritosHtml(template, contatos, grupo, agora, rotuloDaTurma(turma));
    // Só daqui em diante grava: até aqui qualquer falha deixa os arquivos bons intactos.
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileAtomic(resolve(opts.root, caminhos.snapshot), JSON.stringify(payload, null, 2) + "\n");
    writeFileAtomic(outPath, html);
    gravarStatus(proximoStatus(anterior, { ok: true }, agoraIso, opts.origem));
    return {
      estado: "ok",
      total: contatos.length,
      deOutrasTurmas: deOutrasTurmas(payload),
      noGrupo: contatos.filter((c) => grupo[c.id]).length,
      orfas: chavesOrfasDoGrupo(grupo, contatos),
      outPath,
      coletadoEm: agoraIso,
    };
  } catch (e) {
    const erro = msg(e);
    gravarStatus(proximoStatus(anterior, { ok: false, erro }, agoraIso, opts.origem));
    registrar({
      edition: null,
      stage: null,
      agent: "aula-inscritos",
      level: "error",
      message: `atualização dos inscritos da aula falhou (${opts.origem}): ${erro}`,
      details: { origem: opts.origem, ultimoDadoBom: anterior.coletadoEm },
    });
    return { estado: "falhou", erro };
  } finally {
    trava.liberar();
  }
}

/** Dia de hoje em Brasília (AAAA-MM-DD). */
export function hojeBrt(agora: Date = new Date()): string {
  return brtDay(agora.getTime());
}

// ── grupo do WhatsApp pelo Studio (#15438) ────────────────────────────────

/**
 * Marca (ou desmarca) um inscrito no mapa do grupo. Lê o arquivo cru para
 * preservar o que já estava lá (inclusive entradas `false`), troca só a
 * chave pedida e grava atômico. Arquivo ilegível é recusado: sobrescrever
 * apagaria a marcação feita à mão.
 *
 * `idsValidos`: ids do snapshot atual; id fora dele é recusado (erro de
 * digitação ou inscrito de outro form).
 */
export function marcarNoGrupo(
  root: string,
  id: string,
  noGrupo: boolean,
  idsValidos: ReadonlySet<string>,
  turma: string = TURMA_SEM_CAMPO,
): { ok: true; grupo: Record<string, boolean> } | { ok: false; status: 400 | 409; erro: string } {
  if (!/^\d+$/.test(id)) return { ok: false, status: 400, erro: `id "${id}" não é id numérico do Kit` };
  if (!idsValidos.has(id)) return { ok: false, status: 400, erro: `id ${id} não está entre os inscritos do último snapshot` };
  const caminhos = caminhosDaTurma(turma);
  const path = resolve(root, caminhos.grupo);
  let cru: Record<string, boolean> = {};
  if (existsSync(path)) {
    try {
      const lido = JSON.parse(readFileSync(path, "utf8")) as unknown;
      parseGrupoWhatsapp(lido);
      cru = lido as Record<string, boolean>;
    } catch (e) {
      return { ok: false, status: 409, erro: `${caminhos.grupo} ilegível (${msg(e)}): corrija o arquivo antes de marcar pelo Studio` };
    }
  }
  const novo = { ...cru, [id]: noGrupo };
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify(novo, null, 2) + "\n");
  const grupoNovo = parseGrupoWhatsapp(novo);
  // Re-renderiza o inscritos.html avulso a partir do snapshot (sem API), para
  // não ficar com o grupo antigo até a próxima atualização. Best-effort.
  try {
    const { snapshot } = lerInscritosSnapshot(root, turma);
    if (snapshot) {
      const template = readFileSync(resolve(root, AULA_INSCRITOS_PATHS.template), "utf8");
      const html = renderInscritosHtml(template, toContatos(snapshot), grupoNovo, new Date(), rotuloDaTurma(turma));
      writeFileAtomic(resolveInscritosOutPath(caminhos.html, root), html);
    }
  } catch (e) {
    process.stderr.write(`[aula-inscritos] grupo gravado, mas o ${caminhos.html} não foi re-renderizado: ${msg(e)}\n`);
  }
  return { ok: true, grupo: grupoNovo };
}

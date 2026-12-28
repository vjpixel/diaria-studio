/**
 * redate-edition.ts (#15129)
 *
 * Lógica de "mudar a data de uma edição já produzida" — o que na 261209
 * (produzida como 261210) foi feito à mão no gate 4: renomear a pasta,
 * trocar a data nos arquivos de `_internal/`, tirar do caminho o
 * `06-public-images.json` (as URLs carregam a data antiga e o upload precisa
 * ser refeito), tirar o marker do `close-poll` (o gabarito foi gravado para a
 * data antiga), corrigir `data/intentional-errors.jsonl` e apagar do KV do
 * Worker do É IA? o gabarito que ficou na data antiga.
 *
 * Duas fases, separadas para o dry-run ser o padrão (CLI em
 * `scripts/redate-edition.ts`):
 *   - `planRedate`        só LÊ o disco e devolve o plano (bloqueios,
 *                         edições de texto, quarentena, JSONL, avisos);
 *   - `applyRedatePlan`   executa o plano local.
 * O KV tem as suas: `planKvCleanup` (chaves) e `runKvCleanup` (lê e, com
 * `apply`, apaga), com o cliente `KvOps` injetado — nenhum teste fala com a
 * Cloudflare.
 *
 * Decisões (premissas registradas no corpo da PR #15129):
 *   - Troca só o token AAMMDD (`261210` sem dígito colado dos lados). A data
 *     ISO (`2026-12-10`) aparece também em datas de notícia e de imagem, então
 *     NÃO é trocada: o plano lista os arquivos onde ela aparece para revisão.
 *   - `_internal/_forensic/` nunca é reescrito: é registro histórico.
 *   - Edição já publicada (`.step-5-done.json`) é recusada: redatar depois do
 *     envio mexe em Kit/redes, fora do escopo. Etapa 5 interrompida também
 *     (`05-published.json`/`06-social-published.json` sem o sentinel, #15157).
 *   - O JSONL de erros intencionais só muda a linha cuja `edition` é a data
 *     antiga; se a data nova já tem linha lá, é bloqueio (o editor decide).
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import type { KvOps } from "./cloudflare-kv-rest.ts";
import { isValidEditionDir } from "./edition-utils.ts";
import { resolveEditionDir } from "./find-current-edition.ts";

/** Extensões tratadas como texto (o resto — jpg, png, mp4, pdf — é ignorado). */
export const TEXT_EXTENSIONS = new Set([
  ".json",
  ".jsonl",
  ".md",
  ".txt",
  ".html",
  ".htm",
  ".csv",
  ".xml",
  ".srt",
  ".tmp",
  ".yaml",
  ".yml",
]);

/** Arquivos maiores que isso não são reescritos (vira aviso). */
export const MAX_TEXT_BYTES = 20 * 1024 * 1024;

/**
 * Artefatos que carregam a data antiga num lugar onde trocar o texto não
 * basta, e que vão para `_internal/_forensic/` (mesma convenção usada à mão na
 * 261209: `06-public-images.261210.json`, `close-poll-done.261210.json`):
 *   - `06-public-images.json`: as URLs `img-{AAMMDD}-…` apontam para chaves
 *     do KV de imagens gravadas com a data antiga. Trocar o texto faria o
 *     upload achar que já subiu e deixaria URLs quebradas; sem o arquivo, o
 *     `upload-images-public.ts` sobe de novo com a chave nova.
 *   - `_internal/.close-poll-done.json`: diz que o gabarito foi gravado, mas
 *     foi gravado para a data antiga. Sem ele, o Stage 5 pede o `close-poll`
 *     da data nova.
 */
export const QUARANTINE_FILES = ["06-public-images.json", "_internal/.close-poll-done.json"] as const;

const FORENSIC_REL = join("_internal", "_forensic");

/**
 * State de publicação que a Etapa 5 grava enquanto agenda (#15157). Qualquer
 * um no disco = a Etapa 5 começou, com ou sem `.step-5-done.json`. Os dois
 * lugares: `_internal/` (atual) e a raiz da edição (legado, ainda lido pelos
 * publishers).
 */
export const PUBLISH_STATE_FILES = [
  "_internal/05-published.json",
  "_internal/06-social-published.json",
  "05-published.json",
  "06-social-published.json",
] as const;

export interface TextEdit {
  /** Caminho relativo à pasta da edição (antes do rename). */
  relPath: string;
  /** Quantas ocorrências do token AAMMDD serão trocadas. */
  count: number;
}

export interface QuarantineMove {
  /** Relativo à pasta da edição. */
  fromRel: string;
  /** Relativo à pasta da edição. */
  toRel: string;
}

export interface JsonlPlan {
  path: string;
  /** Números de linha (1-based) cuja `edition` muda. */
  lines: number[];
}

export interface RedatePlan {
  from: string;
  to: string;
  srcDir: string;
  dstDir: string;
  /** Não vazio = o plano não pode ser aplicado. */
  blockers: string[];
  warnings: string[];
  textEdits: TextEdit[];
  /** Arquivos onde a data ISO antiga aparece — só listados, nunca trocados. */
  isoMentions: TextEdit[];
  quarantine: QuarantineMove[];
  jsonl: JsonlPlan | null;
  /** A edição tinha `close-poll` feito na data antiga (gabarito no KV). */
  hadClosePoll: boolean;
  /** Comandos a rodar DEPOIS do apply (não executados por este script). */
  nextSteps: string[];
}

/** `261210` → `2026-12-10`. Assume AAMMDD já validado. */
export function aammddToIso(aammdd: string): string {
  return `20${aammdd.slice(0, 2)}-${aammdd.slice(2, 4)}-${aammdd.slice(4, 6)}`;
}

function tokenRegex(aammdd: string): RegExp {
  return new RegExp(`(?<!\\d)${aammdd}(?!\\d)`, "g");
}

/**
 * Token AAMMDD com o diretório de mês opcional antes dele (`2612/261210`,
 * `2612\\261210` escapado em JSON). Grupo 1 = o separador, quando o diretório
 * de mês veio junto.
 */
function tokenWithMonthDirRegex(aammdd: string): RegExp {
  return new RegExp(`(?<!\\d)(?:${aammdd.slice(0, 4)}([\\\\/]+))?${aammdd}(?!\\d)`, "g");
}

/**
 * Troca o token AAMMDD `from` por `to`, só quando não está colado a outro
 * dígito (`2612101` e `1261210` ficam). Pure.
 *
 * #15210: os caminhos gravados nos arquivos da edição carregam o diretório de
 * mês (`data/editions/2612/261210/...`) e a pasta vai para o mês de `to`
 * (`dstDir`). Quando o token vem logo depois do diretório de mês de `from`, o
 * mês é trocado junto (`2612/261201` → `2611/261130`); senão a virada de mês
 * deixaria os caminhos apontando para uma pasta que não existe. A contagem
 * segue sendo de tokens AAMMDD (o mês vai junto com o token, não soma).
 */
export function replaceEditionToken(text: string, from: string, to: string): { text: string; count: number } {
  let count = 0;
  const toMonth = to.slice(0, 4);
  const out = text.replace(tokenWithMonthDirRegex(from), (_m, sep: string | undefined) => {
    count++;
    return sep === undefined ? to : `${toMonth}${sep}${to}`;
  });
  return { text: out, count };
}

/** Conta as ocorrências do token AAMMDD (mesma regra de borda). Pure. */
export function countEditionToken(text: string, aammdd: string): number {
  return text.match(tokenRegex(aammdd))?.length ?? 0;
}

/** Conta a data ISO (`2026-12-10`) sem dígito colado. Pure. */
export function countIsoDate(text: string, iso: string): number {
  return text.match(new RegExp(`(?<!\\d)${iso}(?!\\d)`, "g"))?.length ?? 0;
}

/** Lista recursiva de arquivos (relativos), sem `_internal/_forensic/`. */
function walkFiles(root: string, rel = ""): string[] {
  const out: string[] = [];
  const abs = join(root, rel);
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const childRel = rel ? join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (childRel === FORENSIC_REL) continue;
      out.push(...walkFiles(root, childRel));
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
  return out.sort();
}

/**
 * `06-public-images.json` → `_internal/_forensic/06-public-images.261210.json`;
 * `_internal/.close-poll-done.json` → `_internal/_forensic/close-poll-done.261210.json`.
 * Se o destino já existir, acrescenta `-2`, `-3`… antes da extensão.
 */
export function quarantineTarget(srcDir: string, fromRel: string, from: string): string {
  const ext = extname(fromRel);
  const stem = basename(fromRel, ext).replace(/^\.+/, "");
  let candidate = join(FORENSIC_REL, `${stem}.${from}${ext}`);
  for (let n = 2; existsSync(join(srcDir, candidate)); n++) {
    candidate = join(FORENSIC_REL, `${stem}.${from}-${n}${ext}`);
  }
  return candidate;
}

/**
 * Plano do JSONL de erros intencionais: linhas com `edition === from`. Linha
 * que não é JSON fica como está. Retorna também se a data nova já tem linha.
 */
export function planJsonl(content: string, from: string, to: string): { lines: number[]; toAlreadyPresent: boolean } {
  const lines: number[] = [];
  let toAlreadyPresent = false;
  content.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const edition = (parsed as { edition?: unknown } | null)?.edition;
    if (edition === from) lines.push(i + 1);
    else if (edition === to) toAlreadyPresent = true;
  });
  return { lines, toAlreadyPresent };
}

/**
 * Reescreve só as linhas listadas, trocando `edition` (a linha sai
 * re-serializada, com a ordem das chaves preservada) e deixa todas as outras
 * linhas byte a byte.
 */
export function rewriteJsonl(content: string, lineNumbers: number[], to: string): string {
  const targets = new Set(lineNumbers);
  return content
    .split("\n")
    .map((line, i) => {
      if (!targets.has(i + 1)) return line;
      const obj = JSON.parse(line) as Record<string, unknown>;
      obj.edition = to;
      // CRLF (memória clicks-2608.csv): o `\r` fica no fim da linha reescrita.
      return JSON.stringify(obj) + (line.endsWith("\r") ? "\r" : "");
    })
    .join("\n");
}

export interface PlanRedateInput {
  from: string;
  to: string;
  /** Raiz das edições (`data/editions`). */
  editionsRoot: string;
  /** `data/intentional-errors.jsonl` (ausente = sem passo de JSONL). */
  intentionalErrorsPath: string;
}

/** Só leitura: monta o plano de redatação. */
export function planRedate(input: PlanRedateInput): RedatePlan {
  const { from, to, editionsRoot, intentionalErrorsPath } = input;
  const blockers: string[] = [];
  const warnings: string[] = [];
  const empty: RedatePlan = {
    from,
    to,
    srcDir: "",
    dstDir: "",
    blockers,
    warnings,
    textEdits: [],
    isoMentions: [],
    quarantine: [],
    jsonl: null,
    hadClosePoll: false,
    nextSteps: [],
  };

  if (!isValidEditionDir(from)) blockers.push(`--from inválido: "${from}" (esperado AAMMDD de data real)`);
  if (!isValidEditionDir(to)) blockers.push(`--to inválido: "${to}" (esperado AAMMDD de data real)`);
  if (blockers.length > 0) return empty;
  if (from === to) {
    blockers.push("--from e --to são a mesma data");
    return empty;
  }

  const srcDir = resolveEditionDir(editionsRoot, from);
  const dstDir = join(editionsRoot, to.slice(0, 4), to);
  const plan: RedatePlan = { ...empty, srcDir, dstDir };

  if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) {
    blockers.push(`pasta da edição ${from} não existe: ${srcDir}`);
    return plan;
  }
  const dstOnDisk = resolveEditionDir(editionsRoot, to);
  if (existsSync(dstOnDisk)) {
    blockers.push(`já existe pasta para a edição ${to}: ${dstOnDisk} (resolva à mão antes)`);
  }
  if (existsSync(join(srcDir, "_internal", ".step-5-done.json"))) {
    blockers.push(
      `a edição ${from} já passou da Etapa 5 (_internal/.step-5-done.json): redatar depois de publicar mexe em Kit e redes, fora do escopo deste script`,
    );
  } else {
    // #15157: a Etapa 5 agenda Kit/LinkedIn/Facebook/Buffer ANTES de gravar o
    // sentinel. Etapa 5 interrompida deixa o state de publicação no disco sem
    // `.step-5-done.json`; redatar aí deixaria os posts agendados com a data e
    // os links antigos, sem aviso.
    const published = PUBLISH_STATE_FILES.filter((rel) => existsSync(join(srcDir, rel)));
    if (published.length > 0) {
      blockers.push(
        `a edição ${from} tem state de publicação da Etapa 5 (${published.join(", ")}) sem .step-5-done.json: ` +
          "a Etapa 5 começou e pode ter agendado Kit/redes com a data antiga. Cancele/confira os agendamentos e tire o arquivo do caminho antes de redatar",
      );
    }
  }

  const isoFrom = aammddToIso(from);
  for (const rel of walkFiles(srcDir)) {
    if (!TEXT_EXTENSIONS.has(extname(rel).toLowerCase())) continue;
    const abs = join(srcDir, rel);
    const size = statSync(abs).size;
    if (size > MAX_TEXT_BYTES) {
      warnings.push(`${rel}: ${size} bytes, acima do limite de texto — não reescrito`);
      continue;
    }
    const text = readFileSync(abs, "utf8");
    if ((QUARANTINE_FILES as readonly string[]).includes(rel.split("\\").join("/"))) continue;
    const count = countEditionToken(text, from);
    if (count > 0) plan.textEdits.push({ relPath: rel, count });
    const isoCount = countIsoDate(text, isoFrom);
    if (isoCount > 0) plan.isoMentions.push({ relPath: rel, count: isoCount });
  }

  for (const rel of QUARANTINE_FILES) {
    if (existsSync(join(srcDir, rel))) {
      plan.quarantine.push({ fromRel: rel, toRel: quarantineTarget(srcDir, rel, from) });
    }
  }
  plan.hadClosePoll = existsSync(join(srcDir, "_internal", ".close-poll-done.json"));

  if (existsSync(intentionalErrorsPath)) {
    const { lines, toAlreadyPresent } = planJsonl(readFileSync(intentionalErrorsPath, "utf8"), from, to);
    if (lines.length > 0 && toAlreadyPresent) {
      blockers.push(
        `${intentionalErrorsPath} já tem linha com edition=${to} e também com edition=${from}: decidir à mão qual vale antes de redatar`,
      );
    }
    if (lines.length > 0) plan.jsonl = { path: intentionalErrorsPath, lines };
  }

  const relDst = relative(process.cwd(), dstDir) || dstDir;
  plan.nextSteps.push(
    `Refazer o pré-render (context/publishers/newsletter-prerender.md, passos 1.1-1.3): npx tsx scripts/upload-images-public.ts --edition-dir ${relDst}/ e em seguida render-newsletter-html.ts + substitute-image-urls.ts`,
  );
  if (plan.hadClosePoll) {
    plan.nextSteps.push(
      `Gravar o gabarito do É IA? na data nova: npx tsx scripts/close-poll.ts --edition ${to}`,
    );
  }
  if (plan.isoMentions.length > 0) {
    plan.nextSteps.push(
      `Revisar à mão a data ISO ${isoFrom} nos arquivos listados (pode ser data de notícia; não foi trocada)`,
    );
  }
  return plan;
}

export interface ApplyResult {
  filesRewritten: number;
  replacements: number;
  quarantined: number;
  jsonlLines: number;
  /** A pasta já foi renomeada para `dstDir`. */
  renamed: boolean;
}

/** Passo do apply em que a falha aconteceu. */
export type ApplyStep = "quarantine" | "text" | "rename" | "jsonl";

/**
 * Falha no meio do `applyRedatePlan` (#15157): o disco pode estar meio migrado
 * (Google Drive segurando um arquivo no rename é o caso típico). Carrega o
 * que já foi feito e o passo que falhou, para o CLI dizer como concluir.
 */
export class RedateApplyError extends Error {
  constructor(
    readonly step: ApplyStep,
    readonly partial: ApplyResult,
    readonly original: unknown,
  ) {
    super(`falha no passo "${step}" do apply: ${(original as Error)?.message ?? String(original)}`);
    this.name = "RedateApplyError";
  }
}

/** Ops de disco do apply — injetáveis só para os testes simularem a falha. */
export interface ApplyFsOps {
  renameSync: (from: string, to: string) => void;
  writeFileSync: (path: string, data: string, enc: "utf8") => void;
}

const DEFAULT_FS: ApplyFsOps = {
  renameSync,
  writeFileSync: (path, data, enc) => writeFileSync(path, data, enc),
};

/**
 * Executa o plano local. Ordem: quarentena → texto → rename da pasta → JSONL.
 * Recusa plano com bloqueio. Falha no meio vira `RedateApplyError` com o
 * progresso parcial (#15157).
 */
export function applyRedatePlan(plan: RedatePlan, fsOps: ApplyFsOps = DEFAULT_FS): ApplyResult {
  if (plan.blockers.length > 0) {
    throw new Error(`plano com bloqueios, nada aplicado: ${plan.blockers.join("; ")}`);
  }
  const result: ApplyResult = { filesRewritten: 0, replacements: 0, quarantined: 0, jsonlLines: 0, renamed: false };
  let step: ApplyStep = "quarantine";

  try {
    for (const move of plan.quarantine) {
      const dst = join(plan.srcDir, move.toRel);
      mkdirSync(dirname(dst), { recursive: true });
      fsOps.renameSync(join(plan.srcDir, move.fromRel), dst);
      result.quarantined++;
    }

    step = "text";
    for (const edit of plan.textEdits) {
      const abs = join(plan.srcDir, edit.relPath);
      const { text, count } = replaceEditionToken(readFileSync(abs, "utf8"), plan.from, plan.to);
      if (count === 0) continue;
      fsOps.writeFileSync(abs, text, "utf8");
      result.filesRewritten++;
      result.replacements += count;
    }

    step = "rename";
    mkdirSync(dirname(plan.dstDir), { recursive: true });
    fsOps.renameSync(plan.srcDir, plan.dstDir);
    result.renamed = true;

    step = "jsonl";
    if (plan.jsonl) {
      const content = readFileSync(plan.jsonl.path, "utf8");
      fsOps.writeFileSync(plan.jsonl.path, rewriteJsonl(content, plan.jsonl.lines, plan.to), "utf8");
      result.jsonlLines = plan.jsonl.lines.length;
    }
  } catch (e) {
    throw new RedateApplyError(step, result, e);
  }
  return result;
}

/**
 * Passos para concluir à mão um apply que falhou no meio (#15157). Pure.
 * Até o rename, o disco ainda está na pasta antiga e o plano é idempotente
 * (quarentena feita some do plano, arquivo já trocado não tem mais o token):
 * repetir o comando com `--skip-kv` conclui. Depois do rename, só o JSONL
 * falta.
 */
export function recoverySteps(plan: RedatePlan, error: RedateApplyError): string[] {
  const steps: string[] = [];
  if (!error.partial.renamed) {
    steps.push(
      `Liberar o arquivo/pasta que travou (Google Drive, editor aberto) e repetir: npx tsx scripts/redate-edition.ts --from ${plan.from} --to ${plan.to} --apply --skip-kv ` +
        "(o KV já foi limpo; o plano refeito só contém o que falta, e os passos abaixo valem mesmo que a nova saída não os repita)",
    );
  } else if (plan.jsonl) {
    steps.push(
      `Trocar à mão edition "${plan.from}" por "${plan.to}" em ${plan.jsonl.path}, linha(s) ${plan.jsonl.lines.join(", ")}`,
    );
  }
  return steps;
}

// ── KV do Worker do É IA? ────────────────────────────────────────────────────

/**
 * Chaves do KV do POLL que o `close-poll` grava para a edição e que ficam
 * erradas depois da redatação (o gabarito valeria para a edição REAL que
 * vier a ter a data antiga):
 *   - `correct:{AAMMDD}`          gabarito (chave crua, compartilhada pelas marcas);
 *   - `eiameta:{AAMMDD}`          descrição/crédito da imagem (chave crua);
 *   - `stats:{AAMMDD}`, `web:stats:{AAMMDD}`                  espelho do agregado;
 *   - `stats-do-stale:{AAMMDD}`, `web:stats-do-stale:{AAMMDD}` marca de DO defasado;
 *   - `stats-do-pending:{AAMMDD}`, `web:stats-do-pending:{AAMMDD}` contador por acertar (#17331).
 * Ver `handleAdminCorrect`/`handleAdminEiaMeta` em workers/poll/src/index.ts.
 */
export function planKvCleanup(aammdd: string): string[] {
  return [
    `correct:${aammdd}`,
    `eiameta:${aammdd}`,
    `stats:${aammdd}`,
    `web:stats:${aammdd}`,
    `stats-do-stale:${aammdd}`,
    `web:stats-do-stale:${aammdd}`,
    `stats-do-pending:${aammdd}`,
    `web:stats-do-pending:${aammdd}`,
  ];
}

/** Prefixos de voto checados antes de apagar (voto real = não apagar nada). */
export function voteKeyPrefixes(aammdd: string): string[] {
  return [`vote:${aammdd}:`, `web:vote:${aammdd}:`];
}

export interface KvCleanupReport {
  /** Chaves que existem e seriam (dry-run) ou foram (apply) apagadas. */
  present: string[];
  /** Chaves que já não existiam. */
  absent: string[];
  /** Votos encontrados com a data antiga. */
  votes: string[];
  deleted: string[];
  /** `votes_present`: nada apagado, há voto registrado na data antiga. */
  skipped: "votes_present" | null;
}

/**
 * Lê as chaves do plano e os votos da data antiga; com `apply`, apaga as
 * presentes. Havendo voto (`vote:{AAMMDD}:*`), não apaga nada: o voto conta
 * no placar e o gabarito é o que o pontua — limpar isso é decisão do editor
 * (`purge-leaderboard.ts` para contas de teste).
 */
export async function runKvCleanup(kv: Pick<KvOps, "list" | "get" | "delete">, aammdd: string, apply: boolean): Promise<KvCleanupReport> {
  const report: KvCleanupReport = { present: [], absent: [], votes: [], deleted: [], skipped: null };
  for (const prefix of voteKeyPrefixes(aammdd)) {
    report.votes.push(...(await kv.list(prefix)));
  }
  for (const key of planKvCleanup(aammdd)) {
    if ((await kv.get(key)) === null) report.absent.push(key);
    else report.present.push(key);
  }
  if (report.votes.length > 0) {
    report.skipped = "votes_present";
    return report;
  }
  if (!apply) return report;
  for (const key of report.present) {
    await kv.delete(key);
    report.deleted.push(key);
  }
  return report;
}

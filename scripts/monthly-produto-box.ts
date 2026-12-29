#!/usr/bin/env node
/**
 * scripts/monthly-produto-box.ts (#14703)
 *
 * Põe o box de PRODUTO NOSSO entre o D2 e o D3 do `draft.md` da mensal, a
 * partir do snippet `data/snippets/{platform.config.json →
 * monthly_produto_box.snippet}`. Substitui o `**CADASTRO**` fixo (#12040) que
 * ocupava o slot: o convite à diária segue no APRESENTAÇÃO e no PARA
 * ENCERRAR. Miolo puro em `lib/mensal/monthly-produto-box.ts`.
 *
 * Uso:
 *   npx tsx scripts/monthly-produto-box.ts --cycle 2611-12 [--dry-run] [--force]
 *     [--monthly-dir DIR] [--config PATH] [--snippets-root DIR] [--today AAAA-MM-DD]
 *
 * #14962: o snippet sai da agenda `monthly_produto_box.schedule` vigente HOJE
 * (BRT; `--today` sobrepõe) ou, sem entrada vigente, de `snippet`. Links com
 * `utm_source` ganham o valor de `monthly_produto_box.utm_source` (a mensal é
 * da Clarice). Em envio, `readProdutoBoxLiveWarning` avisa quando o box do
 * draft venceu ou a agenda já aponta outro snippet (lido pelos envios
 * `novos` e pela rampa).
 *
 * `--force`: troca um `**DIVULGAÇÃO**` que já esteja no slot pelo snippet
 * atual (sem a flag ele é mantido: o editor pode tê-lo reescrito no gate).
 * `--dry-run`: valida e imprime, sem gravar nada.
 *
 * Grava `_internal/produto-box.json` (snippet, cupom, preço, validade, data de
 * envio e aviso). Cupom que vence antes do envio é AVISO (exit 0), lido pelo
 * `lint-monthly-draft.ts` e mostrado no gate da Etapa 4.
 *
 * Exit codes:
 *   0  box no draft (inserido, trocado ou já presente), com ou sem aviso
 *   1  sem produto configurado, snippet ausente/inválido ou com link sem
 *      destino: o draft fica sem box e o lint reprova até resolver
 *   2  argumento inválido
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { getArg, hasFlag, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { isValidMonthlyCycle, monthlyDir } from "./lib/mensal/monthly-paths.ts";
import { computeMonthlySendAt, resolveMonthlySendSchedule } from "./lib/mensal/monthly-send-schedule.ts";
import {
  applyProdutoBoxUtmSource,
  extractProdutoBoxText,
  insertProdutoBox,
  parseProdutoBoxSnippet,
  type ProdutoBoxSnippet,
  PRODUTO_BOX_CONFIG_KEY,
  PRODUTO_BOX_RECORD,
  PRODUTO_BOX_RENDERED,
  produtoBoxExpiryWarning,
  produtoBoxLinkProblems,
  produtoBoxLiveWarning,
  resolveProdutoBoxSnippetName,
  resolveProdutoBoxUtmSource,
  type ProdutoBoxInsertAction,
} from "./lib/mensal/monthly-produto-box.ts";
import { htmlSegundoBoxSlot, normalizeKnownUrl } from "./lib/mensal/monthly-render.ts"; // #16290
import {
  boxHasLink,
  extractSegundoBox,
  firstBoxLink,
  parseSegundoBox,
  putSegundoBox,
  resolveSegundoBoxConfig,
  SEGUNDO_BOX_CONFIG_KEY,
  SEGUNDO_BOX_RECORD,
  type SegundoBox,
  type SegundoBoxConfig,
} from "./lib/mensal/monthly-segundo-box.ts"; // #16290
import { pendingBoxArmsWarning, syncBoxToAbArms, type BoxSlot } from "./lib/mensal/monthly-box-arms.ts"; // #16336
import { PREVIEW_HTML_FILE, PREVIEW_PUBLIC_IMAGES_FILE } from "./lib/mensal/monthly-preview-strict.ts"; // #16161
import { BRT_TIMEZONE, datePartsInTz } from "./lib/next-edition-date.ts";
import type { SnippetExpiry } from "./lib/shared/snippet-header.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Registro gravado em `_internal/produto-box.json` (lido pelo lint, #14703). */
export interface ProdutoBoxRecord {
  snippet: string;
  cupom: string | null;
  preco: string | null;
  expires: string | null;
  send_date: string;
  expiry: SnippetExpiry;
  warning: string | null;
  /** #14962: `utm_source` aplicado aos links do box (`null` = o do snippet). */
  utm_source?: string | null;
}

/** Data de hoje em BRT, `AAAA-MM-DD`. */
export function todayIsoBrt(now: Date = new Date()): string {
  const p = datePartsInTz(now, BRT_TIMEZONE);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/**
 * #16173: gravação atômica (temporário + rename) do draft, dos registros e do
 * restauro: uma falha no meio (disco cheio, E/S) deixa o arquivo anterior
 * inteiro, nunca cortado. O `rename` troca o inode, então o symlink é seguido
 * (grava no alvo) e a permissão do arquivo anterior é reaplicada.
 */
function writeKeepingFile(path: string, data: string | Buffer): void {
  let target = path;
  let mode: number | undefined;
  try {
    target = realpathSync(path);
    mode = statSync(target).mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  writeFileAtomic(target, data, { mode });
  if (mode === undefined) return;
  try {
    chmodSync(target, mode); // a umask pode ter reduzido o mode do temporário
  } catch {
    // montagem sem chmod: o conteúdo já está gravado
  }
}

const ACTION_LOG: Record<ProdutoBoxInsertAction, string> = {
  inserted: "box de produto inserido entre D2 e D3",
  "replaced-cadastro": "box CADASTRO trocado pelo box de produto",
  replaced: "box DIVULGAÇÃO trocado pelo snippet atual (--force)",
  "cadastro-dropped": "box DIVULGAÇÃO mantido; CADASTRO que sobrava no slot removido",
};

export interface RunProdutoBoxOptions {
  cycle: string;
  monthlyDir: string;
  config: unknown;
  snippetsRoot: string;
  dryRun: boolean;
  force: boolean;
  /** #14962: data (`AAAA-MM-DD`, BRT) que escolhe a entrada da agenda. Default: hoje. */
  todayIso?: string;
  log?: (m: string) => void;
  /** #16169: recebe os bytes de cada arquivo que o passo gravou (depois do
   * `writeFileSync` que deu certo), para o rollback saber o que é DELE. */
  onWrite?: (path: string, bytes: Buffer) => void;
}

/** Registro `_internal/produto-box.json` do box `name` no ciclo. */
function buildProdutoBoxRecord(cycle: string, name: string, parsed: ProdutoBoxSnippet, config: unknown, utmSource: string | null): ProdutoBoxRecord {
  const schedule = resolveMonthlySendSchedule(
    (config as { monthly_send_schedule?: Parameters<typeof resolveMonthlySendSchedule>[0] } | null)?.monthly_send_schedule,
  );
  const sendDate = computeMonthlySendAt(cycle, schedule).iso.slice(0, 10);
  const { expiry, warning } = produtoBoxExpiryWarning(parsed.expires, sendDate);
  return {
    snippet: name,
    cupom: parsed.cupom,
    preco: parsed.preco,
    expires: parsed.expires,
    send_date: sendDate,
    expiry,
    warning,
    utm_source: utmSource,
  };
}

/** Roda o passo; devolve o exit code. */
export function runProdutoBox(o: RunProdutoBoxOptions): number {
  const log = o.log ?? ((m: string) => console.log(m));
  const err = (m: string) => log(`[produto-box] ERRO: ${m}`);

  const todayIso = o.todayIso ?? todayIsoBrt();
  const name = resolveProdutoBoxSnippetName(o.config, todayIso);
  if (!name) {
    err(`platform.config.json sem ${PRODUTO_BOX_CONFIG_KEY}.snippet — escolher o produto do ciclo (snippet em data/snippets/) antes de seguir`);
    return 1;
  }
  const snippetPath = join(o.snippetsRoot, name);
  if (!existsSync(snippetPath)) {
    err(`snippet ${name} não existe em ${o.snippetsRoot}`);
    return 1;
  }
  let parsed;
  try {
    parsed = parseProdutoBoxSnippet(readFileSync(snippetPath, "utf8"));
  } catch (e) {
    err(`${name}: ${(e as Error).message}`);
    return 1;
  }
  const utmSource = resolveProdutoBoxUtmSource(o.config);
  parsed = { ...parsed, body: applyProdutoBoxUtmSource(parsed.body, utmSource) };
  const problems = produtoBoxLinkProblems(parsed.body);
  if (problems.length > 0) {
    err(`${name}: ${problems.join("; ")}`);
    return 1;
  }

  const record = buildProdutoBoxRecord(o.cycle, name, parsed, o.config, utmSource);
  const { send_date: sendDate, warning } = record;
  log(`[produto-box] ${o.cycle}: ${name}${parsed.cupom ? ` (cupom ${parsed.cupom})` : ""}, envio ${sendDate}`);
  if (warning) log(`[produto-box] aviso: ${warning}`);
  if (parsed.expires && parsed.expires < todayIso) {
    log(`[produto-box] aviso: ${name} venceu em ${parsed.expires} (hoje ${todayIso}); conferir a agenda de ${PRODUTO_BOX_CONFIG_KEY}`);
  }
  if (o.dryRun) return 0;

  const internal = join(o.monthlyDir, "_internal");
  mkdirSync(internal, { recursive: true });
  const recordPath = join(internal, PRODUTO_BOX_RECORD);
  const recordText = JSON.stringify(record, null, 2) + "\n";
  writeKeepingFile(recordPath, recordText);
  o.onWrite?.(recordPath, Buffer.from(recordText, "utf8"));

  const draftPath = join(o.monthlyDir, "draft.md");
  if (!existsSync(draftPath)) {
    log("[produto-box] draft.md ainda não existe — rodar de novo depois do writer-monthly");
    return 0;
  }
  const res = insertProdutoBox(readFileSync(draftPath, "utf8"), parsed.body, { force: o.force });
  if (res.changed) {
    writeKeepingFile(draftPath, res.draft);
    o.onWrite?.(draftPath, Buffer.from(res.draft, "utf8"));
    log(`[produto-box] draft.md: ${ACTION_LOG[res.action]}`);
  } else {
    log(`[produto-box] draft.md sem mudança: ${res.reason}`);
  }
  return 0;
}

export interface ProdutoBoxLiveWarningDeps {
  /** Raiz do repo (onde moram `platform.config.json` e `data/monthly/`). */
  rootDir: string;
  /** Diretório do ciclo; default `{rootDir}/data/monthly/{cycle}`. */
  monthlyDir?: string;
  /** Config já lido; default lê `{rootDir}/platform.config.json`. */
  config?: unknown;
}

/**
 * #14962: aviso do box de produto para os envios da Clarice que saem depois
 * do render (`clarice-novos-run.ts`, `clarice-envio-run.ts`). Lê o registro
 * `_internal/produto-box.json` do ciclo e o config; devolve a linha de aviso
 * ou `null`. Fail-soft: registro ausente é `null` (ciclo anterior ao #14703),
 * registro/config ilegível vira aviso. Nunca lança nem bloqueia o envio.
 */
export function readProdutoBoxLiveWarning(cycle: string, onIsoDate: string, deps: ProdutoBoxLiveWarningDeps): string | null {
  try {
    const dir = deps.monthlyDir ?? join(deps.rootDir, "data", "monthly", cycle);
    const recordPath = join(dir, "_internal", PRODUTO_BOX_RECORD);
    if (!existsSync(recordPath)) return null;
    const rec = JSON.parse(readFileSync(recordPath, "utf8")) as Partial<ProdutoBoxRecord>;
    const config = deps.config ?? JSON.parse(readFileSync(join(deps.rootDir, "platform.config.json"), "utf8"));
    return produtoBoxLiveWarning(
      {
        recordSnippet: typeof rec.snippet === "string" ? rec.snippet : null,
        recordExpires: typeof rec.expires === "string" ? rec.expires : null,
        configuredSnippet: resolveProdutoBoxSnippetName(config, onIsoDate),
        cycle,
      },
      onIsoDate,
    );
  } catch (e) {
    return `box de produto da mensal ${cycle}: registro _internal/${PRODUTO_BOX_RECORD} ou platform.config.json ilegível (${(e as Error).message}); conferir a validade do box antes do envio`;
  }
}

export interface RefreshProdutoBoxDeps extends ProdutoBoxLiveWarningDeps {
  /** Raiz dos snippets; default `{rootDir}/data/snippets`. */
  snippetsRoot?: string;
  /** Re-renderiza `cloudflare-preview.html` do ciclo. `ok: false` = o HTML não
   * foi regerado; a troca é desfeita (draft, registro e HTML, #16161).
   * `warnings` (render ok) entram na mensagem do relatório. `ctx.previousBox`
   * (#16169) é o texto do box que sai, para o preview não reprovar por
   * conteúdo que sai com ele. */
  renderPreview?: (cycle: string, ctx?: RenderPreviewContext) => RenderPreviewResult;
}

export interface RenderPreviewContext {
  /** Texto do box que estava no draft antes da troca; `null` = não achado. */
  previousBox: string | null;
}

export interface RenderPreviewResult {
  ok: boolean;
  detail: string;
  /** #16161: avisos do preview que não reprovam; aparecem no relatório. */
  warnings?: string[];
}

/**
 * #16169: arquivo que a troca pode tocar, com o que o rollback precisa para
 * não desfazer escrita alheia. `snapshot` = bytes de antes (`null` = não
 * existia). `owner`:
 * - `swap`: gravado pelo próprio `runProdutoBox` (registro e draft); `owned` =
 *   os bytes que ele gravou (via `onWrite`), `undefined` = não gravou nada.
 * - `child`: gravado pelo processo filho do preview (HTML, manifesto e o texto
 *   do box renderizado, #16174). Ele não
 *   reporta o que gravou; ver `ownsChildWrite`.
 */
interface TrackedFile {
  path: string;
  label: string;
  snapshot: Buffer | null;
  owner: "swap" | "child";
  owned?: Buffer;
}

const readOrNull = (path: string): Buffer | null => (existsSync(path) ? readFileSync(path) : null);
const sameBytes = (a: Buffer | null, b: Buffer | null): boolean => (a === null || b === null ? a === b : a.equals(b));

/** #16161: bytes dos arquivos que a troca pode tocar, para desfazer na falha. */
function trackFiles(entries: { path: string; label: string; owner: "swap" | "child" }[]): TrackedFile[] {
  return entries.map((e) => ({ ...e, snapshot: readOrNull(e.path) }));
}

/** Folga de mtime em sistema de arquivos de granularidade grossa (exFAT, 2 s). */
const MTIME_SLACK_MS = 2000;

/**
 * Escrita do filho: sem relato do que ele gravou, vale a regra "difere do
 * snapshot E o mtime é do intervalo do render". Arquivo que mudou fora dessa
 * janela (ou que sumiu) não é do filho. Só existe a janela se o render começou.
 */
function ownsChildWrite(f: TrackedFile, renderStartedMs: number | null): boolean {
  if (renderStartedMs === null || !existsSync(f.path)) return false;
  try {
    return statSync(f.path).mtimeMs >= renderStartedMs - MTIME_SLACK_MS;
  } catch {
    return false;
  }
}

interface RestoreReport {
  restored: string[];
  /** Arquivos que mudaram depois da troca e foram PRESERVADOS (não restaurados). */
  preserved: string[];
  errors: string[];
}

/**
 * Devolve ao estado do snapshot só o que a troca (ou o filho do render) gravou
 * e que continua exatamente como foi gravado. Arquivo que mudou depois (o
 * editor salvou o draft durante o upload, que passa de 1 min, #16169) é
 * preservado. Nunca lança.
 */
function restoreOwned(files: TrackedFile[], renderStartedMs: number | null): RestoreReport {
  const rep: RestoreReport = { restored: [], preserved: [], errors: [] };
  for (const f of files) {
    try {
      const now = readOrNull(f.path);
      if (sameBytes(now, f.snapshot)) continue; // nada a desfazer
      // #16173: difere do snapshot sem escrita conhecida da troca = não dá para
      // dizer que é nosso: preserva e RELATA, nunca pula calado.
      const ours =
        f.owner === "swap"
          ? f.owned !== undefined && !sameBytes(f.owned, f.snapshot) && sameBytes(now, f.owned)
          : ownsChildWrite(f, renderStartedMs);
      if (!ours) {
        rep.preserved.push(f.label);
        continue;
      }
      if (f.snapshot === null) rmSync(f.path, { force: true });
      else writeKeepingFile(f.path, f.snapshot);
      rep.restored.push(f.label);
    } catch (e) {
      rep.errors.push(`${f.path}: ${(e as Error).message}`);
    }
  }
  return rep;
}

/**
 * #16174: o box que o último render aprovado pôs no HTML. `null` = sem registro
 * (ciclo renderizado antes do #16174), registro ilegível ou render sem box: o
 * chamador deduz pelo draft, como antes.
 */
function readRenderedBox(monthlyDir: string): string | null {
  try {
    const j = JSON.parse(readFileSync(join(monthlyDir, "_internal", PRODUTO_BOX_RENDERED), "utf8")) as { body?: unknown } | null;
    return typeof j?.body === "string" && j.body.trim() ? j.body : null;
  } catch {
    return null;
  }
}

/** Arquivo do filho do preview, rastreado pelos dois rollbacks (#16174). */
const renderedBoxFile = (monthlyDir: string) =>
  ({ path: join(monthlyDir, "_internal", PRODUTO_BOX_RENDERED), label: PRODUTO_BOX_RENDERED, owner: "child" }) as const;

export interface RefreshProdutoBoxResult {
  /** `fresh`: nada a trocar; `refreshed`: box trocado e HTML re-renderizado;
   * `failed`: precisava trocar e não deu (aviso com destaque);
   * `no-current`: vencido/trocado mas sem snippet vigente na agenda (aviso). */
  status: "fresh" | "refreshed" | "failed" | "no-current";
  /** Linha pronta para o relatório; `null` quando `fresh`. */
  message: string | null;
}

/**
 * #16164: teto do render real. O upload espera, por imagem, até ~70 s na releitura
 * do KV (`KV_READBACK_MISSING_RETRY_DELAYS_MS`) e o preview sobe os 3 grupos
 * (É IA?, destaques, livros) em sequência: ~3 x 80 s = 4 min no pior caso
 * legítimo, mais a busca do "% acertaram"; 6 min dá folga sem prender o envio.
 *
 * Medido no `300` em 22/12/2026 (#16180), ciclo 2611-12, modo estrito com upload
 * real de 5 imagens já no ar: 4,5 s, 3,9 s e 3,5 s. Não cobre imagem nova (key
 * inédita no KV), que pode cair nas releituras acima; por isso o limite não desceu.
 */
export const RENDER_PREVIEW_TIMEOUT_MS = 6 * 60_000;

/** Tamanho máximo do texto do box passado em argv (limite do SO: ~128 KB por argumento). */
const MAX_PREVIOUS_BOX_ARG = 50_000;

/**
 * Render real: `monthly-preview-cloudflare.ts --cycle --require-images` como
 * processo filho (#16161: modo estrito, a troca automática vai para a base sem
 * revisão humana). Imagem esperada que não subiu faz o filho sair 1 sem gravar.
 *
 * #16164: com `timeout`, estourar vira `ok: false` (a troca é desfeita e o envio
 * sai com o HTML antigo). `killSignal: SIGKILL`: não pode ser tratado nem
 * adiado, então o filho não grava o HTML depois do rollback. O filho é o próprio
 * `node --import tsx` (sem o wrapper `tsx`, que seria um pai intermediário e
 * sobreviveria a um SIGTERM), e `spawnSync` só devolve depois que o processo
 * morreu e foi colhido: ao retornar, nada mais escreve.
 */
export function realRenderPreview(
  rootDir: string,
  opts: { timeoutMs?: number } = {},
): (cycle: string, ctx?: RenderPreviewContext) => RenderPreviewResult {
  const timeout = opts.timeoutMs ?? RENDER_PREVIEW_TIMEOUT_MS;
  return (cycle, ctx) => {
    const abs = join(rootDir, "scripts", "monthly-preview-cloudflare.ts");
    const args = ["--import", "tsx", abs, "--cycle", cycle, "--require-images"];
    const prev = ctx?.previousBox?.trim();
    // #16169: o box que sai não conta como perda; texto grande demais não cabe em argv e texto que começa com `-` poderia ser lido como opção (fica estrito).
    if (prev && prev.length <= MAX_PREVIOUS_BOX_ARG && !prev.startsWith("-")) args.push("--previous-box-body", prev);
    const r = spawnSync(process.execPath, args, { cwd: rootDir, encoding: "utf8", timeout, killSignal: "SIGKILL" });
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || (r.error && r.signal === "SIGKILL")) {
      return { ok: false, detail: `o preview nao terminou em ${Math.round(timeout / 1000)}s e foi encerrado (SIGKILL)` };
    }
    if (r.error || r.status === null) return { ok: false, detail: `falha de spawn: ${r.error?.message ?? "status null"}` };
    if (r.status !== 0) return { ok: false, detail: `exit ${r.status}: ${(r.stderr ?? "").trim().split("\n").slice(-3).join(" | ")}` };
    return { ok: true, detail: "ok", warnings: parsePreviewWarnings(r.stdout ?? "") };
  };
}

/** Avisos do JSON de stdout do preview; ilegível = nenhum (o render já passou). */
export function parsePreviewWarnings(stdout: string): string[] {
  try {
    const j = JSON.parse(stdout) as { warnings?: unknown };
    return Array.isArray(j.warnings) ? j.warnings.filter((w): w is string => typeof w === "string") : [];
  } catch {
    return [];
  }
}

/** Orientação ao editor por arquivo preservado (#16169). */
const PRESERVED_HINT: Record<string, string> = {
  "draft.md": "o draft.md mudou depois da troca (edicao sua?) e NAO foi restaurado; pode ja conter o box novo: conferir o box entre D2 e D3 antes do envio (a proxima tentativa reaplica o box sobre o draft como esta, sem perder o texto)",
  [PRODUTO_BOX_RECORD]: `_internal/${PRODUTO_BOX_RECORD} mudou fora da troca e NAO foi restaurado: conferir se aponta o box que esta no draft`,
  [PREVIEW_HTML_FILE]: `_internal/${PREVIEW_HTML_FILE} foi regravado fora desta troca e NAO foi restaurado: conferir que corresponde ao draft (monthly-preview-cloudflare.ts --cycle)`,
  [PREVIEW_PUBLIC_IMAGES_FILE]: `_internal/${PREVIEW_PUBLIC_IMAGES_FILE} foi regravado fora desta troca e NAO foi restaurado: conferir junto com o HTML`,
  [PRODUTO_BOX_RENDERED]: `_internal/${PRODUTO_BOX_RENDERED} foi regravado fora desta troca e NAO foi restaurado: conferir junto com o HTML`,
};

/** Texto do relatório depois de um rollback: o que voltou, o que ficou e o que conferir. */
function rollbackNote(rep: RestoreReport, cycle: string, hints: Record<string, string> = PRESERVED_HINT): string {
  const failed = rep.errors.length
    ? ` ATENCAO: o restauro de ${rep.errors.length} arquivo(s) FALHOU (${rep.errors.join("; ")}); conferir draft.md, _internal/${PRODUTO_BOX_RECORD} e _internal/${PREVIEW_HTML_FILE} de ${cycle} antes do envio.`
    : "";
  if (!failed && rep.preserved.length === 0) return " Draft, registro e HTML voltaram ao estado anterior; o proximo envio tenta de novo.";
  // #16173: erro de restauro e arquivos preservados vão juntos.
  const kept = rep.preserved.length ? ` ATENCAO: ${rep.preserved.map((l) => hints[l] ?? `${l} mudou depois da troca e NAO foi restaurado`).join("; ")}.` : "";
  const back = rep.restored.length ? ` Voltaram ao estado anterior: ${rep.restored.join(", ")}.` : "";
  return `${failed}${kept}${back} O proximo envio tenta de novo.`;
}

/**
 * #16109: antes de um envio da Clarice, troca sozinho o box de produto que
 * ficou congelado no draft. "Desatualizado" = o snippet do registro
 * (`_internal/produto-box.json`) difere do que a agenda de
 * `monthly_produto_box` aponta em `onIsoDate`. Nesse caso roda `runProdutoBox`
 * com `force` e re-renderiza o preview. Box vencido cuja agenda não tem outro
 * snippet vigente NÃO é troca possível: vira aviso (`no-current`), nunca erro.
 * Nunca lança: qualquer falha vira `failed`, para o chamador destacar o aviso.
 * #16161: o render é estrito (imagem esperada que não subiu reprova) e a falha
 * em qualquer ponto desfaz a troca por inteiro (registro, draft e HTML).
 * #16169: o desfazer só restaura o arquivo que ainda está igual ao que a troca
 * gravou; o que mudou depois (draft salvo pelo editor durante o upload) é
 * preservado e o relatório diz o que conferir.
 */
export function refreshStaleProdutoBox(cycle: string, onIsoDate: string, deps: RefreshProdutoBoxDeps): RefreshProdutoBoxResult {
  return withPendingArms(swapStaleProdutoBox(cycle, onIsoDate, deps), cycle, "produto", deps);
}

/**
 * #16336: braço do teste A/B que ficou com o box antigo numa troca anterior
 * segue avisado, mesmo com o HTML principal já em dia.
 */
function withPendingArms(result: RefreshProdutoBoxResult, cycle: string, slot: BoxSlot, deps: RefreshProdutoBoxDeps): RefreshProdutoBoxResult {
  if (result.status === "refreshed" || result.message?.includes("braços do teste A/B")) return result;
  const pending = pendingBoxArmsWarning(deps.monthlyDir ?? join(deps.rootDir, "data", "monthly", cycle), slot);
  if (!pending) return result;
  return { status: "failed", message: [result.message, pending].filter(Boolean).join(" ") };
}

function swapStaleProdutoBox(cycle: string, onIsoDate: string, deps: RefreshProdutoBoxDeps): RefreshProdutoBoxResult {
  const live = readProdutoBoxLiveWarning(cycle, onIsoDate, deps);
  if (live === null) return { status: "fresh", message: null };
  let tracked: TrackedFile[] | null = null; // #16161: preenchido antes de gravar qualquer coisa
  let renderStartedMs: number | null = null; // #16169: janela de escrita do filho do render
  try {
    const dir = deps.monthlyDir ?? join(deps.rootDir, "data", "monthly", cycle);
    const recordPath = join(dir, "_internal", PRODUTO_BOX_RECORD);
    const rec = JSON.parse(readFileSync(recordPath, "utf8")) as Partial<ProdutoBoxRecord>;
    const config = deps.config ?? JSON.parse(readFileSync(join(deps.rootDir, "platform.config.json"), "utf8"));
    const wanted = resolveProdutoBoxSnippetName(config, onIsoDate);
    const recordSnippet = typeof rec.snippet === "string" ? rec.snippet : null;
    if (!wanted || wanted === recordSnippet) {
      // Vence hoje ou venceu sem outro snippet na agenda: nada a trocar.
      return { status: "no-current", message: `${live} (sem snippet vigente diferente na agenda; nada trocado)` };
    }
    const snippetsRoot = deps.snippetsRoot ?? join(deps.rootDir, "data", "snippets");
    const utmSource = resolveProdutoBoxUtmSource(config);
    const bodyOf = (name: string | null): { body: string; expires: string | null } | null => {
      if (!name) return null;
      try {
        const p = parseProdutoBoxSnippet(readFileSync(join(snippetsRoot, name), "utf8"));
        return { body: applyProdutoBoxUtmSource(p.body, utmSource).trim(), expires: p.expires };
      } catch {
        return null;
      }
    };
    // Destino também vencido: trocar um box vencido por outro vencido não ajuda.
    const target = bodyOf(wanted);
    if (target?.expires && target.expires < onIsoDate) {
      return { status: "no-current", message: `${live} (a agenda aponta ${wanted}, que também venceu em ${target.expires}; nada trocado)` };
    }
    // Só o NOME do snippet mudou (ex.: cópia sem tag na agenda): o draft e o
    // HTML já têm este corpo, e a prova abaixo veria "box antigo ainda no
    // draft". Atualiza só o registro, sem tocar draft nem HTML.
    if (target && bodyOf(recordSnippet)?.body === target.body) {
      const parsed = parseProdutoBoxSnippet(readFileSync(join(snippetsRoot, wanted), "utf8"));
      const record = buildProdutoBoxRecord(cycle, wanted, parsed, config, utmSource);
      writeKeepingFile(recordPath, JSON.stringify(record, null, 2) + "\n");
      return { status: "fresh", message: null };
    }
    const lines: string[] = [];
    // #16161: snapshot de tudo que a troca grava. Falha em qualquer ponto (exit
    // ≠ 0, escrita do draft que lança, prova pelo draft, render) devolve registro,
    // draft e HTML ao estado anterior: o envio segue com o HTML antigo e o
    // próximo envio vê o box como desatualizado e tenta a troca inteira de novo.
    const files = trackFiles([
      { path: recordPath, label: PRODUTO_BOX_RECORD, owner: "swap" },
      { path: join(dir, "draft.md"), label: "draft.md", owner: "swap" },
      { path: join(dir, "_internal", PREVIEW_HTML_FILE), label: PREVIEW_HTML_FILE, owner: "child" },
      { path: join(dir, "_internal", PREVIEW_PUBLIC_IMAGES_FILE), label: PREVIEW_PUBLIC_IMAGES_FILE, owner: "child" },
      renderedBoxFile(dir),
    ]);
    tracked = files;
    // #16174: o registro do render diz o que está no HTML no ar; sem ele, deduz (abaixo).
    // #16169: o box a descontar é o que está no HTML NO AR, não o do draft. Se o draft já
    // tem o corpo do box desejado (rollback anterior que preservou o draft do editor), o
    // HTML e o registro ainda são os do box antigo: vale o corpo do snippet do registro.
    // Uma fonte só, nunca as duas somadas (o mesmo box contado 2x esconderia a perda de
    // uma ocorrência editorial da mesma URL).
    const draftBefore = files[1].snapshot;
    const draftBox = draftBefore ? extractProdutoBoxText(draftBefore.toString("utf8").replace(/\r\n/g, "\n")) : null;
    const oldSnippetBody = bodyOf(recordSnippet)?.body ?? null;
    const draftHasWanted = !!draftBox && !!target && draftBox.includes(target.body);
    const previousBox = readRenderedBox(dir) ?? (draftHasWanted ? oldSnippetBody : (draftBox ?? oldSnippetBody));
    const boxNote = previousBox === null
      ? ` Aviso: o box antigo (${recordSnippet ?? "sem registro"}) nao foi encontrado no draft nem em data/snippets; o preview compara sem descontar o box que sai e pode reprovar por imagem ou link dele.`
      : "";
    const rollback = (): string => {
      const rep = restoreOwned(files, renderStartedMs);
      tracked = null;
      return rollbackNote(rep, cycle);
    };
    const code = runProdutoBox({
      cycle,
      monthlyDir: dir,
      config,
      snippetsRoot,
      dryRun: false,
      force: true,
      todayIso: onIsoDate,
      log: (m) => lines.push(m),
      onWrite: (path, bytes) => {
        const f = files.find((x) => x.owner === "swap" && x.path === path);
        if (f) f.owned = bytes; // #16169: o que a troca gravou, byte a byte
      },
    });
    if (code !== 0) {
      const back = rollback();
      return { status: "failed", message: `ATENCAO: troca automatica do box de produto ${cycle} FALHOU (${lines.slice(-2).join(" | ")}); o envio segue com ${recordSnippet ?? "o box antigo"}.${back} ${live}` };
    }
    // Prova pelo conteúdo do draft (exit 0 também sai com draft ausente ou sem slot).
    const draftNow = existsSync(join(dir, "draft.md")) ? readFileSync(join(dir, "draft.md"), "utf8").replace(/\r\n/g, "\n") : null;
    const oldBody = bodyOf(recordSnippet)?.body;
    const hasNew = !!draftNow && !!target && draftNow.includes(target.body);
    const hasOld = !!draftNow && !!oldBody && draftNow.includes(oldBody);
    if (!hasNew || hasOld) {
      const back = rollback();
      return { status: "failed", message: `ATENCAO: box de produto ${cycle} NAO foi trocado no draft (${draftNow === null ? "draft.md ausente" : !hasNew ? "box novo nao encontrado no draft" : "box antigo ainda no draft"}; ${lines.slice(-1).join("")}); o envio segue com ${recordSnippet ?? "o box antigo"}.${back} ${live}` };
    }
    renderStartedMs = Date.now();
    const render = (deps.renderPreview ?? realRenderPreview(deps.rootDir))(cycle, { previousBox });
    if (!render.ok) {
      const back = rollback();
      return { status: "failed", message: `ATENCAO: troca do box de produto ${cycle} (${recordSnippet} para ${wanted}) DESFEITA: o HTML NAO foi re-renderizado (${render.detail}); o envio sai com o HTML antigo e o box antigo.${back} Para trocar na mao: monthly-produto-box.ts --cycle ${cycle} --force e monthly-preview-cloudflare.ts --cycle ${cycle}.${boxNote}` };
    }
    tracked = null;
    const extra = render.warnings?.length ? ` Avisos do preview: ${render.warnings.join(" | ")}.` : "";
    const arms = syncBoxToAbArms({
      monthlyDir: dir,
      slot: "produto",
      mainHtmlPath: files[2].path,
      oldLink: previousBox === null ? null : firstBoxLink(previousBox),
      newLink: target ? firstBoxLink(target.body) : null,
    });
    if (arms) {
      return { status: "failed", message: `${arms} Box de produto ${cycle}: ${recordSnippet ?? "(sem registro)"} para ${wanted} só no HTML principal.${extra}${boxNote}` };
    }
    return { status: "refreshed", message: `box de produto ${cycle} trocado sozinho antes do envio: ${recordSnippet ?? "(sem registro)"} para ${wanted}; HTML re-renderizado (#16109).${extra}${boxNote}` };
  } catch (e) {
    // #16161: o que já foi gravado volta; nunca lança para o envio. #16169: só o que ainda é da troca.
    let back = "";
    try {
      if (tracked) back = rollbackNote(restoreOwned(tracked, renderStartedMs), cycle);
    } catch {
      back = " ATENCAO: o restauro falhou.";
    }
    return { status: "failed", message: `ATENCAO: troca automatica do box de produto ${cycle} FALHOU (${(e as Error).message}); o envio segue com o HTML antigo.${back} ${live}` };
  }
}

type SegundoBoxLoad = { box: SegundoBox } | { box: null; reason: string; expired: boolean };

/** #16290: lê o snippet do segundo box; sem box, diz por que o snippet não serve em `onIsoDate`. */
function loadSegundoBox(name: string, cfg: SegundoBoxConfig, snippetsRoot: string, onIsoDate: string): SegundoBoxLoad {
  const no = (reason: string, expired = false): SegundoBoxLoad => ({ box: null, reason, expired });
  try {
    const box = parseSegundoBox(readFileSync(join(snippetsRoot, name), "utf8"), name, cfg);
    if (!box) return no("sem link utilizável");
    return box.expires && box.expires < onIsoDate ? no(`venceu em ${box.expires}`, true) : { box };
  } catch (e) {
    return no((e as NodeJS.ErrnoException).code === "ENOENT" ? "arquivo ausente" : (e as Error).message);
  }
}

interface SegundoBoxRecord {
  snippet: string;
  expires: string | null;
  link: string;
}

const segundoBoxRecordText = (b: SegundoBox): string =>
  JSON.stringify({ snippet: b.name, expires: b.expires, link: b.link } satisfies SegundoBoxRecord, null, 2) + "\n";

/**
 * #16290: põe o segundo box (entre USE MELHOR e RADAR) a partir de
 * `monthly_segundo_box.snippet`. Sem a chave, o box segue escrito à mão e o
 * passo não toca em nada. Box já no slot nunca é trocado aqui. Fail-soft:
 * problema vira linha de log, o lint não exige este box.
 */
export function runSegundoBox(o: {
  cycle: string;
  monthlyDir: string;
  config: unknown;
  snippetsRoot: string;
  dryRun: boolean;
  todayIso?: string;
  log?: (m: string) => void;
}): void {
  const log = o.log ?? ((m: string) => console.log(m));
  const cfg = resolveSegundoBoxConfig(o.config);
  if (!cfg.snippet) return;
  const schedule = resolveMonthlySendSchedule(
    (o.config as { monthly_send_schedule?: Parameters<typeof resolveMonthlySendSchedule>[0] } | null)?.monthly_send_schedule,
  );
  const today = o.todayIso ?? todayIsoBrt();
  const sendDate = computeMonthlySendAt(o.cycle, schedule).iso.slice(0, 10);
  const on = sendDate > today ? sendDate : today;
  const main = loadSegundoBox(cfg.snippet, cfg, o.snippetsRoot, on);
  if (!main.box) log(`[segundo-box] aviso: ${cfg.snippet} não serve em ${on} (${main.reason})`);
  const box = main.box ?? (cfg.fallback ? loadSegundoBox(cfg.fallback, cfg, o.snippetsRoot, on).box : null);
  if (!box) {
    log(`[segundo-box] aviso: nem ${cfg.snippet} nem o fallback ${cfg.fallback ?? "(sem)"} servem em ${on}; nada inserido`);
    return;
  }
  const draftPath = join(o.monthlyDir, "draft.md");
  if (!existsSync(draftPath)) return;
  const draft = readFileSync(draftPath, "utf8");
  const current = extractSegundoBox(draft);
  if (current === undefined) {
    log("[segundo-box] draft sem USE MELHOR e RADAR em ordem; nada inserido");
    return;
  }
  if (current !== null && !boxHasLink(current, box.link)) {
    log("[segundo-box] box entre USE MELHOR e RADAR mantido (não é o do snippet)");
    return;
  }
  if (o.dryRun) return;
  mkdirSync(join(o.monthlyDir, "_internal"), { recursive: true });
  writeKeepingFile(join(o.monthlyDir, "_internal", SEGUNDO_BOX_RECORD), segundoBoxRecordText(box));
  if (current === null) {
    writeKeepingFile(draftPath, putSegundoBox(draft, box.body)!);
    log(`[segundo-box] draft.md: ${box.name} inserido entre USE MELHOR e RADAR`);
  }
}

const SEGUNDO_BOX_HINTS: Record<string, string> = {
  ...PRESERVED_HINT,
  "draft.md": "o draft.md mudou depois da troca (edicao sua?) e NAO foi restaurado: conferir o box entre USE MELHOR e RADAR antes do envio",
  [SEGUNDO_BOX_RECORD]: `_internal/${SEGUNDO_BOX_RECORD} mudou fora da troca e NAO foi restaurado`,
};

/**
 * #16290: antes de um envio, troca o segundo box vencido (ou que o config já
 * substituiu por um snippet vigente) e re-renderiza o preview, com o mesmo
 * rollback do box de produto (#16161, #16169). Só mexe no box que ainda aponta
 * o link registrado: box trocado à mão pelo editor fica como está. Nunca lança.
 */
export function refreshStaleSegundoBox(cycle: string, onIsoDate: string, deps: RefreshProdutoBoxDeps): RefreshProdutoBoxResult {
  let warning: string | null = null; // snippet configurado que não serve
  const swapped = swapStaleSegundoBox(cycle, onIsoDate, deps, (w) => (warning = w));
  const result = withPendingArms(swapped, cycle, "segundo", deps);
  return warning ? { ...result, message: [warning, result.message].filter(Boolean).join(" ") } : result;
}

function swapStaleSegundoBox(cycle: string, onIsoDate: string, deps: RefreshProdutoBoxDeps, warn: (w: string) => void): RefreshProdutoBoxResult {
  const fresh: RefreshProdutoBoxResult = { status: "fresh", message: null };
  const dir = deps.monthlyDir ?? join(deps.rootDir, "data", "monthly", cycle);
  const recordPath = join(dir, "_internal", SEGUNDO_BOX_RECORD);
  if (!existsSync(recordPath)) return fresh;
  let tracked: TrackedFile[] | null = null;
  let renderStartedMs: number | null = null;
  try {
    const rec = JSON.parse(readFileSync(recordPath, "utf8")) as SegundoBoxRecord;
    const config = deps.config ?? JSON.parse(readFileSync(join(deps.rootDir, "platform.config.json"), "utf8"));
    const cfg = resolveSegundoBoxConfig(config);
    const snippetsRoot = deps.snippetsRoot ?? join(deps.rootDir, "data", "snippets");
    const expired = !!rec.expires && rec.expires < onIsoDate;
    const load = cfg.snippet ? loadSegundoBox(cfg.snippet, cfg, snippetsRoot, onIsoDate) : null;
    // Vencido é o estado normal depois da troca pelo fallback: não repete aviso a cada envio.
    if (load && !load.box && !load.expired) {
      warn(`ATENCAO: ${SEGUNDO_BOX_CONFIG_KEY}.snippet ${cfg.snippet} da mensal ${cycle} não serve (${load.reason}).`);
    }
    const configured = load?.box ?? null;
    const replaced = !!configured && configured.name !== rec.snippet;
    if (!expired && !replaced) return fresh;
    const why = expired ? `venceu em ${rec.expires}` : `o config aponta ${configured!.name}`;
    const wanted = configured ?? (cfg.fallback ? loadSegundoBox(cfg.fallback, cfg, snippetsRoot, onIsoDate).box : null);
    const stale = `segundo box da mensal ${cycle} (${rec.snippet}): ${why}`;
    const draftPath = join(dir, "draft.md");
    const htmlPath = join(dir, "_internal", PREVIEW_HTML_FILE);
    const draft = readFileSync(draftPath, "utf8");
    const current = extractSegundoBox(draft) ?? "";
    const inDraft = boxHasLink(current, rec.link);
    // O render pode reescrever o link (`normalizeKnownUrl`); só conta o que está no box, não no resto do HTML.
    const slot = existsSync(htmlPath) ? htmlSegundoBoxSlot(readFileSync(htmlPath, "utf8")) : "";
    const inHtml = boxHasLink(slot, rec.link) || boxHasLink(slot, normalizeKnownUrl(rec.link).split(/[?#]/)[0]);
    if (!inDraft && !inHtml) return fresh; // já saiu (troca à mão)
    if (!wanted || wanted.name === rec.snippet) {
      return { status: "no-current", message: `ATENCAO: ${stale} e nao ha substituto vigente em ${SEGUNDO_BOX_CONFIG_KEY}; trocar a mao antes do proximo envio.` };
    }
    if (!inDraft && !boxHasLink(current, wanted.link)) {
      return { status: "no-current", message: `ATENCAO: ${stale}; o HTML ainda o leva, mas o box do draft e outro (edicao a mao): nada trocado. Re-renderizar com monthly-preview-cloudflare.ts --cycle ${cycle}.` };
    }
    const files = trackFiles([
      { path: recordPath, label: SEGUNDO_BOX_RECORD, owner: "swap" },
      { path: draftPath, label: "draft.md", owner: "swap" },
      { path: htmlPath, label: PREVIEW_HTML_FILE, owner: "child" },
      { path: join(dir, "_internal", PREVIEW_PUBLIC_IMAGES_FILE), label: PREVIEW_PUBLIC_IMAGES_FILE, owner: "child" },
      renderedBoxFile(dir),
    ]);
    tracked = files;
    const write = (i: 0 | 1, text: string): void => {
      writeKeepingFile(files[i].path, text);
      files[i].owned = Buffer.from(text, "utf8");
    };
    write(0, segundoBoxRecordText(wanted));
    // Draft que já não leva o box antigo (rollback que preservou a edição) só precisa do render.
    if (inDraft) write(1, putSegundoBox(draft, wanted.body)!);
    renderStartedMs = Date.now();
    // Só desconta o box antigo quando ele traz imagem do KV ou link de edição (#16169).
    const previousBox = inDraft && /\/img\/|diar\.ia\.br\/p\//.test(current) ? current : null;
    const render = (deps.renderPreview ?? realRenderPreview(deps.rootDir))(cycle, { previousBox });
    if (!render.ok) {
      const back = rollbackNote(restoreOwned(files, renderStartedMs), cycle, SEGUNDO_BOX_HINTS);
      return { status: "failed", message: `ATENCAO: ${stale}; a troca por ${wanted.name} foi DESFEITA porque o HTML NAO foi re-renderizado (${render.detail}); o envio sai com o box antigo.${back}` };
    }
    const extra = render.warnings?.length ? ` Avisos do preview: ${render.warnings.join(" | ")}.` : "";
    const arms = syncBoxToAbArms({
      monthlyDir: dir,
      slot: "segundo",
      mainHtmlPath: htmlPath,
      oldLink: rec.link,
      newLink: wanted.link,
    });
    if (arms) return { status: "failed", message: `${arms} ${stale}; ${wanted.name} só no HTML principal.${extra}` };
    return { status: "refreshed", message: `${stale}; trocado sozinho por ${wanted.name} e HTML re-renderizado (#16290).${extra}` };
  } catch (e) {
    let back = "";
    try {
      if (tracked) back = rollbackNote(restoreOwned(tracked, renderStartedMs), cycle, SEGUNDO_BOX_HINTS);
    } catch {
      back = " ATENCAO: o restauro falhou.";
    }
    return { status: "failed", message: `ATENCAO: troca do segundo box da mensal ${cycle} FALHOU (${(e as Error).message}); o envio segue com o HTML atual, conferir a validade do box.${back}` };
  }
}

function main(): void {
  if (refuseDryRunValue(process.argv.slice(2), "monthly-produto-box")) { process.exitCode = 2; return; } // #17711
  const argv = process.argv.slice(2);
  const cycle = getArg(argv, "cycle");
  if (!isValidMonthlyCycle(cycle)) {
    console.error(
      "uso: monthly-produto-box.ts --cycle YYMM-MM [--dry-run] [--force] [--monthly-dir DIR] [--config PATH] [--snippets-root DIR] [--today AAAA-MM-DD]",
    );
    process.exitCode = 2;
    return;
  }
  const today = getArg(argv, "today");
  if (today && !/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    console.error("--today precisa ser AAAA-MM-DD");
    process.exitCode = 2;
    return;
  }
  const configPath = resolve(getArg(argv, "config") || join(ROOT, "platform.config.json"));
  const config: unknown = JSON.parse(readFileSync(configPath, "utf8"));
  const common = {
    cycle,
    monthlyDir: resolve(getArg(argv, "monthly-dir") || monthlyDir(cycle)),
    config,
    snippetsRoot: resolve(getArg(argv, "snippets-root") || join(ROOT, "data", "snippets")),
    dryRun: hasFlag(argv, "dry-run"),
    ...(today ? { todayIso: today } : {}),
  };
  process.exitCode = runProdutoBox({ ...common, force: hasFlag(argv, "force") });
  runSegundoBox(common); // #16290: --force não vale para o segundo box
}

if (isMainModule(import.meta.url)) main();

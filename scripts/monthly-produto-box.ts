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
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { isValidMonthlyCycle, monthlyDir } from "./lib/mensal/monthly-paths.ts";
import { computeMonthlySendAt, resolveMonthlySendSchedule } from "./lib/mensal/monthly-send-schedule.ts";
import {
  applyProdutoBoxUtmSource,
  insertProdutoBox,
  parseProdutoBoxSnippet,
  PRODUTO_BOX_CONFIG_KEY,
  PRODUTO_BOX_RECORD,
  produtoBoxExpiryWarning,
  produtoBoxLinkProblems,
  produtoBoxLiveWarning,
  resolveProdutoBoxSnippetName,
  resolveProdutoBoxUtmSource,
  type ProdutoBoxInsertAction,
} from "./lib/mensal/monthly-produto-box.ts";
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

  const schedule = resolveMonthlySendSchedule(
    (o.config as { monthly_send_schedule?: Parameters<typeof resolveMonthlySendSchedule>[0] } | null)?.monthly_send_schedule,
  );
  const sendDate = computeMonthlySendAt(o.cycle, schedule).iso.slice(0, 10);
  const { expiry, warning } = produtoBoxExpiryWarning(parsed.expires, sendDate);
  const record: ProdutoBoxRecord = {
    snippet: name,
    cupom: parsed.cupom,
    preco: parsed.preco,
    expires: parsed.expires,
    send_date: sendDate,
    expiry,
    warning,
    utm_source: utmSource,
  };
  log(`[produto-box] ${o.cycle}: ${name}${parsed.cupom ? ` (cupom ${parsed.cupom})` : ""}, envio ${sendDate}`);
  if (warning) log(`[produto-box] aviso: ${warning}`);
  if (parsed.expires && parsed.expires < todayIso) {
    log(`[produto-box] aviso: ${name} venceu em ${parsed.expires} (hoje ${todayIso}); conferir a agenda de ${PRODUTO_BOX_CONFIG_KEY}`);
  }
  if (o.dryRun) return 0;

  const internal = join(o.monthlyDir, "_internal");
  mkdirSync(internal, { recursive: true });
  writeFileSync(join(internal, PRODUTO_BOX_RECORD), JSON.stringify(record, null, 2) + "\n", "utf8");

  const draftPath = join(o.monthlyDir, "draft.md");
  if (!existsSync(draftPath)) {
    log("[produto-box] draft.md ainda não existe — rodar de novo depois do writer-monthly");
    return 0;
  }
  const res = insertProdutoBox(readFileSync(draftPath, "utf8"), parsed.body, { force: o.force });
  if (res.changed) {
    writeFileSync(draftPath, res.draft, "utf8");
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
   * `warnings` (render ok) entram na mensagem do relatório. */
  renderPreview?: (cycle: string) => RenderPreviewResult;
}

export interface RenderPreviewResult {
  ok: boolean;
  detail: string;
  /** #16161: avisos do preview que não reprovam; aparecem no relatório. */
  warnings?: string[];
}

interface FileSnapshot {
  path: string;
  /** `null` = o arquivo não existia. */
  bytes: Buffer | null;
}

/** #16161: bytes dos arquivos que a troca pode tocar, para desfazer na falha. */
function snapshotFiles(paths: string[]): FileSnapshot[] {
  return paths.map((path) => ({ path, bytes: existsSync(path) ? readFileSync(path) : null }));
}

/** Devolve os arquivos ao estado do snapshot; devolve os erros (nunca lança). */
function restoreFiles(snaps: FileSnapshot[]): string[] {
  const errors: string[] = [];
  for (const { path, bytes } of snaps) {
    try {
      const now = existsSync(path) ? readFileSync(path) : null;
      if (now === null && bytes === null) continue;
      if (now !== null && bytes !== null && now.equals(bytes)) continue; // nada a desfazer
      if (bytes === null) rmSync(path, { force: true });
      else writeFileSync(path, bytes);
    } catch (e) {
      errors.push(`${path}: ${(e as Error).message}`);
    }
  }
  return errors;
}

export interface RefreshProdutoBoxResult {
  /** `fresh`: nada a trocar; `refreshed`: box trocado e HTML re-renderizado;
   * `failed`: precisava trocar e não deu (aviso com destaque);
   * `no-current`: vencido/trocado mas sem snippet vigente na agenda (aviso). */
  status: "fresh" | "refreshed" | "failed" | "no-current";
  /** Linha pronta para o relatório; `null` quando `fresh`. */
  message: string | null;
}

/**
 * Render real: `monthly-preview-cloudflare.ts --cycle --require-images` como
 * processo filho (#16161: modo estrito, a troca automática vai para a base sem
 * revisão humana). Imagem esperada que não subiu faz o filho sair 1 sem gravar.
 */
export function realRenderPreview(rootDir: string): (cycle: string) => RenderPreviewResult {
  return (cycle) => {
    const abs = join(rootDir, "scripts", "monthly-preview-cloudflare.ts");
    const r = spawnSync(process.execPath, ["--import", "tsx", abs, "--cycle", cycle, "--require-images"], { cwd: rootDir, encoding: "utf8" });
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
 */
export function refreshStaleProdutoBox(cycle: string, onIsoDate: string, deps: RefreshProdutoBoxDeps): RefreshProdutoBoxResult {
  const live = readProdutoBoxLiveWarning(cycle, onIsoDate, deps);
  if (live === null) return { status: "fresh", message: null };
  let snap: FileSnapshot[] | null = null; // #16161: preenchido antes de gravar qualquer coisa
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
    const lines: string[] = [];
    // #16161: snapshot de tudo que a troca grava. Falha em qualquer ponto (exit
    // ≠ 0, escrita do draft que lança, prova pelo draft, render) devolve registro,
    // draft e HTML ao estado anterior: o envio segue com o HTML antigo e o
    // próximo envio vê o box como desatualizado e tenta a troca inteira de novo.
    snap = snapshotFiles([
      recordPath,
      join(dir, "draft.md"),
      join(dir, "_internal", PREVIEW_HTML_FILE),
      join(dir, "_internal", PREVIEW_PUBLIC_IMAGES_FILE),
    ]);
    const rollback = (): string => {
      const errs = restoreFiles(snap ?? []);
      snap = null;
      return errs.length
        ? ` ATENCAO: o restauro de ${errs.length} arquivo(s) FALHOU (${errs.join("; ")}); conferir draft.md, _internal/${PRODUTO_BOX_RECORD} e _internal/${PREVIEW_HTML_FILE} de ${cycle} antes do envio.`
        : " Draft, registro e HTML voltaram ao estado anterior; o proximo envio tenta de novo.";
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
    const render = (deps.renderPreview ?? realRenderPreview(deps.rootDir))(cycle);
    if (!render.ok) {
      const back = rollback();
      return { status: "failed", message: `ATENCAO: troca do box de produto ${cycle} (${recordSnippet} para ${wanted}) DESFEITA: o HTML NAO foi re-renderizado (${render.detail}); o envio sai com o HTML antigo e o box antigo.${back} Para trocar na mao: monthly-produto-box.ts --cycle ${cycle} --force e monthly-preview-cloudflare.ts --cycle ${cycle}.` };
    }
    snap = null;
    const extra = render.warnings?.length ? ` Avisos do preview: ${render.warnings.join(" | ")}.` : "";
    return { status: "refreshed", message: `box de produto ${cycle} trocado sozinho antes do envio: ${recordSnippet ?? "(sem registro)"} para ${wanted}; HTML re-renderizado (#16109).${extra}` };
  } catch (e) {
    // #16161: o que já foi gravado volta; nunca lança para o envio.
    let back = "";
    try {
      const errs = restoreFiles(snap ?? []);
      back = errs.length
        ? ` ATENCAO: o restauro de ${errs.length} arquivo(s) FALHOU (${errs.join("; ")}); conferir draft.md, _internal/${PRODUTO_BOX_RECORD} e _internal/${PREVIEW_HTML_FILE} de ${cycle} antes do envio.`
        : snap ? " Draft, registro e HTML voltaram ao estado anterior; o proximo envio tenta de novo." : "";
    } catch {
      back = " ATENCAO: o restauro falhou.";
    }
    return { status: "failed", message: `ATENCAO: troca automatica do box de produto ${cycle} FALHOU (${(e as Error).message}); o envio segue com o HTML antigo.${back} ${live}` };
  }
}

function main(): void {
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
  process.exitCode = runProdutoBox({
    cycle,
    monthlyDir: resolve(getArg(argv, "monthly-dir") || monthlyDir(cycle)),
    config,
    snippetsRoot: resolve(getArg(argv, "snippets-root") || join(ROOT, "data", "snippets")),
    dryRun: hasFlag(argv, "dry-run"),
    force: hasFlag(argv, "force"),
    ...(today ? { todayIso: today } : {}),
  });
}

if (isMainModule(import.meta.url)) main();

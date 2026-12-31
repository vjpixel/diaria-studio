/**
 * stage4-newsletter-blocks.ts (#14917)
 *
 * Os dois blocos de newsletters do gate da Etapa 4, sempre como CÓPIA LITERAL
 * dos arquivos que `scripts/audit-newsletter-intake.ts` grava, e a checagem
 * mecânica de que a apresentação do gate os trouxe.
 *
 * **O que aconteceu na 261207.** O dado existia (`_internal/04-pregate-summary.md`
 * tinha a seção `## newsletter_consensus_block`), mas a sessão apresentou um
 * resumo em prosa e pulou a tabela; o intake completo nem tinha placeholder; e
 * o bloco que o pré-gate headless copiou trocou a coluna `Newsletters` por
 * contagens e reescreveu títulos. Nada conferia nenhuma das três coisas.
 *
 * **Os dois blocos:**
 *   - `{newsletter_consensus_block}` = `_internal/newsletter-consensus-gate.md`
 *     (top 10 assuntos de 2+ newsletters, #14498/#14615), byte a byte;
 *   - `{newsletter_intake_block}` = `_internal/newsletter-intake-gate-block.md`
 *     (contagens, `## Citados em 2+ newsletters`, remetentes pendentes e o
 *     caminho da tabela COMPLETA em `newsletter-intake-gate.md`), byte a byte.
 *     Edição auditada antes do #14917 só tem a tabela completa: o bloco vira o
 *     ponteiro para ela.
 *
 * **Onde entra.** `stage4-pregate.ts write` chama `injectNewsletterBlocks` antes
 * de gravar o marcador: as duas seções do resumo do pré-gate passam a ser a
 * cópia do arquivo do script, seja lá o que o agente headless tenha escrito
 * nelas. No gate, a sessão grava o texto que vai apresentar em
 * `_internal/04-gate-presentation.md` e roda `check`: cada linha não vazia de
 * cada bloco precisa aparecer no texto (espaços colapsados). O resultado vai
 * para o run-log (`info` com os dois presentes, `warn`
 * `gate_newsletter_blocks_missing` com o que faltou) e o exit diz à sessão se
 * precisa completar antes de apresentar.
 *
 * CLI:
 *   npx tsx scripts/lib/stage4-newsletter-blocks.ts render --edition-dir DIR
 *   npx tsx scripts/lib/stage4-newsletter-blocks.ts inject --edition-dir DIR
 *   npx tsx scripts/lib/stage4-newsletter-blocks.ts check --edition-dir DIR [--presented FILE] [--edition AAMMDD]
 *
 * `render` imprime os dois blocos prontos (cada um sob `## {placeholder}`).
 * `inject` reescreve as duas seções de `_internal/04-pregate-summary.md`.
 * `check` sai 0 com os dois blocos presentes, 1 com algum faltando (warn no
 * run-log; o stdout traz o JSON com as linhas que faltaram) e 2 em uso
 * inválido ou arquivo de apresentação ausente (default de `--presented`:
 * `_internal/04-gate-presentation.md`). Logging nunca derruba o check.
 *
 * **#15133 — banner da Clarice.** Com a Clarice pendente (newsletter ou
 * social), entra um terceiro bloco, `{clarice_unavailable_block}`
 * (`stage4-clarice-gate-banner.ts`): o `inject` o grava no resumo, o `render`
 * o imprime e o `check` exige cada linha dele na apresentação (exit 1 sem o
 * banner) e registra o `warn` `gate_clarice_unavailable` a cada apresentação.
 * Clarice em dia = bloco vazio: nada exigido, nada logado. Não bloqueia a
 * aprovação (decisão do editor): só garante que o aviso chegou.
 *
 * **#17649 — API paga de imagem.** `{paid_image_block}` segue a mesma regra:
 * cópia literal, vazio sem uso, exigido pelo `check` quando houve gasto.
 *
 * **#15166.** O banner é conferido sem o `--edition-dir` e sem a frase da
 * última tentativa de retomar (`normalizeClariceBannerLine`): caminho em outra
 * forma ou `resume` que falhou de novo entre o pré-gate e o gate não fazem o
 * `check` exigir um segundo banner.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { isMainModule, refuseDryRunEntrypoint } from "./cli-args.ts";
import { logEvent, type RunLogEvent } from "./run-log.ts";
import { DEDUP_BLOCK_PLACEHOLDER, readDedupBlock } from "./stage4-dedup.ts"; // #17325
import { formatPaidImageNotice } from "./paid-image-usage.ts"; // #17649
import { CLARICE_GATE_PLACEHOLDER, markClariceGateWarned, normalizeClariceBannerLine, readClariceGateBlock } from "./stage4-clarice-gate-banner.ts"; // #15133, #15166, #15170
import { loadProjectEnvForCli } from "./env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "lib/stage4-newsletter-blocks.ts"); // #17821

/** Resumo do pré-gate (mesmo valor de `PREGATE_SUMMARY_REL` em `stage4-pregate.ts`; aqui sem import para não criar ciclo). */
const SUMMARY_REL = "_internal/04-pregate-summary.md";

/** Texto que a sessão do gate apresentou (ou vai apresentar), para o `check`. */
export const GATE_PRESENTATION_REL = "_internal/04-gate-presentation.md";

/** Tabela completa do intake, gravada pelo `audit-newsletter-intake.ts` (#12188). */
export const INTAKE_FULL_TABLE_REL = "_internal/newsletter-intake-gate.md";

export interface NewsletterGateBlock {
  /** Nome do placeholder do template do gate (sem chaves) e da seção do resumo. */
  placeholder: "newsletter_consensus_block" | "newsletter_intake_block";
  /** Arquivo gravado pelo `audit-newsletter-intake.ts`, relativo à edição. */
  source: string;
}

export const NEWSLETTER_GATE_BLOCKS: readonly NewsletterGateBlock[] = [
  { placeholder: "newsletter_consensus_block", source: "_internal/newsletter-consensus-gate.md" },
  { placeholder: "newsletter_intake_block", source: "_internal/newsletter-intake-gate-block.md" },
] as const;

/**
 * Bloco do intake para o gate (#14917): o que cabe no resumo sem virar a
 * tabela inteira, mais o caminho da tabela completa (o editor pediu a tabela
 * completa OU o link para ela, nunca só top-N, `context/newsletter-intake-gate.md`).
 */
export function renderNewsletterIntakeGateBlock(input: {
  threads: number;
  links: number;
  multiCitedLines: string[];
  pendingSenders: string[];
  /** #16649: remetentes capturados sem decisão e sem sinal de envio em massa. */
  capturedWithoutBulk?: number;
  fullTablePath: string;
}): string[] {
  return [
    `## Intake de newsletters (${input.threads} newsletter(s), ${input.links} link(s))`,
    ...input.multiCitedLines,
    `Remetentes novos pendentes (decidir em um lote): ${input.pendingSenders.join(", ") || "nenhum"}`,
    ...((input.capturedWithoutBulk ?? 0) > 0 ? [`Capturados sem sinal de envio em massa (não perguntados): ${input.capturedWithoutBulk} remetente(s); newsletter legítima: aprovar pela rota de context/newsletter-intake-gate.md`] : []),
    `Tabela completa (score, título, newsletter, destino e URL dos ${input.links} links): ${input.fullTablePath}`,
    "",
  ];
}

/**
 * Texto literal de um bloco, lido do arquivo do script. Arquivo ausente nunca
 * lança: vira uma linha de aviso (o gate mostra a falta em vez de omitir o
 * bloco em silêncio). O intake sem o arquivo do bloco (edição auditada antes
 * do #14917) cai no ponteiro para a tabela completa, se ela existir.
 */
export function readNewsletterGateBlock(editionDir: string, block: NewsletterGateBlock): string {
  const p = resolve(editionDir, block.source);
  if (existsSync(p)) return readFileSync(p, "utf8").replace(/\s+$/, "");
  if (block.placeholder === "newsletter_intake_block") {
    const full = resolve(editionDir, INTAKE_FULL_TABLE_REL);
    if (existsSync(full)) return `Intake de newsletters, tabela completa: ${full}`;
  }
  return `⚠️ ${block.source} ausente: rodar \`npx tsx scripts/audit-newsletter-intake.ts\` (context/newsletter-intake-gate.md)`;
}

/** Os dois blocos, na ordem do template. */
export function readNewsletterGateBlocks(editionDir: string): Array<NewsletterGateBlock & { text: string }> {
  return NEWSLETTER_GATE_BLOCKS.map((b) => ({ ...b, text: readNewsletterGateBlock(editionDir, b) }));
}

const PAID_IMAGE_PLACEHOLDER = "paid_image_block";

/** Bloco de cópia literal do gate: placeholder + texto (vazio = não se aplica nesta edição). */
export interface GateBlockText {
  placeholder: string;
  text: string;
}

/**
 * Todos os blocos de cópia literal do gate: o banner da Clarice (#15133),
 * vazio com a Clarice em dia, o de dedup (#17325) e os dois de newsletters.
 */
export function readGateBlocks(editionDir: string): GateBlockText[] {
  return [
    { placeholder: CLARICE_GATE_PLACEHOLDER, text: readClariceGateBlock(editionDir) },
    { placeholder: PAID_IMAGE_PLACEHOLDER, text: formatPaidImageNotice(editionDir) },
    { placeholder: DEDUP_BLOCK_PLACEHOLDER, text: readDedupBlock(editionDir) },
    ...readNewsletterGateBlocks(editionDir),
  ];
}

/**
 * Cabeçalho de seção do resumo do pré-gate: `## nome_em_snake_case` sozinho
 * na linha. Os títulos de DENTRO dos blocos ("## Assuntos citados em 2+
 * newsletters (top 10 por score)") têm espaço/maiúscula e não casam, então o
 * conteúdo copiado nunca é lido como seção nova.
 */
const SECTION_HEADER_RE = /^## ([a-z0-9_]+)\s*$/;

/**
 * Reescreve as seções dos blocos no texto do resumo: tira as que existem
 * (com o conteúdo até a próxima seção) e acrescenta as cópias literais no fim.
 * Bloco de texto vazio (banner da Clarice com ela em dia, #15133) só tira a
 * seção velha, sem acrescentar nada. As demais seções ficam intactas.
 */
export function injectNewsletterBlocksIntoSummary(
  summary: string,
  blocks: Array<{ placeholder: string; text: string }>,
): string {
  const names = new Set(blocks.map((b) => b.placeholder));
  const kept: string[] = [];
  let skipping = false;
  for (const line of summary.split(/\r?\n/)) {
    const m = SECTION_HEADER_RE.exec(line);
    if (m) skipping = names.has(m[1]);
    if (!skipping) kept.push(line);
  }
  const head = kept.join("\n").replace(/\s+$/, "");
  const tail = blocks
    .filter((b) => b.text !== "")
    .map((b) => `## ${b.placeholder}\n${b.text}`)
    .join("\n\n");
  if (tail === "") return head === "" ? "" : `${head}\n`;
  return `${head === "" ? "" : `${head}\n\n`}${tail}\n`;
}

/** Grava as cópias literais no resumo do pré-gate. Resumo ausente = nada a fazer (`false`). */
export function injectNewsletterBlocks(editionDir: string): boolean {
  const p = resolve(editionDir, SUMMARY_REL);
  if (!existsSync(p)) return false;
  const before = readFileSync(p, "utf8");
  const after = injectNewsletterBlocksIntoSummary(before, readGateBlocks(editionDir));
  if (after !== before) writeFileSync(p, after, "utf8");
  return true;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export interface BlockPresence {
  placeholder: string;
  present: boolean;
  /** Linhas do bloco que não aparecem no texto apresentado. */
  missing_lines: string[];
}

/**
 * Cada linha não vazia do bloco precisa aparecer no texto apresentado (com
 * espaços colapsados nos dois lados). É a definição de "copiou sem reescrever":
 * trocar a coluna Newsletters por contagens, ou reescrever um título, deixa a
 * linha da tabela de fora e o bloco conta como ausente.
 */
export function checkBlocksPresented(
  presented: string,
  blocks: Array<{ placeholder: string; text: string }>,
  /** #15166: forma de comparação aplicada às linhas dos dois lados (default: identidade). */
  canon: (line: string) => string = (l) => l,
): BlockPresence[] {
  const hay = presented.split(/\r?\n/).map((l) => canon(norm(l))).join("\n");
  return blocks.map((b) => {
    const missing = b.text
      .split(/\r?\n/)
      .map(norm)
      .filter((l) => l !== "" && !hay.includes(canon(l)));
    return { placeholder: b.placeholder, present: missing.length === 0, missing_lines: missing };
  });
}

/** Edição a partir do diretório (`.../261207`), quando o nome é AAMMDD. */
function editionFromDir(editionDir: string): string | null {
  const b = basename(resolve(editionDir));
  return /^\d{6}$/.test(b) ? b : null;
}

/**
 * Confere a apresentação e registra no run-log. Nunca lança por falha de log.
 * `log` é injetável para teste.
 */
export function checkGatePresentation(
  editionDir: string,
  presented: string,
  opts: { edition?: string | null; log?: (e: RunLogEvent) => unknown } = {},
): { ok: boolean; blocks: BlockPresence[]; clarice_unavailable: boolean } {
  const blocks = checkBlocksPresented(presented, readNewsletterGateBlocks(editionDir));
  const clariceText = readClariceGateBlock(editionDir);
  const clariceUnavailable = clariceText !== "";
  const clarice = clariceUnavailable
    ? checkBlocksPresented(presented, [{ placeholder: CLARICE_GATE_PLACEHOLDER, text: clariceText }], normalizeClariceBannerLine)[0]
    : null;
  const newsletterOk = blocks.every((b) => b.present);
  // #17325: vazio só sem 02-reviewed.md; lido do disco agora, então resultado vencido exige o texto novo.
  const dedupText = readDedupBlock(editionDir);
  const dedup = dedupText === "" ? null : checkBlocksPresented(presented, [{ placeholder: DEDUP_BLOCK_PLACEHOLDER, text: dedupText }])[0];
  const paidText = formatPaidImageNotice(editionDir);
  const paid = paidText === "" ? null : checkBlocksPresented(presented, [{ placeholder: PAID_IMAGE_PLACEHOLDER, text: paidText }])[0];
  const ok = newsletterOk && (clarice === null || clarice.present) && (dedup === null || dedup.present) && (paid === null || paid.present);
  const missing = blocks.filter((b) => !b.present).map((b) => b.placeholder);
  const log = opts.log ?? ((e: RunLogEvent) => logEvent(e));
  const edition = opts.edition ?? editionFromDir(editionDir);
  if (clarice !== null) {
    // #15133: registro warn a cada apresentação com a Clarice pendente, com ou
    // sem o banner no texto (o `presented` diz se o editor de fato o viu).
    try {
      log({
        edition,
        stage: 4,
        agent: "orchestrator",
        level: "warn",
        message: clarice.present
          ? "gate_clarice_unavailable: gate apresentado com a Clarice sem revisar a edição (banner no resumo)"
          : "gate_clarice_unavailable: Clarice sem revisar a edição e o banner NÃO está no resumo apresentado",
        details: { presented: clarice.present, missing_lines: clarice.missing_lines.length, banner: clariceText },
      });
      markClariceGateWarned(editionDir, "check"); // #15170: o sentinel não grava de novo
    } catch {
      // logging nunca derruba o check
    }
  }
  try {
    log({
      edition,
      stage: 4,
      agent: "orchestrator",
      level: newsletterOk ? "info" : "warn",
      message: newsletterOk
        ? "gate revisao: blocos de newsletter apresentados (newsletter_consensus_block, newsletter_intake_block)"
        : `gate_newsletter_blocks_missing: ${missing.join(", ")}`,
      details: { blocks: blocks.map((b) => ({ placeholder: b.placeholder, present: b.present, missing_lines: b.missing_lines.length })) },
    });
  } catch {
    // logging nunca derruba o check
  }
  if (dedup !== null && !dedup.present) {
    try {
      log({
        edition,
        stage: 4,
        agent: "orchestrator",
        level: "warn",
        message: "gate_dedup_block_missing: bloco Dedup ausente ou desatualizado no resumo apresentado",
        details: { missing_lines: dedup.missing_lines.length },
      });
    } catch {
      // logging nunca derruba o check
    }
  }
  if (paid !== null && !paid.present) {
    try {
      log({
        edition,
        stage: 4,
        agent: "orchestrator",
        level: "warn",
        message: "gate_paid_image_block_missing: aviso da API paga ausente ou desatualizado no resumo apresentado",
        details: { missing_lines: paid.missing_lines.length },
      });
    } catch {
      // logging nunca derruba o check
    }
  }
  return { ok, blocks: [...(clarice ? [clarice] : []), ...(paid ? [paid] : []), ...(dedup ? [dedup] : []), ...blocks], clarice_unavailable: clariceUnavailable };
}

const USAGE =
  "Uso: stage4-newsletter-blocks.ts render --edition-dir DIR\n" +
  "     stage4-newsletter-blocks.ts inject --edition-dir DIR\n" +
  "     stage4-newsletter-blocks.ts check --edition-dir DIR [--presented FILE] [--edition AAMMDD]";

export function main(
  argv: string[],
  out: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
  log?: (e: RunLogEvent) => unknown,
): number {
  const [sub, ...rest] = argv;
  const vals: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const v = rest[i + 1];
    if (!["--edition-dir", "--presented", "--edition"].includes(a)) {
      err(`argumento desconhecido: ${a}\n${USAGE}`);
      return 2;
    }
    if (v === undefined || v.startsWith("--")) {
      err(`${a} exige valor.\n${USAGE}`);
      return 2;
    }
    vals[a.slice(2)] = v;
    i++;
  }
  const editionDir = vals["edition-dir"];
  if (!editionDir || !["render", "inject", "check"].includes(sub)) {
    err(USAGE);
    return 2;
  }
  if (sub === "render") {
    out(
      readGateBlocks(editionDir)
        .filter((b) => b.text !== "")
        .map((b) => `## ${b.placeholder}\n${b.text}`)
        .join("\n\n"),
    );
    return 0;
  }
  if (sub === "inject") {
    const done = injectNewsletterBlocks(editionDir);
    out(JSON.stringify({ injected: done, summary: SUMMARY_REL }));
    return done ? 0 : 2;
  }
  const presentedPath = vals["presented"] ?? resolve(editionDir, GATE_PRESENTATION_REL);
  if (!existsSync(presentedPath)) {
    err(`texto da apresentação ausente: ${presentedPath}`);
    return 2;
  }
  const r = checkGatePresentation(editionDir, readFileSync(presentedPath, "utf8"), { edition: vals["edition"] ?? null, log });
  out(JSON.stringify(r));
  return r.ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}

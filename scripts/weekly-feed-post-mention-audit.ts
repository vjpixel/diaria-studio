#!/usr/bin/env node
/**
 * scripts/weekly-feed-post-mention-audit.ts (#13261)
 *
 * Confere a menção "@diar.ia.br" do post de feed do artigo semanal do
 * LinkedIn (`/diaria-linkedin-semanal`, Passo 9). Lógica e motivo em
 * `scripts/lib/linkedin-feed-mention-audit.ts`.
 *
 * Fluxo: a sessão roda `--snippet`, executa o JavaScript impresso pelo
 * `javascript_tool` do Claude in Chrome com o diálogo de publicação aberto
 * (texto do post colado e menção escolhida pelo editor, antes de agendar),
 * grava o JSON devolvido num arquivo e roda `--dom-json` sobre ele. O texto
 * revisado vem de `data/weekly/{cycle}/_internal/ln-feed-post.txt` (o mesmo
 * do `weekly-feed-post-review.ts --check`); o nome e o URN da página, de
 * `publishing.shorts.diaria_profiles.linkedin` no `platform.config.json`.
 * O resultado fica em `_internal/ln-feed-post-mention.json`.
 *
 * `--post-snippet --cycle X` (#14621): no post JÁ publicado, a task desktop
 * de conferência roda este snippet na página do próprio post (permalink), em
 * modo leitura, sem abrir o diálogo "Editar post" (que exige a ferramenta
 * `computer` e trava a task no prompt de permissão). O snippet leva o trecho
 * do texto revisado do ciclo e devolve o contêiner do texto DESTE post; o
 * JSON vai para o mesmo `--dom-json`, com a proteção `wrong-field`.
 *
 * Uso:
 *   npx tsx scripts/weekly-feed-post-mention-audit.ts --snippet
 *   npx tsx scripts/weekly-feed-post-mention-audit.ts --post-snippet --cycle 26w47
 *   npx tsx scripts/weekly-feed-post-mention-audit.ts --cycle 26w47 --dom-json /tmp/x/dom-13261.json
 *
 * Exit: 0 menção confirmada (ou o texto não pede menção) · 1 argumento ou
 * arquivo inválido · 2 menção não confirmada (mensagem no stderr diz o que o
 * editor tem de fazer). #16099: o JSON gravado leva `origin` (`dialog` do
 * `--snippet`, `published` do `--post-snippet`), que a trava do `--record` lê;
 * `incomplete` (diálogo, texto ainda incompleto) é exit 2 de "siga lendo".
 * #17223: `empty-field` (diálogo, editor do post sem texto) é exit 2; a partir
 * da 3ª leitura seguida a mensagem vira `AVISO:`.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { isValidWeeklyCycle, weeklyLinkedinRelDir } from "./lib/weekly-linkedin-cycle.ts";
import { feedPostPath } from "./lib/weekly-feed-post-review.ts";
import { loadDiariaProfiles } from "./lib/diaria/short-video.ts";
import { FEED_POST_MENTION_REL } from "./lib/linkedin-article-mention-gate.ts";
import {
  auditFeedPostMention,
  buildPublishedPostSnippet,
  emptyFieldMessage,
  FEED_EMPTY_READS_WINDOW_MS,
  FEED_MENTION_DOM_SNIPPET,
  type FeedMentionAudit,
  type FeedMentionDom,
  type FeedMentionTarget,
} from "./lib/linkedin-feed-mention-audit.ts";
refuseDryRunEntrypoint(import.meta.url, "weekly-feed-post-mention-audit.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[weekly-feed-post-mention-audit]";

/** Resultado gravado ao lado do texto do post. Lido pelo `--record` do artigo semanal (#13286). */
export { FEED_POST_MENTION_REL };

export class MentionAuditInputError extends Error {}

/** Lê o JSON do snippet. Aceita a string JSON que o `javascript_tool` devolve (JSON dentro de JSON). */
export function parseDomJson(raw: string): FeedMentionDom {
  let v: unknown;
  try {
    v = JSON.parse(raw);
    if (typeof v === "string") v = JSON.parse(v);
  } catch (e) {
    throw new MentionAuditInputError(`--dom-json não é JSON válido: ${(e as Error).message.split("\n")[0]}`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new MentionAuditInputError("--dom-json precisa ser um objeto.");
  const o = v as Record<string, unknown>;
  if (typeof o.error === "string") throw new MentionAuditInputError(`o snippet não achou o campo: ${o.error}`);
  if (typeof o.text !== "string") throw new MentionAuditInputError("--dom-json sem o campo `text` (string).");
  return {
    text: o.text,
    // #16099: origem gravada pelo snippet; sem ela (JSON antigo ou à mão) vale `dialog`, o lado conservador.
    origin: o.origin === "published" ? "published" : "dialog",
    anchors: Array.isArray(o.anchors) ? (o.anchors as FeedMentionDom["anchors"]) : [],
    mentions: Array.isArray(o.mentions) ? (o.mentions as FeedMentionDom["mentions"]) : [],
  };
}

export function loadMentionTarget(configPath: string): FeedMentionTarget {
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { publishing?: { shorts?: { diaria_profiles?: unknown } } };
  const li = loadDiariaProfiles(config.publishing?.shorts?.diaria_profiles).linkedin;
  return { name: li.name, urn: li.urn };
}

/** #14621: snippet do post publicado para o ciclo (lê o texto revisado do ciclo). */
export function publishedPostSnippetFor(cycleDir: string, target: FeedMentionTarget): string {
  const textPath = feedPostPath(cycleDir);
  if (!existsSync(textPath)) throw new MentionAuditInputError(`${textPath} ausente: rode o Passo 8d antes.`);
  return buildPublishedPostSnippet(readFileSync(textPath, "utf8"), target);
}

/** #17223: leituras vazias já gravadas e ainda recentes (0 se a última não foi vazia ou não dá para ler). */
function previousEmptyReads(path: string, now: Date): number {
  if (!existsSync(path)) return 0;
  try {
    const prev = JSON.parse(readFileSync(path, "utf8")) as { status?: unknown; em?: unknown; emptyReads?: unknown };
    const age = now.getTime() - Date.parse(String(prev.em));
    if (prev.status !== "empty-field" || !(age >= 0 && age <= FEED_EMPTY_READS_WINDOW_MS)) return 0;
    return typeof prev.emptyReads === "number" ? prev.emptyReads : 0;
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${path} ilegível, contagem de campo vazio reiniciada: ${(e as Error).message.split("\n")[0]}\n`);
    return 0;
  }
}

export function runMentionAudit(opts: {
  cycleDir: string;
  domJsonPath: string;
  target: FeedMentionTarget;
  now: Date;
}): FeedMentionAudit {
  const textPath = feedPostPath(opts.cycleDir);
  if (!existsSync(textPath)) throw new MentionAuditInputError(`${textPath} ausente: rode o Passo 8d antes.`);
  if (!existsSync(opts.domJsonPath)) throw new MentionAuditInputError(`--dom-json ${opts.domJsonPath} não existe.`);
  const dom = parseDomJson(readFileSync(opts.domJsonPath, "utf8"));
  const audit = auditFeedPostMention({ sourceText: readFileSync(textPath, "utf8"), dom, target: opts.target });
  const resultPath = resolve(opts.cycleDir, FEED_POST_MENTION_REL);
  if (audit.status === "empty-field") {
    audit.emptyReads = previousEmptyReads(resultPath, opts.now) + 1;
    audit.message = emptyFieldMessage(audit.emptyReads);
  }
  writeFileAtomic(
    resultPath,
    JSON.stringify({ em: opts.now.toISOString(), ...audit }, null, 2) + "\n",
  );
  return audit;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (hasFlag(argv, "snippet")) {
    process.stdout.write(`${FEED_MENTION_DOM_SNIPPET}\n`);
    return;
  }
  let cycle: string | undefined;
  let domJson: string | undefined;
  try {
    cycle = getStringArg(argv, "cycle", { example: "26w47" });
    domJson = getStringArg(argv, "dom-json");
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    process.exit(1);
  }
  const postSnippet = hasFlag(argv, "post-snippet");
  if (!cycle || !isValidWeeklyCycle(cycle) || (postSnippet ? !!domJson : !domJson)) {
    process.stderr.write(
      "Uso: npx tsx scripts/weekly-feed-post-mention-audit.ts (--snippet | --post-snippet --cycle {YY}w{WW} | --cycle {YY}w{WW} --dom-json ARQUIVO)\n",
    );
    process.exit(1);
  }
  try {
    const cycleDir = resolve(ROOT, weeklyLinkedinRelDir(cycle));
    const target = loadMentionTarget(resolve(ROOT, "platform.config.json"));
    if (postSnippet) {
      process.stdout.write(`${publishedPostSnippetFor(cycleDir, target)}\n`);
      return;
    }
    const audit = runMentionAudit({ cycleDir, domJsonPath: resolve(domJson!), target, now: new Date() });
    const complete = audit.textComplete === undefined ? "" : ` (texto completo: ${audit.textComplete ? "sim" : "não"})`;
    const origem = audit.origin === "published" ? " (origem: post publicado)" : " (origem: diálogo)";
    process.stderr.write(`${LOG_PREFIX} ${audit.status}: ${audit.message}${complete}${origem}\n`);
    process.exit(audit.ok ? 0 : 2);
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}

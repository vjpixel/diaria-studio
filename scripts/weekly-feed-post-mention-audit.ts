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
 * `--post-href` (#14621): no post JÁ publicado, a task desktop de conferência
 * lê o href do link "diar.ia.br" em modo leitura (`find`/`read_page`) e passa
 * aqui, sem abrir o diálogo "Editar post" (que exige a ferramenta `computer`
 * e trava a task no prompt de permissão). `none` = o nome não é link.
 *
 * Uso:
 *   npx tsx scripts/weekly-feed-post-mention-audit.ts --snippet
 *   npx tsx scripts/weekly-feed-post-mention-audit.ts --cycle 26w47 --dom-json /tmp/x/dom-13261.json
 *   npx tsx scripts/weekly-feed-post-mention-audit.ts --cycle 26w47 --post-href https://www.linkedin.com/company/diar.ia.br/
 *
 * Exit: 0 menção confirmada (ou o texto não pede menção) · 1 argumento ou
 * arquivo inválido · 2 menção não confirmada (mensagem no stderr diz o que o
 * editor tem de fazer).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { isValidWeeklyCycle, weeklyLinkedinRelDir } from "./lib/weekly-linkedin-cycle.ts";
import { feedPostPath } from "./lib/weekly-feed-post-review.ts";
import { loadDiariaProfiles } from "./lib/diaria/short-video.ts";
import { FEED_POST_MENTION_REL } from "./lib/linkedin-article-mention-gate.ts";
import {
  auditFeedPostMention,
  auditFeedPostMentionFromHref,
  FEED_MENTION_DOM_SNIPPET,
  type FeedMentionAudit,
  type FeedMentionDom,
  type FeedMentionTarget,
} from "./lib/linkedin-feed-mention-audit.ts";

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
    anchors: Array.isArray(o.anchors) ? (o.anchors as FeedMentionDom["anchors"]) : [],
    mentions: Array.isArray(o.mentions) ? (o.mentions as FeedMentionDom["mentions"]) : [],
  };
}

export function loadMentionTarget(configPath: string): FeedMentionTarget {
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { publishing?: { shorts?: { diaria_profiles?: unknown } } };
  const li = loadDiariaProfiles(config.publishing?.shorts?.diaria_profiles).linkedin;
  return { name: li.name, urn: li.urn };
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
  writeFileAtomic(
    resolve(opts.cycleDir, FEED_POST_MENTION_REL),
    JSON.stringify({ em: opts.now.toISOString(), ...audit }, null, 2) + "\n",
  );
  return audit;
}

/** Valor de `--post-href` que diz "o texto do nome não é link no post" (#14621). */
export const POST_HREF_NONE = "none";

/**
 * #14621: julga a menção pelo href lido no post publicado (modo leitura, sem
 * o diálogo "Editar post") e grava o resultado no mesmo arquivo do
 * `--dom-json`, com `fonte: "post-href"`. Sem o texto revisado do ciclo não
 * julga (mesma pré-condição do `--dom-json`).
 */
export function runMentionAuditFromHref(opts: {
  cycleDir: string;
  postHref: string;
  target: FeedMentionTarget;
  now: Date;
}): FeedMentionAudit {
  const textPath = feedPostPath(opts.cycleDir);
  if (!existsSync(textPath)) throw new MentionAuditInputError(`${textPath} ausente: rode o Passo 8d antes.`);
  const href = opts.postHref.trim().toLowerCase() === POST_HREF_NONE ? null : opts.postHref;
  const audit = auditFeedPostMentionFromHref({ href, target: opts.target, sourceText: readFileSync(textPath, "utf8") });
  writeFileAtomic(
    resolve(opts.cycleDir, FEED_POST_MENTION_REL),
    JSON.stringify({ em: opts.now.toISOString(), fonte: "post-href", href, ...audit }, null, 2) + "\n",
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
  let postHref: string | undefined;
  try {
    cycle = getStringArg(argv, "cycle", { example: "26w47" });
    domJson = getStringArg(argv, "dom-json");
    postHref = getStringArg(argv, "post-href");
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    process.exit(1);
  }
  if (!cycle || !isValidWeeklyCycle(cycle) || (!domJson && !postHref) || (domJson && postHref)) {
    process.stderr.write(
      "Uso: npx tsx scripts/weekly-feed-post-mention-audit.ts (--snippet | --cycle {YY}w{WW} (--dom-json ARQUIVO | --post-href URL|none))\n",
    );
    process.exit(1);
  }
  try {
    const cycleDir = resolve(ROOT, weeklyLinkedinRelDir(cycle));
    const target = loadMentionTarget(resolve(ROOT, "platform.config.json"));
    const audit = postHref
      ? runMentionAuditFromHref({ cycleDir, postHref, target, now: new Date() })
      : runMentionAudit({ cycleDir, domJsonPath: resolve(domJson!), target, now: new Date() });
    const complete = audit.textComplete === undefined ? "" : ` (texto completo: ${audit.textComplete ? "sim" : "não"})`;
    process.stderr.write(`${LOG_PREFIX} ${audit.status}: ${audit.message}${complete}\n`);
    process.exit(audit.ok ? 0 : 2);
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}

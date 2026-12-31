#!/usr/bin/env tsx
/**
 * drop-unread-pool-items.ts (#13964) — só para a Etapa 4 com `--no-gates`,
 * antes do pré-render. Sem editor para decidir, o `source-not-read` pararia a
 * edição; medido em 261126..261224, teria parado 12 de 21.
 *
 *   - item de POOL sem texto lido nem aceite: sai do `02-reviewed.md`
 *     (`removePoolItem`; `01-approved.json` fica intacto, #8121);
 *   - o mesmo item quando é link do inbox do editor: fica, com aceite `auto`;
 *   - DESTAQUE sem texto lido (fora do inbox, sem aceite e sem fonte
 *     equivalente vigente): nada é alterado e o exit é 1, para o orchestrator parar a edição.
 *
 * Uso: npx tsx scripts/drop-unread-pool-items.ts --edition-dir {EDITION_DIR}/
 *
 * Exit: 0 ok; 1 destaque não lido (halt); 2 uso errado ou edição ilegível.
 * Item que não deu para remover sai em `failed[]` e segue error no invariante.
 */

import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { writeAck } from "./ack-source-not-read.ts";
import { removePoolItem } from "./remove-pool-item.ts";
import { logEvent } from "./lib/run-log.ts";
import { writeFilesVerified } from "./lib/write-files-verified.ts";
import { isEditorSubmitted, itemUrl, readUnreadableHighlightsLog } from "./lib/diaria/unreadable-highlight-fallback.ts";
import { urlKey } from "./lib/fact-check-extra-sources.ts";
import {
  SOURCE_NOT_READ_DROPPED_FILE,
  findUnreadItemsInEdition,
  readSourceDownloads,
  readSourceNotReadAcks,
  readSourceNotReadDropped,
  type SourceNotReadDropped,
  type UnreadItemInEdition,
} from "./lib/diaria/source-readability.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "drop-unread-pool-items.ts"); // #17821

export interface DropUnreadResult {
  halt: boolean;
  unread_highlights: UnreadItemInEdition[];
  dropped: SourceNotReadDropped[];
  kept_inbox: UnreadItemInEdition[];
  failed: Array<UnreadItemInEdition & { error: string }>;
  next_steps: string[];
}

function urlsOfEditorItems(approved: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(approved)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isEditorSubmitted(item)) continue;
      const i = item as { url?: unknown; article?: { url?: unknown } };
      const url = i.article?.url ?? i.url;
      if (typeof url === "string") out.add(url);
    }
  }
  return out;
}

/**
 * Destaques que a Etapa 2 escreveu com fonte equivalente (texto lido em outra
 * URL). Vale o último evento da posição + URL: `no_candidate` posterior para.
 */
function urlsWrittenFromEquivalent(approved: Record<string, unknown>, internalDir: string): Set<string> {
  const events = readUnreadableHighlightsLog(internalDir);
  const out = new Set<string>();
  ((approved.highlights ?? []) as unknown[]).forEach((h, i) => {
    const url = itemUrl(h);
    const last = events.filter((e) => e.destaque === i + 1 && urlKey(e.url) === urlKey(url)).at(-1);
    if (url && last?.action === "equivalent_source") out.add(urlKey(url));
  });
  return out;
}

export function dropUnreadPoolItems(editionDir: string, now: () => Date = () => new Date()): DropUnreadResult {
  const internalDir = join(editionDir, "_internal");
  const approved = JSON.parse(readFileSync(join(internalDir, "01-approved.json"), "utf8")) as Record<string, unknown>;
  const md = readFileSync(join(editionDir, "02-reviewed.md"), "utf8");
  const acks = readSourceNotReadAcks(internalDir);
  const inbox = urlsOfEditorItems(approved);
  const unread = findUnreadItemsInEdition(approved, md, readSourceDownloads(internalDir)).filter((i) => !acks.has(i.url));
  const equivalent = urlsWrittenFromEquivalent(approved, internalDir);
  const result: DropUnreadResult = {
    halt: false,
    unread_highlights: unread.filter((i) => i.highlight && !inbox.has(i.url) && !equivalent.has(urlKey(i.url))),
    dropped: [],
    kept_inbox: [],
    failed: [],
    next_steps: [],
  };
  // Com a edição parando, o editor decide tudo: não mexer em nada.
  if (result.unread_highlights.length > 0) return { ...result, halt: true };

  const log = readSourceNotReadDropped(internalDir);
  for (const item of unread.filter((i) => !i.highlight)) {
    if (inbox.has(item.url)) {
      writeAck(editionDir, item.url, {
        reason: `link enviado pelo editor, sem a página lida (${item.reason})`,
        auto: true,
        now,
      });
      result.kept_inbox.push(item);
      continue;
    }
    try {
      const r = removePoolItem(editionDir, item.url);
      result.next_steps.push(...r.next_steps.filter((s) => !result.next_steps.includes(s)));
    } catch (e) {
      result.failed.push({ ...item, error: (e as Error).message });
      continue;
    }
    const entry = { url: item.url, title: item.title, reason: item.reason, dropped_at: now().toISOString() };
    result.dropped.push(entry);
    // Grava a cada item: queda no meio não perde o registro do que já saiu.
    const kept = [...log.filter((d) => d.url !== entry.url), entry];
    log.splice(0, log.length, ...kept);
    writeFilesVerified(
      [{ path: join(internalDir, SOURCE_NOT_READ_DROPPED_FILE), content: JSON.stringify({ dropped: log }, null, 2) }],
      "drop-unread-pool-items",
    );
  }
  return result;
}

export function main(argv: string[]): number {
  const dir = parseArgs(argv).values["edition-dir"];
  if (!dir) {
    console.error("Uso: drop-unread-pool-items.ts --edition-dir DIR");
    return 2;
  }
  const editionDir = resolve(dir);
  let r: DropUnreadResult;
  try {
    r = dropUnreadPoolItems(editionDir);
  } catch (e) {
    console.error(`drop-unread-pool-items: ${(e as Error).message}`);
    return 2;
  }
  console.log(JSON.stringify(r, null, 2));
  // run-log warn é o que leva o aviso ao relatório da edição (render-edition-report.ts).
  const lines = [
    ...r.unread_highlights.map((i) => `destaque sem texto lido, edição parada: "${i.title}" (${i.reason})`),
    ...r.dropped.map((i) => `item descartado do pool: "${i.title}" (${i.reason}) ${i.url}`),
    ...r.kept_inbox.map((i) => `link do editor mantido sem a página lida: "${i.title}" (${i.reason}) ${i.url}`),
    ...r.failed.map((i) => `item sem texto lido não removido: "${i.title}" (${i.error})`),
  ];
  for (const message of lines) {
    logEvent({
      edition: basename(editionDir),
      stage: 4,
      agent: "drop-unread-pool-items",
      level: "warn",
      message: `source-not-read (--no-gates): ${message}`,
    });
  }
  return r.halt ? 1 : 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));

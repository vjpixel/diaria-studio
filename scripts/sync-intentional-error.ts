#!/usr/bin/env npx tsx
/**
 * sync-intentional-error.ts (#754; #3222 — checkIntentionalError agora lê
 * `_internal/intentional-error.json` em vez de frontmatter YAML de
 * `02-reviewed.md`, transparente pra este script)
 *
 * Lê `intentional_error` da edição (via `checkIntentionalError`, que lê
 * `_internal/intentional-error.json` — nunca sincroniza com o Drive, #959)
 * e sincroniza com `data/intentional-errors.jsonl` (idempotente — só
 * adiciona se a edição ainda não tem entry com source="frontmatter_02_reviewed",
 * nome de source preservado por compat histórico).
 *
 * Roda em sequência depois do lint `intentional-error-flagged` no
 * publish-newsletter (Stage 4 passo 0). Garante que `lint-test-email`
 * (Stage 4 review-test-email) reconhece o erro intencional declarado.
 *
 * **#3210:** também chamado programaticamente por `close-poll.ts`
 * (`runSyncIntentionalError`, exportada abaixo) — `close-poll.ts` roda tanto
 * no fluxo automático (Stage 4 pré-render) quanto no fluxo manual
 * (`prep-manual-publish.ts` → paste no Beehiiv → `close-poll.ts`), então
 * wireing o sync ali fecha o gap onde a publicação manual nunca chamava
 * este script — `data/intentional-errors.jsonl` ficava sem entry, e
 * §0-replies (Stage 0) não conseguia creditar acerto de leitor.
 *
 * Uso:
 *   npx tsx scripts/sync-intentional-error.ts \
 *     --md data/editions/{AAMMDD}/02-reviewed.md \
 *     --edition {AAMMDD} \
 *     --jsonl data/intentional-errors.jsonl
 *
 * Exit codes:
 *   0 = sync ok (added: bool no stdout)
 *   1 = frontmatter ausente ou incompleto (não deveria acontecer pós-lint)
 *   2 = erro de uso
 */

import { readFileSync, appendFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { checkIntentionalError } from "./lint-newsletter-md.ts";
import {
  loadIntentionalErrors,
  destaqueFromLocation,
  syncFrontmatterToEntries,
  type IntentionalError,
} from "./lib/intentional-errors.ts";
// #1860: fallback de prosa quando o frontmatter falta.
import {
  extractCurrentDeclarationFromMd,
  extractPreviousRevealFromRecord,
} from "./render-erro-intencional.ts";
import { parseArgs as parseCliArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts"; // #2834
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "sync-intentional-error.ts"); // #17821

export interface Flags {
  md: string;
  edition: string;
  jsonl: string;
}

function parseArgs(argv: string[]): Flags | null {
  const { values } = parseCliArgs(argv);
  if (!values.md || !values.edition || !values.jsonl) {
    return null;
  }
  return { md: values.md, edition: values.edition, jsonl: values.jsonl };
}

function appendJsonl(path: string, entry: IntentionalError): void {
  mkdirSync(dirname(path), { recursive: true });
  const line = JSON.stringify(entry) + "\n";
  if (!existsSync(path)) {
    // Atomic create
    const tmp = path + ".tmp";
    writeFileSync(tmp, line, "utf8");
    renameSync(tmp, path);
  } else {
    appendFileSync(path, line, "utf8");
  }
}

/**
 * (#9133) AAMMDD do diretório da edição de onde `--md` vem (último segmento
 * de 6 dígitos no path), ou `null` se o path não carrega nenhum. Usado pra
 * recusar `--edition X --md .../Y/02-reviewed.md` — vetor concreto de
 * gravar o record de uma edição sob o id de outra.
 */
export function editionFromMdPath(mdPath: string): string | null {
  const segs = mdPath.split(/[\\/]/).filter((s) => /^\d{6}$/.test(s));
  return segs.length ? segs[segs.length - 1] : null;
}

function normText(s: string | undefined): string {
  return (s ?? "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * (#9133) Entry de OUTRA edição com o mesmo conteúdo (detail+correct_value,
 * ou reveal idêntico). Incidente: `data/intentional-errors.jsonl` tinha
 * 260830 como cópia literal de 260831 — o mesmo erro intencional em duas
 * edições é, na prática, sempre um record carregado/copiado por engano
 * (e o #9101 já proíbe repetir erro recente). Recusar a escrita evita
 * poluir o jsonl, `/diaria-mes-erros` e o reveal seguinte.
 *
 * (#15192) `detail` é a `description`, um texto de catálogo propositalmente
 * genérico ("uma marca de IA aparece com o nome grafado errado…") que se
 * repete entre edições com erros diferentes. Por isso, além de bater o
 * conteúdo, nenhum campo que identifica o erro concreto pode divergir:
 * `wrong_value`, `reveal` (traz o valor errado) e `destaque` (derivado da
 * `location`). Campo vazio num dos lados não discrimina (entries antigas não
 * têm `wrong_value`). Incidente: 261210 ("Copilott", USE MELHOR) recusada
 * como cópia da 261103 ("Copilto", LANÇAMENTOS) só pela `description`.
 */
export function findDuplicateFromOtherEdition(
  entry: IntentionalError,
  existing: IntentionalError[],
): IntentionalError | null {
  if (entry.no_error) return null;
  const detail = normText(entry.detail);
  const correct = normText(entry.correct_value);
  const reveal = normText(entry.reveal);
  const wrong = normText(entry.wrong_value);
  const destaque = normText(entry.destaque === undefined ? "" : String(entry.destaque));
  const conflicts = (a: string, b: string) => a !== "" && b !== "" && a !== b;
  for (const e of existing) {
    if (e.edition === entry.edition || e.no_error) continue;
    if (
      conflicts(wrong, normText(e.wrong_value)) ||
      conflicts(reveal, normText(e.reveal)) ||
      conflicts(destaque, normText(e.destaque === undefined ? "" : String(e.destaque)))
    ) {
      continue;
    }
    const sameDetail = detail !== "" && normText(e.detail) === detail && normText(e.correct_value) === correct;
    const sameReveal = reveal !== "" && normText(e.reveal) === reveal;
    if (sameDetail || sameReveal) return e;
  }
  return null;
}

/**
 * #1589: re-escreve o JSONL inteiro a partir do array `entries`. Usado quando
 * uma entry pre-existente foi atualizada (não dá pra fazer in-place edit num
 * append-only JSONL — precisa re-escrever).
 */
function rewriteJsonl(path: string, entries: IntentionalError[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const body = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
  const tmp = path + ".tmp";
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, path);
}

/**
 * (#3210) Resultado estruturado de `runSyncIntentionalError` — usado tanto
 * pelo `main()` (que serializa pra stdout, mantendo o contrato histórico do
 * CLI) quanto por callers programáticos (`close-poll.ts`), que só olham
 * `exitCode`/`added`/`updated` e nunca tocam stdout diretamente. Manter a
 * escrita em stdout FORA desta função (só em `main()`) é o que garante que
 * `close-poll.ts` — que já tem seu próprio contrato de "1 linha JSON no
 * stdout" (#2018) — não ganhe uma 2ª linha JSON intercalada quando chama
 * `runSyncIntentionalError` internamente.
 */
export interface SyncIntentionalErrorResult {
  exitCode: number;
  added: boolean;
  updated: boolean;
  edition: string;
  no_error?: boolean;
  source?: "prose_block";
}

/**
 * (#3210) Núcleo do sync, extraído de `main()` pra ser chamável
 * programaticamente (`close-poll.ts`) além do uso via CLI. Nunca lança —
 * qualquer exceção inesperada (ex: I/O) é capturada e vira exit code 1 com
 * a mensagem em stderr, igual ao contrato de erro já estabelecido pelos
 * demais branches. Callers programáticos (ex: `close-poll.ts`) tratam
 * qualquer exit != 0 como fail-soft (warning, não bloqueia). NUNCA escreve
 * em stdout — isso é responsabilidade exclusiva de `main()` (ver
 * `SyncIntentionalErrorResult`).
 */
export function runSyncIntentionalError(flags: Flags): SyncIntentionalErrorResult {
  try {
    return runSyncIntentionalErrorInner(flags);
  } catch (e) {
    process.stderr.write(
      `[sync-intentional-error] erro inesperado pra edição ${flags.edition}: ${(e as Error).message}\n`,
    );
    return { exitCode: 1, added: false, updated: false, edition: flags.edition };
  }
}

function runSyncIntentionalErrorInner(flags: Flags): SyncIntentionalErrorResult {
  const mdPath = resolve(process.cwd(), flags.md);
  const jsonlPath = resolve(process.cwd(), flags.jsonl);

  // (#3210) Guard: mdPath pode já ter sido arquivado/limpo quando este script
  // é chamado por `close-poll.ts` bem depois da publicação (ou nunca existiu
  // pra essa edição). `checkIntentionalError` já retorna `ok:false` nesse
  // caso, mas o branch de fallback de prosa abaixo faz `readFileSync(mdPath)`
  // incondicionalmente — sem este guard, mdPath ausente lançaria ENOENT não
  // capturado (agora capturado por `runSyncIntentionalError`, mas evitar é
  // melhor que depender só do catch).
  if (!existsSync(mdPath)) {
    process.stderr.write(
      `[sync-intentional-error] ${mdPath} não existe — nada pra sincronizar pra edição ${flags.edition} (provável edição arquivada/limpa pós-publicação, #3210).\n`,
    );
    return { exitCode: 1, added: false, updated: false, edition: flags.edition };
  }

  // (#9133) `--md` de uma edição com `--edition` de outra grava o record
  // errado sob o id errado — recusa em vez de "sincronizar".
  const mdEdition = editionFromMdPath(mdPath);
  if (mdEdition && mdEdition !== flags.edition) {
    process.stderr.write(
      `[sync-intentional-error] #9133: --md pertence à edição ${mdEdition}, mas --edition é ${flags.edition} — recusado (gravaria o erro de uma edição sob o id de outra).\n`,
    );
    return { exitCode: 1, added: false, updated: false, edition: flags.edition };
  }

  const lintResult = checkIntentionalError(mdPath);

  // #2016: escalar `intentional_error: none` — editor declarou explicitamente
  // que esta edição não tem erro intencional. Gravamos entry com no_error=true
  // pra manter o registro da decisão (list-month-errors mostra "sem erro").
  if (lintResult.ok && lintResult.no_error) {
    const existing = loadIntentionalErrors(jsonlPath);
    // Guard de idempotência tightened (#2037 fix 1): só é no-op se já existe
    // entry com no_error=true. Entry pré-existente sem no_error (ex: sentinela
    // 4-campos da era pré-#2016) é sobrescrita, não bloqueada.
    if (existing.some((e) => e.edition === flags.edition && e.no_error === true)) {
      process.stderr.write(
        `[sync-intentional-error] edição ${flags.edition} já tem entry no_error=true — no-op\n`,
      );
      return { exitCode: 0, added: false, updated: false, edition: flags.edition, no_error: true };
    }
    const entry: IntentionalError = {
      edition: flags.edition,
      error_type: "none",
      is_feature: false,
      no_error: true,
      source: "frontmatter_02_reviewed",
      detected_by: "sync-intentional-error.ts none scalar (#2016)",
      resolution: "no_error_declared",
    };
    const idx = existing.findIndex((e) => e.edition === flags.edition);
    if (idx !== -1) {
      // Sobrescrever entry pré-existente (ex: sentinela 4-campos)
      existing[idx] = entry;
      rewriteJsonl(jsonlPath, existing);
      process.stderr.write(
        `[sync-intentional-error] #2016/#2037: edição ${flags.edition} — entry pré-existente sobrescrita com no_error=true\n`,
      );
      return { exitCode: 0, added: false, updated: true, edition: flags.edition, no_error: true };
    } else {
      appendJsonl(jsonlPath, entry);
      process.stderr.write(
        `[sync-intentional-error] #2016: edição ${flags.edition} declarada sem erro intencional (intentional_error: none)\n`,
      );
      return { exitCode: 0, added: true, updated: false, edition: flags.edition, no_error: true };
    }
  }

  if (!lintResult.ok || !lintResult.parsed) {
    // #1860: frontmatter ausente/incompleto (publicação manual, ou erro
    // declarado só na prosa "Nessa edição, …"). Em vez de falhar — o que
    // deixa um buraco no JSONL e faz o reveal da próxima edição pular a
    // edição certa (#1854) — extrair da prosa e gravar com source="prose_block".
    const md = readFileSync(mdPath, "utf8");
    // #3272 (revisado pós-#3293, code-review consolidado; #3494 — chamadas
    // renomeadas ao contrato explícito): tenta `extractCurrentDeclarationFromMd`
    // (SÓ corpo) primeiro — preserva o comportamento pré-#3272 quando o corpo
    // do MD já tem prosa "Nessa edição, …" auto-suficiente. Só recorre a
    // `extractPreviousRevealFromRecord` (que também tenta o corpo, mas cai no
    // `record.reveal` — já carregado por `checkIntentionalError` acima, zero
    // I/O extra — quando o corpo não basta) na 2ª tentativa. Sem esse
    // cuidado, um record incompleto/desatualizado (ex: `reveal` de uma
    // tentativa anterior, quando o editor reescreve a prosa do MD mas
    // esquece de atualizar o JSON) contaminaria uma declaração de prosa
    // completa e sem relação com o `reveal`/`correct_value` do record errado.
    const proseFromMdAlone = extractCurrentDeclarationFromMd(md);
    // #3272 follow-up: só é seguro atribuir `category`/`location` do record à
    // entry quando o record FOI a fonte real da narrativa (a 1ª tentativa,
    // corpo-só, já falhou, então é a 2ª chamada — com fallback pro record —
    // quem produziu `prose`) — nesse caso record e narrativa descrevem
    // necessariamente o MESMO erro (o `reveal` do record virou a narrativa).
    // Quando a 1ª chamada (corpo-só) já basta, `category`/`location` do
    // record NÃO podem ser presumidos do mesmo erro — o mesmo raciocínio que
    // motiva `extractCurrentDeclarationFromMd` nunca tocar `record` (evita
    // contaminar uma prosa auto-suficiente com metadado desatualizado/não-
    // relacionado de um record incompleto).
    const usedRecordAsSource = proseFromMdAlone === null;
    // Tipagem: `proseFromMdAlone` (extractCurrentDeclarationFromMd) nunca tem
    // `correct_value`/`reveal` (não recebe record) — estruturalmente compatível
    // com o tipo mais completo de `extractPreviousRevealFromRecord` (campos
    // opcionais podem ficar ausentes), então a anotação abaixo apenas unifica
    // os dois ramos pro TS sem precisar de cast.
    const prose: ReturnType<typeof extractPreviousRevealFromRecord> =
      proseFromMdAlone ?? extractPreviousRevealFromRecord(md, lintResult.parsed);
    if (prose) {
      const existing = loadIntentionalErrors(jsonlPath);
      if (existing.some((e) => e.edition === flags.edition)) {
        process.stderr.write(
          `[sync-intentional-error] edição ${flags.edition} já tem entry — no-op (fallback prosa)\n`,
        );
        return { exitCode: 0, added: false, updated: false, edition: flags.edition, source: "prose_block" };
      }
      // #3272 follow-up: quando o record foi de fato a fonte (ver
      // `usedRecordAsSource` acima) e já tem `category`/`location`
      // preenchidos (mesmo com o gate de checkIntentionalError incompleto),
      // propaga pra entry em vez do genérico "editor_declared" sem destaque —
      // perder essa info no relatório mensal (/diaria-mes-erros) é evitável.
      const destaque =
        usedRecordAsSource && lintResult.parsed?.location
          ? destaqueFromLocation(lintResult.parsed.location) || undefined
          : undefined;
      const entry: IntentionalError = {
        edition: flags.edition,
        error_type: (usedRecordAsSource && lintResult.parsed?.category) || "editor_declared",
        ...(destaque !== undefined ? { destaque } : {}),
        is_feature: true,
        detail: prose.detail ?? prose.narrative,
        // #1860: preserva a narrativa pra composeRevealText aplicar a correção
        // do #1443 ("o correto é Y") no reveal seguinte, em vez do detail cru.
        narrative: prose.narrative,
        ...(prose.correct_value ? { correct_value: prose.correct_value } : {}),
        // (#2419) Propaga campo `reveal` quando disponível no MD
        ...(prose.reveal ? { reveal: prose.reveal } : {}),
        source: "prose_block",
        detected_by: "sync-intentional-error.ts fallback de prosa (#1860)",
        resolution: "published_intentionally",
      };
      const dupProse = findDuplicateFromOtherEdition(entry, existing);
      if (dupProse) {
        process.stderr.write(
          `[sync-intentional-error] #9133: declaração de ${flags.edition} é idêntica à entry de ${dupProse.edition} — recusado (provável record carregado de outra edição). Confira _internal/intentional-error.json.\n`,
        );
        return { exitCode: 1, added: false, updated: false, edition: flags.edition };
      }
      appendJsonl(jsonlPath, entry);
      process.stderr.write(
        `[sync-intentional-error] #1860: _internal/intentional-error.json ausente/incompleto — entry extraída da PROSA "Nessa edição, …" pra ${flags.edition}. ` +
          `Grave o record em _internal/intentional-error.json (#3222) pra silenciar este fallback.\n`,
      );
      return { exitCode: 0, added: true, updated: false, edition: flags.edition, source: "prose_block" };
    }
    process.stderr.write(
      `_internal/intentional-error.json ausente/incompleto E sem prosa "Nessa edição, …" em ${flags.md}: ${lintResult.label}\n`,
    );
    return { exitCode: 1, added: false, updated: false, edition: flags.edition };
  }

  const existing = loadIntentionalErrors(jsonlPath);
  const { added, updated, entries } = syncFrontmatterToEntries(
    lintResult.parsed,
    flags.edition,
    existing,
  );

  if (added || updated) {
    const written = entries.find((e) => e.edition === flags.edition && e.source === "frontmatter_02_reviewed");
    const dup = written ? findDuplicateFromOtherEdition(written, existing) : null;
    if (dup) {
      process.stderr.write(
        `[sync-intentional-error] #9133: record de ${flags.edition} é idêntico à entry de ${dup.edition} — recusado (provável _internal/intentional-error.json carregado de outra edição). Confira o record antes de re-sincronizar.\n`,
      );
      return { exitCode: 1, added: false, updated: false, edition: flags.edition };
    }
  }

  if (added) {
    const newEntry = entries[entries.length - 1];
    appendJsonl(jsonlPath, newEntry);
    process.stderr.write(
      `[sync-intentional-error] entry adicionada pra edição ${flags.edition} (category: ${newEntry.error_type})\n`,
    );
  } else if (updated) {
    // #1589: entry pre-existente divergiu do frontmatter — re-escreve o JSONL
    // inteiro com a versão atualizada. MD é fonte autoritativa.
    rewriteJsonl(jsonlPath, entries);
    process.stderr.write(
      `[sync-intentional-error] entry atualizada pra edição ${flags.edition} (frontmatter divergia do JSONL)\n`,
    );
  } else {
    process.stderr.write(
      `[sync-intentional-error] edição ${flags.edition} já tem entry de frontmatter (bate) — no-op\n`,
    );
  }

  return { exitCode: 0, added, updated, edition: flags.edition };
}

function main(): number {
  const argv = process.argv.slice(2);
  const flags = parseArgs(argv);
  if (!flags) {
    process.stderr.write(
      "Uso: sync-intentional-error.ts --md <reviewed.md> --edition <AAMMDD> --jsonl <jsonl-path>\n",
    );
    return 2;
  }
  // (#3210) stdout JSON é escrito só aqui — nunca dentro de
  // runSyncIntentionalError/runSyncIntentionalErrorInner — pra que callers
  // programáticos (`close-poll.ts`) possam invocar o sync sem herdar uma
  // linha extra no stdout deles (contrato de "1 linha JSON" do #2018).
  const { exitCode, ...result } = runSyncIntentionalError(flags);
  if (exitCode === 0) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  }
  return exitCode;
}

if (isMainModule(import.meta.url)) {
  process.exit(main());
}

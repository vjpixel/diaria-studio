/**
 * intentional-errors.ts (#630, #754)
 *
 * Loader + matcher pra `data/intentional-errors.jsonl` (concurso mensal de
 * erro intencional). Permite que lints determinísticos distinguam:
 *   - **blocker**: erro real, deve bloquear publicação
 *   - **info**: erro intencional declarado, contagem mas não bloqueia
 *   - **ok**: nada detectado
 *
 * Schema da linha (1 JSON por linha):
 * ```
 * {
 *   "edition": "260506",
 *   "error_type": "version_inconsistency" | "numeric" | "factual" | "ortografico" | "attribution",
 *   "destaque": 1 | 2 | 3 | "outras_noticias" | "tutorial",
 *   "is_feature": true,
 *   "detail": "V4 no título, V5/V6/V7 nos parágrafos do D2",
 *   ...
 * }
 * ```
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

export type ErrorType =
  | "version_inconsistency"
  | "numeric"
  | "factual"
  | "factual_synthetic"
  | "ortografico"
  | "attribution"
  | "data";

export interface IntentionalError {
  edition: string;
  error_type: ErrorType | string;
  /** 1|2|3 (destaque numbered) ou "outras_noticias", "tutorial", "header", etc. */
  destaque?: number | string;
  is_feature: boolean;
  detail?: string;
  /** Narrativa livre "Nessa edição, …" (#1860) — gravada por entries source=
   * "prose_block" (publicação manual / declaração só na prosa). Preserva o
   * texto que o editor escreveu pra `composeRevealText` aplicar a lógica de
   * correção do #1443 ("o correto é Y") em vez de cair no `detail` cru. */
  narrative?: string;
  /** (#2419) Campo de reveal dedicado — prosa FIRST-PERSON, gramatical, pública,
   * que vira o texto do reveal publicado na edição SEGUINTE.
   * Ex: "Na última edição, escrevi 1990 onde o correto é 1998."
   * Separado de `description` (catálogo 3ª pessoa) e de `narrative` (legado).
   * Quando presente, composeRevealText usa este campo VERBATIM.
   * Fonte: `_internal/intentional-error.json.reveal` (#3222 — antes frontmatter YAML). */
  reveal?: string;
  /** Valor correto (#1443) — vem de `_internal/intentional-error.json.correct_value`
   * (#3222 — antes frontmatter YAML) e é usado pelo render-erro-intencional pra
   * garantir que o reveal da edição seguinte inclui "o correto é Y". */
  correct_value?: string;
  /** (#7243) A grafia/valor ERRADO efetivamente plantado no texto (ex: "Anthropik"),
   * irmão de `correct_value` (que guarda o valor CORRETO). Sem este campo não dá para
   * verificar mecanicamente se o erro plantado no Stage 2 ainda está presente em
   * `02-reviewed.md` no momento em que o gate do Stage 4 fecha — checar por
   * `correct_value` não serve (é justamente o texto que o item CORRIGIDO teria).
   * Consumido por `checkIntentionalErrorPresentInFinal`
   * (`scripts/lib/invariant-checks/stage-4.ts`), o backstop que detecta o item
   * portador do erro sendo removido numa poda de RADAR (ou qualquer edição do gate)
   * sem nenhum aviso — incidente real: edição 260902, o reveal da 260903 ia publicar
   * uma afirmação falsa (#7243). Fonte: `_internal/intentional-error.json.wrong_value`. */
  wrong_value?: string;
  source?: string;
  detected_by?: string;
  resolution?: string;
  /** #2016: true when editor explicitly declared no intentional error for this edition.
   * Valid reader answer is "não há erro". list-month-errors shows this as "sem erro
   * intencional (resposta válida: 'não há erro')". lint-test-email skips body checks. */
  no_error?: boolean;
}

/**
 * Pure: parsifica JSONL, ignorando linhas vazias ou inválidas (tolerante a
 * arquivos parcialmente escritos durante append).
 */
export function parseIntentionalErrorsJsonl(content: string): IntentionalError[] {
  const out: IntentionalError[] = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as IntentionalError;
      if (parsed && typeof parsed.edition === "string") out.push(parsed);
    } catch {
      // linha corrompida → skip
      continue;
    }
  }
  return out;
}

/**
 * Carrega o JSONL do disco. Path ausente retorna [] (sem crash) — comportamento
 * por design: se o arquivo não existe ainda, presume zero erros intencionais.
 */
export function loadIntentionalErrors(path: string): IntentionalError[] {
  if (!existsSync(path)) return [];
  try {
    const content = readFileSync(path, "utf8");
    return parseIntentionalErrorsJsonl(content);
  } catch {
    return [];
  }
}

/**
 * (#10213) Leitura ESTRITA do JSONL para quem vai REESCREVÊ-LO. Ao contrário de
 * `loadIntentionalErrors` (fail-soft, pra leitores), aqui um arquivo que existe
 * mas não pode ser lido (ex: travado pelo Google Drive) LANÇA — reescrever o JSONL a
 * partir de `[]` apagaria o histórico do concurso. Devolve também o texto cru,
 * pra que a reescrita preserve linhas que o parse tolerante descartaria
 * (corrompidas / sem `edition`).
 */
export function readIntentionalErrorsJsonlStrict(path: string): {
  raw: string | null;
  entries: IntentionalError[];
  unparsedLines: number;
} {
  if (!existsSync(path)) return { raw: null, entries: [], unparsedLines: 0 };
  const raw = readFileSync(path, "utf8"); // lança em erro de leitura, de propósito
  const entries = parseIntentionalErrorsJsonl(raw);
  const nonEmpty = raw.split("\n").filter((l) => l.trim()).length;
  return { raw, entries, unparsedLines: nonEmpty - entries.length };
}

/**
 * (#10269, #10292, #10344) Resultado de `readIntentionalErrorsHistoryStrict`.
 * `ok: false` = o histórico EXISTE mas não dá pra confiar nele (ilegível, ou
 * tem linhas e nenhuma parseia) — o caller tem que falhar alto, nunca seguir
 * com `[]` como se fosse "sem repetição na janela". `warning` = algumas linhas
 * não parseiam e ficam fora da checagem (as demais seguem valendo).
 */
export type IntentionalErrorsHistoryRead =
  | { ok: true; entries: IntentionalError[]; warning?: string }
  | { ok: false; reason: string };

/**
 * (#10269, #10292, #10344) Leitura ESTRITA do histórico para quem DECIDE
 * repetição (proposer do Stage 4, planter do Stage 2, invariante
 * `intentional-error-not-recent-repeat`). Distingue "arquivo ausente" (ou
 * `path` nulo — edição fora de `.../editions/`, ex. fixture), que é legítimo e
 * vira histórico vazio, de "arquivo existe mas não foi lido" (lock do Google Drive,
 * EISDIR, permissão) ou "tem linhas e nenhuma parseia" — nesses dois casos
 * `loadIntentionalErrors` devolveria `[]` em silêncio e o filtro #9101 passaria
 * em branco. Nunca lança.
 */
export function readIntentionalErrorsHistoryStrict(path: string | null): IntentionalErrorsHistoryRead {
  if (!path) return { ok: true, entries: [] };
  let read: ReturnType<typeof readIntentionalErrorsJsonlStrict>;
  try {
    read = readIntentionalErrorsJsonlStrict(path);
  } catch (err) {
    return {
      ok: false,
      reason:
        `${path} existe mas não pôde ser lido (${(err as Error).message}) — ` +
        "não dá pra afirmar que não há repetição (#10269).",
    };
  }
  if (read.unparsedLines > 0 && read.entries.length === 0) {
    return {
      ok: false,
      reason:
        `${path} tem ${read.unparsedLines} linha(s) e nenhuma parseia — ` +
        "histórico indisponível; não dá pra afirmar que não há repetição (#10269).",
    };
  }
  if (read.unparsedLines > 0) {
    return {
      ok: true,
      entries: read.entries,
      warning:
        `WARN ${read.unparsedLines} linha(s) de ${path} não parseiam — ` +
        "ficam fora da checagem de repetição (#10269).",
    };
  }
  return { ok: true, entries: read.entries };
}

/**
 * (#10213) Pure: substitui no TEXTO CRU do JSONL só as linhas da `edition` dada
 * (qualquer `source`) por `entry`, que vai ao fim. Toda outra linha não-vazia é
 * preservada VERBATIM — inclusive as que não parseiam ou não têm `edition`, que
 * `parseIntentionalErrorsJsonl` descartaria em silêncio.
 */
export function replaceEditionInJsonlRaw(
  raw: string | null,
  edition: string,
  entry: IntentionalError,
): string {
  const kept: string[] = [];
  for (const line of (raw ?? "").split("\n")) {
    if (!line.trim()) continue;
    let isThisEdition = false;
    try {
      const parsed = JSON.parse(line) as Partial<IntentionalError> | null;
      isThisEdition = !!parsed && typeof parsed === "object" && parsed.edition === edition;
    } catch {
      // linha corrompida → preservada como está
    }
    if (!isThisEdition) kept.push(line.replace(/\r$/, ""));
  }
  kept.push(JSON.stringify(entry));
  return kept.join("\n") + "\n";
}

/**
 * Pure: filtra erros declarados pra uma edição específica.
 */
export function intentionalErrorsForEdition(
  errors: IntentionalError[],
  edition: string,
): IntentionalError[] {
  return errors.filter((e) => e.edition === edition);
}

/**
 * Pure: dado uma detecção (com `error_type` e opcionalmente `destaque`),
 * retorna `true` se há um erro intencional declarado que cobre essa detecção
 * pra essa edição. Match exige error_type igual; destaque match é opcional —
 * se a detecção não especifica destaque, qualquer entry do mesmo error_type
 * conta.
 */
export function isIntentionalError(
  detection: { error_type: string; destaque?: number | string },
  edition: string,
  errors: IntentionalError[],
): boolean {
  const candidates = intentionalErrorsForEdition(errors, edition);
  for (const e of candidates) {
    if (e.error_type !== detection.error_type) continue;
    // Se a detecção declara destaque, exige match (com normalização numérica)
    if (detection.destaque !== undefined && e.destaque !== undefined) {
      if (normalizeDestaque(detection.destaque) !== normalizeDestaque(e.destaque)) continue;
    }
    return true;
  }
  return false;
}

/**
 * Pure: normaliza destaque pra comparação string. "DESTAQUE 2", 2, "2" → "2".
 */
export function normalizeDestaque(d: number | string): string {
  const s = String(d).toLowerCase().trim();
  const m = s.match(/(\d+)/);
  return m ? m[1] : s;
}

/**
 * Pure: extrai número do destaque a partir de uma string `location` do
 * frontmatter (#754). Aceita formatos como "DESTAQUE 2, parágrafo 2",
 * "destaque 1", "OUTRAS NOTÍCIAS, item 3", etc.
 *
 * Retorna: 1|2|3 (destaque numerado), "outras_noticias", "lancamentos",
 * "pesquisas", "use_melhor", "radar", "header", ou string vazia se não bate em nenhum padrão.
 */
export function destaqueFromLocation(location: string): number | string {
  if (typeof location !== "string") return "";
  const lower = location.toLowerCase();

  const dMatch = lower.match(/destaque\s*(\d+)/);
  if (dMatch) {
    const n = parseInt(dMatch[1], 10);
    if (n === 1 || n === 2 || n === 3) return n;
  }

  if (/outras\s*not[íi]cias/i.test(lower)) return "outras_noticias";
  if (/lan[çc]amentos/i.test(lower)) return "lancamentos";
  if (/pesquisas/i.test(lower)) return "pesquisas";
  // #15247: sem isso a location não discriminava erros nessas seções.
  if (/use\s*melhor/i.test(lower)) return "use_melhor";
  if (/\bradar\b/i.test(lower)) return "radar";
  if (/é\s*ia|eia|header|cabe[çc]alho/i.test(lower)) return "header";

  return "";
}

/**
 * Pure: converte frontmatter `intentional_error` (#754) pra entry compatível
 * com `data/intentional-errors.jsonl` (#630). Faz mapping de campos:
 *   description → detail
 *   category → error_type
 *   location → destaque (parsed via destaqueFromLocation)
 *   correct_value → preserved como campo adicional
 *
 * `is_feature: true` sempre — frontmatter declarado pelo editor é por
 * definição erro intencional.
 */
export interface IntentionalErrorFrontmatter {
  description?: string;
  location?: string;
  category?: string;
  correct_value?: string;
  /** (#7243) Irmão de `correct_value` — a grafia/valor ERRADO efetivamente plantado
   * no texto (ex: "Anthropik"). Ver docstring completa em `IntentionalError.wrong_value`
   * acima (mesmo campo, mesma semântica — o JSON em `_internal/intentional-error.json`
   * É este shape). */
  wrong_value?: string;
  /** (#2419) Campo de primeira pessoa, gramatical, público — fonte canônica do reveal.
   * Separado de `description` (catálogo 3ª pessoa, alimenta /diaria-mes-erros + lint).
   * Quando presente, o reveal usa este campo verbatim.
   * Ex: "Na última edição, escrevi 1990 onde o correto é 1998." */
  reveal?: string;
  /** (#3222) Editor declarou explicitamente que a edição não tem erro intencional —
   * mesma semântica do antigo escalar `intentional_error: none` no frontmatter YAML. */
  no_error?: boolean;
}

/**
 * (#3222) Alias — mesmo shape de `IntentionalErrorFrontmatter`, framing pós-migração.
 * `intentional_error` deixou de viver como frontmatter YAML em `02-reviewed.md`
 * (round-trip via Google Docs colapsava o bloco — #3205/#3222) e passou a viver em
 * `_internal/intentional-error.json`, arquivo local-only que nunca sincroniza com o
 * Drive (convenção `_internal/*`, #959). O nome do tipo é mantido por compat — os
 * campos são idênticos.
 */
export type IntentionalErrorJson = IntentionalErrorFrontmatter;

/**
 * (#3222) Path canônico do JSON estruturado do erro intencional, dado o diretório
 * da edição (`data/editions/{AAMMDD}/`).
 */
export function intentionalErrorJsonPath(editionDir: string): string {
  return join(editionDir, "_internal", "intentional-error.json");
}

/**
 * (#3222) Carrega + parseia `_internal/intentional-error.json`. Tolerante a arquivo
 * ausente ou corrompido — retorna `null` (equivalente ao antigo "frontmatter ausente"),
 * nunca lança.
 */
export function loadIntentionalErrorJson(path: string): IntentionalErrorJson | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as IntentionalErrorJson;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * (#3222) Grava `_internal/intentional-error.json` (pretty JSON, determinístico).
 * Cria `_internal/` se ausente.
 */
export function writeIntentionalErrorJson(path: string, record: IntentionalErrorJson): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(record, null, 2) + "\n", "utf8");
}

/**
 * (#7324) Instrumenta a adoção do campo `wrong_value` (#7243) — irmão
 * OPCIONAL de `correct_value`. Sem `wrong_value`,
 * `checkIntentionalErrorPresentInFinal` (Stage 4, invariant-checks/stage-4.ts)
 * não consegue verificar mecanicamente se o item que carrega o erro plantado
 * sobreviveu à revisão do gate — rebaixa pra `warning`. A decisão de tornar
 * o campo obrigatório é do editor (fica aberta, #7324); esta função só conta,
 * pra essa decisão deixar de ser aposta e virar leitura.
 *
 * Varre `editionsRootDir` (tipicamente `data/editions/`) e, para cada
 * subdiretório com `_internal/intentional-error.json`, conta como "erro
 * declarado" toda edição que NÃO seja `no_error: true` e tenha `description`
 * preenchida e não-placeholder (sinal simples de "o editor de fato usou o
 * recurso nesta edição" — não precisa ler `02-reviewed.md`, ao contrário de
 * `checkIntentionalErrorPresentInFinal`, porque aqui o objetivo é estatística
 * agregada, não decidir se ESTA edição deve bloquear).
 *
 * Best-effort: diretório ausente/ilegível → `{ totalDeclared: 0,
 * missingWrongValue: 0 }`, nunca lança — mesma disciplina fail-soft do resto
 * deste módulo (`loadIntentionalErrorJson` já tolera arquivo ausente/corrompido).
 */
export function scanWrongValueAdoption(editionsRootDir: string): {
  totalDeclared: number;
  missingWrongValue: number;
} {
  let entries: string[];
  try {
    entries = readdirSync(editionsRootDir);
  } catch {
    return { totalDeclared: 0, missingWrongValue: 0 };
  }
  let totalDeclared = 0;
  let missingWrongValue = 0;
  for (const entry of entries) {
    const jsonPath = join(editionsRootDir, entry, "_internal", "intentional-error.json");
    const record = loadIntentionalErrorJson(jsonPath);
    if (!record) continue;
    if (record.no_error === true) continue;
    const description = (record.description ?? "").trim();
    // Placeholder nunca preenchido pelo editor — a edição não "adotou" o
    // recurso ainda (ex: render-erro-intencional.ts acabou de inserir o
    // esqueleto e o gate ainda não passou por ela).
    if (!description || /^\{PREENCHER/i.test(description)) continue;
    totalDeclared++;
    const wrongValue = (record.wrong_value ?? "").trim();
    if (!wrongValue || /^\{PREENCHER/i.test(wrongValue)) missingWrongValue++;
  }
  return { totalDeclared, missingWrongValue };
}

export function frontmatterToEntry(
  fm: IntentionalErrorFrontmatter,
  edition: string,
): IntentionalError {
  const destaque = fm.location ? destaqueFromLocation(fm.location) : "";
  return {
    edition,
    error_type: fm.category ?? "unknown",
    destaque: destaque || undefined,
    is_feature: true,
    detail: fm.description ?? "",
    correct_value: fm.correct_value,
    // (#7243) Propagado para o JSONL pelo mesmo motivo do reveal abaixo —
    // checkIntentionalErrorPresentInFinal lê o record vivo em
    // _internal/intentional-error.json, mas manter o JSONL espelhado evita
    // um segundo lugar de verdade divergente.
    ...(fm.wrong_value ? { wrong_value: fm.wrong_value } : {}),
    // (#2419) Campo reveal: quando presente no frontmatter, propagado para o JSONL
    // para que composeRevealText use verbatim em vez de sintetizar a partir de catálogo.
    ...(fm.reveal ? { reveal: fm.reveal } : {}),
    source: "frontmatter_02_reviewed",
    detected_by: "lint-newsletter-md.ts intentional-error-flagged",
    resolution: "published_intentionally",
  };
}

/**
 * #1589: compara dois entries pra detectar drift. Retorna `true` se os campos
 * derivados do frontmatter (error_type, destaque, detail, correct_value)
 * diverem.
 */
export function entryDiffersFromFrontmatter(
  existing: IntentionalError,
  fm: IntentionalErrorFrontmatter,
): boolean {
  const candidate = frontmatterToEntry(fm, existing.edition);
  return (
    existing.error_type !== candidate.error_type ||
    String(existing.destaque ?? "") !== String(candidate.destaque ?? "") ||
    (existing.detail ?? "") !== (candidate.detail ?? "") ||
    (existing.correct_value ?? "") !== (candidate.correct_value ?? "") ||
    // (#7243) Campo wrong_value — mesmo tratamento de drift do correct_value acima.
    (existing.wrong_value ?? "") !== (candidate.wrong_value ?? "") ||
    // (#2419) Campo reveal — detectar drift quando editor edita o reveal no frontmatter
    (existing.reveal ?? "") !== (candidate.reveal ?? "")
  );
}

/**
 * (#8592) Os 5 campos estruturados que compõem a declaração completa do erro
 * intencional — mesmos 5 citados em `orchestrator-stage-4.md` §"Erro
 * intencional ainda placeholder ao montar o gate". `wrong_value` fica de
 * fora de propósito (irmão OPCIONAL, #7243) — não é ele que decide se a
 * edição "declarou" um erro aos olhos deste aviso.
 */
const HEADLESS_WARNING_REQUIRED_FIELDS = [
  "description",
  "location",
  "category",
  "correct_value",
  "reveal",
] as const;

/**
 * (#10267) Pure — o valor é o placeholder literal `{PREENCHER...}` que o Stage 2
 * planta no JSON antes de o editor preencher o gabarito. Fonte única do
 * reconhecedor: quem confere o erro intencional (headless warning, review Kit)
 * trata placeholder como "sem valor declarado", nunca como gabarito real.
 */
export function isIntentionalErrorPlaceholder(value: string): boolean {
  return /^\{PREENCHER/i.test(value.trim());
}

/**
 * (#8592) Pure — dado o diretório de uma edição, decide se uma rodada
 * HEADLESS (sem editor no gate — `scripts/run-edition-stages.ts`, que sempre
 * roda cada stage com `--no-gates`) terminou sem erro intencional declarado.
 *
 * Retorna `null` quando não há nada a avisar (JSON completo, ou
 * `{"no_error": true}` — o editor decidiu explicitamente que esta edição não
 * tem erro). Retorna uma mensagem quando `_internal/intentional-error.json`
 * está ausente OU tem algum dos 5 campos ainda com o placeholder literal
 * `{PREENCHER...}` — nesse caso o concurso "ache o erro" fica sem gabarito
 * até alguém preencher manualmente (ou declarar `no_error`).
 *
 * Deliberadamente NUNCA bloqueante — só informativo. O guard que bloqueia de
 * verdade é `intentional-error-present-in-final` (Stage 4,
 * `scripts/lib/invariant-checks/stage-4.ts`), que não muda aqui.
 */
export function intentionalErrorHeadlessWarning(editionDir: string): string | null {
  const jsonPath = intentionalErrorJsonPath(editionDir);
  const record = loadIntentionalErrorJson(jsonPath);

  if (!record) {
    return (
      "edição headless terminou sem erro intencional declarado — " +
      `${jsonPath} não existe ou está vazio/corrompido. Preencha os campos ` +
      "manualmente (ou declare {\"no_error\": true}) antes de publicar."
    );
  }

  if (record.no_error === true) return null;

  const pending = HEADLESS_WARNING_REQUIRED_FIELDS.filter((field) => {
    const value = record[field];
    if (typeof value !== "string" || value.trim().length === 0) return true;
    return isIntentionalErrorPlaceholder(value);
  });

  if (pending.length === 0) return null;

  return (
    "edição headless terminou sem erro intencional declarado — " +
    `${jsonPath} ainda tem placeholder em: ${pending.join(", ")}. Preencha ` +
    "manualmente (ou declare {\"no_error\": true}) antes de publicar."
  );
}

/**
 * Sync one-way (#1589): MD frontmatter é fonte autoritativa. Se já existe
 * entry pra `edition` com `source: "frontmatter_02_reviewed"`:
 *   - bate com o frontmatter atual → no-op
 *   - difere → substitui (mantém entries de outras editions intactas)
 * Se não existe entry, append.
 *
 * Pré-#1589: entry existente bloqueava qualquer sync, então editor que
 * editava o frontmatter pós-publish via stale data no JSONL → reveal
 * Frankenstein na próxima edição (260528 → 260529).
 */
export function syncFrontmatterToEntries(
  fm: IntentionalErrorFrontmatter,
  edition: string,
  existing: IntentionalError[],
): {
  added: boolean;
  updated: boolean;
  entries: IntentionalError[];
} {
  const idx = existing.findIndex(
    (e) => e.edition === edition && e.source === "frontmatter_02_reviewed",
  );
  if (idx === -1) {
    const newEntry = frontmatterToEntry(fm, edition);
    return { added: true, updated: false, entries: [...existing, newEntry] };
  }
  if (!entryDiffersFromFrontmatter(existing[idx], fm)) {
    return { added: false, updated: false, entries: existing };
  }
  const updatedEntry = frontmatterToEntry(fm, edition);
  const next = [...existing];
  next[idx] = updatedEntry;
  return { added: false, updated: true, entries: next };
}

/**
 * apply-factcheck-autofix.ts (#2598, estendido a social em #3224)
 *
 * Pré-aplica correções determinísticas de claims DIVERGENT do fact-checker em
 * `02-reviewed.md` (newsletter) E `03-social.md` (social) ANTES de montar o
 * gate do Stage 4.
 *
 * Regras de aplicação:
 *   1. Só claims com `verdict === "DIVERGENT"` E `suggested_fix` presente.
 *   2. Nunca auto-corrigir claims do tipo `superlative` (são de ineditismo/tom,
 *      não divergências factuais determísticas).
 *   3. NOT_FOUND_IN_SOURCE nunca recebe suggested_fix → não é processado.
 *   4. Pular claim cujo `destaque` bate com o destaque do `intentional_error`
 *      declarado em `_internal/intentional-error.json` (não tocar erro intencional).
 *   5. Substituição é SCOPED ao bloco do destaque correto — evita clobberar
 *      o intentional_error de outro destaque com mesmo texto (#2617). Em
 *      `03-social.md`, o "bloco do destaque" são os headers `## dN` — pode
 *      haver até 2 (um em `# LinkedIn`, outro em `# Facebook`) e a correção
 *      é aplicada em AMBOS quando o texto aparece nos dois (#3224). Vale para
 *      qualquer `## dN` do arquivo, inclusive sob `# Curto` (#9400).
 *   5b. (#9400) A substituição é por texto EXATO. Depois de todas as correções,
 *      o claim é procurado de novo com redação tolerante (pontuação, 1 palavra
 *      trocada) em todas as seções do destaque; o que sobrar é ACUSADO em
 *      `social_residual_sections` + `summary.social_residual` + stderr, nunca
 *      reescrito (paráfrase é julgamento editorial).
 *   6. `entry.sources` decide ONDE aplicar: `["newsletter"]` → só newsletter,
 *      `["social"]` → só social, `["newsletter","social"]` → em ambos (cada
 *      um só se o texto de fato aparecer lá — sucesso parcial é permitido e
 *      registrado em `files_modified`). Antes do #3224, claims social-only
 *      eram sempre skipped para preservar o sentinel do humanizador; agora
 *      o sentinel é regravado com bypass explícito (`check-humanizer-social.ts`
 *      `writeSentinel`, mecanismo já validado pelo #2529) logo após a escrita
 *      em `03-social.md`, evitando reinventar a trava.
 *
 * Output:
 *   `_internal/fact-check-autofix.json` — log de cada correção aplicada/pulada.
 *   Campo `social_modified: true` sinaliza pro orchestrator que precisa
 *   re-renderizar e republicar o preview social (#3224, análogo ao re-render
 *   obrigatório da newsletter quando `summary.applied > 0`).
 *
 * Uso:
 *   npx tsx scripts/apply-factcheck-autofix.ts --edition-dir data/editions/AAMMDD/
 *   npx tsx scripts/apply-factcheck-autofix.ts --edition-dir data/editions/AAMMDD/ --dry-run
 *
 * Exit codes:
 *   0 — sucesso (inclui o caso onde não há nada a corrigir)
 *   1 — erro de args ou arquivo ausente
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { FactClaim, FactCheckResult, ClaimDestaque } from "./run-fact-checker.ts";
import { computeContentHash, factCheckStaleness, parseContentHash } from "./lib/fact-check-staleness.ts";
import { computeUnitHashes, parseUnitHashes, readUnitSourceInputs, sameUnitHashes } from "./lib/fact-check-units.ts";
import {
  destaqueFromLocation,
  loadIntentionalErrorJson,
  intentionalErrorJsonPath,
  type IntentionalErrorJson,
} from "./lib/intentional-errors.ts";
import { parseArgs, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { writeSentinel } from "./check-humanizer-social.ts";
import { computeSectionHashes } from "./lib/social-lint-rules.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AutofixStatus =
  | "applied"       // substituição feita
  | "skipped_intentional_error"  // claim pertence ao destaque do erro intencional
  | "skipped_superlative"        // claim_type superlative — nunca auto-fix
  | "skipped_headline"           // (#9383) claim_type headline — título é do editor, nunca auto-fix
  | "skipped_secondary_destaque" // (#8992) destaque="secondary" — sem bloco DESTAQUE N pra escopar a substituição
  | "skipped_no_fix"             // sem suggested_fix no claim (ou texto/fix vazio)
  | "skipped_text_not_found";    // texto do claim não encontrado nos arquivos

export interface AutofixEntry {
  destaque: ClaimDestaque;
  claim_type: FactClaim["claim_type"];
  text: string;
  suggested_fix: string | undefined;
  sources: Array<"newsletter" | "social">;
  status: AutofixStatus;
  /** Arquivo(s) modificado(s), preenchido quando status="applied" */
  files_modified?: string[];
  /** (#9400) Seções de `03-social.md` (ex: "Curto/d1") onde o claim ainda
   * sobra parafraseado após a substituição exata — revisar à mão no gate. */
  social_residual_sections?: string[];
  note?: string;
}

export interface AutofixResult {
  edition: string;
  applied_at: string;
  dry_run: boolean;
  intentional_error_destaque: number | string | null;
  entries: AutofixEntry[];
  summary: {
    total_divergent: number;
    applied: number;
    skipped: number;
    /** (#9400) Nº de claims com resíduo parafraseado em `03-social.md`. */
    social_residual?: number;
  };
  /** (#3224) true quando ao menos 1 correção foi escrita em `03-social.md`
   * nesta execução (sempre `false` em `--dry-run`, já que nada é escrito em
   * disco). Sinaliza pro orchestrator que precisa re-renderizar/republicar o
   * preview social (§4c.6b) — análogo ao re-render obrigatório da newsletter
   * quando `summary.applied > 0`. */
  social_modified: boolean;
  /** (#3224) Razão de bypass usada ao regravar `.humanizer-social-done.json`
   * via `check-humanizer-social.ts`'s `writeSentinel` — presente apenas quando
   * `social_modified === true`. */
  social_sentinel_bypass_reason?: string;
}

// ---------------------------------------------------------------------------
// Pure helpers — exportados para teste
// ---------------------------------------------------------------------------

/**
 * Extrai o destaque do `intentional_error` a partir do record estruturado da
 * edição (#3222: `_internal/intentional-error.json`, antes frontmatter YAML
 * em `02-reviewed.md`). Retorna null se o record estiver ausente, declarar
 * `no_error: true`, ou sem `location`.
 */
export function extractIntentionalErrorDestaque(
  record: IntentionalErrorJson | null | undefined,
): number | string | null {
  if (!record) return null;
  if (record.no_error === true) return null;
  if (!record.location || typeof record.location !== "string") return null;

  const location = record.location.trim();
  if (!location || /^\{PREENCHER/i.test(location)) return null;

  const destaque = destaqueFromLocation(location);
  return destaque !== "" ? destaque : null;
}

/**
 * Determina se um claim deve ser pulado por ser do destaque do erro intencional.
 * Match é feito pela igualdade numérica do destaque (normalizado para número).
 */
export function isIntentionalErrorClaim(
  claim: FactClaim,
  intentionalDestaque: number | string | null,
): boolean {
  if (intentionalDestaque === null) return false;
  const claimStr = String(claim.destaque);
  const intentionalStr = String(intentionalDestaque);
  return claimStr === intentionalStr;
}

/**
 * #2634/#2707/#2715: fronteira canônica de um header "DESTAQUE N" — o número
 * seguido de um separador de header (pipe, dois-pontos, travessão ou hífen,
 * com whitespace opcional antes, ex: "DESTAQUE 1 | MERCADO", "DESTAQUE 2:
 * Título", "DESTAQUE 2 — Título") ou de fim de linha. Sem esse ancoramento,
 * texto de CORPO como "DESTAQUE 2 foi importante porque..." também casa (o
 * "2" é seguido por um espaço, que já satisfazia um `\s` solto) e é confundido
 * com o início/fim de um header real.
 *
 * Compartilhado entre `markerRe` (start-boundary, âncora no `destaque` exato)
 * e `nextMatch` (end-boundary, âncora em qualquer `\d+`) para as duas fronteiras
 * não voltarem a divergir — #2634 corrigiu só o end-boundary; #2707 estendeu o
 * mesmo fix ao start-boundary, que tinha o mesmo bug-class.
 * `\s*(?:[|:—-]|$)` (#2715 item 1) generaliza `\s*(?:\||$)` (#2707 item 2)
 * pra aceitar header não-canônico ("DESTAQUE 2: Título", "DESTAQUE 2 — X") —
 * sem isso, `nextMatch` não encontra o separador esperado, retorna null, e o
 * range do destaque anterior engloba os seguintes até EOF.
 * `\*{0,2}` antes de "DESTAQUE" (#3973) tolera o prefixo de bold markdown
 * (`**DESTAQUE N | ...**`) do header REAL gerado pelo template
 * (`context/templates/newsletter.md`) — sem isso a âncora `(?:^|\n)DESTAQUE`
 * nunca casava (o `**` vem antes de "DESTAQUE" na linha), e a auto-correção
 * de claims DIVERGENT nunca aplicava na newsletter (caía sempre no fallback
 * `skipped_text_not_found`).
 */
function destaqueHeaderPattern(numPattern: string): string {
  return String.raw`\*{0,2}DESTAQUE\s+${numPattern}\s*(?:[|:—-]|$)`;
}

/**
 * Encontra o range (start, end) do bloco "DESTAQUE N" no conteúdo, excluindo
 * o frontmatter. Retorna null se o destaque não for encontrado.
 *
 * Resolve o bug de indexOf destaque-blind: substitui apenas dentro do bloco
 * correto, não na primeira ocorrência do documento inteiro (#2617).
 */
export function findDestaqueBodyRange(
  content: string,
  destaque: ClaimDestaque,
): { start: number; end: number } | null {
  // Pular frontmatter
  let bodyStart = 0;
  const fmMatch = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  if (fmMatch) {
    bodyStart = fmMatch[0].length;
  }
  const body = content.slice(bodyStart);

  // Encontrar marcador "DESTAQUE N" no início de linha. `m` (multiline) faz o
  // `$` de destaqueHeaderPattern casar fim-de-LINHA (não só fim-do-documento) —
  // mesma necessidade do end-boundary abaixo.
  const markerRe = new RegExp(`(?:^|\\n)(${destaqueHeaderPattern(String(destaque))})`, "im");
  const markerMatch = markerRe.exec(body);
  if (!markerMatch) return null;

  // start = posição do "DESTAQUE N" no content completo
  const matchOffset = markerMatch.index + (markerMatch[0].startsWith("\n") ? 1 : 0);
  const blockStart = bodyStart + matchOffset;

  // end = início do próximo "DESTAQUE \d" ou fim do arquivo.
  // Usar ^DESTAQUE com flag m (multiline) em vez de \nDESTAQUE — o \n exige linha
  // em branco antes do próximo marcador; sem ela, nextMatch=null e o range de D1 engloba
  // todo o restante incluindo D2 (#2628 gap 1).
  const afterStart = body.slice(matchOffset + markerMatch[1].length);
  const nextMatch = new RegExp(`^${destaqueHeaderPattern("\\d+")}`, "im").exec(afterStart);
  const blockEnd = nextMatch
    ? blockStart + markerMatch[1].length + nextMatch.index
    : content.length;

  return { start: blockStart, end: blockEnd };
}

/**
 * Aplica substituição cirúrgica de `oldText` por `newText` em `content`,
 * LIMITADA ao range [scope.start, scope.end).
 * Retorna { changed: boolean; content: string }.
 *
 * Quando scope é omitido, opera no conteúdo inteiro e substitui SÓ a primeira
 * ocorrência (comportamento legado — mantido para uso em testes unitários de
 * applyTextSubstitution, ver "substitui apenas a primeira ocorrência
 * (conservador)").
 *
 * Quando scope é dado, substitui TODAS as ocorrências dentro do range (#3275).
 * Um range já pode incluir subseções aninhadas de 3 hashes (`### comment_pixel`,
 * `### comment_diaria`) que não abrem range próprio — a mesma claim pode
 * legitimamente aparecer 2x dentro do range (corpo + comment_pixel, ex: mesmo
 * fato reaparecendo com framing distinto). Um `indexOf` de 1 ocorrência só
 * corrigia a 1ª, deixando a 2ª errada mesmo com `entry.status = "applied"`.
 *
 * `newText` é passado a `replaceAll` como um REPLACER FUNCTION (`() => newText`),
 * nunca como string literal — achado em self-review (#3292, 3 finder agents
 * convergentes): `String.prototype.replaceAll(oldText, newText)` interpreta
 * `$&`, `` $` ``, `$'`, `$$` dentro de `newText` como padrões de substituição
 * (GetSubstitution do spec ECMA-262), MESMO com `oldText` sendo string pura
 * (não regex) — só o conteúdo do argumento de replacement importa. `newText`
 * é `suggested_fix`, texto livre gerado por LLM (fact-checker) sem qualquer
 * escaping — um `$&` nele reinseriria a própria claim errada que a correção
 * deveria remover; `` $` ``/`$'` emendariam trechos arbitrários do documento.
 * Um replacer FUNCTION ignora esses padrões (só interpretados quando o
 * replacement é string), preservando `newText` literal — mesma garantia que
 * o `slice`-based splicing legado (branch sem `scope` abaixo) sempre teve.
 */
export function applyTextSubstitution(
  content: string,
  oldText: string,
  newText: string,
  scope?: { start: number; end: number },
): { changed: boolean; content: string } {
  if (scope) {
    const region = content.slice(scope.start, scope.end);
    if (!oldText || !region.includes(oldText)) return { changed: false, content };
    // (#9400 review) Quando o fix CONTÉM o claim ("Bolsonaro em 190" →
    // "Flávio Bolsonaro em 190"), ocorrência que já está dentro do fix (seção
    // já correta, ex: Curto reescrito à mão) não pode ser substituída de novo —
    // senão vira "Flávio Flávio Bolsonaro em 190".
    const innerOffsets: number[] = [];
    for (let k = newText.indexOf(oldText); k !== -1; k = newText.indexOf(oldText, k + 1)) innerOffsets.push(k);
    let out = "";
    let last = 0;
    let changed = false;
    for (let idx = region.indexOf(oldText); idx !== -1; idx = region.indexOf(oldText, idx + oldText.length)) {
      const alreadyFixed = innerOffsets.some(
        (k) => idx - k >= 0 && region.startsWith(newText, idx - k),
      );
      if (alreadyFixed) continue;
      out += region.slice(last, idx) + newText;
      last = idx + oldText.length;
      changed = true;
    }
    if (!changed) return { changed: false, content };
    const newRegion = out + region.slice(last);
    return { changed: true, content: content.slice(0, scope.start) + newRegion + content.slice(scope.end) };
  }
  const idx = content.indexOf(oldText);
  if (idx === -1) return { changed: false, content };
  const updated = content.slice(0, idx) + newText + content.slice(idx + oldText.length);
  return { changed: true, content: updated };
}

/**
 * (#3224) Encontra TODOS os ranges (start, end) dos blocos `## dN` em
 * `03-social.md` para o `destaque` dado. Pode haver até 2 — um sob `# LinkedIn`,
 * outro sob `# Facebook` (`merge-social-md.ts` concatena os dois canais no
 * mesmo arquivo) — daí retornar um array em vez de um único range como
 * `findDestaqueBodyRange` (newsletter tem só 1 ocorrência de cada DESTAQUE N).
 *
 * Delimitação: QUALQUER header de 1 ou 2 hashes (`# LinkedIn`, `# Facebook`,
 * `## d1`, `## d2`, `## d3`, `## post_pixel`) fecha o bloco aberto. Headers de
 * 3 hashes (`### comment_diaria`, `### comment_pixel`) ficam DENTRO do bloco —
 * não fecham (mesmo padrão de `parseSocialByDestaque` em lint-social-numbers.ts).
 * Retorna `[]` se o destaque não aparece no arquivo.
 *
 * `## post_pixel` (#3274) é seção IRMÃ de `## d1`/`## d2`/`## d3` — fecha um
 * range aberto, como qualquer header de 1-2 hashes, mas também é aberta como
 * range-alvo quando `destaque === 1`: é o post pessoal standalone do Pixel,
 * **sempre e só sobre D1** (`§3b` de `social-writer.md` — "Só pra D1",
 * `<!-- destaque: d1 -->` no template). Sem isso, uma claim DIVERGENT sobre
 * D1 era corrigida em `## d1` mas persistia intocada em `## post_pixel`.
 */
export function findSocialDestaqueRanges(
  content: string,
  destaque: ClaimDestaque,
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const lines = content.split("\n");
  const lineOffsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineOffsets.push(offset);
    offset += line.length + 1; // +1 pelo "\n" removido no split
  }

  let openIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^#{1,2}\s+\S/.test(line)) continue; // não é boundary (1-2 hashes; "###..." não casa)

    // Qualquer header-boundary fecha o bloco aberto (se houver)
    if (openIdx !== -1) {
      ranges[openIdx].end = lineOffsets[i];
      openIdx = -1;
    }

    const dHeader = line.match(/^##\s+d(\d)\b/i);
    const isPostPixel = /^##\s+post_pixel\b/i.test(line);
    const opensTarget =
      (dHeader !== null && parseInt(dHeader[1], 10) === destaque) ||
      (isPostPixel && destaque === 1);
    if (opensTarget) {
      ranges.push({ start: lineOffsets[i], end: content.length });
      openIdx = ranges.length - 1;
    }
  }
  return ranges;
}

/**
 * (#3224) Aplica substituição de `oldText` → `newText` em TODOS os ranges
 * `## dN` (+ `## post_pixel` quando `destaque === 1`, #3274) do destaque em
 * `03-social.md` (até 2 ranges: LinkedIn + Facebook) — dentro de CADA range,
 * TODAS as ocorrências são substituídas (#3275, via `applyTextSubstitution`
 * scoped). Compensa o offset dos ranges seguintes à medida que o conteúdo
 * muda, já que os ranges são calculados uma vez sobre o conteúdo original.
 * O delta é medido pela variação REAL de comprimento após cada range
 * (`result.content.length - current.length` antes da chamada), não por
 * `newText.length - oldText.length` fixo — um range pode conter 2+
 * ocorrências (corpo + `### comment_pixel` aninhado), e o delta fixo
 * subestimaria o deslocamento dos ranges seguintes nesse caso.
 */
export function applySocialTextSubstitution(
  content: string,
  destaque: ClaimDestaque,
  oldText: string,
  newText: string,
): { changed: boolean; content: string; modifiedRanges: number } {
  const ranges = findSocialDestaqueRanges(content, destaque);
  let current = content;
  let delta = 0;
  let modifiedRanges = 0;
  for (const range of ranges) {
    const adjusted = { start: range.start + delta, end: range.end + delta };
    const lengthBefore = current.length;
    const result = applyTextSubstitution(current, oldText, newText, adjusted);
    if (result.changed) {
      delta += result.content.length - lengthBefore;
      current = result.content;
      modifiedRanges++;
    }
  }
  return { changed: modifiedRanges > 0, content: current, modifiedRanges };
}

/**
 * (#9400) Tokeniza texto em palavras normalizadas (minúsculas, NFC), só
 * letras/dígitos/`%` — pontuação vira separador. Usado pela detecção de
 * resíduo: "Bolsonaro, em 190" e "Bolsonaro em 190" viram a mesma sequência.
 */
export function claimWords(text: string): string[] {
  return (text ?? "")
    .normalize("NFC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}%]+/u)
    .filter((w) => w.length > 0);
}

function countWordSeq(haystack: string[], needle: string[]): number {
  if (needle.length === 0 || needle.length > haystack.length) return 0;
  let n = 0;
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) { ok = false; break; }
    }
    if (ok) n++;
  }
  return n;
}

/**
 * (#9400) O claim DIVERGENT ainda sobra (parafraseado) em `region`?
 *
 * A substituição é por texto EXATO — o `# Curto` reescreve o mesmo fato com
 * pontuação/palavras ligeiramente diferentes ("Bolsonaro, em 190"; "60% deles
 * deepfakes de jornalistas"), e aí o `## d1` do Curto passava intocado sem
 * nenhum aviso (edição 261002). Esta checagem NÃO corrige — só acusa, porque
 * reescrever paráfrase é julgamento editorial, não substituição mecânica.
 *
 * Duas regras, em sequência de palavras normalizadas (`claimWords`):
 *   1. Match tolerante a pontuação: a sequência do claim aparece mais vezes
 *      do que a sequência do fix (desconta o caso do fix que CONTÉM o claim,
 *      ex: "Bolsonaro em 190" → "Flávio Bolsonaro em 190").
 *   0. Claim de <3 palavras nunca acusa (só número/"em 2025" casa frase alheia).
 *   2. Claim de ≥4 palavras com UMA palavra trocada no MEIO ("eram" → "deles";
 *      troca na 1ª/última palavra é tratada como outro fato), desde
 *      que aquela janela não seja ela mesma um trecho do fix.
 */
export function claimResidueInRegion(region: string, text: string, fix: string): boolean {
  const rw = claimWords(region);
  const tw = claimWords(text);
  const fw = claimWords(fix);
  // Claim curto (só um número, "em 2025") casa frase sem relação — sem
  // contexto suficiente pra acusar resíduo com confiança.
  if (tw.length < 3) return false;

  const claimCount = countWordSeq(rw, tw);
  const fixContainsClaim = countWordSeq(fw, tw) > 0;
  const fixCount = fixContainsClaim ? countWordSeq(rw, fw) * countWordSeq(fw, tw) : 0;
  if (claimCount > fixCount) return true;

  if (tw.length < 4) return false;
  const fixWindows = new Set<string>();
  for (let i = 0; i + tw.length <= fw.length; i++) fixWindows.add(fw.slice(i, i + tw.length).join(" "));
  for (let i = 0; i + tw.length <= rw.length; i++) {
    let mismatches = 0;
    let edgeMismatch = false;
    for (let j = 0; j < tw.length && mismatches <= 1; j++) {
      if (rw[i + j] !== tw[j]) {
        mismatches++;
        if (j === 0 || j === tw.length - 1) edgeMismatch = true;
      }
    }
    // Troca na 1ª/última palavra = provavelmente OUTRO fato com a mesma forma
    // ("receita cresceu 30% em 2025" vs claim "lucro cresceu 30% em 2025").
    if (mismatches === 1 && !edgeMismatch && !fixWindows.has(rw.slice(i, i + tw.length).join(" "))) return true;
  }
  return false;
}

/**
 * (#9400) Lista as seções de `03-social.md` do destaque (`## dN` em `# Social`,
 * `# Curto`, … + `## post_pixel` quando destaque=1) onde o claim ainda sobra
 * após a substituição. Rótulo: "{seção de 1 hash}/{header de 2 hashes}", ex:
 * "Curto/d1". Rodar sobre o conteúdo JÁ corrigido.
 */
export function findSocialClaimResidues(
  content: string,
  destaque: ClaimDestaque,
  text: string,
  fix: string,
): string[] {
  const labels: string[] = [];
  for (const range of findSocialDestaqueRanges(content, destaque)) {
    const region = content.slice(range.start, range.end);
    if (!claimResidueInRegion(region, text, fix)) continue;
    const before = content.slice(0, range.start).split("\n");
    let section = "";
    for (let i = before.length - 1; i >= 0; i--) {
      const m = before[i].match(/^#\s+(.+?)\s*$/);
      if (m) { section = m[1]; break; }
    }
    const header = (region.split("\n")[0] ?? "").replace(/^#+\s*/, "").trim();
    labels.push(section ? `${section}/${header}` : header);
  }
  return labels;
}

/**
 * Processa a lista de claims e determina ação para cada um.
 * Pure: não lê/escreve arquivos — lógica de decisão testável.
 *
 * @param claims - Lista de claims do fact-check.json
 * @param intentionalDestaque - Destaque do erro intencional (null se ausente)
 * @returns Array de AutofixEntry com status e reason para cada claim DIVERGENT
 */
export function planAutofixes(
  claims: FactClaim[],
  intentionalDestaque: number | string | null,
): AutofixEntry[] {
  const divergent = claims.filter((c) => c.verdict === "DIVERGENT");
  return divergent.map((c): AutofixEntry => {
    // Regra 2b (#9383): título do destaque nunca recebe auto-fix — este
    // script lê o fact-check.json cru (sem normalizeFactCheckResult), então o
    // descarte de suggested_fix lá não basta.
    if (c.claim_type === "headline") {
      return {
        destaque: c.destaque,
        claim_type: c.claim_type,
        text: c.text,
        suggested_fix: c.suggested_fix,
        sources: c.sources,
        status: "skipped_headline",
        note: "Título do destaque não recebe auto-fix — revisão editorial manual.",
      };
    }

    // Regra 2: superlativos nunca recebem auto-fix (são de tom)
    if (c.claim_type === "superlative") {
      return {
        destaque: c.destaque,
        claim_type: c.claim_type,
        text: c.text,
        suggested_fix: c.suggested_fix,
        sources: c.sources,
        status: "skipped_superlative",
        note: "Superlativos de ineditismo não recebem auto-fix — revisão editorial manual.",
      };
    }

    // Regra adicional (#8992, roda antes das regras 3/4 abaixo — não têm
    // dependência de ordem entre si, "secondary" nunca colide com um
    // intentional_error numérico): destaque="secondary" (claim de item fora de D1-D3) não
    // tem bloco "DESTAQUE N" pra escopar a substituição com segurança —
    // `findDestaqueBodyRange`/`findSocialDestaqueRanges` nunca casam a string
    // "secondary" contra um header numérico real, então aplicar aqui sem essa
    // checagem explícita degradaria de forma silenciosa pro fallback genérico
    // "bloco não encontrado" em vez de um motivo claro e específico no log.
    if (c.destaque === "secondary") {
      return {
        destaque: c.destaque,
        claim_type: c.claim_type,
        text: c.text,
        suggested_fix: c.suggested_fix,
        sources: c.sources,
        status: "skipped_secondary_destaque",
        note: "Claim de item fora de D1-D3 (destaque=\"secondary\") — sem bloco DESTAQUE N pra escopar a correção automática; revisão manual.",
      };
    }

    // Regra 4: pular se o claim pertence ao destaque do erro intencional
    // DEVE vir antes do check de suggested_fix para logar o motivo correto (#2617).
    if (isIntentionalErrorClaim(c, intentionalDestaque)) {
      return {
        destaque: c.destaque,
        claim_type: c.claim_type,
        text: c.text,
        suggested_fix: c.suggested_fix,
        sources: c.sources,
        status: "skipped_intentional_error",
        note: `Claim no D${c.destaque} — mesmo destaque do intentional_error declarado. Não auto-corrigir.`,
      };
    }

    // Regra 3: sem suggested_fix, ou texto/fix vazio/whitespace = não há correção
    const textTrimmed = (c.text ?? "").trim();
    const fixTrimmed = (c.suggested_fix ?? "").trim();
    if (!c.suggested_fix || !textTrimmed || !fixTrimmed) {
      return {
        destaque: c.destaque,
        claim_type: c.claim_type,
        text: c.text,
        suggested_fix: c.suggested_fix,
        sources: c.sources,
        status: "skipped_no_fix",
        note: !textTrimmed
          ? "text vazio — claim ignorado."
          : !fixTrimmed
          ? "suggested_fix vazio ou só whitespace — ignorado para evitar deleção acidental."
          : "Sem suggested_fix — fact-checker não identificou correção determinística.",
      };
    }

    // Candidato para aplicação — status final determinado pelo caller (que tem acesso aos arquivos)
    return {
      destaque: c.destaque,
      claim_type: c.claim_type,
      text: c.text,
      suggested_fix: c.suggested_fix,
      sources: c.sources,
      status: "applied", // provisório; caller corrige para skipped_text_not_found se não encontrar
    };
  });
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function extractEditionId(editionDir: string): string {
  const parts = editionDir.replace(/[/\\]+$/, "").split(/[/\\]/);
  return parts[parts.length - 1] ?? "unknown";
}

async function main(): Promise<void> {
  if (refuseDryRunValue(process.argv.slice(2), "apply-factcheck-autofix")) { process.exitCode = 2; return; } // #17711
  const { values: args, flags } = parseArgs(process.argv.slice(2));
  if (!args["edition-dir"]) {
    console.error("Uso: apply-factcheck-autofix.ts --edition-dir data/editions/AAMMDD/ [--dry-run]");
    process.exit(1);
  }

  const editionDir = resolve(process.cwd(), args["edition-dir"]);
  const edition = args.edition ?? extractEditionId(editionDir);
  const isDryRun = flags.has("dry-run");

  const factCheckPath = join(editionDir, "_internal", "fact-check.json");
  const newsletterPath = join(editionDir, "02-reviewed.md");
  const socialPath = join(editionDir, "03-social.md");
  const internalDir = join(editionDir, "_internal");
  const outPath = join(internalDir, "fact-check-autofix.json");

  // Pré-condições
  if (!existsSync(factCheckPath)) {
    console.error(`[apply-factcheck-autofix] ERRO: fact-check.json não encontrado em ${factCheckPath}`);
    console.error("  Rodar o subagente fact-checker antes do apply-factcheck-autofix.");
    process.exit(1);
  }
  if (!existsSync(newsletterPath)) {
    console.error(`[apply-factcheck-autofix] ERRO: 02-reviewed.md não encontrado em ${newsletterPath}`);
    process.exit(1);
  }

  mkdirSync(internalDir, { recursive: true });

  // Ler inputs
  const factCheck = JSON.parse(readFileSync(factCheckPath, "utf8")) as FactCheckResult;
  let newsletter = readFileSync(newsletterPath, "utf8");
  const socialExists = existsSync(socialPath);
  let social = socialExists ? readFileSync(socialPath, "utf8") : "";
  // #12511: o selo só aceita sem prova as seções que o autofix de fato mudou.
  const socialBeforeAutofix = social;
  // #11671: hash do conteúdo ANTES do autofix, pra recarimbar o fact-check.
  const hashBeforeAutofix = computeContentHash(newsletter, socialExists ? social : null);
  // #14035: idem para o carimbo por unidade (as fontes não mudam no autofix).
  const unitSources = readUnitSourceInputs(internalDir);
  const unitHashesBeforeAutofix = computeUnitHashes(newsletter, socialExists ? social : null, unitSources);

  // Extrair destaque do erro intencional (#3222: _internal/intentional-error.json)
  const intentionalErrorRecord = loadIntentionalErrorJson(intentionalErrorJsonPath(editionDir));
  const intentionalDestaque = extractIntentionalErrorDestaque(intentionalErrorRecord);

  // Planejar autofixes
  const entries = planAutofixes(factCheck.claims, intentionalDestaque);

  // Aplicar substituições — newsletter SCOPED ao bloco DESTAQUE N (#2617);
  // social SCOPED aos blocos ## dN (#3224, pode tocar LinkedIn + Facebook).
  let newsletterModified = false;
  let socialModified = false;

  for (const entry of entries) {
    if (entry.status !== "applied") continue;
    if (!entry.suggested_fix) continue; // guard (planAutofixes garante, mas TS)

    // Guard: sources pode ser undefined se o fact-checker omitir o campo (#2628 gap 2).
    const sources = entry.sources ?? [];
    const hasNewsletter = sources.includes("newsletter");
    const hasSocial = sources.includes("social");
    const filesModified: string[] = [];
    const failureNotes: string[] = [];

    if (hasNewsletter) {
      const scope = findDestaqueBodyRange(newsletter, entry.destaque);
      if (!scope) {
        console.warn(`[apply-factcheck-autofix] WARN: bloco DESTAQUE ${entry.destaque} não encontrado em 02-reviewed.md — pulando claim "${entry.text}"`);
        failureNotes.push(`Bloco DESTAQUE ${entry.destaque} não encontrado no corpo de 02-reviewed.md.`);
      } else {
        const { changed, content: newContent } = applyTextSubstitution(
          newsletter,
          entry.text,
          entry.suggested_fix,
          scope,
        );
        if (changed) {
          // Atualizar in-memory SEMPRE (inclusive dry-run) para que substituições
          // sequenciais reflitam o estado real do documento (#2617).
          newsletter = newContent;
          filesModified.push("newsletter");
          if (!isDryRun) newsletterModified = true;
        } else {
          failureNotes.push(`Texto "${entry.text}" não encontrado no bloco DESTAQUE ${entry.destaque} de 02-reviewed.md.`);
        }
      }
    }

    // (#3224) social: aplica em TODOS os blocos ## dN (LinkedIn + Facebook) —
    // reusa o mecanismo de bypass do sentinel do humanizador já validado pelo
    // #2529, em vez do skip incondicional de antes.
    if (hasSocial) {
      if (!socialExists) {
        failureNotes.push("03-social.md ausente — correção social pulada.");
      } else {
        const { changed, content: newContent } = applySocialTextSubstitution(
          social,
          entry.destaque,
          entry.text,
          entry.suggested_fix,
        );
        if (changed) {
          social = newContent;
          filesModified.push("social");
          if (!isDryRun) socialModified = true;
        } else {
          failureNotes.push(`Texto "${entry.text}" não encontrado nos blocos ## d${entry.destaque} de 03-social.md.`);
        }
      }
    }

    if (filesModified.length > 0) {
      entry.status = "applied";
      entry.files_modified = filesModified;
      // Sucesso parcial (ex: corrigiu newsletter mas não achou em social) —
      // registrar o motivo pra transparência no gate, sem virar skip.
      if (failureNotes.length > 0) entry.note = failureNotes.join(" ");
    } else {
      entry.status = "skipped_text_not_found";
      entry.note = failureNotes.join(" ") || "Texto não encontrado em nenhum arquivo aplicável.";
    }
  }

  // (#9400) Resíduo parafraseado: depois de TODAS as substituições, procurar o
  // claim que sobrou com outra redação em qualquer seção `## dN` do destaque
  // (ex: `# Curto` → `## d1`). Só acusa — não reescreve paráfrase.
  let socialResidual = 0;
  if (socialExists) {
    for (const entry of entries) {
      if (entry.status !== "applied" && entry.status !== "skipped_text_not_found") continue;
      if (!entry.suggested_fix || !(entry.sources ?? []).includes("social")) continue;
      const residues = findSocialClaimResidues(social, entry.destaque, entry.text, entry.suggested_fix);
      if (residues.length === 0) continue;
      socialResidual++;
      entry.social_residual_sections = residues;
      const msg = `Claim ainda presente (redação diferente) em 03-social.md: ${residues.join(", ")} — corrigir à mão no gate.`;
      entry.note = entry.note ? `${entry.note} ${msg}` : msg;
      console.warn(`[apply-factcheck-autofix] WARN: D${entry.destaque} "${entry.text}" — ${msg}`);
    }
  }

  // Gravar arquivos modificados + regravar sentinel do humanizador social (não dry-run)
  let socialSentinelBypassReason: string | undefined;
  if (!isDryRun) {
    if (newsletterModified) {
      writeFileSync(newsletterPath, newsletter, "utf8");
    }
    if (socialModified) {
      writeFileSync(socialPath, social, "utf8");
      // (#3224) Regrava o sentinel com bypass explícito — reusa o mecanismo já
      // validado em produção pelo #2529 (`check-humanizer-social.ts`'s
      // `writeSentinel`) em vez de inventar um novo, evitando falso-alarme de
      // "social editado sem re-humanizar" no próximo `--check`.
      const appliedSocialEntries = entries.filter(
        (e) => e.status === "applied" && (e.files_modified ?? []).includes("social"),
      );
      const destaquesTouched = [...new Set(appliedSocialEntries.map((e) => `D${e.destaque}`))].sort();
      socialSentinelBypassReason =
        `factcheck-autofix: ${appliedSocialEntries.length} correção(ões) DIVERGENT aplicada(s) em 03-social.md (${destaquesTouched.join(", ")})`;
      try {
        // #11534: correção factual mecânica não passa pelo humanizador; o selo
        // registra as seções em `unproven_sections` e o `--provenance` do gate mostra.
        // #12511: só as seções que o autofix mudou — nunca um aceite sem seletor,
        // que sem selo anterior cobriria D1/D2/D3 inteiros.
        const before = computeSectionHashes(socialBeforeAutofix);
        const after = computeSectionHashes(social);
        const autofixSections = Object.keys(after).filter((s) => before[s] !== after[s]);
        writeSentinel(editionDir, socialSentinelBypassReason, {
          unprovenOk: socialSentinelBypassReason,
          unprovenOkSections: autofixSections,
        });
      } catch (e) {
        console.warn(`[apply-factcheck-autofix] WARN: falha ao regravar sentinel do humanizador social — ${(e as Error).message}`);
      }
    }
    // #11671: a correção vem do próprio fact-check — se ele estava em dia com
    // o texto antes do autofix, segue em dia depois. Recarimbar evita que o
    // gate acuse "fact-check defasado" só por causa do autofix. Fact-check já
    // defasado (editor mexeu antes) fica como está.
    if (newsletterModified || socialModified) {
      const stamp = parseContentHash((factCheck as { content_hash?: unknown }).content_hash);
      if (stamp && !factCheckStaleness(stamp, hashBeforeAutofix).stale) {
        try {
          const rawFc = JSON.parse(readFileSync(factCheckPath, "utf8")) as Record<string, unknown>;
          rawFc.content_hash = computeContentHash(newsletter, socialExists ? social : null);
          // #14035: só recarimba por unidade se o carimbo estava em dia antes
          // do autofix; senão a unidade mudada antes seguiria marcada para
          // re-check (nunca o contrário).
          const unitStamp = parseUnitHashes(rawFc.unit_hashes);
          if (unitStamp && sameUnitHashes(unitStamp, unitHashesBeforeAutofix)) {
            rawFc.unit_hashes = computeUnitHashes(newsletter, socialExists ? social : null, unitSources);
          }
          writeFileSync(factCheckPath, JSON.stringify(rawFc, null, 2), "utf8");
        } catch (e) {
          console.warn(`[apply-factcheck-autofix] WARN: falha ao recarimbar fact-check.json — ${(e as Error).message}`);
        }
      }
    }
  }

  // Montar resultado
  const applied = entries.filter((e) => e.status === "applied").length;
  const skipped = entries.length - applied;

  const result: AutofixResult = {
    edition,
    applied_at: new Date().toISOString(),
    dry_run: isDryRun,
    intentional_error_destaque: intentionalDestaque,
    entries,
    summary: {
      total_divergent: entries.length,
      applied,
      skipped,
      ...(socialResidual > 0 ? { social_residual: socialResidual } : {}),
    },
    social_modified: socialModified,
    ...(socialSentinelBypassReason ? { social_sentinel_bypass_reason: socialSentinelBypassReason } : {}),
  };

  writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");

  // Saída para o orchestrator
  if (applied > 0) {
    console.log(`[apply-factcheck-autofix] ${isDryRun ? "[DRY-RUN] " : ""}${applied} correção(ões) aplicada(s) automaticamente:`);
    for (const e of entries.filter((x) => x.status === "applied")) {
      console.log(`  D${e.destaque} [${e.claim_type}] "${e.text}" → "${e.suggested_fix}" (${(e.files_modified ?? []).join(", ")})`);
      if (e.social_residual_sections?.length) {
        console.log(`    ⚠ resíduo parafraseado em 03-social.md: ${e.social_residual_sections.join(", ")} — corrigir à mão`);
      }
    }
  } else {
    console.log(`[apply-factcheck-autofix] Nenhuma correção automática disponível (${skipped} claim(s) pulado(s)).`);
  }

  if (skipped > 0) {
    for (const e of entries.filter((x) => x.status !== "applied")) {
      console.log(`  ⏭  D${e.destaque} [${e.claim_type}] "${e.text}" — ${e.status}${e.note ? ": " + e.note : ""}`);
    }
  }

  if (result.social_modified) {
    console.log(
      `[apply-factcheck-autofix] 03-social.md corrigido — sentinel do humanizador regravado com bypass (#3224). ` +
      `Re-renderizar e republicar o preview social antes do gate (§4c.6b).`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error("[apply-factcheck-autofix] ERRO:", e);
    process.exit(1);
  });
}

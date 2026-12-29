// Pasta temporária da rodada no prompt de dispatch (#17598, item 41 de
// `context/overnight-coordinator-rules.md`). Parte consumida pelo hook
// `.claude/hooks/block-dispatch-dictated-attribution.mjs` (PreToolUse sobre
// Agent|Task), só quando a PRÓPRIA sessão tem rodada ativa:
//   - prompt que manda clonar/extrair cópia do repo para `/tmp` ou para o
//     scratchpad (que no `300` fica em `/tmp`, um tmpfs com cota) → recusa;
//   - prompt sem `diaria-rodadas/{rodada}` → só aviso.
//
// A recusa mira ORDEM (imperativo ou comando de shell), por cláusula, e ignora
// cláusula negada: proibir `/tmp`, ou contar o que aconteceu, não é mandar.
// Material colado (bloco cercado, citação, recuo, frase entre aspas duplas)
// também não conta. Na dúvida, deixa passar.
// É rede para engano, não barreira: ordem escrita de outro jeito passa.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { stripPastedMaterial } from "./dispatch-attribution.mjs";

/** Sessão da própria chamada: registro/marker velho além disto é lixo. */
const MAX_OWN_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ROUND_KINDS = ["overnight", "develop", "continuo"];

const ROUND_DIR_RE = /diaria-rodadas[\\/]+(?!merge-train\b)(?:[A-Za-z0-9{]|<)/;

// Crase vem por `${BT}`: com a flag `u`, escapar crase em regex é erro.
const BT = "`";

// `/tmp` como raiz (não `x/tmp`), `$TMPDIR` ou o scratchpad.
const TMP = String.raw`(?:(?<![\w.~-])\/tmp(?![\w-])|\$\{?TMPDIR\}?|\bscratchpad\b)`;
const TMP_DEST = String.raw`\b(?:em|no|na|para|pro|pra|sob|dentro\s+d[eo]|in|into|to|under)\s+(?:(?:o|a|um|uma|the|seu|sua|your)\s+){0,2}(?:(?:diret[óo]rio|pasta|subpasta|directory|folder)\s+(?:(?:do|de|em)\s+)?(?:(?:seu|sua)\s+)?)?[${BT}'"*(]*[^\s${BT}'"]{0,80}?${TMP}`;

// Imperativo, ou infinitivo atrás de verbo de permissão/obrigação.
const AUX = String.raw`(?:deve|devem|pode|podem|precisa|precisam|vai|v[ãa]o|favor|should|must|can)\s+`;
const COPY_VERB = String.raw`(?<![\p{L}-])(?:extraia|extraiam|extract|copie|copiem|copy|descompacte|descompactem|${AUX}(?:extrair|copiar|descompactar))(?![\p{L}-])`;
// `clone` também é substantivo: depois de artigo não conta.
const CLONE_VERB = String.raw`(?<![\p{L}-])(?:(?<!\b(?:o|os|um|uns|do|dos|no|nos|seu|num|cada|de|em|the|a|this|that|your)\s)clone|clonem|${AUX}(?:clonar|clone)|(?:fa[çc]a|fa[çc]am|crie|criem|make|create)\s+(?:um\s+|uma\s+|a\s+)?(?:clone|c[óo]pia\s+do\s+repo(?:sit[óo]rio)?|copy\s+of\s+the\s+repo(?:sitory)?))(?![\p{L}-])`;
// Objeto do verbo de cópia: o próprio repo, logo após o verbo. "a lista do
// commit" e "o código de erro" não copiam o repo.
const DET = String.raw`(?:(?:o|a|os|as|um|uma|todo|toda|esse|essa|este|esta|seu|sua|the|this|that|your|whole)\s+){0,3}`;
const COPY_OF = String.raw`(?:(?:c[óo]pia|conte[úu]do|copy|contents)\s+(?:completa\s+)?(?:d[eoa]|of)\s+${DET})?`;
const REPO_OBJECT = String.raw`${DET}${COPY_OF}(?:commit|repo|reposit[óo]rio|repository|[áa]rvore|tree|checkout|worktree|branch|c[óo]digo(?!\s+d[aeo]\s))(?![\p{L}-])`;
// Do verbo ao destino, sem atravessar outra ordem de gravação ("… e grave em /tmp").
const GAP = String.raw`(?:(?!\s(?:e|and)\s+(?:grave|salve|escreva|anote|registre|redirecione|save|write)(?![\p{L}])).)*?`;

const PROSE_PATTERNS = [
  new RegExp(String.raw`${CLONE_VERB}${GAP}${TMP_DEST}`, "iu"),
  new RegExp(String.raw`${COPY_VERB}\s+${REPO_OBJECT}${GAP}${TMP_DEST}`, "iu"),
];

// Fim do comando: o destino de `clone`/`cp` é o último argumento.
const CMD_END = String.raw`[^\s${BT}'"|;&]*(?=\s*(?:$|[${BT}'"),|;&]|[.:](?:\s|$)))`;
const COMMAND_PATTERNS = [
  new RegExp(String.raw`\bgit\s+(?:-C\s+\S+\s+)?clone\b[^${BT}|;&]*?${TMP}${CMD_END}`, "iu"),
  new RegExp(String.raw`\bcp\s+-[a-zA-Z]*[rRa][a-zA-Z]*\s[^${BT}|;&]*?${TMP}${CMD_END}`, "u"),
  new RegExp(String.raw`\bgit\s+(?:-C\s+\S+\s+)?worktree\s+add\b[^${BT}|;&]*?${TMP}`, "iu"),
  new RegExp(String.raw`\btar\b[^${BT}|;&]*?(?:-C|--directory)[\s=]*[${BT}'"]?[^\s${BT}'"]{0,80}?${TMP}`, "u"),
];

const NEGATION_BEFORE = /(?<![\p{L}])(?:n[ãa]o|nunca|jamais|nada\s+de|sem|evite|evitem|em\s+vez\s+de|em\s+lugar\s+de|never|don['’]?t|do\s+not|instead\s+of|without|avoid)(?![\p{L}])/iu;
const FORBIDDEN_ANYWHERE = /(?<![\p{L}])(?:proibid\p{L}*|vedad\p{L}*|negad[oa]s?|forbidden|not\s+allowed)(?![\p{L}])/iu;

// A negação antes de `:` é de outro assunto ("Não precisa de rede: clone …"),
// salvo quando o `:` anuncia o que ela proíbe ("Nunca faça assim: …").
const NEW_SUBJECT = /(?<!(?<![\p{L}])(?:isto|isso|assim|seguinte|this|following|nunca|never)):\s+/iu;

/** Tira frases citadas entre aspas; caminho citado (sem espaço) fica. */
function stripQuotedPhrases(text) {
  return text.replace(/"[^"]{0,200}"|“[^”]{0,200}”/g, (q) => (/\s/.test(q) ? '""' : q));
}

/** Frases/cláusulas do prompt, com a quebra de linha mole reunida. */
function clauses(prompt) {
  const lines = [];
  for (const line of prompt.split(/\r?\n/)) {
    const prev = lines[lines.length - 1];
    if (prev && !/[.;:!?]\s*$/.test(prev) && /^\s*[\p{Ll}/`]/u.test(line)) lines[lines.length - 1] = `${prev} ${line.trim()}`;
    else lines.push(line);
  }
  // `\S` antes da pontuação: o `.` de `cp -r . destino` não fecha frase.
  return lines.flatMap((l) => l.split(/(?<=\S[.;!?])\s+/));
}

/** Cláusula que manda clonar/extrair cópia do repo em `/tmp`, ou `null`. */
export function findTmpCopyInstruction(prompt) {
  if (typeof prompt !== "string") return null;
  for (const clause of clauses(stripQuotedPhrases(stripPastedMaterial(prompt)))) {
    if (FORBIDDEN_ANYWHERE.test(clause)) continue;
    for (const pattern of [...PROSE_PATTERNS, ...COMMAND_PATTERNS]) {
      const m = pattern.exec(clause);
      if (!m) continue;
      // Negação antes da ordem ou no meio dela ("copie o repo, não para /tmp").
      const upToOrder = clause.slice(0, m.index + m[0].length);
      if (NEGATION_BEFORE.test(upToOrder.split(NEW_SUBJECT).at(-1))) continue;
      return clause.trim().slice(0, 200);
    }
  }
  return null;
}

export function citesRoundDir(prompt) {
  return typeof prompt === "string" && ROUND_DIR_RE.test(prompt);
}

function freshEnough(iso, now) {
  const at = Date.parse(iso ?? "");
  return Number.isFinite(at) && now - at <= MAX_OWN_SESSION_AGE_MS;
}

function listOrEmpty(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function readJsonOrNull(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * A sessão `sessionId` tem rodada ativa? Vale o registro dela em
 * `data/sessions/` (overnight, develop, continuo) ou o marker overnight dela.
 * Rodada de outra sessão não conta. Falha de leitura → `false`.
 */
export function hasOwnActiveRound(repoRoot, sessionId, now = Date.now()) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return false;
  const sessions = join(repoRoot, "data", "sessions");
  for (const name of listOrEmpty(sessions)) {
    if (!name.endsWith(`-${sessionId}.json`) || !ROUND_KINDS.some((k) => name.startsWith(`${k}-`))) continue;
    const record = readJsonOrNull(join(sessions, name));
    if (record && freshEnough(record.lastHeartbeat ?? record.startedAt, now)) return true;
  }
  const overnight = join(repoRoot, "data", "overnight");
  for (const name of listOrEmpty(overnight)) {
    if (!name.startsWith(".active-session-") || !name.endsWith(`.${sessionId}.json`)) continue;
    if (freshEnough(readJsonOrNull(join(overnight, name))?.started_at, now)) return true;
  }
  return false;
}

/**
 * Veredito para um dispatch: `{ block, reason }`, `{ block: false, warn }` ou
 * `{ block: false }`. `isActiveRound` só é chamado quando há o que dizer.
 */
export function evaluateDispatchRoundTmp({ prompt, isActiveRound }) {
  if (typeof prompt !== "string") return { block: false };
  const instruction = findTmpCopyInstruction(prompt);
  const cites = citesRoundDir(prompt);
  if (!instruction && cites) return { block: false };
  if (!isActiveRound()) return { block: false };
  const where = "a pasta temporária da rodada (`~/.cache/diaria-rodadas/{rodada}/`, por caminho absoluto; `npx tsx scripts/cleanup-round-tmp.ts --round {rodada} --create` cria e imprime)";
  if (instruction) {
    return {
      block: true,
      reason:
        `[GUARD #17598] o prompt manda pôr cópia do repo em /tmp ou no scratchpad: "${instruction}". ` +
        `No 300 o /tmp é tmpfs com cota e derruba o Bash de todas as sessões. Use como destino ${where}.`,
    };
  }
  return {
    block: false,
    warn:
      `[GUARD #17598] rodada ativa e o prompt de dispatch não cita ${where}. ` +
      "Item 41 de context/overnight-coordinator-rules.md: todo dispatch leva esse caminho (mande por SendMessage ao agente, se ele já partiu).",
  };
}

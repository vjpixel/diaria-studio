// Atribuição ditada no prompt de dispatch (#15088).
//
// A regra #12535 (item 9 de `context/overnight-dispatch-rules.md`) diz que o
// `Co-Authored-By` do commit nomeia o modelo que DE FATO escreveu o commit, o
// do próprio subagente. Na rodada 261206d o coordenador (Sonnet) escreveu
// `Co-Authored-By: Claude Sonnet 5.5` no prompt de dispatch de 8 subagentes
// `dev-*` (pinados em outro modelo) e o fixer da PR #14970 obedeceu: o commit
// `57c09215c` saiu assinado com o modelo errado. A prosa já proibia; o que
// faltava era o guard mecânico. Esta lib é a parte pura, consumida pelo hook
// `.claude/hooks/block-dispatch-dictated-attribution.mjs` (PreToolUse sobre a
// ferramenta Agent) e pelos testes.
//
// O que conta como "ditar": uma linha `Co-Authored-By: Claude <Família> <versão>`
// no prompt cujo modelo difere do `model:` pinado no frontmatter do agent
// despachado. Citar a assinatura CERTA (a do próprio agent, ex. ao repetir o
// item 9) não muda nada e passa.

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Agents que commitam nas rodadas autônomas: os `dev-*` (#9081). */
export const COMMITTING_AGENT_RE = /^dev-[a-z0-9-]+$/;

const FAMILY_RE = /^(opus|sonnet|haiku|fable)$/i;

function cap(s) {
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

/**
 * Nome de exibição do modelo a partir do ID pinado no frontmatter.
 * `claude-opus-5-5` → `Claude Opus 5.5`; `claude-haiku-4-5-20251001` →
 * `Claude Haiku 4.5`; `claude-fable-5` → `Claude Fable 5`. Alias sem versão
 * (`opus`, `sonnet`) → `Claude Opus`. Formato desconhecido → `null`.
 */
export function modelDisplayName(modelId) {
  if (typeof modelId !== "string") return null;
  const id = modelId.trim().toLowerCase();
  if (FAMILY_RE.test(id)) return `Claude ${cap(id)}`;
  const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[[^\]]*\])?$/.exec(id);
  if (!m) return null;
  return `Claude ${cap(m[1])} ${m[3] !== undefined ? `${m[2]}.${m[3]}` : m[2]}`;
}

/** `{ family, version }` de um nome de exibição (`Claude Sonnet 5.5`), ou `null`. */
export function parseDisplayName(display) {
  if (typeof display !== "string") return null;
  const m = /^\s*claude\s+(opus|sonnet|haiku|fable)(?:\s+(\d+(?:\.\d+)?))?\b/i.exec(display);
  if (!m) return null;
  return { family: m[1].toLowerCase(), version: m[2] ?? null };
}

/** Mesmo modelo: família igual e, se as duas versões existem, versão igual. */
export function sameModel(a, b) {
  const pa = parseDisplayName(a);
  const pb = parseDisplayName(b);
  if (!pa || !pb) return false;
  if (pa.family !== pb.family) return false;
  if (pa.version && pb.version && pa.version !== pb.version) return false;
  return true;
}

const CO_AUTHOR_RE = /co-authored-by\s*:\s*(claude\s+(?:opus|sonnet|haiku|fable)(?:\s+\d+(?:\.\d+)?)?)/gi;

/** Toda assinatura `Co-Authored-By: Claude …` do texto, na ordem, com o nome normalizado. */
export function extractClaudeCoAuthors(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  const out = [];
  for (const m of text.matchAll(CO_AUTHOR_RE)) out.push(m[1].replace(/\s+/g, " ").trim());
  return out;
}

const FENCE_RE = /^\s{0,3}(```|~~~)/;
const LIST_ITEM_RE = /^\s*(?:\d+[.)]|[-*+])\s/;

/**
 * Texto do prompt sem o material COLADO, que não é instrução do coordenador
 * (#15123): blocos cercados (```/~~~), citação (`> …`), linha de diff
 * (`+Co-Authored-By…`/`-Co-Authored-By…`, sem espaço depois do sinal; a
 * lista markdown `- …` fica) e bloco de código indentado (linha recuada 4+
 * espaços ou tab, saída do `git log`). Um corpo de issue ou diff colado com
 * a assinatura de outro modelo não é ditado; a instrução em prosa corrida é.
 * Bloco cercado sem fechamento vai até o fim do texto, como no markdown.
 *
 * Recuo só é bloco de código quando ABRE depois de linha vazia, do início do
 * texto ou de outro material colado, e segue enquanto as linhas continuarem
 * recuadas (#15158). Colado logo abaixo de prosa ou de item de lista, o recuo
 * é continuação do texto, como no markdown (bloco indentado não interrompe
 * parágrafo): uma assinatura ditada dentro de item aninhado de prompt
 * numerado continua contando.
 *
 * Item de lista com parágrafos separados por linha vazia (#15165): depois de
 * um item (`1. …`, `- …`, `* …`, `+ …`) e das suas linhas de continuação, a
 * linha vazia NÃO abre bloco de código; o recuo seguinte é parágrafo do mesmo
 * item, como no markdown. Só prosa sem recuo (ou material colado) encerra o
 * contexto de lista.
 */
export function stripPastedMaterial(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  const kept = [];
  let fence = null;
  // A linha anterior abre caminho para bloco indentado: início, vazia,
  // recuo já tratado como código ou outro material colado.
  let codeMayStart = true;
  // O último bloco não vazio mantido é item de lista (ou continuação dele).
  let inListItem = false;
  for (const line of text.split(/\r?\n/)) {
    const f = FENCE_RE.exec(line);
    if (fence) {
      if (f && f[1] === fence) fence = null;
      codeMayStart = true;
      continue;
    }
    if (f) {
      fence = f[1];
      inListItem = false;
      continue;
    }
    if (/^\s{0,3}>/.test(line) || /^[+-]\S/.test(line)) {
      codeMayStart = true;
      inListItem = false;
      continue;
    }
    if (/^\s*$/.test(line)) {
      codeMayStart = !inListItem;
      kept.push(line);
      continue;
    }
    if (/^( {4,}|\t)/.test(line) && codeMayStart) continue;
    codeMayStart = false;
    if (LIST_ITEM_RE.test(line)) inListItem = true;
    else if (!/^\s/.test(line)) inListItem = false;
    kept.push(line);
  }
  return kept.join("\n");
}

/** `model:` do frontmatter de `.claude/agents/{agentType}.md`, ou `null`. */
export function pinnedModelFromFrontmatter(markdown) {
  if (typeof markdown !== "string") return null;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!fm) return null;
  const m = /^model:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/m.exec(fm[1]);
  return m ? m[1] : null;
}

export function readPinnedModel(root, agentType, readFile = (p) => readFileSync(p, "utf8")) {
  try {
    return pinnedModelFromFrontmatter(readFile(join(root, ".claude", "agents", `${agentType}.md`)));
  } catch {
    return null;
  }
}

/**
 * Decide se um dispatch dita atribuição errada.
 *
 * @param {{ subagentType?: string, prompt?: string, pinnedModel?: string | null, modelOverride?: string | null }} input
 * @returns {{ block: false } | { block: true, dictated: string[], expected: string, reason: string }}
 *
 * Só olha agents `dev-*` (os que commitam). Agent sem `model:` legível no
 * frontmatter: não há modelo esperado para comparar, então qualquer
 * `Co-Authored-By: Claude …` no prompt é ditado e bloqueia (o subagente nunca
 * precisa que o coordenador lhe diga a própria assinatura, item 9).
 *
 * `modelOverride` (#15123) é o `model` do próprio dispatch (`tool_input.model`
 * do Agent tool): quando legível, é ele que o subagente roda, e vale no lugar
 * do frontmatter. Assinaturas dentro de material colado (bloco cercado,
 * citação, diff, recuo; `stripPastedMaterial`) não contam.
 */
export function evaluateDispatchAttribution({ subagentType, prompt, pinnedModel, modelOverride }) {
  if (typeof subagentType !== "string" || !COMMITTING_AGENT_RE.test(subagentType)) return { block: false };
  const found = extractClaudeCoAuthors(stripPastedMaterial(prompt));
  if (found.length === 0) return { block: false };
  const overrideName = modelDisplayName(modelOverride ?? null);
  const effectiveModel = overrideName ? modelOverride : pinnedModel;
  const expected = overrideName ?? modelDisplayName(pinnedModel ?? null);
  const dictated = expected ? found.filter((d) => !sameModel(d, expected)) : found;
  if (dictated.length === 0) return { block: false };
  const uniq = [...new Set(dictated)];
  const expectedText = expected ?? "(modelo do agent não legível no frontmatter)";
  return {
    block: true,
    dictated: uniq,
    expected: expectedText,
    reason:
      `Prompt de dispatch para \`${subagentType}\` dita a assinatura ${uniq.map((d) => `\`Co-Authored-By: ${d}\``).join(", ")}, ` +
      `mas o agent roda ${expected ? `\`${expected}\` (model: ${effectiveModel}${overrideName ? ", do dispatch" : ""})` : "outro modelo"} (#15088, regra #12535, item 9 de ` +
      "`context/overnight-dispatch-rules.md`). O subagente assina com o modelo da PRÓPRIA sessão; o coordenador nunca dita atribuição. " +
      "Remova a linha `Co-Authored-By` (e a `Claude-Session`) do prompt e despache de novo.",
  };
}

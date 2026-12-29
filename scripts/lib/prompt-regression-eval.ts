/**
 * scripts/lib/prompt-regression-eval.ts (#8143)
 *
 * Camada de EXECUÇÃO que faltava na dupla `replay-stage-input.ts`
 * (congela fixture de input, #3833) + `distillation-backtest.ts`
 * (mede taxa histórica de violação, read-only, #7981). Nenhum dos dois
 * dispara o agent de verdade sobre o fixture e compara prompt-candidato ×
 * prompt-master no MESMO input — é essa metade que este módulo cobre,
 * pros dois agents com mais correção capturada em `_internal/
 * editor-requests.jsonl` (`writer-destaque`, `social-writer`).
 *
 * ## Escopo desta 1ª versão (issue #8143)
 *
 * - Só graders MECÂNICOS, reusando o que `distillation-backtest.ts` já
 *   importa (`checkCarouselTextOverflow`, `checkBannedLexicon`,
 *   `runStage2LintReport`) + `checkTitleLengths` (`lint-checks/
 *   title-length.ts`) pro ALVO DE ESCRITA de título ≤52 chars do writer
 *   (prompt; os limites editoriais reais são o card 4x5 e o assunto ≤70,
 *   #11254 — o grader mede se o prompt é seguido, não se o título é
 *   publicável). **Zero checagem nova.**
 * - **Desvio deliberado de uma leitura possível do texto da issue**: uma
 *   leitura possível do critério de título da issue seria usar
 *   `title_char_count` de `ScoringFeatureRow` (`scoring-features.ts`) como
 *   a fonte do grader de título — mas a issue #8143 não cita esse campo
 *   literalmente (conferido via `gh issue view 8143 --json body -q .body`);
 *   é uma inferência razoável sobre o critério, não uma citação. De
 *   qualquer forma, esse campo é `title.length` do artigo de
 *   ORIGEM (`01-approved.json`/`01-categorized.json`) — um INPUT que não
 *   muda entre prompt-master e prompt-candidato, porque nenhum dos dois
 *   reescreve o artigo de origem. Usá-lo produziria o MESMO valor nos dois
 *   lados da comparação pareada, sempre — grader sem poder de
 *   discriminação nenhum, o oposto do que a comparação pareada precisa.
 *   `checkTitleLengths` (já existente, zero lógica nova — só a escolha de
 *   QUAL checker mecânico já existente reusar) mede o título que o
 *   `writer-destaque` de fato ESCREVEU (extraído do `**DESTAQUE N | ...**`
 *   que ele produz), então É sensível à mudança de prompt. Mesmo
 *   constante `MAX_TITLE_LENGTH = 52`.
 * - Juiz LLM de tom (`runHolisticCritique`/`social-critic.md`),
 *   CTR como métrica, e qualquer coisa que toque Stage 5/6 (publicadores)
 *   ficam explicitamente FORA — ver corpo da issue #8143.
 *
 * ## Repetição com maioria (#8143 item 4, mesma mitigação C-6 da #7972)
 *
 * `checkRepetitionConsistency` roda o MESMO prompt (mesma versão, mesmo
 * fixture) N vezes e só produz um veredito por grader se TODAS as N
 * repetições concordarem — divergência entre repetições NUNCA decide por
 * maioria simples (mesmo desenho de `runHolisticCritique`,
 * `holistic-critique.ts`), ela INVALIDA o ponto de dado
 * (`consistent: false`, `agreedOk: null`).
 *
 * ## Comparação pareada (#8143 item 3)
 *
 * `compareBaselineVsCandidate` nunca reporta nota absoluta isolada — só
 * delta baseline×candidato sobre o MESMO fixture. Se qualquer um dos dois
 * lados não convergiu na repetição, o grader inteiro vira `inconclusive`
 * pra aquele caso, nunca um "regrediu"/"melhorou" fabricado sobre dado
 * ruim.
 *
 * ## Execução real (#8143 item 1)
 *
 * `runAgentRepetitions` chama `callClaudeCli` (`claude-cli-subprocess.ts`)
 * — reusa o wrapper, nunca reimplementa spawn nem filtragem de ambiente
 * (#5608/#6714, restrição não-negociável já documentada naquele módulo).
 * Sempre `outputFormat: "json"` nas chamadas reais, pra medir custo real
 * (`parseClaudeCliJsonResult`) em vez de estimar — mesmo requisito do
 * `record-agent-costs.ts` de "gasto medido, não estimado".
 *
 * ## Default dry-run (#8143 item 6)
 *
 * Este módulo nunca decide sozinho se roda ao vivo — `runAgentRepetitions`
 * recebe `dryRun` explícito do chamador (CLI: `scripts/eval-prompt-
 * regression.ts`, default `true`, só `false` com `--live`), mesmo padrão
 * de `distill-prompt-corrections.ts`.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, resolve, join } from "node:path";
import { checkCarouselTextOverflow } from "./invariant-checks/stage-4.ts";
import { checkBannedLexicon } from "./lint-checks/banned-lexicon.ts";
import { checkTitleLengths } from "./lint-checks/title-length.ts";
import { runStage2LintReport } from "../lint-newsletter-md.ts";
import { callClaudeCli, ClaudeCliError, preview, type ClaudeCliCallOptions } from "./claude-cli-subprocess.ts";
import { restrictedChildEnv } from "./stage-child-env.ts";

export const PROMPT_EVAL_AGENTS = ["writer-destaque", "social-writer"] as const;
export type PromptEvalAgent = (typeof PROMPT_EVAL_AGENTS)[number];

/**
 * `--max-turns` do replay do `writer-destaque` (#8405 2ª metade). O default
 * de `callClaudeCli` (`DEFAULT_MAX_TURNS = 20`) esgotava ANTES do agent
 * terminar — medido ao vivo no `300`: `claude --print` saía com `status 1` e
 * `stop_reason: "tool_use"` em pleno `--permission-mode acceptEdits`, que
 * grava 2 arquivos e faz várias voltas de tool_use por repetição. 40 (2x o
 * default) é a margem escolhida sem medição fina de "quantos turnos o
 * writer-destaque de fato consome" — o objetivo aqui é parar de estourar o
 * teto num caso que hoje falha aos 20, não achar o mínimo exato; se 40 ainda
 * esgotar, `ClaudeCliError.maxTurnsExhausted` deixa isso nomeado no log em
 * vez de "erro inesperado" (não precisa mais adivinhar via 3 hipóteses).
 */
export const WRITER_DESTAQUE_REPLAY_MAX_TURNS = 40;
/** O replay do `social-writer` chegou a 24 turnos medidos (#17240), acima do default de 20, antes de ler o contexto (#17360). */
export const SOCIAL_WRITER_REPLAY_MAX_TURNS = 40;

export function isPromptEvalAgent(value: string): value is PromptEvalAgent {
  return (PROMPT_EVAL_AGENTS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Graders mecânicos — uniformizados numa única interface.
// ---------------------------------------------------------------------------

export interface GraderVerdict {
  name: string;
  /** `false` quando o grader não pôde rodar (input ausente/malformado) — NUNCA conta como sucesso nem falha (mesmo princípio de "não avaliável" de `distillation-backtest.ts`). */
  evaluable: boolean;
  /** `null` quando `!evaluable`. */
  ok: boolean | null;
  /** O grader não vale para este agent: não é falha de medição (#17388). */
  notApplicable?: true;
  detail?: unknown;
}

function evaluableVerdict(name: string, ok: boolean, detail?: unknown): GraderVerdict {
  return { name, evaluable: true, ok, detail };
}

function notEvaluableVerdict(name: string, reason: string): GraderVerdict {
  return { name, evaluable: false, ok: null, detail: { reason } };
}

function notApplicableVerdict(name: string, reason: string): GraderVerdict {
  return { ...notEvaluableVerdict(name, reason), notApplicable: true };
}

/**
 * `checkBannedLexicon` (#7260) — aplica-se a qualquer texto PT-BR publicado
 * por qualquer um dos 2 agents, sem diferença de forma.
 */
function gradeBannedLexicon(rawText: string): GraderVerdict {
  try {
    const report = checkBannedLexicon(rawText);
    return evaluableVerdict("banned-lexicon", report.ok, report.errors);
  } catch (err) {
    // #8168 fleet review: exceção interna (bug de regex, TypeError) é "grader não
    // pôde rodar" (evaluable: false), NUNCA "grader rodou e reprovou" (ok: false) —
    // as duas eram indistinguíveis antes desta correção.
    return notEvaluableVerdict("banned-lexicon", `exceção ao rodar o grader: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * `checkTitleLengths` (`lint-checks/title-length.ts`) — só faz sentido pra
 * `writer-destaque`, que emite o header `**DESTAQUE N | ...**` seguido das
 * 3 opções de título que este checker extrai. `social-writer` não escreve
 * título de destaque (escreve corpo de post social) — grader marcado
 * não-avaliável nesse caso, nunca fabricado como "ok".
 */
function gradeTitleLength(agent: PromptEvalAgent, rawText: string): GraderVerdict {
  if (agent !== "writer-destaque") {
    return notApplicableVerdict("title-length-52-chars", `agent "${agent}" não escreve título de destaque — grader aplicável só a writer-destaque.`);
  }
  try {
    const report = checkTitleLengths(rawText);
    return evaluableVerdict("title-length-52-chars", report.ok, report.errors);
  } catch (err) {
    // #8168 fleet review: ver comentário equivalente em gradeBannedLexicon acima.
    return notEvaluableVerdict("title-length-52-chars", `exceção ao rodar o grader: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * `checkCarouselTextOverflow` (#6078) — lê `{editionDir}/03-social.md` do
 * DISCO (não recebe texto por parâmetro). Só faz sentido pra
 * `social-writer` (é quem escreve o texto que vira slide de carrossel:
 * `## d{N}-cards` desde o #12094, com fallback `## d{N}` lido por
 * `extractCarouselCardsBlock`). O CHAMADOR é responsável por já ter escrito
 * `03-social.md` (envelopado em `# Social\n...`, ver
 * `wrapSocialWriterOutputForGrading`) em `editionDir` antes de chamar este
 * grader.
 */
/** O corpo do agent manda escrever a seção `## d{N}-cards` (#12094)? */
export function agentBodyWritesCarouselCards(agentBody: string): boolean {
  return /##\s*d(?:\{N\}|\d)-cards/.test(agentBody);
}

/**
 * #12183 item 6: ressalva para quem lê o eval do `social-writer` quando só um
 * dos lados escreve `## d{N}-cards`. O grader `carousel-text-overflow` lê o
 * texto dos cards por `extractCarouselCardsBlock`: no lado sem `-cards` ele
 * mede a LEGENDA `## d{N}`, no outro mede os cards. Os dois lados medem textos
 * diferentes, então o delta desse grader (e qualquer diferença de tamanho da
 * legenda, que no prompt novo é texto corrido e pode sair mais longa) não é
 * regressão nem melhora do prompt. Devolve `null` quando a comparação é
 * do mesmo texto (ou o agent não é o `social-writer`).
 */
export function carouselCardsSourceCaveat(agent: PromptEvalAgent, baselineBody: string, candidateBody: string): string | null {
  if (agent !== "social-writer") return null;
  const baselineCards = agentBodyWritesCarouselCards(baselineBody);
  const candidateCards = agentBodyWritesCarouselCards(candidateBody);
  if (baselineCards === candidateCards) return null;
  const [withCards, withoutCards] = candidateCards ? ["candidato", "baseline"] : ["baseline", "candidato"];
  return (
    `ressalva (#12183): o ${withCards} escreve \`## d{N}-cards\` e o ${withoutCards} não. ` +
    `carousel-text-overflow mede os cards de um lado e a legenda \`## d{N}\` do outro: o delta desse grader ` +
    `compara textos diferentes e não indica regressão nem melhora. Legenda mais longa no lado com \`-cards\` ` +
    `é esperada (texto corrido desde o #12094), não regressão.`
  );
}

function gradeCarouselOverflow(agent: PromptEvalAgent, editionDir: string): GraderVerdict {
  if (agent !== "social-writer") {
    return notApplicableVerdict("carousel-text-overflow", `agent "${agent}" não escreve o corpo do carrossel — grader aplicável só a social-writer.`);
  }
  if (!existsSync(join(editionDir, "03-social.md"))) {
    return notEvaluableVerdict("carousel-text-overflow", "03-social.md ausente no diretório de fixture — grader não avaliável.");
  }
  try {
    // #9619: só severity "error" reprova — warnings do `## um` (4º post,
    // fail-soft #9568) não são overflow do carrossel diário.
    const violations = checkCarouselTextOverflow(editionDir).filter((v) => v.severity === "error");
    return evaluableVerdict("carousel-text-overflow", violations.length === 0, violations);
  } catch (err) {
    // #8168 fleet review: ver comentário equivalente em gradeBannedLexicon acima.
    return notEvaluableVerdict("carousel-text-overflow", `exceção ao rodar o grader: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * `runStage2LintReport` (`lint-newsletter-md.ts`) — lê arquivos FIXOS
 * (`_internal/02-draft.md` + `_internal/01-approved-capped.json`) de
 * `editionDir`. Este agregado cobre MÚLTIPLOS checks de uma vez (url-bucket,
 * section-counts, destaque-min/max-chars, why-matters-length,
 * aprofunde-format) — todos gate-blocking do Stage 2 real. Só avaliável
 * quando o chamador montou esse par de arquivos no fixture: `runAgentRepetitions`
 * faz isso pro `writer-destaque` (escreve o fragmento produzido em
 * `_internal/02-draft.md` — aproximação aceitável pra 1 destaque isolado, já
 * que os checks operam por destaque dentro do documento) e
 * `runSideForEdition` (`eval-prompt-regression.ts`) deriva
 * `_internal/01-approved-capped.json` a partir do `01-approved.json` já
 * congelado no fixture, reusando o MESMO helper puro que a produção usa
 * (`applyStage2Caps`, `apply-stage2-caps.ts`) — nunca uma aproximação
 * inventada. **`social-writer` nunca escreve `02-draft.md`** (não é o agent
 * que produz destaque) — pra esse agent o grader segue `not-evaluable` por
 * desenho, não por gap (achado unânime do fleet review da PR #8168: até
 * esta correção, `_internal/02-draft.md` nunca era escrito por ninguém e o
 * grader era `not-evaluable` 100% do tempo pros dois agents).
 */
function gradeStage2LintReport(agent: PromptEvalAgent, editionDir: string, rootDir: string): GraderVerdict {
  const draftPath = join(editionDir, "_internal", "02-draft.md");
  if (!existsSync(draftPath)) {
    if (!graderApplies(agent, "newsletter-lint-gate-blocking")) {
      return notApplicableVerdict("newsletter-lint-gate-blocking", `agent "${agent}" não escreve destaque.`);
    }
    return notEvaluableVerdict("newsletter-lint-gate-blocking", "_internal/02-draft.md ausente no diretório de fixture — grader não avaliável.");
  }
  try {
    const report = runStage2LintReport(editionDir, rootDir);
    return evaluableVerdict("newsletter-lint-gate-blocking", report.passed, report.checks);
  } catch (err) {
    // #8168 fleet review: ver comentário equivalente em gradeBannedLexicon acima.
    return notEvaluableVerdict("newsletter-lint-gate-blocking", `exceção ao rodar o grader: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Nomes dos 4 graders — fonte única pra `missingOutputVerdicts` nunca divergir dos nomes reais emitidos pelos `grade*` acima. */
const MECHANICAL_GRADER_NAMES = ["banned-lexicon", "title-length-52-chars", "carousel-text-overflow", "newsletter-lint-gate-blocking"] as const;

/**
 * `rawText === null` (#8168 fleet review, finding crítico confirmado por
 * `pr-test-analyzer` e `silent-failure-hunter`): o agent rodou sem lançar
 * exceção, mas o arquivo de output esperado nunca apareceu no disco (turnos
 * esgotados, recusa, path errado, truncamento). Antes desta correção, esse
 * caso virava `rawText: ""` e os 4 graders rodavam sobre string vazia — os 3
 * graders de texto (`banned-lexicon`, `title-length-52-chars`,
 * `carousel-text-overflow`) aprovam trivialmente string vazia
 * (`ok: true`), então uma FALHA TOTAL do agent podia sair reportada como
 * `"improved"` na comparação pareada — o pior caso de regressão relatado
 * como melhoria. Marca os 4 graders `not-evaluable` em vez de fabricar
 * qualquer veredito sobre dado que não existe.
 */
function missingOutputVerdicts(agent: PromptEvalAgent, reason: string): GraderVerdict[] {
  return MECHANICAL_GRADER_NAMES.map((name) =>
    graderApplies(agent, name) ? notEvaluableVerdict(name, reason) : notApplicableVerdict(name, reason),
  );
}

function graderApplies(agent: PromptEvalAgent, name: (typeof MECHANICAL_GRADER_NAMES)[number]): boolean {
  if (name === "banned-lexicon") return true;
  return name === "carousel-text-overflow" ? agent === "social-writer" : agent === "writer-destaque";
}

/**
 * Roda os 4 graders reusados (#8143 escopo) sobre 1 execução do agent.
 * `rawText` é o texto que o agent gravou no `out_path` pedido, ou `null`
 * quando o arquivo de output nunca apareceu no disco (ver
 * `missingOutputVerdicts` acima — `null` NUNCA é tratado como `""`).
 * `editionDir` é o diretório de fixture ABSOLUTO usado como `cwd` da
 * execução (onde `03-social.md`/`_internal/02-draft.md` já devem ter sido
 * escritos pelo chamador quando aplicável — ver `runAgentRepetitions`).
 */
export function runMechanicalGraders(agent: PromptEvalAgent, rawText: string | null, editionDir: string, rootDir: string): GraderVerdict[] {
  if (rawText === null) {
    return missingOutputVerdicts(agent, "agent não produziu o arquivo de output esperado — grader não avalia string vazia fabricada.");
  }
  return [
    gradeBannedLexicon(rawText),
    gradeTitleLength(agent, rawText),
    gradeCarouselOverflow(agent, editionDir),
    gradeStage2LintReport(agent, editionDir, rootDir),
  ];
}

/** Envelopa a saída crua do `social-writer` (`## d1`/`## d2`/`## d3`, sem wrapper) no formato que `extractSection(md, "Social")` (`extract-section.ts`) exige, pra `checkCarouselTextOverflow` conseguir ler. Puro — não toca disco. */
export function wrapSocialWriterOutputForGrading(rawText: string): string {
  return `# Social\n\n${rawText.trim()}\n`;
}

// ---------------------------------------------------------------------------
// Repetição com checagem de maioria (#8143 item 4).
// ---------------------------------------------------------------------------

export interface GraderConsistency {
  name: string;
  /** `true` só se TODAS as repetições forem `evaluable` E concordarem no MESMO `ok`. */
  consistent: boolean;
  /** `null` sempre que `!consistent` — divergência bloqueia, nunca decide por maioria simples (mesmo padrão de `holistic-critique.ts`). */
  agreedOk: boolean | null;
  /** `ok`/`null` de cada repetição, na ordem em que rodaram. */
  runs: ReadonlyArray<boolean | null>;
  /** Todas as repetições marcaram o grader como não aplicável ao agent. */
  notApplicable?: true;
}

/**
 * `repetitions[i]` é o array de `GraderVerdict` da i-ésima execução do MESMO
 * prompt sobre o MESMO fixture. Agrupa por nome de grader e checa
 * consistência — nunca decide "2 de 3" (mesma disciplina de
 * `runHolisticCritique`).
 */
export function checkRepetitionConsistency(repetitions: ReadonlyArray<ReadonlyArray<GraderVerdict>>): GraderConsistency[] {
  if (repetitions.length === 0) return [];
  const names = new Set<string>();
  for (const run of repetitions) for (const v of run) names.add(v.name);

  const result: GraderConsistency[] = [];
  for (const name of [...names].sort()) {
    const perRun = repetitions.map((run) => run.find((v) => v.name === name));
    const allPresent = perRun.every((v): v is GraderVerdict => v !== undefined);
    const allEvaluable = allPresent && perRun.every((v) => v!.evaluable);
    const oks: Array<boolean | null> = perRun.map((v) => (v && v.evaluable ? (v.ok as boolean) : null));
    const consistent = allEvaluable && oks.every((ok) => ok === oks[0]);
    result.push({
      name,
      consistent,
      agreedOk: consistent ? (oks[0] as boolean) : null,
      runs: oks,
      ...(allPresent && perRun.every((v) => v!.notApplicable) ? { notApplicable: true as const } : {}),
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Comparação pareada baseline × candidato (#8143 item 3).
// ---------------------------------------------------------------------------

export type GraderRegressionVerdict = "regressed" | "improved" | "unchanged" | "inconclusive" | "not-applicable";

export interface GraderDelta {
  name: string;
  baseline: GraderConsistency | null;
  candidate: GraderConsistency | null;
  verdict: GraderRegressionVerdict;
}

/**
 * Nunca produz nota absoluta isolada — só delta sobre o MESMO fixture.
 * `inconclusive` sempre que qualquer um dos dois lados não convergiu nas
 * repetições (`!consistent`) ou o grader simplesmente não apareceu de um
 * dos dois lados.
 */
export function compareBaselineVsCandidate(
  baseline: ReadonlyArray<GraderConsistency>,
  candidate: ReadonlyArray<GraderConsistency>,
): GraderDelta[] {
  const names = new Set<string>([...baseline.map((b) => b.name), ...candidate.map((c) => c.name)]);
  const deltas: GraderDelta[] = [];
  for (const name of [...names].sort()) {
    const b = baseline.find((x) => x.name === name) ?? null;
    const c = candidate.find((x) => x.name === name) ?? null;
    let verdict: GraderRegressionVerdict;
    if (b?.notApplicable && c?.notApplicable) {
      verdict = "not-applicable";
    } else if (!b?.consistent || !c?.consistent) {
      verdict = "inconclusive";
    } else if (b.agreedOk === true && c.agreedOk === false) {
      verdict = "regressed";
    } else if (b.agreedOk === false && c.agreedOk === true) {
      verdict = "improved";
    } else {
      verdict = "unchanged";
    }
    deltas.push({ name, baseline: b, candidate: c, verdict });
  }
  return deltas;
}

// ---------------------------------------------------------------------------
// Corpo do agent — disco (candidato) e git ref (baseline/master).
// ---------------------------------------------------------------------------

/** Mesmo padrão de `distill-prompt-corrections.ts` (leitura de `social-critic.md`) — strip do frontmatter YAML, nunca reimplementado com parser próprio. */
export function stripAgentFrontmatter(md: string): string {
  return md.replace(/^---[\s\S]*?---\n/, "");
}

/** Modelo/effort declarados no frontmatter de um agent (#9003). Ausente = `undefined`, nunca string vazia. */
export interface AgentModelSpec {
  model?: string;
  effort?: string;
  /** Ferramentas do `tools:`; ausente = o replay ao vivo recusa rodar, nunca libera tudo. */
  tools?: string[];
}

/**
 * Lê `model:` e `effort:` do frontmatter YAML de um agent (parse linha a linha
 * de chaves escalares simples — o mesmo formato usado em `.claude/agents/*.md`).
 * #9003: antes o frontmatter era DESCARTADO (`stripAgentFrontmatter`) e o eval
 * rodava baseline e candidato sempre no mesmo modelo default, então uma PR que só
 * trocava `model:` passava no gate sem medir nada.
 */
export function parseAgentModelSpec(md: string): AgentModelSpec {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const spec: AgentModelSpec = {};
  if (!m) return spec;
  for (const line of m[1].split(/\r?\n/)) {
    const tools = line.match(/^tools:\s*\[?(.*?)\]?\s*$/);
    if (tools) {
      const list = tools[1].split(",").map((t) => t.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
      if (list.length > 0) spec.tools = list;
      continue;
    }
    const kv = line.match(/^(model|effort):\s*(.+?)\s*$/);
    if (!kv) continue;
    const value = kv[2].replace(/^["']|["']$/g, "");
    if (value) spec[kv[1] as "model" | "effort"] = value;
  }
  return spec;
}

/** Braço extra do eval: mesmo corpo do candidato rodado em outro modelo/effort (`--arms`, #9003). */
export interface EvalArm {
  model: string;
  effort?: string;
}

/** Parseia `--arms claude-sonnet-5:medium,claude-sonnet-5-6:low,claude-opus-5-6` (effort opcional). Lança em entrada vazia/malformada. */
export function parseArms(csv: string): EvalArm[] {
  const arms = csv
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((tok) => {
      const [model, effort, ...rest] = tok.split(":");
      if (!model || rest.length > 0 || (effort !== undefined && !effort)) {
        throw new Error(`--arms: braço malformado "${tok}" (esperado modelo[:effort])`);
      }
      return effort ? { model, effort } : { model };
    });
  if (arms.length === 0) throw new Error("--arms ficou vazio após parse");
  return arms;
}

export function readAgentModelSpecFromDisk(rootDir: string, agent: PromptEvalAgent): AgentModelSpec {
  return parseAgentModelSpec(readFileSync(resolve(rootDir, agentFileRelPath(agent)), "utf8"));
}

export function agentFileRelPath(agent: PromptEvalAgent): string {
  return `.claude/agents/${agent}.md`;
}

export function readAgentBodyFromDisk(rootDir: string, agent: PromptEvalAgent): string {
  const p = resolve(rootDir, agentFileRelPath(agent));
  return stripAgentFrontmatter(readFileSync(p, "utf8"));
}

export type GitShowFn = (args: string[], opts: { cwd: string; encoding: "utf8" }) => string;

/**
 * Lê `.claude/agents/{agent}.md` em `ref` (ex: `origin/master`) via
 * `git show ref:path` — nunca assume que o checkout local está em `ref`.
 * Lança se o `git` falhar (ref inexistente, arquivo não existia naquele
 * ref) — sem fallback silencioso pra "candidato == baseline".
 */
export function readAgentBodyAtGitRef(
  rootDir: string,
  agent: PromptEvalAgent,
  ref: string,
  execFn: GitShowFn = ((args, opts) => execFileSync("git", args, { cwd: opts.cwd, encoding: opts.encoding, windowsHide: true }) as unknown as string),
): string {
  const relPath = agentFileRelPath(agent);
  const raw = execFn(["show", `${ref}:${relPath}`], { cwd: rootDir, encoding: "utf8" });
  return stripAgentFrontmatter(raw);
}

export function readAgentModelSpecAtGitRef(
  rootDir: string,
  agent: PromptEvalAgent,
  ref: string,
  execFn: GitShowFn = ((args, opts) => execFileSync("git", args, { cwd: opts.cwd, encoding: opts.encoding, windowsHide: true }) as unknown as string),
): AgentModelSpec {
  return parseAgentModelSpec(execFn(["show", `${ref}:${agentFileRelPath(agent)}`], { cwd: rootDir, encoding: "utf8" }));
}

// ---------------------------------------------------------------------------
// Payload de input — o que o coordenador passaria em produção.
// ---------------------------------------------------------------------------

export interface ApprovedHighlightArticle {
  url: string;
  title: string;
  category?: string | null;
  summary?: string;
  score?: number | null;
  cluster_sources?: Array<{ url: string; title: string; source?: string }>;
}

interface ApprovedHighlightEntry extends Partial<ApprovedHighlightArticle> {
  article?: ApprovedHighlightArticle;
}

interface ApprovedJsonShape {
  highlights?: ApprovedHighlightEntry[];
}

/** `01-approved.json`/`01-approved-capped.json` guardam o artigo do highlight direto OU sob `.article` (mesma indireção que `scoring-features.ts::extractScoringFeatures` já trata) — nunca duas leituras divergentes do mesmo shape. */
export function readApprovedHighlight(approvedJsonPath: string, destaqueIndex: 1 | 2 | 3): ApprovedHighlightArticle {
  const parsed = JSON.parse(readFileSync(approvedJsonPath, "utf8")) as ApprovedJsonShape;
  const entry = parsed.highlights?.[destaqueIndex - 1];
  if (!entry) {
    throw new Error(`prompt-regression-eval: highlights[${destaqueIndex - 1}] ausente em ${approvedJsonPath} (destaqueIndex=${destaqueIndex})`);
  }
  const article = entry.article ?? (entry as ApprovedHighlightArticle);
  if (!article.url || !article.title) {
    throw new Error(`prompt-regression-eval: highlights[${destaqueIndex - 1}] sem url/title utilizável em ${approvedJsonPath}`);
  }
  return article;
}

export function readApprovedHighlightTitles(approvedJsonPath: string): string[] {
  const parsed = JSON.parse(readFileSync(approvedJsonPath, "utf8")) as ApprovedJsonShape;
  const entries = parsed.highlights ?? [];
  return entries.map((entry) => {
    const article = entry.article ?? (entry as ApprovedHighlightArticle);
    return article.title ?? "";
  });
}

/**
 * Payload do `writer-destaque`, com os campos que o `stage-2-run.ts` passa:
 * `destaque` é o `article` inteiro.
 */
export function buildWriterDestaqueInput(params: {
  destaqueN: 1 | 2 | 3;
  article: ApprovedHighlightArticle;
  categoryLabel: string;
  /** Títulos dos outros destaques (1 numa edição de 2). */
  peerTitles: string[];
  /** `AAMMDD` da edição, o mesmo que o `stage-2-run.ts` passa. */
  editionDate: string;
  outPathRel: string;
  imagePromptOutPathRel: string;
  /** Ausente = sem texto-fonte (#17360). */
  sourceTextPathRel?: string;
  /** Só no D1, como na produção. */
  youtubeTitleResearchPathRel?: string;
}): Record<string, unknown> {
  return {
    destaque_n: params.destaqueN,
    destaque: params.article,
    category_label: params.categoryLabel,
    peer_titles: params.peerTitles,
    edition_date: params.editionDate,
    source_url: params.article.url,
    out_path: params.outPathRel,
    image_prompt_out_path: params.imagePromptOutPathRel,
    ...(params.sourceTextPathRel ? { source_text_path: params.sourceTextPathRel } : {}),
    ...(params.youtubeTitleResearchPathRel ? { youtube_title_research_path: params.youtubeTitleResearchPathRel } : {}),
  };
}

/** Payload do `social-writer` (`## Input` do agent): só paths, sem objeto inline. */
export function buildSocialWriterInput(params: {
  approvedJsonPathRel: string;
  outDirRel: string;
  outPathRel?: string;
  /** `{d1: path, ...}`; vazio = campo omitido (#17360). */
  sourceTextPathsRel?: Record<string, string>;
  useMelhorPostPathRel?: string;
}): Record<string, unknown> {
  const sources = params.sourceTextPathsRel ?? {};
  return {
    approved_json_path: params.approvedJsonPathRel,
    out_dir: params.outDirRel,
    ...(params.outPathRel ? { out_path: params.outPathRel } : {}),
    ...(Object.keys(sources).length > 0 ? { source_text_paths: sources } : {}),
    ...(params.useMelhorPostPathRel ? { use_melhor_post_path: params.useMelhorPostPathRel } : {}),
  };
}

/**
 * Monta o prompt single-turn (`claude --print`) que reproduz o dispatch via
 * `Agent`/`Task` de dentro de uma sessão orquestradora comum: corpo do
 * agent (sem frontmatter) + o input exato que o coordenador passaria +
 * instrução de gravar nos paths indicados. `agentBody` já vem strippado
 * (`readAgentBodyFromDisk`/`readAgentBodyAtGitRef`).
 */
export function buildAgentReplayPrompt(agentBody: string, agent: PromptEvalAgent, input: Record<string, unknown>): string {
  return [
    agentBody.trim(),
    "",
    "---",
    "",
    `Acima está sua instrução completa (corpo de .claude/agents/${agent}.md, sem frontmatter). Você está sendo executado FORA da sessão orquestradora normal, num replay de avaliação de regressão de prompt (#8143) sobre um fixture de edição CONGELADO — o input abaixo reproduz o payload do coordenador, reconstruído do fixture (o que não pôde ser reconstruído foi omitido).`,
    "",
    "Input (JSON):",
    "```json",
    JSON.stringify(input, null, 2),
    "```",
    "",
    "Execute o processo descrito acima e grave o(s) arquivo(s) indicados pelos campos de path do input, relativos ao diretório de trabalho atual. Ao final, responda só com o JSON de output pedido pela sua instrução — sem texto antes ou depois.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Custo medido (#8143 — "gasto medido, não estimado", mesmo requisito do
// record-agent-costs.ts).
// ---------------------------------------------------------------------------

export interface ParsedCliUsage {
  subagent_tokens: number;
  tool_uses: number;
  duration_ms: number;
  resultText: string | null;
}

/**
 * Parseia a resposta de `callClaudeCli(..., { outputFormat: "json" })`.
 * Schema do `claude --print --output-format json` (campos best-effort,
 * tolerante a nomes ausentes — nunca fabrica número, sempre 0/null
 * explícito quando o campo não vem): `usage.{input,output,
 * cache_creation_input,cache_read_input}_tokens`, `num_turns`,
 * `duration_ms`, `result` (texto final). `null` só quando o JSON não
 * parseia — resposta malformada não vira "usage zero" silencioso, vira
 * "sem dado" explícito pro chamador decidir.
 */
export function parseClaudeCliJsonResult(raw: string): ParsedCliUsage | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const usage = (parsed.usage as Record<string, unknown> | undefined) ?? {};
  const inputTokens = Number(usage.input_tokens ?? 0) || 0;
  const outputTokens = Number(usage.output_tokens ?? 0) || 0;
  const cacheCreate = Number(usage.cache_creation_input_tokens ?? 0) || 0;
  const cacheRead = Number(usage.cache_read_input_tokens ?? 0) || 0;
  const toolUses = Number(parsed.num_turns ?? 0) || 0;
  const durationMs = Number(parsed.duration_ms ?? 0) || 0;
  const resultText = typeof parsed.result === "string" ? parsed.result : null;
  return {
    subagent_tokens: inputTokens + outputTokens + cacheCreate + cacheRead,
    tool_uses: toolUses,
    duration_ms: durationMs,
    resultText,
  };
}

/** JSON final da resposta do agent, que pode vir depois de uma frase e dentro de cerca. `null` = ilegível. */
export function parseAgentResultJson(resultText: string | null): Record<string, unknown> | null {
  if (resultText === null) return null;
  // A cerca vem primeiro (a última): a frase antes dela pode ter chave (`d{N}`).
  const fenced = [...resultText.matchAll(/```[\w-]*[ \t]*\r?\n([\s\S]*?)```/g)].map((m) => m[1]).reverse();
  for (const candidate of [...fenced, resultText]) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end < start) continue;
    try {
      return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      // tenta o próximo trecho
    }
  }
  return null;
}

/**
 * `warnings` do JSON final do agent: topo (`writer-destaque`) e `posts[]`
 * (`social-writer`). `null` = sem campo de warnings legível, que não é o mesmo
 * que zero warnings (#17360).
 */
export function extractAgentWarnings(resultText: string | null): string[] | null {
  const parsed = parseAgentResultJson(resultText);
  if (!parsed) return null;
  if (parsed.warnings === undefined && !Array.isArray(parsed.posts)) return null;
  const asList = (w: unknown): string[] =>
    (Array.isArray(w) ? w : w ? [w] : []).map((x) => (typeof x === "string" ? x : JSON.stringify(x)));
  const out = asList(parsed.warnings);
  for (const post of (Array.isArray(parsed.posts) ? parsed.posts : []) as Array<{ destaque?: unknown; warnings?: unknown } | null>) {
    for (const w of asList(post?.warnings)) out.push(`${String(post?.destaque ?? "?")}: ${w}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Execução (#8143 item 1) — impura, sempre injetável pra teste.
// ---------------------------------------------------------------------------

export interface RunAgentRepetitionsOptions {
  agent: PromptEvalAgent;
  agentBody: string;
  input: Record<string, unknown>;
  /** `cwd` da execução real — o agent grava arquivos relativos a este diretório. */
  cwd: string;
  /** Path ABSOLUTO onde o agent grava o output principal (destaque/social) — lido de volta após cada repetição. */
  producedFileAbsPath: string;
  /** Outros arquivos que o agent grava (ex.: prompt de imagem), apagados antes de cada repetição. */
  extraOutputAbsPaths?: string[];
  /**
   * Fora de `cwd`: antes de cada repetição, a saída da anterior é copiada para
   * `{archiveDirAbs}/r{índice}/` (#17441). A última fica em `cwd`.
   */
  archiveDirAbs?: string;
  /** Diretório de fixture ABSOLUTO usado pelos graders (`03-social.md`/`_internal/02-draft.md`) — normalmente igual a `cwd`. */
  editionDirForGrading: string;
  rootDir: string;
  repetitions: number;
  /** `true` (default no CLI): nunca chama `claude` de verdade — cada repetição vira uma entrada `dryRun: true` sem veredito de grader. */
  dryRun: boolean;
  model?: string;
  /** `--effort` do `claude -p` (#9003) — do frontmatter do lado avaliado ou do braço. */
  effort?: string;
  /** `--tools` do frontmatter do lado avaliado; obrigatório em execução real. */
  tools?: readonly string[];
  callClaudeCliFn?: (prompt: string, opts: ClaudeCliCallOptions) => string;
}

export interface AgentRunOutcome {
  repetitionIndex: number;
  dryRun: boolean;
  rawText: string | null;
  /**
   * `false` quando `dryRun` também é `true` (nada foi produzido, por
   * desenho), OU quando a execução real rodou sem lançar exceção mas o
   * arquivo de output esperado nunca apareceu no disco (#8168 fleet review,
   * finding crítico). Distingue "não produziu nada" de "produziu string
   * vazia legítima" — as duas eram indistinguíveis antes desta correção
   * (`rawText: ""` fabricado nos dois casos).
   */
  producedOutput: boolean;
  verdicts: GraderVerdict[];
  usage: ParsedCliUsage | null;
  /** Falha do modelo: conta contra o lado. */
  failure?: { kind: "no-file" | "max-turns" | "invalid-output" | "stop-reason"; reason: string };
  /** Motivo de a chamada não ter acontecido (cota, rede, crash do CLI): nunca conta contra o modelo. */
  notExecuted?: string;
  /** `warnings` devolvidos pelo agent; `null` = resposta sem JSON legível; ausente em dry-run (#17360). */
  agentWarnings?: string[] | null;
}

/**
 * Envelope de erro do `--output-format json`: erro de API (login, limite de uso)
 * vem com `is_error: true` e `subtype: "success"`, mesmo com saída 0.
 * Campos (`result`, `errors[]`):
 * https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage
 */
function cliErrorEnvelope(stdout: string): string | null {
  let e: { is_error?: unknown; subtype?: unknown; result?: unknown; errors?: unknown } | null;
  try {
    e = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (e?.is_error !== true || e.subtype === "error_max_turns") return null;
  const why = (typeof e.result === "string" && e.result) || (Array.isArray(e.errors) ? e.errors.join("; ") : "");
  return `is_error (subtype=${String(e.subtype ?? "?")}): ${why || "sem result nem errors"}`;
}

function cliErrorCause(err: ClaudeCliError): string {
  const envelope = cliErrorEnvelope(err.stdout);
  if (!envelope) return err.stderr || err.stdout;
  // Cada parte tem teto próprio: o relatório corta em 400 e um `errors[]` longo sumiria com o stderr.
  const cut = (t: string, max: number): string => (t.length > max ? `${t.slice(0, max)}...` : t);
  return err.stderr ? `${cut(envelope, 220)} | stderr: ${cut(err.stderr, 150)}` : envelope;
}

/**
 * Falha do MODELO declarada no envelope, qualquer que seja o `is_error` ou o
 * código de saída. `subtype: "error_max_turns"` e `stop_reason` `max_tokens`/
 * `refusal`: https://code.claude.com/docs/en/agent-sdk/agent-loop#handle-the-result
 * A doc não diz se `is_error` vem `true` nos dois `stop_reason` (não
 * confirmado), então ele não é consultado.
 */
function modelStopFailure(stdout: string): AgentRunOutcome["failure"] | null {
  let e: { subtype?: unknown; stop_reason?: unknown } | null;
  try {
    e = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (e?.subtype === "error_max_turns") return { kind: "max-turns", reason: "max-turns esgotado (error_max_turns)" };
  if (e?.stop_reason === "max_tokens" || e?.stop_reason === "refusal") {
    return { kind: "stop-reason", reason: `resposta cortada ou recusada (stop_reason=${e.stop_reason})` };
  }
  return null;
}

/** Custo de execução não aproveitada; `null` quando a resposta não traz `usage` (nunca zero inventado). */
function reportedUsage(stdout: string): ParsedCliUsage | null {
  try {
    if (!(JSON.parse(stdout) as { usage?: unknown } | null)?.usage) return null;
  } catch {
    return null;
  }
  return parseClaudeCliJsonResult(stdout);
}

/**
 * Roda `opts.repetitions` execuções do MESMO prompt (agent + input) sobre o
 * MESMO fixture. Em modo dry-run, nunca chama `callClaudeCliFn` — só monta
 * `opts.repetitions` entradas vazias, pra o chamador poder demonstrar/testar
 * o fluxo completo (contagem de repetições, shape do resultado) sem gastar
 * token nenhum (#8143 item 6).
 */
export function runAgentRepetitions(opts: RunAgentRepetitionsOptions): AgentRunOutcome[] {
  const callFn = opts.callClaudeCliFn ?? callClaudeCli;
  const outcomes: AgentRunOutcome[] = [];

  // #9043 item 6: antes, `model` ausente caía em silêncio no alias `"sonnet"` —
  // um lado sem frontmatter lido (ou sem `model:`) rodava num modelo que ninguém
  // escolheu, e baseline/candidato podiam acabar no MESMO modelo sem aviso.
  // Execução real exige modelo explícito; dry-run não chama o CLI e segue livre.
  if (!opts.dryRun && !opts.model) {
    throw new Error(
      `[prompt-regression-eval] ${opts.agent}: execução real sem modelo resolvido — passe \`model\` (frontmatter do agent ou braço \`--arms\`); nunca cai num default silencioso.`,
    );
  }

  if (!opts.dryRun && !opts.tools?.length) {
    throw new Error(
      `[prompt-regression-eval] ${opts.agent}: sem \`tools:\` no frontmatter do lado avaliado; o replay nunca libera todas as ferramentas.`,
    );
  }

  for (let i = 0; i < opts.repetitions; i++) {
    if (opts.dryRun) {
      outcomes.push({ repetitionIndex: i, dryRun: true, rawText: null, producedOutput: false, verdicts: [], usage: null });
      continue;
    }

    const prompt = buildAgentReplayPrompt(opts.agentBody, opts.agent, opts.input);
    const maxTurns = opts.agent === "writer-destaque" ? WRITER_DESTAQUE_REPLAY_MAX_TURNS : SOCIAL_WRITER_REPLAY_MAX_TURNS;
    if (i > 0 && opts.archiveDirAbs) {
      const slot = join(opts.archiveDirAbs, `r${i - 1}`);
      for (const out of [opts.producedFileAbsPath, ...(opts.extraOutputAbsPaths ?? [])]) {
        if (!existsSync(out)) continue;
        mkdirSync(slot, { recursive: true });
        copyFileSync(out, join(slot, basename(out)));
      }
    }
    // Todas as repetições usam o mesmo diretório: sem apagar, a saída da anterior
    // contaria como desta (e o agent a leria antes de regravar) (#17360).
    for (const stale of [
      opts.producedFileAbsPath,
      ...(opts.extraOutputAbsPaths ?? []),
      join(opts.editionDirForGrading, "03-social.md"),
      join(opts.editionDirForGrading, "_internal", "02-draft.md"),
    ]) {
      rmSync(stale, { force: true });
    }

    const base = { repetitionIndex: i, dryRun: false };
    let raw: string;
    try {
      raw = callFn(prompt, {
        cwd: opts.cwd,
        // #17776: o replay lê texto de artigo, sem chave no ambiente.
        env: restrictedChildEnv(process.env),
        model: opts.model,
        effort: opts.effort,
        tools: opts.tools,
        strictMcpConfig: true,
        outputFormat: "json",
        maxTurns,
      });
    } catch (err) {
      // #8405: o stderr/stdout vai para o log e para o resultado; a mensagem
      // do ClaudeCliError não ecoa o prompt.
      const cli = err instanceof ClaudeCliError ? err : null;
      const output = cli ? preview(cliErrorCause(cli), 600) : "";
      // Causa primeiro: o relatório corta o fim, e a mensagem carrega o comando inteiro (#17360).
      const message = err instanceof Error ? err.message : String(err);
      const reason = output ? `${output} | ${message}` : message;
      console.error(`[prompt-regression-eval] ${opts.agent} repetição ${i}: ${reason}`);
      const failure = cli?.maxTurnsExhausted
        ? { kind: "max-turns" as const, reason: cli.message }
        : cli ? modelStopFailure(cli.stdout) : null;
      if (cli && failure) {
        outcomes.push(failedOutcome(base, opts.agent, failure, cli.stdout));
      } else {
        outcomes.push({ ...base, rawText: null, producedOutput: false, verdicts: [], usage: cli ? reportedUsage(cli.stdout) : null, notExecuted: reason });
      }
      continue;
    }
    const stopped = modelStopFailure(raw);
    if (stopped) {
      console.error(`[prompt-regression-eval] ${opts.agent} repetição ${i}: ${stopped.reason}`);
      outcomes.push(failedOutcome(base, opts.agent, stopped, raw));
      continue;
    }
    const errorEnvelope = cliErrorEnvelope(raw);
    if (errorEnvelope) {
      console.error(`[prompt-regression-eval] ${opts.agent} repetição ${i}: ${errorEnvelope}`);
      outcomes.push({ ...base, rawText: null, producedOutput: false, verdicts: [], usage: reportedUsage(raw), notExecuted: errorEnvelope });
      continue;
    }
    const usage = parseClaudeCliJsonResult(raw);
    const agentWarnings = extractAgentWarnings(usage?.resultText ?? null);

    const producedOutput = existsSync(opts.producedFileAbsPath);
    if (!producedOutput) {
      // #8168: sem arquivo, nunca tratar como `rawText: ""` (string vazia passa
      // nos 3 graders de texto e vira "improved").
      const reason = `${opts.producedFileAbsPath} não existe no disco`;
      console.error(`[prompt-regression-eval] repetição ${i} (${opts.agent}): CLI retornou sem erro, mas ${reason}.`);
      const verdicts = runMechanicalGraders(opts.agent, null, opts.editionDirForGrading, opts.rootDir);
      outcomes.push({ ...base, rawText: null, producedOutput: false, verdicts, usage, agentWarnings, failure: { kind: "no-file", reason } });
      continue;
    }

    const rawText = readFileSync(opts.producedFileAbsPath, "utf8");
    const invalid = [
      ...(rawText.trim() ? [] : ["arquivo de saída vazio"]),
      ...(parseAgentResultJson(usage?.resultText ?? null)?.written === false ? ["o agent devolveu written: false"] : []),
      ...(opts.extraOutputAbsPaths ?? [])
        .filter((p) => !existsSync(p) || !readFileSync(p, "utf8").trim())
        .map((p) => `${basename(p)} ausente ou vazio`),
    ];
    if (invalid.length > 0) {
      const reason = invalid.join("; ");
      outcomes.push({ ...base, rawText, producedOutput: true, verdicts: missingOutputVerdicts(opts.agent, reason), usage, agentWarnings, failure: { kind: "invalid-output", reason } });
      continue;
    }
    if (opts.agent === "social-writer") {
      writeFileSync(join(opts.editionDirForGrading, "03-social.md"), wrapSocialWriterOutputForGrading(rawText), "utf8");
    } else if (opts.agent === "writer-destaque") {
      // #8168 fleet review, finding 3: escreve o fragmento produzido como `_internal/02-draft.md`
      // pra `newsletter-lint-gate-blocking` (`gradeStage2LintReport`) ter o par de arquivos que
      // exige — companion de `runSideForEdition` (`eval-prompt-regression.ts`), que deriva
      // `_internal/01-approved-capped.json` no mesmo fixture.
      mkdirSync(join(opts.editionDirForGrading, "_internal"), { recursive: true });
      writeFileSync(join(opts.editionDirForGrading, "_internal", "02-draft.md"), rawText, "utf8");
    }
    const verdicts = runMechanicalGraders(opts.agent, rawText, opts.editionDirForGrading, opts.rootDir);
    outcomes.push({ ...base, rawText, producedOutput: true, verdicts, usage, agentWarnings });
  }

  return outcomes;
}

/** Saída parcial de execução cortada nunca é avaliada. */
function failedOutcome(
  base: { repetitionIndex: number; dryRun: boolean },
  agent: PromptEvalAgent,
  failure: NonNullable<AgentRunOutcome["failure"]>,
  stdout: string,
): AgentRunOutcome {
  return {
    ...base,
    rawText: null,
    producedOutput: false,
    verdicts: missingOutputVerdicts(agent, failure.reason),
    usage: reportedUsage(stdout),
    agentWarnings: null,
    failure,
  };
}

/** Extrai só os `GraderVerdict[]` de execuções que aconteceram — dry-run e "não executado" não produzem veredito. */
export function verdictsFromOutcomes(outcomes: ReadonlyArray<AgentRunOutcome>): GraderVerdict[][] {
  return outcomes.filter((o) => !o.dryRun && !o.notExecuted).map((o) => o.verdicts);
}

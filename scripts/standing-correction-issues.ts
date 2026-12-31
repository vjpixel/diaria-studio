/**
 * standing-correction-issues.ts (#17642)
 *
 * Uma issue fixa por tipo de correção que o editor faz em quase toda edição.
 * O sinal `recurring_editor_request` só acusa o que passa da média do próprio
 * tipo (#11337), então a correção constante nunca vira issue por lá.
 *
 * Fonte: `edition-manual-edits.ts` nas últimas 10 edições até a informada.
 * Abre (ou reabre) com o grupo em >= 50% delas, comenta os exemplos de cada
 * edição e fecha com <= 20%. Entre as duas taxas nada abre nem fecha, para a
 * issue não oscilar. `wontfix`/`on-hold` numa issue fechada: não reabre.
 *
 * A issue leva `epic-guarda-chuva` para rodada autônoma não a implementar nem
 * fechar: o conserto sai em issue própria.
 *
 * Edição com outra mais nova já medida é pulada: a taxa dela é velha.
 *
 * Uso: npx tsx scripts/standing-correction-issues.ts --edition-dir {dir}/ [--dry-run] [--repo owner/name]
 * Exit 1: alguma chamada ao GitHub falhou (rodar de novo não duplica); 2: uso.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  computeEditionManualEdits,
  editionsRootOf,
  listMeasurableEditions,
  type EditionManualEdits,
  type GateName,
} from "./edition-manual-edits.ts";
import { withChangeReasons } from "./destaque-change-reason.ts";
import { defaultAlarmGhRun, maskingGhRun, type GhRunFn } from "./lib/alarm-issues.ts";
import { isTrustedCliAuthor } from "./lib/trusted-item-author.ts";
import { applyCliAction, isMainModule, parseArgs, type CliSpec } from "./lib/cli-args.ts";
import { editionAammddFromDir } from "./lib/edition-paths.ts";
import { loadSecretsOrThrow, sanitizePublic, type EnvSecrets } from "./lib/public-sanitize.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

const DEFAULT_REPO = "vjpixel/diaria-studio";
const WINDOW = 10;
/** Com menos edições medidas que isto a taxa não decide nada. */
const MIN_MEASURED = 5;
const OPEN_RATE = 0.5;
const CLOSE_RATE = 0.2;
const MAX_EXAMPLES = 8;
const EPIC_LABEL = "epic-guarda-chuva";

export type Group = "destaque" | "corpo" | "social" | "pool";

const GROUPS: Record<Group, { gates: GateName[]; title: string; artifact: string }> = {
  destaque: {
    gates: ["destaques"],
    title: "Correção constante do editor: troca ou reordena destaques",
    artifact: "`.claude/agents/scorer-select.md` e a rubrica de score",
  },
  corpo: {
    gates: ["newsletter", "destaques"],
    title: "Correção constante do editor: reescreve o corpo de destaque mantido",
    artifact: "`.claude/agents/writer-destaque.md`",
  },
  social: {
    gates: ["social", "destaques"],
    title: "Correção constante do editor: reescreve os textos de social",
    artifact: "`.claude/agents/social-writer.md` e `.claude/agents/social-curto.md`",
  },
  pool: {
    gates: ["newsletter", "stage1"],
    title: "Correção constante do editor: inclui, move ou reescreve itens do pool",
    artifact: "categorizador (#5995), ingestão de newsletters e `.claude/agents/writer-pool.md`",
  },
};

/** O que o editor mudou no grupo; `null` = edição não medida. */
export function groupChanges(e: EditionManualEdits, group: Group): string[] | null {
  if (GROUPS[group].gates.some((g) => e.gates[g].status !== "measured")) return null;
  const { destaques, newsletter, social, stage1 } = e.gates;
  if (group === "destaque") return destaques.changes.map((c) => c.detail);
  if (group === "pool") {
    return [
      // Destaque trocado por URL nova também é "inclusão" na métrica; já conta em `destaque`.
      ...(e.inclusions ?? [])
        .filter((i) => !i.section.startsWith("DESTAQUE"))
        .map((i) => `Incluído em ${i.section}: ${i.title} (${i.url})`),
      ...stage1.changes.filter((c) => c.kind === "bucket-move").map((c) => c.detail),
      // Linha INTEIRA, não a amostra do `detail`: e-mail cortado pela metade escaparia da máscara.
      ...newsletter.changes
        .filter((c) => /^(RADAR|USE MELHOR|LANÇAMENTOS?|VÍDEOS?):/.test(c.detail))
        .map((c) => c.detail.replace(/ \(ex\.: .*$/s, "") + (c.line ? ` (ex.: "${c.line}")` : "")),
    ];
  }
  if (!e.kept_destaques) return null;
  if (group === "corpo") return e.kept_destaques.body_changes.map((c) => c.detail);
  const same = new Set(e.kept_destaques.same_positions.map(String));
  return social.changes
    .map((c) => c.detail)
    .filter((d) => {
      const section = d.split(":")[0].split("/")[1] ?? "";
      const cards = /^d(\d+)-cards$/.exec(section)?.[1];
      return cards === undefined || same.has(cards);
    });
}

export interface GroupRate {
  hits: number;
  measured: number;
  rate: number;
  /** Edição → mudanças, só das edições com mudança, em ordem cronológica. */
  examples: [string, string[]][];
}

export function groupRate(series: readonly EditionManualEdits[], group: Group): GroupRate {
  const measured = series.flatMap((e): [string, string[]][] => {
    const changes = groupChanges(e, group);
    return changes === null ? [] : [[e.edition, changes]];
  });
  const examples = measured.filter(([, c]) => c.length > 0);
  return {
    hits: examples.length,
    measured: measured.length,
    rate: measured.length ? examples.length / measured.length : 0,
    examples,
  };
}

export interface ExistingIssue {
  number: number;
  author?: unknown;
  state: string;
  body?: string;
  labels?: { name: string }[];
}

export type Action = "create" | "reopen" | "comment" | "close" | "none";

export function decide(rate: GroupRate, issue: ExistingIssue | null, currentHasChange: boolean): Action {
  const known = rate.measured >= MIN_MEASURED;
  const constant = known && rate.rate >= OPEN_RATE;
  if (!issue) return constant ? "create" : "none";
  if (issue.state.toUpperCase() === "CLOSED") {
    const retired = issue.labels?.some((l) => l.name === "wontfix" || l.name === "on-hold");
    return constant && currentHasChange && !retired ? "reopen" : "none";
  }
  if (known && rate.rate <= CLOSE_RATE) return "close";
  return currentHasChange ? "comment" : "none";
}

export const issueMarker = (g: Group): string => `<!-- standing-correction: ${g} -->`;
const editionMarker = (g: Group, edition: string): string => `<!-- standing-correction-edition: ${g}:${edition} -->`;

/**
 * Texto de terceiro: sem segredo, dado pessoal, menção, marcador nem referência.
 * Sanitizar vem primeiro: a troca do `@` e o corte tirariam o e-mail do padrão da máscara.
 */
const inert = (s: string, envSecrets: EnvSecrets): string =>
  sanitizePublic(s, envSecrets)
    .replace(/\s+/g, " ")
    .replace(/<!--/g, "<! --")
    .replace(/@(?=[\p{L}\p{N}])/gu, "@\u200b")
    .replace(/#(?=\d)/g, "#\u200b")
    .replace(/github(?=\.com)/gi, "github\u200b")
    .slice(0, 400);

function exampleLines([edition, changes]: [string, string[]], envSecrets: EnvSecrets): string[] {
  const shown = changes.slice(0, MAX_EXAMPLES).map((c) => `- ${inert(c, envSecrets)}`);
  const rest = changes.length - MAX_EXAMPLES;
  return [`**${edition}**`, "", ...shown, ...(rest > 0 ? [`- e mais ${rest}`] : []), ""];
}

const rateText = (r: GroupRate): string =>
  `${r.hits} das últimas ${r.measured} edições medidas (${Math.round(r.rate * 100)}%)`;

export function issueBody(group: Group, rate: GroupRate, edition: string, envSecrets: EnvSecrets): string {
  return [
    issueMarker(group),
    editionMarker(group, edition),
    "",
    `O editor faz esta correção em ${rateText(rate)}.`,
    "",
    `**Onde mexer:** ${GROUPS[group].artifact}.`,
    "",
    "**Como esta issue funciona (#17642):** cada edição com a correção entra como comentário. " +
      `Ela fecha sozinha quando a taxa cair para ${CLOSE_RATE * 100}% ou menos. O conserto sai em issue própria, que cita esta. Fechada à mão com a taxa alta, reabre na edição seguinte; para encerrar de vez, usar \`wontfix\`.`,
    "",
    "## Exemplos recentes",
    "",
    ...rate.examples.slice(-3).flatMap((x) => exampleLines(x, envSecrets)),
    "Prioridade P2: correção constante é o que separa a #7972 do critério de feito.",
    "",
    "Refs #7972",
  ].join("\n");
}

export function commentBody(group: Group, rate: GroupRate, edition: string, envSecrets: EnvSecrets): string {
  const current = rate.examples.find(([e]) => e === edition);
  return [`Taxa: ${rateText(rate)}.`, "", ...(current ? exampleLines(current, envSecrets) : []), editionMarker(group, edition)].join("\n");
}

export interface Outcome {
  group: Group;
  action: Action | "failed";
  rate: string;
  issue?: string;
  error?: string;
}

export interface Deps {
  run?: GhRunFn;
  cwd?: string;
  envSecrets?: EnvSecrets;
  dryRun?: boolean;
}

export function reconcile(
  series: readonly EditionManualEdits[],
  edition: string,
  repo: string,
  deps: Deps = {},
): Outcome[] {
  const cwd = deps.cwd ?? process.cwd();
  const envSecrets = deps.envSecrets ?? loadSecretsOrThrow();
  const base = maskingGhRun(deps.run ?? defaultAlarmGhRun);
  const gh = (args: string[]): string => {
    const res = base(sanitizePublic(args, envSecrets), cwd);
    if (res.status !== 0) throw new Error(res.stderr.trim() || `gh ${args[0]} ${args[1]}: status ${res.status}`);
    return res.stdout.trim();
  };
  const list = (filter: string[]): ExistingIssue[] =>
    JSON.parse(
      gh(["issue", "list", "--repo", repo, "--state", "all", "--limit", "200", "--json", "number,state,body,labels,author", ...filter]),
    ) as ExistingIssue[];
  let labelled: ExistingIssue[] | undefined;
  const find = (group: Group): ExistingIssue | null => {
    // Qualquer conta pode escrever o marcador numa issue (#16481).
    const mine = (l: ExistingIssue[]) =>
      l.filter((i) => i.body?.includes(issueMarker(group)) && isTrustedCliAuthor(i.author));
    labelled ??= list(["--label", EPIC_LABEL]);
    let hits = mine(labelled);
    // A busca cobre a issue que perdeu a label; sozinha não basta, porque indexa com atraso.
    if (hits.length === 0) hits = mine(list(["--search", `"standing-correction: ${group}" in:body`]));
    return hits.find((i) => i.state.toUpperCase() === "OPEN") ?? hits[0] ?? null;
  };

  return (Object.keys(GROUPS) as Group[]).map((group): Outcome => {
    const rate = groupRate(series, group);
    const text = rateText(rate);
    try {
      const issue = find(group);
      const action = decide(rate, issue, rate.examples.some(([e]) => e === edition));
      const ref = issue ? `#${issue.number}` : undefined;
      if (deps.dryRun || action === "none") return { group, action, rate: text, issue: ref };
      if (action === "create") {
        const url = gh([
          "issue", "create", "--repo", repo,
          "--title", GROUPS[group].title,
          "--label", `enhancement,P2,${EPIC_LABEL}`,
          "--body", issueBody(group, rate, edition, envSecrets),
        ]);
        return { group, action, rate: text, issue: `#${url.split("/").pop()}` };
      }
      const n = String(issue!.number);
      if (action === "reopen") gh(["issue", "reopen", n, "--repo", repo]);
      if (action !== "close" && !issue!.labels?.some((l) => l.name === EPIC_LABEL)) {
        gh(["issue", "edit", n, "--repo", repo, "--add-label", EPIC_LABEL]);
      }
      const view = JSON.parse(gh(["issue", "view", n, "--repo", repo, "--json", "body,comments"])) as {
        body?: string;
        comments?: { body?: string }[];
      };
      const seen = [view, ...(view.comments ?? [])].some((x) => x.body?.includes(editionMarker(group, edition)));
      if (!seen) gh(["issue", "comment", n, "--repo", repo, "--body", commentBody(group, rate, edition, envSecrets)]);
      if (action === "close") gh(["issue", "close", n, "--repo", repo, "--reason", "completed"]);
      return { group, action, rate: text, issue: ref };
    } catch (err) {
      return { group, action: "failed", rate: text, error: sanitizePublic((err as Error).message, envSecrets) };
    }
  });
}

/** As últimas `WINDOW` edições medidas até `edition`, inclusive; `null` se há medida mais nova. */
export function loadSeries(editionDir: string, edition: string): EditionManualEdits[] | null {
  const all = new Map(listMeasurableEditions(editionsRootOf(editionDir)));
  all.set(edition, editionDir);
  if ([...all.keys()].some((e) => e > edition)) return null;
  return [...all.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-WINDOW)
    .map(([e, dir]) => withChangeReasons(computeEditionManualEdits(dir, e), dir));
}

const USAGE = "Uso: standing-correction-issues.ts --edition-dir DIR [--dry-run] [--repo owner/name]";

export const CLI_SPEC: CliSpec = {
  script: "scripts/standing-correction-issues.ts",
  values: ["edition-dir", "repo"],
  booleans: ["dry-run"],
  usage: USAGE,
  errorExit: 2,
};

function main(): void {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  const { values, flags } = parseArgs(argv);
  const dir = values["edition-dir"] ? resolve(values["edition-dir"]) : "";
  const edition = dir ? editionAammddFromDir(dir) : null;
  const repo = values["repo"] || DEFAULT_REPO;
  if (!edition || !existsSync(dir) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const series = loadSeries(dir, edition);
  if (series === null) {
    console.log(JSON.stringify({ edition, skipped: "há edição mais nova já medida" }));
    return;
  }
  const outcomes = reconcile(series, edition, repo, { dryRun: flags.has("dry-run") });
  console.log(JSON.stringify({ edition, dry_run: flags.has("dry-run"), outcomes }, null, 2));
  if (outcomes.some((o) => o.action === "failed")) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) main();

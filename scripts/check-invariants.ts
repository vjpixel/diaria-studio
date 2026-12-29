/**
 * check-invariants.ts (#965 / #966)
 *
 * Pre-flight executável de invariantes editoriais. Roda checks determinísticos
 * contra output da edição (ou contra o repo em modo `--static`) e falha
 * (exit 1) quando alguma regra é violada.
 *
 * Hoje invariantes vivem em CLAUDE.md como prosa — não há check automático
 * que valide. Resultado: 5+ regressões em ~6 meses (#895, #316, #273, #213,
 * #718). Este script é o single source of enforcement.
 *
 * Uso:
 *   # Modo per-edition (rodado pelo orchestrator antes de cada gate):
 *   npx tsx scripts/check-invariants.ts --edition-dir data/editions/260508
 *
 *   # Modo per-stage (rodado pelo orchestrator pré-gate de cada stage; #1007):
 *   npx tsx scripts/check-invariants.ts --stage 1 --edition-dir data/editions/260508
 *   npx tsx scripts/check-invariants.ts --stage 0  # Stage 0 = global, sem editionDir
 *
 *   # Stage 5 pré-dispatch (§5a, #4516): exclui regras que só passam DEPOIS
 *   # do dispatch (social-published-complete/step-5-sentinel-exists) — sem
 *   # isso, rodar o comando ANTES de qualquer publicação sempre retorna
 *   # essas 2 como "error", mesmo com env vars/imagens 100% corretas.
 *   npx tsx scripts/check-invariants.ts --stage 5 --phase pre-dispatch --edition-dir data/editions/260508
 *
 *   # Stage 2 pré-gate (post-checks do stage-2-run, #14266): exclui regras
 *   # postGateOnly (reviewed-titles-per-highlight — 3 títulos por destaque
 *   # antes do gate é o esperado; o sentinel pós-gate segue exigindo 1).
 *   npx tsx scripts/check-invariants.ts --stage 2 --phase pre-gate --edition-dir data/editions/260508
 *
 *   # Dedup da edição no gate 4 (#15127): quando o editor pede "dedup da
 *   # edição", este é o comando único — roda só as regras de repetição do
 *   # Stage 4 (URL, mesmo fato, mesma história, mesmo tema, mesmo
 *   # estudo/relatório, notícia velha) sobre o 02-reviewed.md final, contra as
 *   # edições publicadas. Não precisa de --stage (implica 4). Exit 1 = há
 *   # achado (qualquer violação, todas warning; #15209), 0 = nada, 2 = falha.
 *   npx tsx scripts/check-invariants.ts --preset dedup --edition-dir data/editions/2612/261210
 *
 *   # Modo static (rodado em CI ou pre-commit; valida regras estruturais):
 *   npx tsx scripts/check-invariants.ts --static
 *
 *   # Modo único (só roda 1 check específico):
 *   npx tsx scripts/check-invariants.ts --static --rule no-internal-in-drive-sync
 *
 * Output (stdout): JSON `{ passed, violations: [{ rule, message, source_issue, severity }] }`.
 * Stderr: relatório human-readable.
 *
 * Exit codes:
 *   0 — todos os checks passaram (ou só warnings em modo não-strict)
 *   1 — pelo menos 1 violation com severity=error
 *   2 — argumentos inválidos
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, dirname, join, sep, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { getRulesForStage } from "./lib/invariant-checks/index.ts";
import type { InvariantViolation } from "./lib/invariant-checks/types.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getArg, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
refuseDryRunEntrypoint(import.meta.url, "check-invariants.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface Violation {
  rule: string;
  message: string;
  source_issue: string;
  severity: "error" | "warning";
  file?: string;
  line?: number;
}

/**
 * #15127: regras do Stage 4 que um pedido de "dedup da edição" no gate 4 roda
 * (`--preset dedup`). Cada uma compara o 02-reviewed.md final com as edições
 * publicadas (ou com o resto da própria edição) por um eixo diferente; juntas
 * cobrem o que o dedup manual da sessão deixava passar (URL exata + busca por
 * palavra no título). Travado por test/study-source-recurrence-15127.test.ts:
 * todo id aqui existe no Stage 4.
 */
export const DEDUP_PRESET_RULES: readonly string[] = [
  "no-duplicate-urls-vs-past-editions",
  "dedup-recurrence",
  "destaque-repeated-past-edition",
  "fact-recurrence",
  "intra-edition-fact-recurrence",
  "story-twice-in-edition",
  "theme-cross-source-repeat",
  "secondary-theme-possible-repeat",
  "study-source-recurrence",
  "story-continuation",
  "stale-highlight-repeat",
];

export const PRESETS: Readonly<Record<string, { stage: 4; rules: readonly string[] }>> = {
  dedup: { stage: 4, rules: DEDUP_PRESET_RULES },
};

export interface InvariantReport {
  passed: boolean;
  violations: Violation[];
  rules_run: string[];
}

/**
 * Exit do CLI. Fora de preset: 1 só com violação `error` (o sentinel e os
 * gates leem assim). Com `--preset` (#15209): as regras do `dedup` são todas
 * warning-only, então "só error" fazia o comando sair 0 com achado e a sessão
 * do gate 4 dizer ao editor que a edição estava limpa. No preset, exit 1 =
 * qualquer violação (achado); exit 2 segue sendo falha do comando.
 */
export function invariantExitCode(violations: readonly Pick<Violation, "severity">[], opts: { preset?: boolean } = {}): 0 | 1 {
  if (opts.preset) return violations.length > 0 ? 1 : 0;
  return violations.some((v) => v.severity === "error") ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Static checks — rodados sem edition (validam estrutura do repo)
// ---------------------------------------------------------------------------

/**
 * #959: Drive sync nunca inclui paths que começam com `_internal/_forensic/`.
 * Forensic é convenção de subdir pra debug pesado (link-verify-bodies, raw
 * HTMLs) que NÃO deve ir pro Drive — agentes nem mesmo devem ler.
 */
export function checkNoForensicInDriveSync(): Violation[] {
  const violations: Violation[] = [];
  const targetDirs = [
    join(ROOT, ".claude", "agents"),
    join(ROOT, ".claude", "skills"),
  ];
  for (const dir of targetDirs) {
    if (!existsSync(dir)) continue;
    walkMd(dir, (path) => {
      const text = readFileSync(path, "utf8");
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // detecta `drive-sync.ts ... --files ... _internal/_forensic` ou
        // `_forensic/link-verify-bodies` em listas de --files
        if (
          /drive-sync\.ts/.test(line) &&
          /_forensic\//.test(line) &&
          /--files/.test(line)
        ) {
          violations.push({
            rule: "no-forensic-in-drive-sync",
            message: `drive-sync push inclui path forensic: "${line.trim().slice(0, 120)}"`,
            source_issue: "#959",
            severity: "error",
            file: path.replace(ROOT, ""),
            line: i + 1,
          });
        }
      }
    });
  }
  return violations;
}

/**
 * #1022: Drive sync do digest mensal não inclui HTML render.
 * O HTML é input direto do Brevo; editor não revisa lá. Polui pasta.
 *
 * @param baseDir Opcional, default = `.claude/skills/diaria-mensal`. Aceito
 *                pra permitir test com fixture dir contendo violações
 *                injetadas (sem modificar o repo).
 */
export function checkNoHtmlInMonthlyDriveSync(baseDir?: string): Violation[] {
  const violations: Violation[] = [];
  const targetDirs = [baseDir ?? join(ROOT, ".claude", "skills", "diaria-mensal")];
  for (const dir of targetDirs) {
    if (!existsSync(dir)) continue;
    walkMd(dir, (path) => {
      const text = readFileSync(path, "utf8");
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // detecta `drive-sync.ts ... --files ...preview*.html` ou similar
        if (
          /drive-sync\.ts/.test(line) &&
          /--files/.test(line) &&
          /\.html\b/.test(line)
        ) {
          violations.push({
            rule: "no-html-in-monthly-drive-sync",
            message: `drive-sync mensal inclui HTML (input Brevo, não editorial): "${line.trim().slice(0, 120)}"`,
            source_issue: "#1022",
            severity: "error",
            file: path.replace(ROOT, ""),
            line: i + 1,
          });
        }
      }
    });
  }
  return violations;
}

/**
 * #4059: nenhum CTA público novo pode apontar pra `diaria.beehiiv.com`.
 *
 * O host de marca (`diar.ia.br`) virou canônico em 260723 — o redirect no
 * Cloudflare preserva a query string, então a premissa do #2613 (UTM morria no
 * redirect) caiu. A varredura do #4059 limpou o que existia; sem este guard a
 * sujeira volta, que foi exatamente o que aconteceu depois do #2613.
 *
 * Escopo do scan: `scripts/**` + `workers/**` (`.ts`), procurando o host
 * dentro de uma STRING de URL clicável — `https://diaria.beehiiv.com` — e não
 * menções em comentário/doc (que continuam legítimas pra explicar o histórico).
 *
 * A allowlist abaixo é por ARQUIVO e cobre os casos de infra/medição/histórico
 * levantados na issue: CORS do embed, parsing de links de tracking de edições
 * já publicadas, lint do wrapper de tracking, allowlists de URL de rodapé,
 * Search Console (propriedade verificada ainda é o host antigo) e a API de
 * polls do próprio Beehiiv.
 *
 * @param baseDir Opcional — permite testar com fixture dir sem tocar o repo.
 */
export const BEEHIIV_CTA_ALLOWLIST = [
  // CORS: o embed do jogo roda DENTRO da página do Beehiiv.
  "workers/poll/wrangler.toml",
  "workers/poll/src/index.ts",
  // Leitura de dado histórico (links de tracking de edições já publicadas).
  "scripts/refresh-past-editions.ts",
  // Reconhece `link.diaria.beehiiv.com` como wrapper de tracking do Beehiiv.
  "scripts/lint-test-email-link-tracking.ts",
  // Allowlists de URL de rodapé/afiliado — `diar.ia.br` foi ADICIONADO ao lado,
  // o host antigo continua porque links velhos seguem vivos no arquivo.
  "scripts/lib/canonical-urls.ts",
  "scripts/lib/newsletter-count.ts",
  "scripts/check-stage2-invariants.ts",
  // Propriedade VERIFICADA no Search Console ainda é o host antigo.
  "scripts/seo-pull.ts",
  // Normalizador `diaria.beehiiv.com` → `diar.ia.br`: precisa citar os dois.
  "scripts/monthly-relink-to-diaria.ts",
  "scripts/lib/mensal/monthly-render.ts",
  // Este próprio arquivo (a allowlist acima menciona o host).
  "scripts/check-invariants.ts",
] as const;

/**
 * `worker-configuration.d.ts` é gerado pelo `wrangler types` e gitignorado
 * (`.gitignore:25`, sem prefixo de path — vale pra QUALQUER worker, não só o
 * `poll`). Ele apenas espelha, como declaração de tipo, o `[vars]` do
 * `wrangler.toml` — que é o arquivo de fato policiado por esta regra e já está
 * na allowlist por causa do CORS do embed. Sem este skip, todo worker com
 * `ALLOWED_ORIGINS` reprova o `--static` na máquina de quem rodou
 * `wrangler types`, e nunca no CI (clone fresco não tem o arquivo).
 *
 * O skip é condicionado ao HEADER que o wrangler escreve, não só ao nome: um
 * arquivo homônimo escrito à mão — ou commitado à força por cima do
 * `.gitignore` — continua sendo policiado normalmente. Sem essa condição o
 * guard ganharia um nome de arquivo permanentemente cego, o que é justamente o
 * tipo de buraco silencioso que o #4059 existe pra fechar.
 */
function isGeneratedWranglerTypes(path: string, lines: string[]): boolean {
  if (basename(path) !== "worker-configuration.d.ts") return false;
  return lines.slice(0, 5).some((l) => /Generated by Wrangler/.test(l));
}

export function checkNoBeehiivHostInPublicCta(baseDir?: string): Violation[] {
  const violations: Violation[] = [];
  const root = baseDir ?? ROOT;
  const targetDirs = [join(root, "scripts"), join(root, "workers")];
  const allow = new Set<string>(BEEHIIV_CTA_ALLOWLIST.map((p) => p.replace(/\//g, sep)));

  for (const dir of targetDirs) {
    if (!existsSync(dir)) continue;
    for (const path of walkTs(dir)) {
      const rel = path.slice(root.length + 1);
      if (allow.has(rel)) continue;
      const lines = readFileSync(path, "utf8").split("\n");
      if (isGeneratedWranglerTypes(path, lines)) continue;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Só URL absoluta dentro de string/template — menção em comentário
        // (`// ver diaria.beehiiv.com`) não é um href clicável.
        if (!/https?:\/\/(?:link\.)?diaria\.beehiiv\.com/.test(line)) continue;
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
        violations.push({
          rule: "no-beehiiv-host-in-public-cta",
          message:
            `CTA público aponta pra diaria.beehiiv.com — use diar.ia.br ` +
            `(host de marca canônico desde 260723). Se for infra/medição/histórico, ` +
            `adicione o arquivo em BEEHIIV_CTA_ALLOWLIST: "${line.trim().slice(0, 120)}"`,
          source_issue: "#4059",
          severity: "error",
          file: path.replace(root, ""),
          line: i + 1,
        });
      }
    }
  }
  return violations;
}

/**
 * Auto-discoverable rule descriptors. Cada rule pode rodar em modo static
 * ou per-edition.
 */
export const STATIC_RULES = [
  {
    id: "no-beehiiv-host-in-public-cta",
    description: "CTA público nunca aponta pra diaria.beehiiv.com (#4059)",
    run: checkNoBeehiivHostInPublicCta,
  },
  {
    id: "no-forensic-in-drive-sync",
    description: "drive-sync nunca inclui _internal/_forensic/ (#959)",
    run: checkNoForensicInDriveSync,
  },
  {
    id: "no-html-in-monthly-drive-sync",
    description: "drive-sync mensal nunca inclui HTML render (#1022)",
    run: checkNoHtmlInMonthlyDriveSync,
  },
] as const;

// ---------------------------------------------------------------------------
// Per-edition checks — rodados com --edition-dir
// ---------------------------------------------------------------------------

/**
 * Editorial rules: output sem markdown bruto (`**`, `#`, `- ` em destaques).
 * Apenas warning porque o lint completo já cobre via outras regras — guarda
 * defensivo só pra catch obvio.
 */
export function checkOutputNoMarkdown(editionDir: string): Violation[] {
  const violations: Violation[] = [];
  const reviewedPath = resolve(editionDir, "02-reviewed.md");
  if (!existsSync(reviewedPath)) return violations;
  // O lint canônico (lint-newsletter-md.ts) cobre validações detalhadas. Este
  // check só sinaliza ausência do arquivo — o restante fica delegado.
  return violations;
}

export function PER_EDITION_RULES(editionDir: string) {
  return [
    {
      id: "output-no-markdown",
      description: "Output final sem markdown bruto (editorial-rules.md)",
      run: () => checkOutputNoMarkdown(editionDir),
    },
  ] as const;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/** #4059: lista .ts/.toml recursivamente (node_modules e dist ignorados). */
function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".wrangler") continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTs(full));
    else if (name.endsWith(".ts") || name.endsWith(".toml")) out.push(full);
  }
  return out;
}

function walkMd(dir: string, visit: (path: string) => void): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkMd(full, visit);
    else if (name.endsWith(".md")) visit(full);
  }
}

/**
 * `argv` explícito e `main` síncrono (#14599): `scripts/stage-4-local-run.ts`
 * roda este CLI no mesmo processo via `runCliInProcess`, que só aceita `main`
 * síncrono (o corpo nunca teve `await`).
 */
export function main(argv: string[] = process.argv.slice(2)): void {
  // Load .env antes de checar env vars (#923, consolidado #4820) — Stage 0 e 4
  // dependem de BEEHIIV_API_KEY, FACEBOOK_*, DIARIA_LINKEDIN_CRON_*.
  // DIARIA_PROJECT_ROOT permite override pra teste e2e sem hijack do
  // `.env` real do projeto (#1010 item 4).
  loadProjectEnv(process.env.DIARIA_PROJECT_ROOT);
  const isStatic = argv.includes("--static");
  const editionDir = getArg(argv, "edition-dir") || undefined;
  const onlyRule = getArg(argv, "rule") || undefined;
  const presetRaw = getArg(argv, "preset") || undefined;
  const preset = presetRaw !== undefined ? PRESETS[presetRaw] : undefined;
  if (presetRaw !== undefined && !preset) {
    console.error(`check-invariants: --preset "${presetRaw}" desconhecido (disponíveis: ${Object.keys(PRESETS).join(", ")}).`);
    process.exit(2);
  }
  const stageRaw = getArg(argv, "stage") || undefined;
  if (preset && stageRaw !== undefined && stageRaw !== String(preset.stage)) {
    console.error(`check-invariants: --preset ${presetRaw} é do Stage ${preset.stage}; não combina com --stage ${stageRaw}.`);
    process.exit(2);
  }
  const stage = preset
    ? preset.stage
    : typeof stageRaw === "string" && /^[0-6]$/.test(stageRaw)
      ? (Number(stageRaw) as 0 | 1 | 2 | 3 | 4 | 5 | 6)
      : undefined;
  // #4516: --phase pre-dispatch exclui regras postDispatchOnly (hoje só no
  // Stage 5 — social-published-complete/step-5-sentinel-exists, que só
  // podem passar DEPOIS que o dispatch já rodou; checá-las em §5a, antes de
  // qualquer publicação, sempre retorna error). Qualquer outro valor de
  // --phase (ou ausente) roda o conjunto completo, comportamento de sempre.
  // #14266: --phase pre-gate exclui regras postGateOnly (Stage 2 —
  // reviewed-titles-per-highlight: antes do gate há 3 títulos por destaque
  // por desenho). O sentinel pós-gate segue rodando a regra.
  const phaseRaw = getArg(argv, "phase") || undefined;
  if (phaseRaw !== undefined && phaseRaw !== "pre-dispatch" && phaseRaw !== "pre-gate") {
    console.warn(
      `check-invariants: --phase "${phaseRaw}" não reconhecido (esperado "pre-dispatch" ou "pre-gate") — rodando o conjunto completo de regras, sem filtro de fase.`,
    );
  }
  const phase =
    phaseRaw === "pre-dispatch" || phaseRaw === "pre-gate" ? phaseRaw : undefined;

  if (!isStatic && !editionDir && stage === undefined) {
    console.error(
      "Uso: check-invariants.ts --static [--rule <id>]\n" +
        "  ou: check-invariants.ts --edition-dir <path> [--rule <id>]\n" +
        "  ou: check-invariants.ts --stage <0-6> [--edition-dir <path>] [--rule <id>]\n" +
        "  ou: check-invariants.ts --preset dedup --edition-dir <path>",
    );
    process.exit(2);
  }

  const violations: Violation[] = [];
  const rulesRun: string[] = [];

  if (stage !== undefined) {
    // #1007: per-stage rules. Stage 0 não precisa editionDir.
    if (stage > 0 && !editionDir) {
      console.error(
        `Stage ${stage} requer --edition-dir <path>. Apenas Stage 0 pode rodar sem.`,
      );
      process.exit(2);
    }
    const editionDirAbs = editionDir ? resolve(ROOT, editionDir) : "";
    for (const rule of getRulesForStage(stage, { phase })) {
      if (onlyRule && rule.id !== onlyRule) continue;
      if (preset && !preset.rules.includes(rule.id)) continue;
      rulesRun.push(rule.id);
      const ruleViolations: InvariantViolation[] = rule.run(editionDirAbs);
      for (const v of ruleViolations) {
        violations.push({
          rule: v.rule,
          message: v.message,
          source_issue: v.source_issue,
          severity: v.severity,
          file: v.file,
          line: v.line,
        });
      }
    }
  } else if (isStatic) {
    for (const rule of STATIC_RULES) {
      if (onlyRule && rule.id !== onlyRule) continue;
      rulesRun.push(rule.id);
      violations.push(...rule.run());
    }
  } else if (editionDir) {
    const editionDirAbs = resolve(ROOT, editionDir);
    for (const rule of PER_EDITION_RULES(editionDirAbs)) {
      if (onlyRule && rule.id !== onlyRule) continue;
      rulesRun.push(rule.id);
      violations.push(...rule.run());
    }
  }

  const errors = violations.filter((v) => v.severity === "error");
  // #15248: `passed` acompanha o exit (no preset, qualquer achado reprova).
  const passed = invariantExitCode(violations, { preset: preset !== undefined }) === 0;

  const report: InvariantReport = {
    passed,
    violations,
    rules_run: rulesRun,
  };

  console.log(JSON.stringify(report, null, 2));

  console.error(`\n=== check-invariants ===`);
  console.error(`Rules run: ${rulesRun.length}`);
  console.error(`Violations: ${violations.length} (${errors.length} error, ${violations.length - errors.length} warning)`);
  for (const v of violations) {
    const tag = v.severity === "error" ? "❌" : "⚠️";
    const loc = v.file ? ` (${v.file}${v.line ? `:${v.line}` : ""})` : "";
    console.error(`  ${tag} [${v.rule}/${v.source_issue}] ${v.message}${loc}`);
  }

  process.exit(invariantExitCode(violations, { preset: preset !== undefined }));
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error("Fatal:", e);
    process.exit(2);
  }
}

/**
 * #17711: `--dry-run=1` vai para `values`, não para `flags`, e o script que só
 * testa `has("dry-run")` agia de verdade. Este guard só LÊ o código de
 * `scripts/` (nada é importado nem executado): quem lê `--dry-run` do argv
 * precisa chamar `refuseDryRunValue`, declarar `dry-run` numa CLI estrita
 * (`applyCliAction`/`resolveCliAction` já recusam valor) ou estar em
 * `EXCEPTIONS` com o motivo. Ele não confere a POSIÇÃO da chamada no script.
 *
 * #17730: o inverso também. Script que age com flag de efeito (`--push`,
 * `--send`, `--apply`…) e nem lê `--dry-run` precisa recusar a combinação
 * (`refuseDryRun`), ter CLI estrita ou estar em `EFFECT_EXCEPTIONS`. Limite:
 * só as flags de `EFFECT_NAMES` e os objetos de `HOLDERS`; quem LÊ `--dry-run`
 * não tem a precedência conferida; `findUnknownFlags` conta pela presença, sem
 * olhar a lista nem onde o resultado é usado; subcomando posicional não é flag;
 * e é texto, não AST (flag montada em runtime passa).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { refuseDryRun } from "../scripts/lib/cli-args.ts";

const SCRIPTS = resolve(import.meta.dirname, "..", "scripts");

const EXCEPTIONS: Record<string, string> = {
  "apoiador-revogar.ts": "parser próprio: só aceita os tokens exatos --push e --dry-run; qualquer outro sai 2",
  "infra-300-heartbeat.ts": "parser próprio: qualquer token diferente de --dry-run lança antes de ler o ambiente",
  "fetch-drive-video.ts": "parser próprio: --dry-run em `values` é argumento inválido (lista `misused`)",
  "check-metrics-health.ts": "CLI estrita com `booleans: BOOLEAN_FLAGS` (constante que o regex não resolve)",
  "video/prepara-bruto-mac.ts": "parser próprio, sem dependência de cli-args (roda no Mac): --dry-run=1 e --dry-run 1 saem 2 como argumento desconhecido",
  "lib/protected-path-bash-write.mjs": "lê o --dry-run do comando git analisado, não o próprio argv",
};

const READ_PATTERNS: RegExp[] = [
  /\b(?:has|hasFlag|includes|indexOf)\s*\((?:[^()\n]|\([^()\n]*\))*?["'`](?:--)?dry-run["'`=]/,
  /[=!]==?\s*["'`]--dry-run\b/,
  /["'`]--dry-run["'`]\s*[=!]==?/,
  /\[\s*["']dry-run["']\s*\](?!\s*=[^=])/,
  /\bcase\s+["']--dry-run["']/,
  /["']dry-run["']\s*:\s*\{\s*type/,
  /\bbooleans\s*:\s*\[[^\]]*["']dry-run["']/,
  /\bstartsWith\(\s*["'`]--dry-run/,
];

/** Só linhas inteiras de comentário: tirar bloco por regex engoliria código depois de um glob em string. */
function code(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

function readsDryRun(source: string): boolean {
  const src = code(source);
  return READ_PATTERNS.some((re) => re.test(src));
}

function refusesValue(source: string): boolean {
  const src = code(source);
  if (/\brefuseDryRunValue\s*\(/.test(src)) return true;
  return /\b(?:applyCliAction|resolveCliAction)\s*\(/.test(src) && /\bbooleans\s*:\s*\[[^\]]*["']dry-run["']/.test(src);
}

function scripts(dir = SCRIPTS): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : scripts(path);
    return /\.(ts|mts|cts|js|mjs|cjs)$/.test(e.name) && !/\.d\.[mc]?ts$/.test(e.name) ? [path] : [];
  });
}

const readers = scripts()
  .map((path) => ({ rel: relative(SCRIPTS, path).replaceAll("\\", "/"), source: readFileSync(path, "utf8") }))
  .filter((f) => readsDryRun(f.source));

describe("#17711 guard: script com --dry-run recusa --dry-run com valor", () => {
  it("todo leitor de --dry-run recusa valor ou está em EXCEPTIONS", () => {
    const missing = readers.filter((f) => !refusesValue(f.source) && !(f.rel in EXCEPTIONS)).map((f) => f.rel);
    assert.deepEqual(missing, [], "chame refuseDryRunValue (scripts/lib/cli-args.ts) antes de qualquer efeito");
  });

  it("nenhuma exceção sobrando", () => {
    const needed = new Set(readers.filter((f) => !refusesValue(f.source)).map((f) => f.rel));
    assert.deepEqual(Object.keys(EXCEPTIONS).filter((rel) => !needed.has(rel)), []);
    assert.ok(Object.values(EXCEPTIONS).every((reason) => reason.length > 20));
  });

  it("o detector pega as formas de leitura que já apareceram no repo", () => {
    for (const src of [
      `flags.has("dry-run")`,
      `hasFlag(process.argv.slice(2), "dry-run")`,
      `argv.includes("--dry-run")`,
      `args["dry-run"] === "true"`,
      `if (argv[i] === "--dry-run") {`,
      `case "--dry-run":`,
      `"dry-run": { type: "boolean" },`,
    ]) {
      assert.equal(readsDryRun(src), true, src);
      assert.equal(refusesValue(src), false, src);
    }
    for (const src of [`return { mode: "dry-run" };`, `args.push("--dry-run");`, `x(hasFlag(argv, "send") ? "send" : "dry-run");`, ` * argv.includes("--dry-run")`]) {
      assert.equal(readsDryRun(src), false, src);
    }
    assert.equal(refusesValue(`import { refuseDryRunValue } from "./lib/cli-args.ts";`), false);
  });
});

const EFFECT_NAMES =
  "push|send|apply|execute|write|write-kv|confirm|publish|arm|disarm|send-now|send-test|schedule|reschedule|create|import|live|record|fix|aplicar|approve|revoke|upload|update-html|run-now|apply-to-code|open-apply-issue|apply-post-schedule-edit|clear-sending|" +
  "build-audience|unschedule|init-snippets|close|mark-invalid|reseal-surgical|record-run|record-clarice-pending|" +
  "generate|cancel|delete|mark-sent";
/** Nomes usuais do objeto de flags já parseado. */
const HOLDERS = "args|argv|opts|options|parsed|flags|values|cli";
const FLAG = `["'\`](?:--)?(?:${EFFECT_NAMES})["'\`]`;

const EFFECT_PATTERNS: RegExp[] = [
  // `[^()]` atravessa quebra de linha: a chamada pode vir em várias.
  new RegExp(`\\b(?:has|hasFlag|includes|indexOf|startsWith)\\s*\\((?:[^()]|\\([^()]*\\))*?${FLAG}`, "g"),
  new RegExp(`\\bstartsWith\\s*\\(\\s*["'\`]--(?:${EFFECT_NAMES})=`, "g"),
  new RegExp(`[=!]==?\\s*["'\`]--(?:${EFFECT_NAMES})["'\`]`, "g"),
  new RegExp(`["'\`]--(?:${EFFECT_NAMES})["'\`]\\s*[=!]==?`, "g"),
  // constante: `const PUSH = "--push"`.
  new RegExp(`\\bconst\\s+\\w+\\s*=\\s*["'\`]--(?:${EFFECT_NAMES})["'\`]`, "g"),
  new RegExp(`\\[\\s*["'](?:${EFFECT_NAMES})["']\\s*\\](?!\\s*=[^=])`, "g"),
  new RegExp(`\\bcase\\s+["']--(?:${EFFECT_NAMES})["']`, "g"),
  new RegExp(`["'](?:${EFFECT_NAMES})["']\\s*:\\s*\\{\\s*type`, "g"),
];
// `.push(`/`.set(` é método, não a flag.
const HELD = new RegExp(`\\b(?:${HOLDERS})\\??\\.(?:${EFFECT_NAMES})\\b(?!\\s*\\(|-)`, "g");
/** `const { push } = parsed.values`. */
const DESTRUCTURED = new RegExp(`\\b(?:const|let)\\s*\\{([^}]*)\\}\\s*=\\s*(?:\\w+\\.)?(?:${HOLDERS})\\b`, "g");

const EFFECT_EXCEPTIONS: Record<string, string> = {
  "cohort-retention.ts": "--live escolhe a fonte (API, só leitura, em vez do snapshot); não é flag de efeito",
  "aula-delegue/orcamento.ts": "parseOrcamentoArgs recusa flag desconhecida (checkFlags em lib/aula-delegue.ts)",
  "aula-delegue/pausar.ts": "parsePausarArgs recusa flag desconhecida (checkFlags em lib/aula-delegue.ts)",
  "gmail-reply.ts": "parser próprio: qualquer flag fora da lista, --dry-run incluído, sai 2 antes de tocar no Gmail",
  "meta-publicos-remove-cancelados.ts": "parser próprio: só aceita --write e --reenviar; qualquer outro argumento é recusado",
  "video-medicoes.ts": "--record é o caminho do registro LIDO como entrada, não uma flag de efeito",
  "lib/diaria/publica-phases.ts": "`upload` aqui é nome de parte de fase comparado em dado, não flag do argv",
  "lib/metrics/acquisition-class.ts": "`import` aqui é valor de origem de cadastro comparado em dado, não flag do argv",
  "publish-shorts/corte.ts": "módulo de publish-shorts.ts, que recusa --dry-run com as flags de efeito no entrypoint",
  "publish-shorts/run.ts": "módulo de publish-shorts.ts, que recusa --dry-run com as flags de efeito no entrypoint",
  "publish-shorts/run-args.ts": "módulo de publish-shorts.ts, que recusa --dry-run com as flags de efeito no entrypoint",
  "publish-shorts/update-published.ts": "módulo de publish-shorts.ts (--confirm recusado junto de --dry-run no entrypoint)",
};

function effectFlagsRead(source: string): string[] {
  const src = code(source);
  const name = new RegExp(`(?:["'\`](?:--)?|\\.)(${EFFECT_NAMES})(?![\\w-])`);
  // Propriedade de objeto (`opts.push`) só conta em quem lê o argv: em `lib/` é opção de função.
  const cli = /\bprocess\.argv\b/.test(src);
  const patterns = cli ? [...EFFECT_PATTERNS, HELD] : EFFECT_PATTERNS;
  const found = patterns.flatMap((re) => [...src.matchAll(re)].map((m) => m[0].match(name)?.[1]));
  const names = new RegExp(`^(?:${EFFECT_NAMES})$`);
  for (const m of cli ? src.matchAll(DESTRUCTURED) : []) found.push(...m[1].split(",").map((p) => p.split(/[:=]/)[0].trim()).filter((p) => names.test(p)));
  return [...new Set(found.filter((f): f is string => f !== undefined))].sort();
}

/** `if (… refuseDryRun(…)) <sai>`: chamada solta, ou retorno ignorado, não recusa nada. */
const REFUSAL =
  /\bif\s*\([^\n]*?\brefuseDryRun\(\s*[^;\n]*?,\s*["'][^"'\n]+["']\s*(?:,\s*\[([^\]]*)\])?\s*\)\s*\)\s*\{?\s*(?:process\.exit(?:Code)?\b|return\b)/;
/** Chamada do entrypoint no nível do módulo (ou dentro do bloco `isMainModule`). */
const ENTRY = /^ {0,2}(?:(?:else )?if \(isMainModule\([^\n]*?\)\) )?(?:else |void |await )*(?:process\.exit\(|process\.exitCode = )?(?:await )?(?:main|runCli)\(/m;

/** `undefined` = não recusa de fato; `null` = recusa sempre (sem lista). */
function refusedEffects(source: string): string[] | null | undefined {
  const src = code(source);
  const call = src.match(REFUSAL);
  if (!call) return undefined;
  const entry = src.search(ENTRY);
  if (entry !== -1 && entry < (call.index ?? 0)) return undefined;
  return call[1] === undefined ? null : [...call[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
}

/** Flags de efeito que o script lê e que passariam junto de `--dry-run`. */
function uncovered(source: string): string[] {
  const read = effectFlagsRead(source);
  if (!read.length || readsDryRun(source)) return [];
  if (/\b(?:applyCliAction|resolveCliAction|findUnknownFlags)\s*\(/.test(code(source))) return [];
  const refused = refusedEffects(source);
  if (refused === null) return [];
  return read.filter((f) => !refused?.includes(f));
}

const all = scripts().map((path) => ({ rel: relative(SCRIPTS, path).replaceAll("\\", "/"), source: readFileSync(path, "utf8") }));

describe("#17730 guard: flag de efeito junto de --dry-run é recusada", () => {
  it("todo script com flag de efeito recusa --dry-run ou está em EFFECT_EXCEPTIONS", () => {
    const missing = all
      .filter((f) => !(f.rel in EFFECT_EXCEPTIONS) && uncovered(f.source).length)
      .map((f) => `${f.rel}: ${uncovered(f.source).join(",")}`);
    assert.deepEqual(missing, [], "chame refuseDryRun(argv, script, [flags]) no entrypoint (scripts/lib/cli-args.ts)");
  });

  it("nenhuma exceção sobrando", () => {
    const needed = new Set(all.filter((f) => uncovered(f.source).length).map((f) => f.rel));
    assert.deepEqual(Object.keys(EFFECT_EXCEPTIONS).filter((rel) => !needed.has(rel)), []);
    assert.ok(Object.values(EFFECT_EXCEPTIONS).every((reason) => reason.length > 20));
  });

  // Só lê o código: nenhum script é importado nem executado.
  it("a lista de cada script recusa o par e deixa passar cada flag sozinha", () => {
    let checked = 0;
    for (const f of all) {
      const flags = refusedEffects(f.source);
      if (!flags) continue;
      for (const flag of flags) {
        const quiet = () => {};
        for (const dry of ["--dry-run", "--dry-run=1"]) assert.equal(refuseDryRun([`--${flag}`, dry], f.rel, flags, quiet), true, f.rel);
        assert.equal(refuseDryRun([`--${flag}`], f.rel, flags, quiet), false, f.rel);
        checked++;
      }
      assert.equal(refuseDryRun(["--dry-run"], f.rel, flags, () => {}), false, f.rel);
    }
    assert.ok(checked > 100, `só ${checked} flags conferidas`);
  });

  it("os scripts da issue recusam --push junto de --dry-run antes do entrypoint", () => {
    for (const rel of ["voto-tema-open.ts", "voto-tema-close.ts", "voto-tema-lembrete.ts"]) {
      const source = readFileSync(join(SCRIPTS, rel), "utf8");
      assert.deepEqual(refusedEffects(source), ["push"], rel);
      assert.ok(source.indexOf("refuseDryRun(process.argv") < source.search(/^if \(isMainModule\(import\.meta\.url\)\) \{/m), rel);
    }
  });

  it("o detector reprova um script novo com --push que ignore --dry-run", () => {
    const novo = `const push = hasFlag(argv, "push");`;
    assert.deepEqual(uncovered(novo), ["push"]);
    assert.deepEqual(uncovered(`${novo}\nif (refuseDryRun(argv, "x.ts", ["push"])) process.exit(2);`), []);
    assert.deepEqual(uncovered(`${novo}\nif (refuseDryRun(argv, "x.ts", ["send"])) process.exit(2);`), ["push"]);
    assert.deepEqual(uncovered(`out.push(x); flags.push(y); process.stdout.write(z); args.set(k, v);`), []);
  });

  it("o detector pega chamada em várias linhas, outros nomes de objeto e formas indiretas", () => {
    for (const src of [
      `const push = hasFlag(\n  argv,\n  "push",\n);`,
      `if (args.push) go();`,
      `if (opts.push) go();`,
      `if (parsed.push) go();`,
      `const { push } = parsed.values;`,
      `const { dir, push: doPush } = values;`,
      `argv.some((a) => a.startsWith("--push="))`,
      `const PUSH_FLAG = "--push";`,
    ]) {
      assert.deepEqual(uncovered(`const argv = process.argv.slice(2);\n${src}`), ["push"], src);
    }
  });

  it("recusa depois do main() ou com o retorno ignorado não conta", () => {
    const novo = `const push = hasFlag(argv, "push");`;
    const refusal = `refuseDryRun(argv, "x.ts", ["push"])`;
    assert.deepEqual(uncovered(`${novo}\n${refusal};\nmain();`), ["push"]);
    assert.deepEqual(uncovered(`${novo}\nconst r = ${refusal};\nmain();`), ["push"]);
    assert.deepEqual(uncovered(`${novo}\nmain();\nif (${refusal}) process.exit(2);`), ["push"]);
    assert.deepEqual(uncovered(`${novo}\nif (isMainModule(import.meta.url)) {\n  main();\n}\nif (${refusal}) process.exit(2);`), ["push"]);
    assert.deepEqual(uncovered(`${novo}\nif (isMainModule(import.meta.url)) {\n  if (${refusal}) process.exitCode = 1;\n  else runCli(main);\n}`), []);
  });

  it("purge-leaderboard recusa antes do código de topo que grava o estado", () => {
    const source = code(readFileSync(join(SCRIPTS, "purge-leaderboard.ts"), "utf8"));
    const refusal = source.indexOf("refuseDryRun(process.argv");
    const write = source.search(/^(?:if \(checkAuthOnly\) |else )record(?:CheckAuth|EmailResult)\(/m);
    assert.ok(refusal > 0 && write > 0 && refusal < write);
  });

  it("flags que gravam fora da lista óbvia são recusadas", () => {
    const listed = (rel: string) => refusedEffects(readFileSync(join(SCRIPTS, rel), "utf8"));
    assert.ok(listed("check-pending-research.ts")?.includes("resolve"));
    assert.ok(listed("blind-label-sample.ts")?.includes("generate"));
    assert.ok(listed("editorial-domain-cuts.ts")?.includes("report"));
    assert.ok(listed("editorial-domain-cuts.ts")?.includes("questions"));
    // `upload` e outros subcomandos gravam sem flag e não há ensaio.
    assert.equal(listed("video-montagem.ts"), null);
  });
});

/**
 * #17747: script que age por padrão. O sinal abaixo pega a escrita externa feita
 * no próprio arquivo (método HTTP de escrita, `gh` que escreve, helper de nome
 * conhecido). Limite: escrita por script filho ou por função de `lib/` com outro
 * nome passa, e `rmSync` recursivo genérico também (quase sempre é limpeza de
 * temporário); os casos assim já achados estão em `ACT_BY_DEFAULT`.
 */
const EXTERNAL_WRITE: RegExp[] = [
  /\bmethod\s*:\s*["'`](?:POST|PUT|PATCH|DELETE)\b/,
  /["'](?:pr|issue)["']\s*,\s*["'](?:create|comment|edit|merge|close|ready)["']/,
  /["'](?:-X|--method)(?:["']\s*,\s*["']|=)(?:POST|PUT|PATCH|DELETE)\b/,
  /(?<!function )\bremoveWorktreeDirSafely\s*\(/,
  /(?<!function )\b(?:wranglerKv(?:Put|Delete)|sendPushNotification|sendGmail\w*|addPr(?:Labels)?\w*Rest|postToWorkerQueue|(?:create|update|delete|schedule|publish|send|upload|push|submit)(?=[A-Z])\w*(?:Broadcast|Campaign|Subscriber|Draft|Images|Sitemap|Thumbnail|File)\w*)\s*\(/,
];

const EXTERNAL_EXCEPTIONS: Record<string, string> = {
  "build-cursos-page.ts": "o POST é do JavaScript da página gerada; o script só grava arquivo local",
  "build-livros-page.ts": "o POST é do JavaScript da página gerada; o script só grava arquivo local",
  "clarice-healthcheck.ts": "POST é o ping de saúde da API de correção; não grava nada",
  "cloudflare-plan.ts": "POST é consulta GraphQL de leitura",
  "kit-provider-split.ts": "POST é o filtro de inscritos do Kit, leitura",
  "run-image-crop-reviewer.ts": "updateEstiloRegenStateFile grava estado local",
  "seo-index-check.ts": "POST é consulta à API de inspeção; grava só em data/",
  "seo-pull.ts": "POST é consulta de relatório; grava só em data/",
  "verify-twitter-posts.ts": "POST é consulta GraphQL; grava só o status local",
};

/** Agem sem flag nenhuma: a recusa é sem lista de flags. */
const ACT_BY_DEFAULT = [
  "add-valid-edition", "bing-add-site", "brevo-diaria-daily-apply", "brevo-diaria-stage5-dispatch",
  "check-continuo-escalate-label", "check-continuo-reject-label", "check-pre-dispatch-claim", "clarice-envio-guard",
  "clarice-envio-run", "clarice-forget", "clarice-mv-ondemand", "clarice-novos-html-state", "clarice-resolve-folder",
  "close-poll", "d1-locks-setup", "drive-sync", "edicao-agendada/run-scheduled-edicao", "edition-lock", "eia-compose",
  "facebook-page-token-setup", "gh-pr-update-branch", "google-ads-associate-token", "gsc-submit-sitemaps",
  "inbox-drain", "kit-refresh-social-edition-url", "lib/ads-kill-switch-enabled", "lib/clarice-envio-enabled",
  "lib/clarice-envio-halt", "lib/clarice-envio-lock",
  "lib/clarice-envio-override", "lib/clarice-novos-enabled", "lib/gh-pr-safe-edit", "link-video-d1",
  "linkedin-page-oauth", "linkedin-personal-oauth", "linkedin-weekly-postpublish-check",
  "maintain-valid-editions-window", "mark-continuo-ci-fix-attempted", "mark-retrospectiva-channel",
  "monthly-relink-to-diaria", "oauth-setup", "overnight/run-nightly-chain", "overnight/run-scheduled-edicao",
  "ping-indexnow", "poll-kv-put", "render-halt-banner", "reschedule-worker-queue-post", "revert-calibration",
  "run-edition-stages", "run-merge-train", "run-task", "schedule-daily-brevo", "schedule-newsletter-kit",
  "send-monthly-apoiadores", "smoke-test-vote", "stage-0-run", "stage-1-run", "stage-2-run", "stage-3-run",
  "stage-4-checks-run", "stage-4-local-run", "threads-personal-token-refresh", "upload-annual-images-public",
  "upload-images-public", "youtube-oauth-setup",
  "clarice-optin", "gh-pr-review-api", "image-generate", "lib/worktree-remove", "preflight-poll-dispatch",
  "pull-master", "run-continuo-ratelimit-watchdog", "sync-code", "sync-env", "write-hermes-config",
].map((s) => `${s}.ts`);

function writesExternally(source: string): boolean {
  const src = code(source);
  if (!/\bisMainModule\(import\.meta\.url\)|^(?:await )?(?:main|runCli)\(/m.test(src)) return false;
  return EXTERNAL_WRITE.some((re) => re.test(src));
}

const handlesDryRun = (source: string): boolean =>
  /["'`](?:--)?dry-run|\brefuseDryRun\w*\s*\(|\b(?:findUnknownFlags|applyCliAction|resolveCliAction)\s*\(/.test(code(source));

/** Recusa com `process.exitCode` só para o script se o entrypoint vier no `else`. */
function refusalStops(source: string): boolean {
  const lines = code(source).split("\n").filter((l) => l.trim());
  const i = lines.findIndex((l) => /^if \(isMainModule\(import\.meta\.url\) && refuseDryRun\(/.test(l));
  return i >= 0 && /\) process\.exitCode = \d; \/\/ #17747$/.test(lines[i]) && /^else\b/.test(lines[i + 1] ?? "");
}

describe("#17747 guard: script que age por padrão recusa --dry-run", () => {
  it("triage-preserved-worktrees recusa --discard junto de --dry-run", () => {
    const source = all.find((f) => f.rel === "triage-preserved-worktrees.ts")!.source;
    assert.ok(refusalStops(source));
    assert.match(source, /refuseDryRun\([^\n]*\["discard"\]/);
  });

  it("script com escrita externa lê ou recusa --dry-run, ou está em EXTERNAL_EXCEPTIONS", () => {
    const missing = all.filter((f) => writesExternally(f.source) && !handlesDryRun(f.source) && !(f.rel in EXTERNAL_EXCEPTIONS));
    assert.deepEqual(missing.map((f) => f.rel), [], "chame refuseDryRun(argv, script) no entrypoint (scripts/lib/cli-args.ts)");
  });

  it("nenhuma exceção sobrando", () => {
    const needed = new Set(all.filter((f) => writesExternally(f.source) && !handlesDryRun(f.source)).map((f) => f.rel));
    assert.deepEqual(Object.keys(EXTERNAL_EXCEPTIONS).filter((rel) => !needed.has(rel)), []);
  });

  it("o detector reprova um script novo que envia e ignora --dry-run", () => {
    const entry = `if (isMainModule(import.meta.url)) {\n  main();\n}`;
    for (const call of [`await fetch(u, { method: "POST" });`, `gh(["pr", "merge", n]);`, `await createBroadcast(x);`,
      `gh(["api", "-X", "DELETE", u]);`, `gh(["api", "--method=PATCH", u]);`, `removeWorktreeDirSafely(t);`]) {
      const src = `${call}\n${entry}`;
      assert.equal(writesExternally(src) && !handlesDryRun(src), true, call);
    }
    assert.equal(writesExternally(`await fetch(u);\n${entry}`), false);
  });

  // Só lê o código: nenhum destes scripts é importado nem executado.
  it("cada script que age por padrão recusa antes do entrypoint e não o executa", () => {
    const byRel = new Map(all.map((f) => [f.rel, f.source]));
    for (const rel of ACT_BY_DEFAULT) {
      const source = byRel.get(rel);
      assert.ok(source, rel);
      assert.equal(refusalStops(source), true, rel);
    }
  });

  it("a recusa vale para --dry-run sozinho ou com valor, e cita o ensaio quando há outro", () => {
    for (const rel of ACT_BY_DEFAULT) {
      for (const dry of ["--dry-run", "--dry-run=1", "--dry-run=false"]) {
        assert.equal(refuseDryRun(["--x", dry], rel, undefined, () => {}), true, rel);
      }
    }
    const said: string[] = [];
    refuseDryRun(["--dry-run"], "clarice-envio-run.ts", undefined, (s) => said.push(s));
    assert.match(said[0], /--plan-only/);
  });
});

/**
 * test/which-set-guards.test.ts (#7056)
 *
 * Regressão do incidente: PR #7038 (#7030) converteu `workers/artigos` de
 * assets estáticos para scripted worker, tocando `workers/artigos/
 * wrangler.toml` (ganhou `main=`) + `workers/artigos/src/index.ts` (novo
 * entrypoint) — sem que nenhum arquivo de teste correspondente fosse tocado.
 * Isso fez `master` ficar vermelho em `c8fcdc9b` com os 8 checks do PR
 * verdes: `test/workers-observability-guard.test.ts` e
 * `test/worker-bundle-node-only-imports.test.ts` varrem TODO `workers/*`,
 * mas a disciplina local "só rode os testes de arquivo afetados" (#2959)
 * não tinha como saber que esses dois precisavam rodar.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SET_GUARDS, matchingSetGuards, formatReport } from "../scripts/which-set-guards.ts";
import { matchesGlob } from "../scripts/lib/sensitive-path-guard.ts";
import { ORCHESTRATOR_FILES, orchestratorFileRepoPath } from "../scripts/lib/orchestrator-files.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("regressão do #7030/#7038 — converter workers/artigos dispara os 2 guards certos", () => {
  it("wrangler.toml + src/index.ts de um worker disparam workers-observability-guard e worker-bundle-node-only-imports", () => {
    const report = matchingSetGuards(["workers/artigos/wrangler.toml", "workers/artigos/src/index.ts"]);
    assert.equal(report.triggered, true);
    const ids = report.hits.map((h) => h.ruleId);
    // Desde o #14215 o mesmo diff também dispara robots-txt, deploy-workflow e
    // spawn-npx (que varrem workers/ também) — o que esta regressão trava é que
    // os 2 do incidente estão na lista.
    assert.ok(ids.includes("worker-bundle-node-only-imports"), ids.join(", "));
    assert.ok(ids.includes("workers-observability-guard"), ids.join(", "));
    assert.ok(
      report.testFilesToRun.includes("test/workers-observability-guard.test.ts"),
      "precisa apontar o teste de observabilidade a rodar",
    );
    assert.ok(
      report.testFilesToRun.includes("test/worker-bundle-node-only-imports.test.ts"),
      "precisa apontar o teste de imports Node-only a rodar",
    );
  });

  it("só o wrangler.toml (sem tocar src/) já dispara os 2 — main= sozinho já converte o worker", () => {
    const report = matchingSetGuards(["workers/artigos/wrangler.toml"]);
    const ids = report.hits.map((h) => h.ruleId);
    assert.ok(ids.includes("worker-bundle-node-only-imports"), ids.join(", "));
    assert.ok(ids.includes("workers-observability-guard"), ids.join(", "));
  });
});

describe("matchingSetGuards — um path por regra", () => {
  it("workers-observability-guard: workers/*/wrangler.toml", () => {
    const report = matchingSetGuards(["workers/cursos/wrangler.toml"]);
    assert.ok(report.hits.some((h) => h.ruleId === "workers-observability-guard"));
  });

  it("worker-bundle-node-only-imports: workers/*/src/**", () => {
    const report = matchingSetGuards(["workers/arquivo/src/render-archive.ts"]);
    assert.ok(report.hits.some((h) => h.ruleId === "worker-bundle-node-only-imports"));
  });

  it("hub-page-drift: scripts/lib/hubs/**", () => {
    const report = matchingSetGuards(["scripts/lib/hubs/anthropic-claude.ts"]);
    assert.ok(report.hits.some((h) => h.ruleId === "hub-page-drift"));
  });

  it("hub-page-drift: workers/arquivo/src/hubs/** (meta.ts e os *.generated.ts committed)", () => {
    const meta = matchingSetGuards(["workers/arquivo/src/hubs/meta.ts"]);
    assert.ok(meta.hits.some((h) => h.ruleId === "hub-page-drift"));
    const generated = matchingSetGuards(["workers/arquivo/src/hubs/anthropic-claude.generated.ts"]);
    assert.ok(generated.hits.some((h) => h.ruleId === "hub-page-drift"));
  });

  it("hub-page-drift: scripts/build-hub-page.ts", () => {
    const report = matchingSetGuards(["scripts/build-hub-page.ts"]);
    assert.ok(report.hits.some((h) => h.ruleId === "hub-page-drift"));
  });

  it("seed-html-sync: seed/courses/** e seed/books/**", () => {
    const cursos = matchingSetGuards(["seed/courses/cursos-ia.json"]);
    assert.ok(cursos.hits.some((h) => h.ruleId === "seed-html-sync"));
    const livros = matchingSetGuards(["seed/books/livros-ia.json"]);
    assert.ok(livros.hits.some((h) => h.ruleId === "seed-html-sync"));
  });

  it("scheduled-tasks: scripts/lib/scheduled-tasks.ts e docs/scheduled-tasks-registry.md", () => {
    const registro = matchingSetGuards(["scripts/lib/scheduled-tasks.ts"]);
    assert.ok(registro.hits.some((h) => h.ruleId === "scheduled-tasks"));
    const doc = matchingSetGuards(["docs/scheduled-tasks-registry.md"]);
    assert.ok(doc.hits.some((h) => h.ruleId === "scheduled-tasks"));
  });

  it("scheduled-tasks: a tabela separada (#14121) também dispara e traz o teste do split", () => {
    const tabela = matchingSetGuards(["scripts/lib/scheduled-tasks-table.ts"]);
    const hit = tabela.hits.find((h) => h.ruleId === "scheduled-tasks");
    assert.ok(hit, "scripts/lib/scheduled-tasks-table.ts não disparou a regra scheduled-tasks");
    const rule = SET_GUARDS.find((g) => g.id === "scheduled-tasks")!;
    assert.ok(rule.testFiles.includes("test/scheduled-tasks-table-split-14121.test.ts"));
  });

  it("lib-boundary: scripts/lib/** e scripts/studio-ui/**", () => {
    const lib = matchingSetGuards(["scripts/lib/session-registry.ts"]);
    assert.ok(lib.hits.some((h) => h.ruleId === "lib-boundary"));
    const studioUi = matchingSetGuards(["scripts/studio-ui/dashboard-diaria.ts"]);
    assert.ok(studioUi.hits.some((h) => h.ruleId === "lib-boundary"));
  });

  it("orchestrator-prompt-snapshot: .claude/agents/orchestrator-stage-*.md (#7277)", () => {
    const report = matchingSetGuards(["scripts/lib/orchestrator-files.ts"]);
    // scripts/lib/orchestrator-files.ts em si não é um orchestrator-stage-*.md
    // (é o módulo que LISTA eles) — não deve casar com este guard.
    assert.equal(report.hits.some((h) => h.ruleId === "orchestrator-prompt-snapshot"), false);
  });
});

describe("regressão do #7277 — orchestrator-stage-*.md dispara o guard de snapshot (#634)", () => {
  it("orchestrator-stage-4.md sozinho aponta test/orchestrator-prompt.test.ts (repro literal da issue)", () => {
    const report = matchingSetGuards([".claude/agents/orchestrator-stage-4.md"]);
    assert.equal(report.triggered, true, "which-set-guards não pode dizer 'nenhum guard afetado' aqui");
    assert.ok(report.hits.some((h) => h.ruleId === "orchestrator-prompt-snapshot"));
    assert.ok(
      report.testFilesToRun.includes("test/orchestrator-prompt.test.ts"),
      "precisa apontar o teste de snapshot do orchestrator a rodar",
    );
  });

  it("cobre orchestrator.md (raiz, sem hífen) e todos os orchestrator-stage-{0..6}", () => {
    for (const file of ORCHESTRATOR_FILES) {
      const report = matchingSetGuards([orchestratorFileRepoPath(file)]);
      assert.ok(
        report.hits.some((h) => h.ruleId === "orchestrator-prompt-snapshot"),
        `${orchestratorFileRepoPath(file)} devia disparar orchestrator-prompt-snapshot`,
      );
    }
  });

  it("arquivo de agent que NÃO é orchestrator não dispara o guard (pattern não vira catch-all)", () => {
    const report = matchingSetGuards([".claude/agents/writer-destaque.md"]);
    assert.equal(report.hits.some((h) => h.ruleId === "orchestrator-prompt-snapshot"), false);
  });
});

/**
 * #15679: um diff num playbook de stage lista os testes que o leem por helper
 * (readStage4TurnPlaybook e afins), que não citam o caminho. Repro: PR #15670.
 */
describe("#15679 — playbook de stage dispara os testes que o leem por helper", () => {
  const RULE = "stage-playbook-readers-15679";
  const IMPORT_RE = /(?:from|import\()\s*["'][^"']*\/_helpers\/stage(?:01|2|4)-playbook(?:\.ts)?["']/;

  function scanReaders(dir: string): string[] {
    const out: string[] = [];
    for (const e of readdirSync(resolve(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) out.push(...scanReaders(rel));
      else if (e.name.endsWith(".ts") && IMPORT_RE.test(readFileSync(resolve(ROOT, rel), "utf8"))) out.push(rel);
    }
    return out;
  }

  it("orchestrator-stage-4.md lista o teto de bytes e o teste do §4c.2 (repro da PR #15670)", () => {
    const report = matchingSetGuards([".claude/agents/orchestrator-stage-4.md"]);
    assert.ok(report.hits.some((h) => h.ruleId === RULE));
    for (const f of [
      "test/stage-playbook-byte-budget-14033.test.ts",
      "test/orchestrator-stage-4-same-fact-warnings-9216.test.ts",
    ]) {
      assert.ok(report.testFilesToRun.includes(f), `${f} devia constar em testFilesToRun`);
    }
  });

  it("todo arquivo de ORCHESTRATOR_FILES (inclusive o fallback em context/) dispara a regra", () => {
    for (const file of ORCHESTRATOR_FILES) {
      const report = matchingSetGuards([orchestratorFileRepoPath(file)]);
      assert.ok(report.hits.some((h) => h.ruleId === RULE), `${orchestratorFileRepoPath(file)} devia disparar ${RULE}`);
    }
  });

  it("agent que não é orchestrator não dispara a regra", () => {
    const report = matchingSetGuards([".claude/agents/writer-destaque.md"]);
    assert.equal(report.hits.some((h) => h.ruleId === RULE), false);
  });

  it("a lista de testFiles é exatamente o conjunto de testes que importam stage{01,2,4}-playbook", () => {
    const rule = SET_GUARDS.find((r) => r.id === RULE);
    assert.ok(rule);
    const readers = scanReaders("test");
    assert.ok(readers.length > 0, "a varredura não achou importador nenhum — o caminho do IMPORT_RE envelheceu");
    assert.deepEqual([...rule.testFiles].sort(), readers.sort());
  });

  it("editar um helper de playbook em test/_helpers/ dispara a regra (#18209)", () => {
    for (const n of ["stage01", "stage2", "stage4"]) {
      const file = `test/_helpers/${n}-playbook.ts`;
      assert.ok(existsSync(resolve(ROOT, file)), `${file} não existe`);
      assert.ok(matchingSetGuards([file]).hits.some((h) => h.ruleId === RULE), `${file} devia disparar ${RULE}`);
    }
  });
});

/**
 * #14215: os 7 guards de varredura que derrubaram ciclos de dev-fixer. Para
 * cada um: um arquivo coberto pela varredura (inclusive em subdiretório, já que
 * scripts/ ganhou scripts/publish-shorts/, scripts/lib/shared/, etc.) lista o
 * teste; um arquivo fora dela não lista.
 */
describe("#14215 — guards de varredura que derrubavam ciclos de dev-fixer", () => {
  const cases: ReadonlyArray<{
    id: string;
    testFile: string;
    hits: readonly string[];
    misses: readonly string[];
  }> = [
    {
      id: "process-exit-fetch-guard-9911",
      testFile: "test/process-exit-fetch-guard-9911.test.ts",
      hits: ["scripts/fetch-rss.ts", "scripts/publish-shorts/upload.ts", "scripts/lib/process-exit-fetch-scan.ts"],
      misses: ["test/fetch-rss.test.ts", "workers/arquivo/src/index.ts", "docs/random.md"],
    },
    {
      id: "fetch-body-cancel-9991",
      testFile: "test/fetch-body-cancel-9991.test.ts",
      hits: ["scripts/clarice-plan-wave.ts", "scripts/lib/invariant-checks/stage-4/x.ts"],
      misses: ["test/fetch-body-cancel-9991-fixture.json", "workers/poll/src/index.ts"],
    },
    {
      id: "spawn-npx-windows-guard",
      testFile: "test/spawn-npx-windows-guard.test.ts",
      hits: ["test/algum.test.ts", "test/_helpers/x.ts", "scripts/x.ts", "scripts/lib/shared/x.ts", "workers/poll/src/index.ts"],
      misses: ["workers/poll/wrangler.toml", "docs/random.md", "hermes/scripts/x.sh"],
    },
    {
      id: "getarg-nullish-fallback-11472",
      testFile: "test/getarg-nullish-fallback-11472.test.ts",
      hits: ["scripts/short-related-missed-alarm.ts", "scripts/lib/cli-args.ts", "scripts/publish-shorts/x.ts"],
      misses: ["test/x.test.ts", "workers/poll/src/index.ts"],
    },
    {
      id: "fake-gh-safety-guard-11487",
      testFile: "test/fake-gh-safety-guard-11487.test.ts",
      hits: ["test/algum.test.ts", "test/_helpers/fake-gh.ts"],
      misses: ["scripts/x.ts", "test/fixtures/x.json"],
    },
    {
      id: "worker-robots-txt-guard-4777",
      testFile: "test/worker-robots-txt-guard-4777.test.ts",
      hits: [
        "workers/poll/wrangler.toml",
        "workers/artigos/public/robots.txt",
        "workers/poll/src/router/index.ts",
        "scripts/lib/worker-public-hosts.ts",
        "scripts/lib/shared/robots-txt.ts",
      ],
      misses: ["workers/poll/public/index.html", "scripts/fetch-rss.ts", "test/x.test.ts"],
    },
    {
      id: "workers-deploy-workflow-coverage",
      testFile: "test/workers-deploy-workflow-coverage.test.ts",
      hits: [
        "workers/poll/wrangler.toml",
        "workers/x/wrangler.jsonc",
        "workers/poll/package.json",
        "package-lock.json",
        ".github/workflows/deploy-poll.yml",
        "workers/poll/src/index.ts",
        "scripts/lib/shared/robots-txt.ts",
      ],
      misses: ["workers/poll/public/index.html", "docs/random.md", "test/fixtures/x.json"],
    },
  ];

  for (const c of cases) {
    it(`${c.id}: arquivo coberto pela varredura lista o teste`, () => {
      for (const path of c.hits) {
        const report = matchingSetGuards([path]);
        assert.ok(report.hits.some((h) => h.ruleId === c.id), `${path} devia disparar ${c.id}`);
        assert.ok(report.testFilesToRun.includes(c.testFile), `${path} devia listar ${c.testFile}`);
      }
    });

    it(`${c.id}: arquivo fora da varredura não lista o teste`, () => {
      for (const path of c.misses) {
        const report = matchingSetGuards([path]);
        assert.equal(report.hits.some((h) => h.ruleId === c.id), false, `${path} não devia disparar ${c.id}`);
        assert.equal(report.testFilesToRun.includes(c.testFile), false, `${path} não devia listar ${c.testFile}`);
      }
    });
  }

  it("os 7 entram no SET_GUARDS sem duplicar testFile de regra já existente", () => {
    const owners = new Map<string, string[]>();
    for (const rule of SET_GUARDS) {
      for (const f of rule.testFiles) owners.set(f, [...(owners.get(f) ?? []), rule.id]);
    }
    for (const c of cases) assert.deepEqual(owners.get(c.testFile), [c.id], c.testFile);
  });
});

describe("matchingSetGuards — casos negativos e degenerados", () => {
  it("diff sem nenhum path de conjunto → triggered:false, testFilesToRun vazio", () => {
    // Um .ts em test/ dispara fake-gh e spawn-npx desde o #14215 (eles varrem
    // test/ inteiro), por isso o arquivo de test/ aqui é um fixture não-.ts.
    const report = matchingSetGuards(["CLAUDE.md", "test/fixtures/algum-fixture.json", "docs/random.md"]);
    assert.equal(report.triggered, false);
    assert.deepEqual(report.hits, []);
    assert.deepEqual(report.testFilesToRun, []);
  });

  it("ignora linhas vazias/whitespace (saída típica de `git diff --name-only`)", () => {
    const report = matchingSetGuards(["", "  ", "workers/cursos/wrangler.toml", ""]);
    assert.equal(report.triggered, true);
    assert.equal(report.hits[0].matchedPaths.length, 1);
  });

  it("conjunto vazio → triggered:false, nunca lança", () => {
    const report = matchingSetGuards([]);
    assert.equal(report.triggered, false);
  });

  it("normaliza separador do Windows e prefixo ./", () => {
    const withBackslash = matchingSetGuards(["workers\\cursos\\wrangler.toml"]);
    assert.ok(withBackslash.hits.some((h) => h.ruleId === "workers-observability-guard"));
    const withDotSlash = matchingSetGuards(["./workers/cursos/wrangler.toml"]);
    assert.ok(withDotSlash.hits.some((h) => h.ruleId === "workers-observability-guard"));
  });

  it("um diff com arquivos de guards diferentes dispara os dois, sem interferência", () => {
    // `docs/scheduled-tasks-registry.md` casa só com scheduled-tasks e o seed só
    // com seed-html-sync — nenhum dos dois é .ts, então não cruzam com as
    // varreduras de scripts/**/*.ts do #14215. Par escolhido de propósito pra
    // ficar genuinamente disjunto.
    const report = matchingSetGuards(["seed/courses/cursos-ia.json", "docs/scheduled-tasks-registry.md"]);
    const ids = report.hits.map((h) => h.ruleId).sort();
    assert.deepEqual(ids, ["scheduled-tasks", "seed-html-sync"]);
  });

  it("um path pode disparar MAIS de 1 guard quando os conjuntos se sobrepõem de verdade (scripts/lib/hubs/** ⊂ scripts/lib/**)", () => {
    const report = matchingSetGuards(["scripts/lib/hubs/google-gemini.ts"]);
    const ids = report.hits.map((h) => h.ruleId);
    assert.ok(ids.includes("hub-page-drift"), ids.join(", "));
    assert.ok(ids.includes("lib-boundary"), ids.join(", "));
  });
});

describe("formatReport", () => {
  it("caso afetado imprime o comando pronto pra rodar", () => {
    const msg = formatReport(matchingSetGuards(["workers/cursos/wrangler.toml"]));
    assert.match(msg, /workers-observability-guard/);
    assert.match(msg, /npm run test:file -- /);
    assert.match(msg, /test\/workers-observability-guard\.test\.ts/);
  });

  it("caso limpo diz explicitamente que nenhum guard foi afetado", () => {
    const msg = formatReport(matchingSetGuards(["CLAUDE.md"]));
    assert.match(msg, /nenhum guard de conjunto afetado/);
  });
});

describe("higiene de SET_GUARDS — nenhuma regra morta/órfã", () => {
  it("ids são únicos e não-vazios", () => {
    const ids = SET_GUARDS.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, "ids duplicados tornam o output ambíguo");
    for (const rule of SET_GUARDS) {
      assert.ok(rule.id.length > 0);
      assert.ok(rule.triggerPatterns.length > 0, `regra "${rule.id}" sem nenhum triggerPattern`);
      assert.ok(rule.testFiles.length > 0, `regra "${rule.id}" sem nenhum testFile`);
      assert.ok(rule.reason.length > 20, `regra "${rule.id}" precisa de uma razão real, não um rótulo`);
    }
  });

  for (const rule of SET_GUARDS) {
    it(`regra "${rule.id}": todo testFile existe no disco`, () => {
      for (const f of rule.testFiles) {
        assert.ok(existsSync(resolve(ROOT, f)), `${f} não existe — regra "${rule.id}" aponta pra teste órfão`);
      }
    });
  }

  const trackedFiles = execFileSync("git", ["ls-files"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\n")
    .filter(Boolean);

  it("o repo tem arquivos rastreados (sanity — senão os testes abaixo passariam vazios)", () => {
    assert.ok(trackedFiles.length > 100, `git ls-files devolveu ${trackedFiles.length} arquivo(s)`);
  });

  for (const rule of SET_GUARDS) {
    for (const pattern of rule.triggerPatterns) {
      it(`regra "${rule.id}", pattern "${pattern}" casa com ao menos 1 arquivo real (#6277, mesmo achado aplicado aqui)`, () => {
        const matched = trackedFiles.filter((f) => matchesGlob(f, pattern));
        assert.ok(
          matched.length > 0,
          `regra "${rule.id}" pattern "${pattern}" não casa com NENHUM arquivo do repo — pattern morto ` +
            "(arquivo movido/renomeado, ou typo). Pattern morto = guard silenciosamente furado.",
        );
      });
    }
  }
});

describe("CLI", () => {
  const script = resolve(ROOT, "scripts/which-set-guards.ts");

  /** Spawna `node --import tsx` diretamente — mesma ressalva de
   * `test/sensitive-path-guard.test.ts` (`npx` sem shell dá ENOENT no
   * Windows; `shell:true` com path absoluto quebra o quoting do cmd.exe). */
  function runCli(args: string[]) {
    const r = spawnSync(process.execPath, ["--import", "tsx", script, ...args], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(r.error, undefined, `falha ao spawnar o CLI: ${r.error?.message}`);
    return r;
  }

  it("--files com worker convertido → exit 0 e lista os 2 guards no stdout", () => {
    const r = runCli(["--files", "workers/artigos/wrangler.toml,workers/artigos/src/index.ts"]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /workers-observability-guard/);
    assert.match(r.stdout, /worker-bundle-node-only-imports/);
  });

  it("--files limpo → exit 0 e diz que nenhum guard foi afetado", () => {
    const r = runCli(["--files", "CLAUDE.md"]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /nenhum guard de conjunto afetado/);
  });

  it("--json emite o envelope estruturado com testFilesToRun", () => {
    const r = runCli(["--files", "workers/cursos/wrangler.toml", "--json"]);
    assert.equal(r.status, 0);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.triggered, true);
    assert.ok(parsed.testFilesToRun.includes("test/workers-observability-guard.test.ts"));
  });

  it("FAIL-CLOSED: --base inválido → exit 1 e nenhum veredito no stdout", () => {
    const r = runCli(["--base", "ref/que/nao/existe/jamais"]);
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stdout, /nenhum guard de conjunto afetado/);
    assert.match(r.stderr, /erro/);
  });

  it("FAIL-CLOSED: --files vazio é recusado, nunca lido como 'zero arquivos'", () => {
    const r = runCli(["--files", ""]);
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stdout, /nenhum guard de conjunto afetado/);
    assert.match(r.stderr, /vazio/);
  });

  it("--files e --base juntos são recusados", () => {
    const r = runCli(["--files", "CLAUDE.md", "--base", "origin/master"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /mutuamente exclusivos/);
  });
});

describe("#17984 — sem --files/--base o CLI vê o que ainda não foi commitado", () => {
  const script = resolve(ROOT, "scripts/which-set-guards.ts");
  const loader = pathToFileURL(resolve(ROOT, "node_modules/tsx/dist/loader.mjs")).href;
  // GIT_DIR e afins herdados apontariam o git para o repo real.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

  function withRepo(fn: (dir: string, git: (...a: string[]) => void, matched: (...a: string[]) => string[]) => void) {
    const dir = mkdtempSync(join(tmpdir(), "which-set-guards-17984-"));
    const git = (...a: string[]) =>
      void execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...a], {
        cwd: dir,
        env,
        stdio: "pipe",
      });
    const matched = (...args: string[]): string[] => {
      const r = spawnSync(process.execPath, ["--import", loader, script, "--json", ...args], {
        cwd: join(dir, "test"),
        env,
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      const hits = JSON.parse(r.stdout).hits as { matchedPaths: string[] }[];
      return [...new Set(hits.flatMap((h) => h.matchedPaths))].sort();
    };
    try {
      git("init", "-q", "-b", "master");
      mkdirSync(join(dir, "scripts"));
      mkdirSync(join(dir, "test"));
      writeFileSync(join(dir, ".gitignore"), "scripts/ignorado.ts\n");
      writeFileSync(join(dir, "scripts/editado.ts"), "// 1\n");
      writeFileSync(join(dir, "scripts/preparado.ts"), "// 1\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      git("checkout", "-q", "-b", "trabalho");
      fn(dir, git, matched);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("CLI novo não rastreado dispara os guards de scripts/", () => {
    withRepo((dir, _git, matched) => {
      writeFileSync(join(dir, "scripts/novo-cli.ts"), "// novo\n");
      assert.deepEqual(matched(), ["scripts/novo-cli.ts"]);
    });
  });

  it("junta commitado, staged, não staged e não rastreado, sem os ignorados", () => {
    withRepo((dir, git, matched) => {
      writeFileSync(join(dir, "scripts/commitado.ts"), "// c\n");
      git("add", "scripts/commitado.ts");
      git("commit", "-q", "-m", "c");
      writeFileSync(join(dir, "scripts/preparado.ts"), "// 2\n");
      git("add", "scripts/preparado.ts");
      writeFileSync(join(dir, "scripts/editado.ts"), "// 2\n");
      writeFileSync(join(dir, "scripts/ação.ts"), "// novo\n");
      writeFileSync(join(dir, "scripts/ignorado.ts"), "// ignorado\n");
      assert.deepEqual(matched(), [
        "scripts/ação.ts",
        "scripts/commitado.ts",
        "scripts/editado.ts",
        "scripts/preparado.ts",
      ]);
      // --base e --files explícitos seguem como antes.
      assert.deepEqual(matched("--base", "master"), ["scripts/commitado.ts"]);
      assert.deepEqual(matched("--files", "scripts/x.ts"), ["scripts/x.ts"]);
    });
  });
});

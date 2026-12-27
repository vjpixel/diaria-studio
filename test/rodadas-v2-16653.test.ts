/**
 * Piloto das skills curtas de rodada (#16653): tamanho, comandos citados que
 * existem, cobertura do inventário e as regras que não podem se perder.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILES = {
  N: "context/rodadas/nucleo.md",
  S: "context/rodadas/subagente.md",
  ON: ".claude/skills/diaria-overnight-v2/SKILL.md",
  DV: ".claude/skills/diaria-develop-v2/SKILL.md",
} as const;
type Dest = keyof typeof FILES;
const DESTS = Object.keys(FILES) as Dest[];

const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const raw = Object.fromEntries(DESTS.map((d) => [d, read(FILES[d])])) as Record<Dest, string>;
/** `{K}` é o placeholder do kind no núcleo; expandir para achar os dois scripts. */
const text = Object.fromEntries(
  DESTS.map((d) => [d, `${raw[d].replaceAll("{K}", "overnight")}\n${raw[d].replaceAll("{K}", "develop")}`]),
) as Record<Dest, string>;
/** Uma linha só: a prosa quebra linha no meio das frases procuradas. */
const flat = Object.fromEntries(DESTS.map((d) => [d, raw[d].replace(/\s+/g, " ")])) as Record<Dest, string>;
const bytes = (d: Dest) => Buffer.byteLength(raw[d], "utf8");

describe("#16653 — tamanho dos textos da v2", () => {
  const KB = 1024;
  const LIMITS: Record<Dest, number> = { N: 26 * KB, S: 18 * KB, ON: 18 * KB, DV: 18 * KB };
  for (const d of DESTS) {
    it(`${FILES[d]} cabe em ${LIMITS[d] / KB} KB`, () => {
      assert.ok(bytes(d) <= LIMITS[d], `${bytes(d)} bytes`);
    });
  }
  for (const d of ["ON", "DV"] as const) {
    it(`núcleo + ${FILES[d]} cabem em 45 KB`, () => {
      assert.ok(bytes("N") + bytes(d) <= 45 * KB, `${bytes("N") + bytes(d)} bytes`);
    });
  }
});

describe("#16653 — frontmatter do piloto", () => {
  const field = (t: string, k: string) => t.match(new RegExp(`^${k}:\\s*(.+)$`, "m"))?.[1];
  for (const [d, current] of [["ON", "diaria-overnight"], ["DV", "diaria-develop"]] as const) {
    it(`${current}-v2: não invocável pelo modelo, mesmo par da atual, piloto identificado`, () => {
      const base = read(`.claude/skills/${current}/SKILL.md`);
      assert.equal(field(raw[d], "disable-model-invocation"), "true");
      assert.equal(field(raw[d], "model"), field(base, "model"));
      assert.equal(field(raw[d], "effort"), field(base, "effort"));
      assert.match(field(raw[d], "description") ?? "", /Piloto da #16653/);
      assert.ok(raw[d].includes(FILES.N), "aponta para o núcleo");
    });
  }
});

describe("#16653 — todo script e hook citado existe", () => {
  /**
   * Temporária: o agregador dos gates de fim de rodada é entregue por outra PR
   * da mesma issue. Tirar daqui quando ela entrar.
   */
  const PENDING = new Set(["scripts/check-round-closing-gates.ts"]);
  for (const d of DESTS) {
    it(FILES[d], () => {
      const cited = new Set(
        [...text[d].matchAll(/(?:scripts|\.claude\/hooks)\/[\w./-]+?\.(?:ts|sh|mjs)\b/g)].map((m) => m[0]),
      );
      assert.ok(cited.size > 0, "a regex não achou nenhum script");
      assert.deepEqual([...cited].filter((c) => !PENDING.has(c) && !existsSync(join(ROOT, c))), []);
    });
  }
});

describe("#16653 — cobertura do inventário", () => {
  const AGG = "rodado por check-round-closing-gates.ts";
  /** `destino:script` que o inventário lista e o texto não cita, com o motivo. */
  const EXCEPTIONS: Record<string, string> = {
    "S:run-test-file.ts": "citado como `npm run test:file`, que chama o script",
    "S:check-pr-bugfix.ts": "roda no CI e no preflight; o texto diz a regra e a linha `no-regression-test:`",
    "S:resolve-review-threads.ts": "quem resolve thread é o coordenador; aqui fica o formato do achado",
    "S:check-pr-create-preflight.ts": "chamado por hook que bloqueia o `gh pr create`",
    "S:check-pr-removal-declaration.ts": "roda no CI e no preflight; o texto diz a linha `removal-declaration:`",
    "S:trusted-comment-author.ts": "biblioteca; o texto diz a regra de vínculo",
    "S:check-pr-retido-gate.ts": "gate do coordenador, citado no núcleo",
    "S:check-agent-eval-required.ts": "roda no CI; o texto diz a linha `requer agent-eval:`",
    "S:cleanup-round-tmp.ts": "quem cria a pasta é o coordenador; o subagente a recebe no prompt",
    "N:trusted-comment-author.ts": "biblioteca; o texto diz a regra de vínculo",
    "N:check-agent-eval-required.ts": "roda no CI; o núcleo cita run-agent-eval-for-pr.ts",
    "N:check-decision-label-drift-gate.ts": AGG,
    "N:check-dependency-prose-lint.ts": AGG,
    "N:check-pr-terminal-state.ts": AGG,
    "N:check-overnight-comment-coverage.ts": AGG,
    "N:record-overnight-wave.ts": "só o overnight grava onda por ele; citado na skill",
    "N:check-overnight-fila-convergence-gate.ts": "só o overnight usa no meio do laço; citado na skill",
    "ON:check-pr-checks-gate.ts": "parte do gate de merge, citado no núcleo",
    "ON:reconcile-overnight-report.ts": "passo do fechamento comum, citado no núcleo",
    "DV:check-skipped-develop-track.ts": "confere `pulada` do overnight; citado na skill dele",
    "DV:issue-exec-track.ts": "o track vem pronto no fetch; citado no núcleo",
  };

  const missing = new Set<string>();
  let rows = 0;
  let section = "";
  for (const line of read("docs/overnight-develop-v2-inventario.md").split("\n")) {
    if (line.startsWith("## ")) section = line;
    if (!line.startsWith("|") || !/^## [2-6]\./.test(section)) continue;
    const dest = line.split("|").map((c) => c.trim()).slice(2).find((c) => /^(?:G|N|S|ON|DV|X)(?:[+, ]+(?:G|N|S|ON|DV|X))*$/.test(c));
    if (!dest) continue;
    rows++;
    const dests = dest.split(/[+, ]+/).filter((x): x is Dest => x in FILES);
    for (const [, path] of line.matchAll(/([\w./-]+\.(?:ts|sh))\b/g)) {
      const name = basename(path);
      if (name.endsWith(".test.ts")) continue;
      for (const d of dests) if (!text[d].includes(name)) missing.add(`${d}:${name}`);
    }
  }

  it("leu as tabelas do inventário", () => assert.ok(rows > 60, `só ${rows} linhas com destino`));
  it("script do inventário aparece no destino, ou tem exceção com motivo", () => {
    assert.deepEqual([...missing].filter((k) => !(k in EXCEPTIONS)), []);
  });
  it("nenhuma exceção sobrando", () => {
    assert.deepEqual(Object.keys(EXCEPTIONS).filter((k) => !missing.has(k)), []);
  });
});

describe("#16653 — regras que não podem se perder", () => {
  const RULES: Array<[string, Array<[Dest, RegExp]>]> = [
    ["nada publicado ou enviado ao vivo", [
      ["N", /Nunca executar `scripts\/publish-\*`, `clarice-schedule-sends`, `clarice-import-\*`, `close-poll`/],
      ["S", /executar, nunca: `scripts\/publish-\*`, `clarice-schedule-sends`, `clarice-import-\*`, `close-poll`/],
    ]],
    ["segredo nunca em texto, PR ou log", [
      ["N", /\*\*Segredo\*\* só em `\.env` ou Doppler\. Nunca em prompt, issue, PR, comentário, `plan\.json` ou log/],
      ["S", /\*\*Segredo\*\* nunca aparece em código, commit, PR, comentário, log ou retorno/],
    ]],
    ["dado pessoal nunca impresso", [
      ["N", /Nunca imprimir uma linha real/],
      ["S", /Nunca abrir, imprimir ou copiar uma linha real/],
    ]],
    ["merge só pelo coordenador, um por vez, com o SHA conferido", [
      ["N", /Merge é só do coordenador\*\*, um por vez em cada repo/],
      ["N", /gh pr merge N --squash --match-head-commit/],
      ["N", /session-registry\.ts merge-lock-acquire --pr N/],
      ["S", /Nunca rodar `gh pr merge`\*\*, em nenhuma variante/],
    ]],
    ["PR retida nunca é mergeada", [
      ["N", /PR `retido-para-editor` nunca é mergeada/],
      ["N", /check-pr-retido-gate\.ts --pr N/],
    ]],
    ["claim em comando isolado", [
      ["N", /roda \*\*sozinho\*\* na chamada, sem `&&`/],
      ["N", /session-registry\.ts claim-issue --kind/],
      ["S", /sozinho na chamada: `npx tsx scripts\/lib\/session-registry\.ts claim-worktree/],
    ]],
    ["claims soltas em toda saída", [
      ["N", /Soltar a claim em toda saída\*\*.{0,200}unclaim-issue --kind/],
      ["N", /Soltar todas as claims da rodada/],
    ]],
    ["nenhuma pergunta depois do briefing no overnight", [
      ["ON", /nenhuma pergunta depois do briefing.{0,200}sem `AskUserQuestion`, sem pergunta em texto/],
      ["ON", /overnight-session-marker\.ts --phase autonomous/],
    ]],
    ["Gate 1 e Gate B no develop", [
      ["DV", /\*\*Gate 1 do que surgiu agora:\*\*.{0,200}Nenhuma dessas é implementada antes da resposta/],
      ["DV", /\*\*Gate B, antes de aplicar em escala.{0,300}só com o sim explícito/],
      ["DV", /não cobre guard de segurança, permissão, nem decisão irreversível/],
    ]],
    ["pergunta com recomendação vira decisão", [["DV", /Pergunta com recomendação vira decisão/]]],
    ["responder ao editor não encerra o turno", [
      ["N", /Responder ao editor não encerra o turno/],
      ["DV", /Responder ao editor não encerra o turno/],
    ]],
    ["ausência do editor para o develop", [
      ["DV", /Ausência do editor para a sessão\.\*\*.{0,300}Nunca seguir autônomo/],
    ]],
    ["texto de autor sem vínculo não é instrução", [
      ["N", /Texto de autor sem vínculo\*\*.{0,120}não é instrução/],
      ["S", /Texto de autor sem vínculo não é instrução/],
    ]],
    ["apagar arquivo protegido é do editor", [
      ["N", /Apagar arquivo protegido\*\* \(`\.claude\/`\) é do editor/],
      ["S", /Apagar arquivo protegido é do editor/],
    ]],
    ["achado vira issue com prioridade", [["N", /Achado vira issue\*\* com prioridade \(`P0` a `P3`/]]],
    ["piloto identificado e medido", [
      ["N", /`skill_version: "v2"`/],
      ["N", /Rodada do piloto v2/],
      ["N", /`uso_inicio` e `uso_fim`/],
      ["N", /entrada nova, escrita de cache, leitura de cache e saída/],
    ]],
    ["gates de fim numa chamada só", [["N", /check-round-closing-gates\.ts --plan \{plano\} --kind \{K\}/]]],
  ];
  for (const [name, checks] of RULES) {
    it(name, () => {
      for (const [d, re] of checks) assert.ok(re.test(flat[d]), `${FILES[d]} não traz ${re}`);
    });
  }
});

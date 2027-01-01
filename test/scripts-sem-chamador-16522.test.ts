/**
 * test/scripts-sem-chamador-16522.test.ts (#16522)
 *
 * Detector de código morto: script sem chamador, função que só teste usa,
 * validade em nome ampliado e a issue mensal única.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collect,
  isClean,
  KNIP_CONFIG,
  MAX_BODY_CHARS,
  parseKnipJson,
  publish,
  renderBody,
  runKnipSemTestes,
  type DeadCodeData,
} from "../scripts/dead-code-report.ts";
import { findScriptsSemChamador, hasGuardDeTeste, hasUsoManual, hasValidOneOffMarker } from "../scripts/lib/scripts-sem-chamador.ts";
import { isOneOffScriptFilename, isReportedOneOffFilename } from "../scripts/lib/one-off-script-validity.ts";
import { findExpiredOneOffScripts } from "../scripts/list-expired-one-off-scripts.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "sem-chamador-"));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

describe("findScriptsSemChamador", () => {
  it("acusa script sem chamador; teste e comentário não são chamador", () => {
    const root = fixture({
      "scripts/solto.ts": "// uso: npx tsx scripts/solto.ts\n",
      "scripts/outro.ts": "/** ver scripts/solto.ts */\n",
      "test/solto.test.ts": 'import "../scripts/solto.ts";\n',
      "docs/archive/velho.md": "npx tsx scripts/solto.ts\n",
    });
    assert.deepEqual(findScriptsSemChamador(root).semChamador, ["scripts/outro.ts", "scripts/solto.ts"]);
  });

  it("não acusa o mesmo script com @uso-manual no cabeçalho", () => {
    const root = fixture({
      "scripts/solto.ts": "#!/usr/bin/env npx tsx\n/**\n * @uso-manual: roda à mão no fim do mês\n */\n",
      "scripts/solto.sh": "#!/bin/sh\n# @uso-manual: conserto pontual\necho ok\n",
    });
    const r = findScriptsSemChamador(root);
    assert.deepEqual(r.semChamador, []);
    assert.equal(r.usoManual.length, 2);
  });

  // #18209: guard que só a suíte roda.
  it("@guard-de-teste só vale com teste que importa o arquivo", () => {
    const marked = "/**\n * @guard-de-teste: varre o repo\n */\nexport const a = 1;\n";
    const root = fixture({
      "scripts/lib/guard.ts": marked,
      "scripts/lib/shared/fundo.ts": marked,
      "scripts/lib/sem-teste.ts": marked,
      "scripts/lib/so-citado.ts": marked,
      "scripts/lib/sem-marcador.ts": "export const a = 1;\n",
      "test/guard.test.ts":
        'import "../scripts/lib/guard.ts";\nimport "../scripts/lib/sem-marcador.ts";\n// so-citado.ts\nconst s = "scripts/lib/so-citado.ts";\n',
      "test/lib/fundo.test.ts": 'import "../../scripts/lib/shared/fundo.ts";\n',
    });
    const r = findScriptsSemChamador(root);
    assert.deepEqual(r.guardDeTeste, ["scripts/lib/guard.ts", "scripts/lib/shared/fundo.ts"]);
    assert.deepEqual(r.semChamador, ["scripts/lib/sem-marcador.ts", "scripts/lib/sem-teste.ts", "scripts/lib/so-citado.ts"]);
    assert.equal(hasGuardDeTeste("a.ts", "/** @guard-de-teste: */\n"), false);
  });

  it("não vale marcador sem motivo, fora do cabeçalho ou citado em prosa", () => {
    assert.equal(hasUsoManual("a.ts", "/** @uso-manual: */\n"), false);
    assert.equal(hasUsoManual("a.ts", "const x = 1;\n// @uso-manual: tarde\n"), false);
    assert.equal(hasUsoManual("a.ts", "/** Exceção: `@uso-manual: <motivo>`. */\n"), false);
  });

  // #17321: ferramenta que o editor ou uma sessão roda à mão não vai para a
  // limpeza semanal.
  it("ferramentas manuais do repo declaram @uso-manual", () => {
    for (const name of ["whatsapp-share-report", "email-avulso", "gmail-reply", "agora"]) {
      const path = `scripts/${name}.ts`;
      assert.equal(hasUsoManual(path, readFileSync(join(ROOT, path), "utf8")), true, path);
    }
  });

  it("@uso-manual não anula o vencimento de one-off datado", () => {
    const source = '/**\n * @one-off-validity: expira=2026-01-01 pergunta="ainda serve?"\n * @uso-manual: rodado à mão\n */\n';
    const expired = findExpiredOneOffScripts({ "backfill-x.ts": source }, new Date("2026-12-27T12:00:00Z"));
    assert.deepEqual(expired.map((e) => e.path), ["scripts/backfill-x.ts"]);
  });

  it("one-off no prazo ou permanente sai; vencido continua candidato, em qualquer prefixo", () => {
    const marked = (marker: string): string => `/**\n * @one-off-validity: ${marker}\n */\n`;
    const root = fixture({
      "scripts/measure-no-prazo.ts": marked('expira=2027-01-06 pergunta="q"'),
      "scripts/fora-do-prefixo-no-prazo.ts": marked('expira=2027-01-06 pergunta="q"'),
      "scripts/analyze-permanente.ts": marked('permanente motivo="m"'),
      "scripts/measure-vencido.ts": marked('expira=2026-01-01 pergunta="q"'),
      "scripts/fora-do-prefixo-vencido.ts": marked('expira=2026-01-01 pergunta="q"'),
      "scripts/prosa.ts": "/** Formato: `@one-off-validity: permanente motivo=\"m\"`. */\n",
    });
    assert.deepEqual(findScriptsSemChamador(root, new Date("2026-12-27T12:00:00Z")).semChamador, [
      "scripts/fora-do-prefixo-vencido.ts",
      "scripts/measure-vencido.ts",
      "scripts/prosa.ts",
    ]);
  });

  // Caminhos de fixture num arquivo de dados (guard #12009/#12780 lê o código
  // do teste); tudo é escrito só em pasta temporária.
  const paths = JSON.parse(
    readFileSync(join(ROOT, "test", "fixtures", "scripts-sem-chamador-16522.json"), "utf8"),
  ) as { surfaces: string[]; hook: string };

  for (const surface of paths.surfaces) {
    it(`não acusa script citado em ${surface}`, () => {
      const root = fixture({ "scripts/solto.ts": "export {};\n", [surface]: "npx tsx scripts/solto.ts\n" });
      assert.deepEqual(findScriptsSemChamador(root).semChamador, []);
    });
  }

  it("segue o grafo: import e caminho em string; dois mortos não se salvam", () => {
    const root = fixture({
      [paths.hook]: 'spawn("node", [join(ROOT, "scripts", "vivo.ts")]);\n',
      "scripts/vivo.ts": 'import { a } from "./lib/a.ts";\nconst s = "scripts/filho.sh";\n',
      "scripts/lib/a.ts": "export const a = 1;\n",
      "scripts/filho.sh": "echo ok\n",
      "scripts/morto1.ts": 'import "./morto2.ts";\n',
      "scripts/morto2.ts": 'import "./morto1.ts";\n',
    });
    assert.deepEqual(findScriptsSemChamador(root).semChamador, ["scripts/morto1.ts", "scripts/morto2.ts"]);
  });

  it("*.test.* em scripts/ não é candidato nem chamador", () => {
    const root = fixture({
      "scripts/lib/esperar.test.sh": "bash scripts/lib/esperar.sh\n",
      "scripts/lib/esperar.sh": "echo ok\n",
    });
    const r = findScriptsSemChamador(root);
    assert.equal(r.total, 1);
    assert.deepEqual(r.semChamador, ["scripts/lib/esperar.sh"]);
  });

  it("citado só em docs sai à parte, nem morto nem coberto em silêncio", () => {
    const root = fixture({
      "package.json": '{"scripts":{"p":"tsx scripts/vivo.ts"}}\n',
      "docs/nota.md": "scripts/so-doc.ts e scripts/vivo.ts\n",
      "scripts/vivo.ts": "export {};\n",
      "scripts/so-doc.ts": "export {};\n",
    });
    const r = findScriptsSemChamador(root);
    assert.deepEqual(r.soDocs, ["scripts/so-doc.ts"]);
    assert.deepEqual(r.semChamador, []);
  });

  it("nome montado em runtime é chamador dinâmico possível, não morto", () => {
    const root = fixture({
      "package.json": '{"scripts":{"p":"tsx scripts/vivo.ts"}}\n',
      "scripts/vivo.ts": "const s = `scripts/publish-${canal}.ts`;\nconst solto = `${nome}.ts`;\n",
      "scripts/publish-x.ts": 'import "./lib/dep.ts";\n',
      "scripts/lib/dep.ts": "export {};\n",
      "scripts/morto.ts": "export {};\n",
      "docs/operacao.md": "rode `scripts/sync-{canal}.ts`\n",
      "scripts/sync-y.ts": "export {};\n",
    });
    const r = findScriptsSemChamador(root);
    assert.deepEqual(r.dinamicos, ["scripts/publish-x.ts", "scripts/sync-y.ts"]);
    // `${nome}.ts` sem parte fixa não casa com tudo.
    assert.deepEqual(r.semChamador, ["scripts/morto.ts"]);
  });

  it("menção ao marcador no cabeçalho do próprio detector não conta", () => {
    const rel = "scripts/lib/scripts-sem-chamador.ts";
    assert.equal(hasUsoManual(rel, readFileSync(join(ROOT, rel), "utf8")), false);
  });
});

describe("knip.sem-testes.json", () => {
  it("acusa função importada só por teste, inclusive em script da raiz", () => {
    const root = fixture({
      "package.json": '{"name":"f","type":"module"}\n',
      "scripts/a.ts": 'import { usada } from "./lib/x.ts";\nexport function soNoScript(): number {\n  return 2;\n}\nconsole.log(usada);\n',
      "scripts/lib/x.ts": "export const usada = 1;\nexport const soTeste = 2;\n",
      "test/x.test.ts": 'import { soTeste } from "../scripts/lib/x.ts";\nimport { soNoScript } from "../scripts/a.ts";\nsoTeste;\nsoNoScript();\n',
    });
    copyFileSync(join(ROOT, KNIP_CONFIG), join(root, KNIP_CONFIG));
    const { exports } = runKnipSemTestes(root);
    assert.deepEqual(exports, ["scripts/a.ts: soNoScript", "scripts/lib/x.ts: soTeste"]);
  });

  it("é o knip.json sem os testes (paridade)", () => {
    const load = (f: string) =>
      JSON.parse(readFileSync(join(ROOT, f), "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
        workspaces: Record<string, { entry: string[]; project: string[]; includeEntryExports?: boolean }>;
      };
    const passing = load("knip.json");
    for (const w of Object.values(passing.workspaces)) w.entry = w.entry.filter((e) => !e.startsWith("test/"));
    const semTestes = load(KNIP_CONFIG);
    delete semTestes.workspaces["."].includeEntryExports;
    semTestes.workspaces["workers/*"].project = semTestes.workspaces["workers/*"].project.filter((p) => !p.startsWith("!"));
    assert.deepEqual(semTestes, passing);
  });
});

describe(
  "passo `Run knip` do workflow mensal (#16522)",
  { skip: process.platform === "win32" ? "bash e PATH POSIX" : false },
  () => {
    const yml = readFileSync(join(ROOT, ".github", "workflows", "monthly-unused-sweep.yml"), "utf8");
    const script = yml
      .split("- name: Run knip")[1]
      .split("run: |\n")[1]
      .split("\n      - name:")[0]
      .replace(/^ {10}/gm, "");

    /** Executa o trecho real com um `npx` falso na frente do PATH. */
    const run = (output: string, rc: number) => {
      const root = fixture({ "bin/npx": `#!/bin/sh\nprintf '%s' '${output}'\nexit ${rc}\n`, out: "" });
      chmodSync(join(root, "bin", "npx"), 0o755);
      const r = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, GITHUB_OUTPUT: join(root, "out") },
      });
      return { status: r.status, outputs: readFileSync(join(root, "out"), "utf8") };
    };

    it("zero achado: verde, findings=0 numa linha só", () => {
      assert.deepEqual(run("", 0), { status: 0, outputs: "findings=0\n" });
    });

    it("com achados: verde e conta, inclusive só dependência não listada", () => {
      assert.deepEqual(run("Unused files (1)\nUnused exports (2)\n", 1), { status: 0, outputs: "findings=2\n" });
      assert.deepEqual(run("Unlisted dependencies (1)\n", 1), { status: 0, outputs: "findings=1\n" });
    });

    it("knip quebrado: passo falha", () => {
      assert.equal(run("Error: config inválida\n", 2).status, 1);
      assert.equal(run("Error: algo\n", 1).status, 1);
    });

    it("sem saída nenhuma e exit diferente de zero: passo falha", () => {
      assert.equal(run("", 1).status, 1);
      assert.equal(run("", 127).status, 1);
    });
  },
);

describe("padrão de nome ampliado (só aviso)", () => {
  it("reporta vencido com prefixo novo sem mudar o guard de PR", () => {
    for (const name of ["backfill-x.ts", "migrate-x.ts", "fix-x.ts", "repair-x.ts"]) {
      assert.equal(isReportedOneOffFilename(name), true, name);
      assert.equal(isOneOffScriptFilename(name), false, name);
    }
    const src = '// @one-off-validity: expira=2020-01-01 pergunta="q"';
    assert.equal(findExpiredOneOffScripts({ "backfill-x.ts": src }).length, 1);
  });
});

const data = (over: Partial<DeadCodeData> = {}): DeadCodeData => ({
  totalScripts: 1,
  semChamador: ["scripts/solto.ts"],
  soDocs: [],
  dinamicos: [],
  usoManual: 0,
  oneOffValidity: 0,
  guardDeTeste: 0,
  knip: { files: [], exports: [] },
  expired: [],
  semValidade: [],
  ...over,
});

describe("issue mensal", () => {
  const fakeGh = (open: { number: number }[]) => {
    const calls: string[][] = [];
    const gh = (args: string[]) => {
      calls.push(args);
      return args[1] === "list" ? JSON.stringify(open) : "";
    };
    return { calls, gh };
  };

  it("cria quando não há aberta e atualiza quando há", () => {
    const criar = fakeGh([]);
    assert.equal(publish(data(), "2027-01-01", criar.gh), "created");
    assert.ok(criar.calls.some((c) => c[0] === "issue" && c[1] === "create"));
    const atualizar = fakeGh([{ number: 7 }]);
    assert.equal(publish(data(), "2027-01-01", atualizar.gh), "updated");
    assert.deepEqual(atualizar.calls[1].slice(0, 3), ["issue", "edit", "7"]);
    assert.equal(atualizar.calls.length, 2);
  });

  it("sem achado e sem issue aberta não cria; consulta que falha não cria", () => {
    const limpo = data({ semChamador: [] });
    assert.equal(publish(limpo, "2027-01-01", fakeGh([]).gh), "skipped");
    assert.throws(() =>
      publish(data(), "2027-01-01", () => {
        throw new Error("rede");
      }),
    );
  });

  it("corpo cabe no GitHub e diz quantos ficaram de fora", () => {
    const many = Array.from({ length: 3000 }, (_, i) => `scripts/lib/nome-comprido-de-modulo-${i}.ts`);
    const body = renderBody(data({ semChamador: many, knip: { files: many, exports: many } }), "2027-01-01");
    assert.ok(body.length < 65_536);
    assert.match(body, /\d+ ficaram de fora/);
    assert.match(body, /backfill\/migrate\/fix\/repair/);
  });

  it("corpo abre como candidatos e manda conferir antes de remover", () => {
    const body = renderBody(data(), "2027-01-01");
    assert.match(body, /^\*\*São CANDIDATOS, não veredito/);
    assert.match(body, /concatenação[\s\S]*uma máquina[\s\S]*editor/);
    assert.match(body, /300[\s\S]*#16535/);
    assert.match(body, /por último, apagar/);
  });

  it("knip sem JSON no stdout dá erro com o stderr", () => {
    assert.throws(() => parseKnipJson("", "Invalid config"), /sem saída[\s\S]*Invalid config/);
    assert.throws(() => parseKnipJson("{oops", "boom"), /inválido[\s\S]*boom/);
  });

  it("todas as seções cheias: nenhuma se perde no teto do corpo", () => {
    const many = Array.from({ length: 2000 }, (_, i) => `scripts/lib/nome-comprido-de-modulo-${i}.ts`);
    const body = renderBody(
      data({
        semChamador: many,
        soDocs: many,
        dinamicos: many,
        knip: { files: many, exports: many },
        expired: many.map((path) => ({ path, expiresAt: "2020-01-01", question: "q" })),
        semValidade: many,
      }),
      "2027-01-01",
    );
    assert.ok(body.length <= MAX_BODY_CHARS);
    assert.equal(body.match(/^## /gm)?.length, 7);
    // O aviso da última seção é o fim do corpo: o corte final não mordeu nada.
    assert.equal(body.match(/ficaram de fora/g)?.length, 7);
    assert.match(body, /limite do GitHub\)\.\n$/);
  });

  it("knip que falhou sai como não medido, nunca zero", () => {
    const failed = data({ semChamador: [], knip: null, knipError: "boom" });
    assert.equal(isClean(failed), false);
    assert.match(renderBody(failed, "2027-01-01"), /não medido[\s\S]*boom/);
  });
});

describe("#17336 isenção por @one-off-validity", () => {
  const marker = '@one-off-validity: expira=2027-03-31 pergunta="ainda serve?"';

  it("exemplo indentado no cabeçalho não declara", () => {
    assert.equal(hasValidOneOffMarker("a.ts", `/**\n *   ${marker}\n */\n`, new Date("2027-01-01T00:00:00Z")), false);
    assert.equal(hasValidOneOffMarker("a.ts", `/**\n * ${marker}\n */\n`, new Date("2027-01-01T00:00:00Z")), true);
  });

  it("collect repassa o now e o relatório conta os isentos", () => {
    const root = fixture({ "scripts/solto.ts": `/**\n * ${marker}\n */\n` });
    const antes = collect(root, new Date("2027-03-01T00:00:00Z"));
    assert.deepEqual(antes.semChamador, []);
    assert.equal(antes.oneOffValidity, 1);
    assert.match(renderBody(antes, "2027-03-01"), /1 com `@one-off-validity` em vigor/);
    const depois = collect(root, new Date("2027-04-01T00:00:00Z"));
    assert.deepEqual(depois.semChamador, ["scripts/solto.ts"]);
    assert.equal(depois.oneOffValidity, 0);
  });
});

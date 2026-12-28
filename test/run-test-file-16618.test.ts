/**
 * run-test-file-16618.test.ts (#16618)
 *
 * Arquivo de teste avulso, rodado por `scripts/run-test-file.ts`, passa pela
 * barreira da suíte. O runner é copiado para um checkout FALSO (tmpdir), que
 * vira a raiz protegida; nada aqui depende do `.env` nem do `data/` da máquina.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTestFileArgs } from "../scripts/run-test-file.ts";
import { findProtectedPathWrite } from "../scripts/lib/protected-path-bash-write.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COPY = [
  "scripts/run-test-file.ts",
  "scripts/run-tests.ts",
  "scripts/assert-test-discovery.ts",
  "scripts/lib/run-tmpdir.ts",
  "scripts/lib/cli-args.ts",
  "scripts/lib/script-usage.ts",
  "scripts/lib/test-suite-preload.mjs",
  "scripts/lib/test-suite.empty",
];

let fake = "";
before(() => {
  fake = mkdtempSync(join(tmpdir(), "run-test-file-16618-"));
  for (const rel of COPY) {
    mkdirSync(dirname(join(fake, rel)), { recursive: true });
    copyFileSync(join(ROOT, rel), join(fake, rel));
  }
  // Só leitura, para resolver o `tsx`.
  symlinkSync(join(ROOT, "node_modules"), join(fake, "node_modules"), "junction");
  mkdirSync(join(fake, "data"));
  mkdirSync(join(fake, "test"));
  writeFileSync(join(fake, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(fake, ".env"), "FAKE_FILE_API_KEY=valor-ficticio\n");
  writeFileSync(join(fake, "data", "registro.jsonl"), "linha-original\n");
  writeFileSync(
    join(fake, "test", "alvo.test.ts"),
    `import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

it("barreira", async () => {
  assert.equal(process.env.FAKE_PARENT_API_KEY, undefined, "credencial do pai");
  assert.equal(fs.existsSync(".env"), false);
  assert.throws(() => fs.writeFileSync(".env", "x"), /em \\.env real .* bloqueado/);
  assert.throws(() => fs.writeFileSync("data/registro.jsonl", "x"), /em data\\/ real .* bloqueado/);
  await assert.rejects(fetch("https://example.com/x"), /conexão de rede para "example\\.com" bloqueado/);
  console.log("alvo-rodou");
});
`,
  );
  writeFileSync(
    join(fake, "test", "snap.test.ts"),
    `console.log("snapshots=" + (process.env.NODE_TEST_SNAPSHOTS ?? "ausente"));\n`,
  );
  writeFileSync(join(fake, "test", "script.ts"), `console.log("alvo-rodou");\n`);
  // Falharia se o runner descobrisse a suíte em vez de rodar o pedido.
  writeFileSync(join(fake, "test", "outro.test.ts"), `throw new Error("outro-rodou");\n`);
});
after(() => {
  if (!fake) return;
  try {
    unlinkSync(join(fake, "node_modules")); // remove o link antes, nunca o alvo
  } catch {
    // já removido
  }
  rmSync(fake, { recursive: true, force: true });
});

/** Roda o runner copiado como de um shell comum: sem a marca da suíte. */
function runFile(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/run-test-file.ts", ...args], {
    cwd: fake,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      DIARIA_TEST_SUITE: "",
      FAKE_PARENT_API_KEY: "valor-ficticio",
    },
  });
}

describe("#16618 — arquivo avulso sob a barreira", () => {
  it("sem credencial do pai, sem rede externa, sem escrita em data/ nem .env", () => {
    const r = runFile("test/alvo.test.ts");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /alvo-rodou/);
    assert.doesNotMatch(r.stdout + r.stderr, /outro-rodou/);
    assert.equal(readFileSync(join(fake, "data", "registro.jsonl"), "utf8"), "linha-original\n");
    assert.equal(readFileSync(join(fake, ".env"), "utf8"), "FAKE_FILE_API_KEY=valor-ficticio\n");
  });

  it("--update-snapshots chega ao arquivo como NODE_TEST_SNAPSHOTS=1", () => {
    for (const [args, expected] of [
      [["--update-snapshots", "test/snap.test.ts"], /snapshots=1\b/],
      [["test/snap.test.ts"], /snapshots=ausente/],
    ] as const) {
      const r = runFile(...args);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, expected);
    }
  });

  it("propaga a falha do teste", () => {
    assert.equal(runFile("test/outro.test.ts").status, 1);
  });

  it("sem arquivo ou com arquivo inexistente, erro claro e nada roda", () => {
    for (const [args, message] of [
      [[], /nenhum arquivo de teste/],
      [["--test-name-pattern", "x"], /nenhum arquivo de teste/],
      [["test/alvo.test.ts", "test/nao-existe.test.ts"], /arquivo inexistente: test\/nao-existe\.test\.ts/],
      [["test/alvo.test.ts", "test/script.ts"], /não é arquivo de teste.*test\/script\.ts/],
    ] as const) {
      const r = runFile(...args);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, message);
      assert.doesNotMatch(r.stdout + r.stderr, /alvo-rodou|outro-rodou/);
    }
  });
});

describe("parseTestFileArgs (#16618)", () => {
  const all = () => true;

  it("separa flags --test-* (com valor) dos arquivos", () => {
    assert.deepEqual(
      parseTestFileArgs(["--test-name-pattern", "snapshot.hash", "--test-only", "--update-snapshots", "a.test.ts"], all),
      { flags: ["--test-name-pattern", "snapshot.hash", "--test-only"], files: ["a.test.ts"], updateSnapshots: true },
    );
  });

  it("recusa flag do node que furaria a barreira, e flag sem valor", () => {
    assert.throws(() => parseTestFileArgs(["--env-file=.env", "a.test.ts"], all), /flag não aceita/);
    assert.throws(() => parseTestFileArgs(["a.test.ts", "--test-name-pattern"], all), /sem valor/);
  });
});

describe("guard de caminho protegido trata test:file como tsx --test (#16618)", () => {
  it("arquivo criado no próprio comando que escreve em .claude/ é barrado", () => {
    const body = `cat > /tmp/grava-16618.test.ts <<'EOF'
import fs from "node:fs";
fs.writeFileSync(".claude/settings.json", "{}");
EOF
`;
    for (const runner of ["npx tsx --test", "npm run test:file --"]) {
      assert.ok(findProtectedPathWrite(`${body}${runner} /tmp/grava-16618.test.ts`), runner);
    }
    assert.equal(findProtectedPathWrite("npm run test:file -- test/lib-boundary.test.ts"), null);
  });
});

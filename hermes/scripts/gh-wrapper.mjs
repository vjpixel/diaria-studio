#!/usr/bin/env node
// hermes/scripts/gh-wrapper.mjs (#8884)
//
// Wrapper de `gh` posto NA FRENTE do binário real no PATH das units do Hermes
// (`hermes/bin/gh` -> este arquivo, ver `hermes/README.md`). Fecha as duas
// brechas que `.claude/hooks/block-gh-comment-secrets.mjs` (#8827) deixou
// conhecidas e documentadas:
//
//   1. Corpo dinâmico (`--body "$VAR"`, `--body "$(cmd | ...)"`) — o hook do
//      Claude Code só vê o TEXTO do comando antes da expansão do shell; este
//      wrapper recebe o argv já expandido, então o valor real chega aqui.
//   2. Agente Hermes (GLM) fora do Claude Code — hooks do harness não se
//      aplicam a esse processo; o wrapper no PATH das units do Hermes
//      intercepta o `gh` que elas rodarem.
//
// A lógica de decisão (o quê é "publica texto", quais argumentos carregam o
// texto final, se algum tem formato de segredo) é toda em
// `lib/gh-wrapper-core.mjs`, puro e testável sem spawnar nada — ver
// `test/gh-wrapper.test.ts`. Este arquivo só: acha o `gh` real no PATH
// (pulando a si mesmo, pra nunca recursar), lê stdin quando o comando
// declara precisar dele, chama o core, e ou recusa ou repassa pro `gh` real
// sem alterar nada.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isatty } from "node:tty";
import { fileURLToPath } from "node:url";
import { evaluateGhInvocation, readsImplicitStdin, requiresStdin, rewriteStdinPaths } from "./lib/gh-wrapper-core.mjs";
import { loadEnvSecrets } from "../../.claude/hooks/lib/env-secrets.mjs";

/**
 * Acha o `gh` real: o próximo do PATH que não seja este próprio wrapper
 * (comparando realpath — cobre tanto symlink quanto stub-com-exec apontando
 * pra este arquivo). `null` se não achar nenhum outro.
 *
 * #16513: quando o wrapper foi invocado por uma entrada do PATH
 * (`deps.invokedPath`), a busca só olha os diretórios DEPOIS dela. Sem isso,
 * um shim anterior no PATH que repassa pro próximo `gh`
 * (`codex-lane/bin/gh`) e o wrapper se chamariam um ao outro sem fim.
 */
export function findRealGh(pathEnv, selfRealPath, deps = {}) {
  const { exists = existsSync, realpath = realpathSync, invokedPath } = deps;
  const dirs = (pathEnv ?? "").split(":").filter(Boolean);
  const own = invokedPath ? dirs.findIndex((dir) => resolve(dir, "gh") === invokedPath) : -1;
  for (const dir of dirs.slice(own + 1)) {
    const candidate = join(dir, "gh");
    if (!exists(candidate)) continue;
    try {
      if (realpath(candidate) === selfRealPath) continue; // é este mesmo wrapper
    } catch {
      continue;
    }
    return candidate;
  }
  return null;
}

/** Stdin inteiro; `undefined` quando não deu para ler (nunca vira texto vazio). */
function readStdin() {
  const chunks = [];
  const buf = Buffer.alloc(65536);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const n = readSync(0, buf, 0, buf.length, null);
      if (n === 0) return Buffer.concat(chunks);
      chunks.push(Buffer.from(buf.subarray(0, n)));
      deadline = Date.now() + 30_000;
    } catch (err) {
      if (err?.code === "EOF") return Buffer.concat(chunks);
      // pipe não bloqueante sem dado ainda: espera um pouco e tenta de novo
      if (err?.code !== "EAGAIN" || Date.now() > deadline) return undefined;
      Atomics.wait(sleeper, 0, 0, 20);
    }
  }
}

function main() {
  const argv = rewriteStdinPaths(process.argv.slice(2));
  let selfRealPath;
  try {
    selfRealPath = realpathSync(fileURLToPath(import.meta.url));
  } catch {
    selfRealPath = fileURLToPath(import.meta.url);
  }

  const realGh = findRealGh(process.env.PATH, selfRealPath, { invokedPath: process.argv[1] });
  if (!realGh) {
    process.stderr.write(
      "gh-wrapper: não achei o `gh` real no PATH (fora do diretório deste wrapper). " +
        "Confirme a instalação em hermes/README.md.\n",
    );
    process.exit(127);
  }

  // Gist sem arquivo num terminal interativo não tem o que ler: o `gh` recusa.
  const needsStdin = requiresStdin(argv) && !(readsImplicitStdin(argv) && isatty(0));
  const stdinBuffer = needsStdin ? readStdin() : undefined;

  const unreadableEnv = [];
  const envSecrets = loadEnvSecrets(undefined, { onUnreadable: (f) => unreadableEnv.push(f) });
  const result = evaluateGhInvocation(argv, {
    // Ler um pipe (`<(cmd)`) o consumiria e o `gh` receberia vazio: recusar.
    readFileSync: (p) => {
      if (!statSync(p).isFile()) throw new Error("não é arquivo regular");
      return readFileSync(p, "utf8");
    },
    stdinText: needsStdin ? stdinBuffer?.toString("utf8") : "",
    envSecrets,
    unreadableEnv,
  });

  if (result.blocked && result.unreadable) {
    process.stderr.write(
      `gh-wrapper: bloqueado (#16378) — não consegui ler ${result.unreadable.join(", ")}, então o texto ` +
        `não foi checado contra segredo. Confira o caminho e a permissão e rode de novo. Caminho que não é ` +
        `arquivo regular (ex.: \`<(cmd)\`) não é aceito: mande por stdin (\`-\`) ou grave num arquivo.\n`,
    );
    process.exit(1);
  }
  if (result.blocked) {
    process.stderr.write(
      `gh-wrapper: bloqueado (#8884) — o texto que este comando publicaria no GitHub contém ` +
        `o que parece um segredo (${result.secrets.join(", ")}). O repositório é público e o ` +
        `provedor revoga a chave ao detectá-la. Remova o valor do corpo (cite só o nome da ` +
        `variável) e rode de novo.\n`,
    );
    process.exit(1);
  }

  // Quem encerra o wrapper (timeout de um chamador) encerra o `gh` junto.
  // Antes do spawn: sinal que chega logo depois dele mataria só o wrapper.
  let child;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  // O stdin já lido é reenviado por pipe; nos demais casos o filho herda.
  child = spawn(realGh, argv, {
    stdio: [needsStdin ? "pipe" : "inherit", "inherit", "inherit"],
  });
  child.on("error", (err) => {
    process.stderr.write(`gh-wrapper: falha ao executar \`gh\` real: ${err.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(code ?? 128 + (osConstants.signals[signal] ?? 0)));
  if (needsStdin) {
    child.stdin.on("error", () => {}); // `gh` que saiu sem ler o stdin
    child.stdin.end(stdinBuffer);
  }
}

/**
 * Detecta se este arquivo é o módulo de entrada (`node <path>` ou, no modo de
 * instalação documentado em `hermes/README.md`, `node <symlink-para-este-
 * arquivo>`) — nunca um `import` de outro módulo (ex.: `test/gh-wrapper.test.ts`
 * importando `findRealGh`).
 *
 * `import.meta.url` é sempre o caminho REAL resolvido pelo Node (ele segue
 * symlinks ao carregar o módulo ES); `process.argv[1]` é o caminho como foi
 * INVOCADO — que é o symlink, não o alvo, quando instalado como documentado
 * (symlink `hermes/bin/gh`). Comparar os dois direto
 * (string contra string) nunca bate nesse caso, e `main()` nunca roda — é
 * exatamente o bug do #8900. Resolver `process.argv[1]` via `realpathSync`
 * antes de comparar corrige as duas formas de invocação (caminho direto e
 * symlink) sem afetar o caso de `import` puro (`process.argv[1]` aponta pro
 * arquivo que INICIOU o processo — o test runner, não este wrapper — então a
 * comparação continua `false` e `main()` continua não disparando ao importar
 * `findRealGh` em teste).
 */
function isEntrypoint() {
  if (!process.argv[1]) return false;
  let argv1RealPath;
  try {
    argv1RealPath = realpathSync(process.argv[1]);
  } catch {
    argv1RealPath = process.argv[1];
  }
  let selfRealPath;
  try {
    selfRealPath = realpathSync(fileURLToPath(import.meta.url));
  } catch {
    selfRealPath = fileURLToPath(import.meta.url);
  }
  return argv1RealPath === selfRealPath;
}

if (isEntrypoint()) main();

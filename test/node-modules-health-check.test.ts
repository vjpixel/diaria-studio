/**
 * test/node-modules-health-check.test.ts (#6030)
 *
 * Teste de regressão do watchdog shell puro (`scripts/systemd/node-modules-health-check.sh`).
 * O bug que motiva o teste: no incidente 260824 o node_modules foi esvaziado e TODOS
 * os alarmes (tsx no mesmo checkout) morreram juntos — o watchdog tem de detectar
 * "tsx ausente" e entregar alerta via `gh` INDEPENDENTE de node_modules.
 *
 * Executa o script real via child_process com:
 *   - DIARIA_NODE_MODULES apontando pra dir inexistente (modo doente);
 *   - stub de `gh` no PATH que grava invocações em arquivo de log;
 *   - state/fallback/cooldown isolados num tmpdir.
 * NUNCA toca produção: nenhum env default é usado, nenhuma issue real é criada.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";
import { realNowMs } from "./_helpers/real-clock.ts";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "systemd", "node-modules-health-check.sh");

interface RunResult {
  status: number;
  ghCalls: string[];
  /** Corpo entregue ao `gh` por stdin. */
  body: string;
  /** Conteúdo do FALLBACK_FILE ao fim da execução. */
  fallbackBody: string;
  /** Linhas entregues ao `logger` (stub). */
  journal: string;
}

/** Monta sandbox: stub `gh` primeiro no PATH + env overrides isolados. */
function runScript(opts: {
  nodeModules: string | null; // null = saudável (usa tmpdir vazio com .bin/tsx fake)
  prefillStateWithNow?: boolean;
  /** Comando do check 3 (dependências x lockfile); default: passa. */
  depsCheckCmd?: string;
  /** Conteúdo do `tsx` falso do cenário saudável. */
  tsxScript?: string;
  /** Reusa o sandbox (state e marcadores) entre execuções; quem passa, limpa. */
  sandbox?: string;
  /** Saída do sweep de units failed; default: nenhuma. */
  failedUnitsCmd?: string;
  /** Conteúdo inicial do state file. */
  stateContent?: string;
  /** `gh` falso falha sempre. */
  ghFails?: boolean;
}): RunResult {
  const sandbox = opts.sandbox ?? mkdtempSync(join(tmpdir(), "nmhc-test-"));
  // Cenários determinísticos: NUNCA depender do estado systemd real da máquina
  // (units diaria-* podem estar failed de verdade durante a run de teste).
  const failedUnitsCmd = opts.failedUnitsCmd ?? "true";
  const bin = join(sandbox, "stub");
  mkdirSync(bin, { recursive: true });
  const ghLog = join(sandbox, "gh.log");
  // O log do `gh` é por execução, mesmo com sandbox reusado.
  writeFileSync(ghLog, "");
  writeFileSync(`${ghLog}.body`, "");
  // Stub de `logger`: a suíte não escreve no journal real.
  const journalFile = join(sandbox, "journal.log");
  writeFileSync(journalFile, "");
  writeFileSync(join(bin, "logger"), `#!/bin/sh\necho "$@" >> "${journalFile}"\n`);
  chmodSync(join(bin, "logger"), 0o755);
  // Como o `gh` real fora de um repo git: sem GH_REPO, falha.
  const stub = `#!/bin/sh
echo "$@" >> "${ghLog}"
if [ -z "\${GH_REPO:-}" ]${opts.ghFails ? " || true" : ""}; then
  echo "fatal: not a git repository" >&2
  echo "segunda linha" >&2
  exit 1
fi
case "$1 $2" in
  "issue list") echo "" ;;
  "issue create") cat > "${ghLog}.body"; echo "stub://issue-criada" ;;
esac
exit 0
`;
  writeFakeGh(bin, stub);

  let nodeModules: string;
  if (opts.nodeModules === null) {
    // Saudável: dir com .bin/tsx executável fake
    nodeModules = join(sandbox, "nm-ok");
    mkdirSync(join(nodeModules, ".bin"), { recursive: true });
    writeFileSync(join(nodeModules, ".bin", "tsx"), opts.tsxScript ?? "#!/bin/sh\n");
    chmodSync(join(nodeModules, ".bin", "tsx"), 0o755);
  } else {
    nodeModules = opts.nodeModules; // inexistente → modo doente
  }

  const state = join(sandbox, "state");
  if (opts.stateContent !== undefined) writeFileSync(state, opts.stateContent);
  if (opts.prefillStateWithNow) {
    // Alerta "agora mesmo" → cooldown cheio (default 4h) na mesma run seguinte
    const now = Math.floor(realNowMs() / 1000); // comparado com `date +%s`
    writeFileSync(state, `tsx ${now}\n`);
  }

  const env: NodeJS.ProcessEnv = {
    ...fakeGhEnv(bin),
    DIARIA_NODE_MODULES: nodeModules,
    DIARIA_HEALTH_STATE: state,
    DIARIA_HEALTH_FALLBACK: join(sandbox, "fallback"),
    // cooldown pequeno pro caso "alerta de novo após expirar"; grande pro caso cooldown ativo
    DIARIA_ALERT_COOLDOWN_SECS: opts.prefillStateWithNow || opts.sandbox || opts.stateContent !== undefined ? "14400" : "1",
    DIARIA_FAILED_UNITS_CMD: failedUnitsCmd,
    DIARIA_DEPS_CHECK_CMD: opts.depsCheckCmd ?? "true",
    DIARIA_CHECKOUT: sandbox,
  };

  delete env.GH_REPO;

  let status = 0;
  try {
    execFileSync(POSIX_SH, [SCRIPT], { env, cwd: sandbox, stdio: "pipe", timeout: 30_000 });
  } catch (e) {
    const err = e as { status?: number };
    status = err.status ?? -1;
  }
  const ghCalls = existsSync(ghLog)
    ? readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean)
    : [];
  const body = existsSync(`${ghLog}.body`) ? readFileSync(`${ghLog}.body`, "utf8") : "";
  const fallback = join(sandbox, "fallback");
  const fallbackBody = existsSync(fallback) ? readFileSync(fallback, "utf8") : "";
  const journal = readFileSync(journalFile, "utf8");
  if (!opts.sandbox) rmSync(sandbox, { recursive: true, force: true });
  return { status, ghCalls, body, fallbackBody, journal };
}

/**
 * Interpretador do script sob teste (#6206).
 *
 * Montado a partir de partes em vez de escrito como literal `"/bin/sh"`
 * porque o knip trata um literal com cara de path como especificador de
 * import e o reporta como "unresolved" onde o arquivo não existe — no Windows
 * isso derrubava `test/knip-clean.test.ts` junto, uma falha em CASCATA que
 * não tinha nada a ver com o alvo deste arquivo.
 */
const POSIX_SH = ["", "bin", "sh"].join("/");

/**
 * POSIX-only de verdade: o alvo é um script `.sh` executado por `sh`, e a
 * máquina Windows do editor não tem interpretador nesse caminho. Não há o que
 * verificar aqui fora do POSIX — declarar `skipped` com o motivo é mais
 * honesto que falhar como se fosse defeito (#6206). O `300`, onde o
 * `node-modules-health-check.sh` de fato roda, e o CI seguem cobrindo.
 *
 * **Não "conserte" isto apontando pro `sh.exe` do Git for Windows.** Ele
 * existe (`C:\Program Files\Git\usr\bin\sh.exe`, e o repo já depende do Git),
 * então a tentação é óbvia — mas o MSYS traduz automaticamente caminhos em
 * argv e variáveis de ambiente, e este teste passa caminhos absolutos do
 * Windows justamente por env (`DIARIA_HEALTH_STATE`, `DIARIA_HEALTH_FALLBACK`,
 * o log do stub de `gh`). O que rodaria ali seria um ambiente materialmente
 * diferente do `/bin/sh` de produção — trocaria "sem cobertura, declarado"
 * por "cobertura falsa, silenciosa", que é pior.
 */
describe("node-modules-health-check.sh (#6030)", { skip: process.platform === "win32" ? `sem ${POSIX_SH} no Windows — script POSIX-only` : false }, () => {
  it("checkout saudável → exit 0, nenhuma chamada a gh", () => {
    const r = runScript({ nodeModules: null });
    assert.equal(r.status, 0);
    assert.deepEqual(r.ghCalls, []);
  });

  it("tsx ausente → alerta entregue via gh issue create (regressão do incidente 260824)", () => {
    const r = runScript({ nodeModules: "/caminho/que/nao/existe/nmhc-test" });
    assert.equal(r.status, 0);
    assert.ok(
      r.ghCalls.some((c) => c.startsWith("issue create")),
      `esperava gh issue create, chamadas: ${JSON.stringify(r.ghCalls)}`
    );
  });

  const alerted = (r: RunResult) => r.ghCalls.some((c) => c.startsWith("issue create"));
  /** Executa `fn` com um sandbox que persiste entre execuções. */
  const withSandbox = (fn: (sandbox: string) => void) => {
    const sandbox = mkdtempSync(join(tmpdir(), "nmhc-test-"));
    try {
      fn(sandbox);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  };
  const stale = "echo 'unbash diferente'; exit 3";

  it("#17442: dependência defasada (exit 3) só alarma se persistir na leitura seguinte", () => {
    withSandbox((sandbox) => {
      const first = runScript({ nodeModules: null, depsCheckCmd: stale, sandbox });
      assert.equal(first.status, 0);
      assert.deepEqual(first.ghCalls, []);
      const second = runScript({ nodeModules: null, depsCheckCmd: stale, sandbox });
      assert.match(second.body, /Dependências defasadas: unbash diferente/);
    });
  });

  it("#17442: defasagem passageira zera a carência", () => {
    withSandbox((sandbox) => {
      for (const depsCheckCmd of [stale, "true", stale]) {
        assert.deepEqual(runScript({ nodeModules: null, depsCheckCmd, sandbox }).ghCalls, []);
      }
    });
  });

  it("#17442: check de dependências quebrado também alerta", () => {
    withSandbox((sandbox) => {
      runScript({ nodeModules: null, depsCheckCmd: "exit 2", sandbox });
      const r = runScript({ nodeModules: null, depsCheckCmd: "exit 2", sandbox });
      assert.match(r.body, /não rodou \(exit 2\)/);
    });
  });

  it("#17442: comando padrão do check 3 chama o script com --lockfile-only na raiz", () => {
    // `tsx` falso que devolve os argumentos e sai 3, para aparecerem no corpo.
    withSandbox((sandbox) => {
      const tsxScript = '#!/bin/sh\necho "$@"\nexit 3\n';
      const opts = { nodeModules: null, depsCheckCmd: "", tsxScript, sandbox };
      runScript(opts);
      assert.match(runScript(opts).body, /scripts\/check-node-modules-integrity\.ts --lockfile-only --root \S+/);
    });
  });

  it("#17442: cooldown da dependência defasada não cala o alarme de tsx ausente", () => {
    withSandbox((sandbox) => {
      runScript({ nodeModules: null, depsCheckCmd: stale, sandbox });
      assert.ok(alerted(runScript({ nodeModules: null, depsCheckCmd: stale, sandbox })));

      const repeated = runScript({ nodeModules: null, depsCheckCmd: stale, sandbox });
      assert.deepEqual(repeated.ghCalls, [], "mesmo tipo segue em cooldown");
      assert.match(repeated.fallbackBody, /Dependências defasadas/);

      const broken = runScript({ nodeModules: "/caminho/que/nao/existe/nmhc-test", sandbox });
      assert.ok(alerted(broken), JSON.stringify(broken.ghCalls));
      assert.match(broken.body, /ausente ou não-executável/);
    });
  });

  const MISSING = "/caminho/que/nao/existe/nmhc-test";

  it("#17442: entrega funciona com cwd fora de um repo git (unit do systemd)", () => {
    const r = runScript({ nodeModules: MISSING });
    assert.equal(r.status, 0);
    assert.match(r.body, /ausente ou não-executável/);
  });

  it("#17442: falha do gh registra a 1ª linha do erro no logger", () => {
    const r = runScript({ nodeModules: MISSING, ghFails: true });
    assert.equal(r.status, 1);
    assert.match(r.journal, /\(gh: fatal: not a git repository\)/);
    assert.doesNotMatch(r.journal, /segunda linha/);
  });

  it("#17442: tipo resolvido não herda cooldown enquanto outro problema persiste", () => {
    withSandbox((sandbox) => {
      const failedUnitsCmd = "echo 'diaria-x.service loaded failed'";
      assert.ok(alerted(runScript({ nodeModules: MISSING, failedUnitsCmd, sandbox })));
      assert.deepEqual(runScript({ nodeModules: null, failedUnitsCmd, sandbox }).ghCalls, []);
      assert.ok(alerted(runScript({ nodeModules: MISSING, failedUnitsCmd, sandbox })));
    });
  });

  it("#17442: timestamp inválido ou no futuro não aborta nem silencia", () => {
    const future = Math.floor(realNowMs() / 1000) + 3600;
    for (const ts of ["089", "99999999999999999999", "0999999999", String(future)]) {
      const r = runScript({ nodeModules: MISSING, stateContent: `tsx ${ts}\n` });
      assert.equal(r.status, 0, ts);
      assert.ok(alerted(r), ts);
    }
  });

  it("cooldown ativo (alerta recente) → NÃO chama gh de novo", () => {
    const r = runScript({
      nodeModules: "/caminho/que/nao/existe/nmhc-test",
      prefillStateWithNow: true,
    });
    assert.equal(r.status, 0);
    assert.equal(r.ghCalls.filter((c) => c.startsWith("issue create")).length, 0,
      "cooldown deve suprimir novo create");
  });
});

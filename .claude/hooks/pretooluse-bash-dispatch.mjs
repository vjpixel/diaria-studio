// PreToolUse hook (matcher Bash) — despachante único dos 16 guards de Bash
// (#14045).
//
// Antes, `.claude/settings.json` registrava os 16 guards como 16 hooks
// separados: o harness spawnava 16 processos `node` em paralelo a cada Bash.
// Medido em 26/11/2026 no Neo: ~0,3 s por Bash sem carga, mais com outras
// sessões ativas. Este arquivo é o único hook PreToolUse/Bash dos guards:
// roda os 16 em paralelo e devolve UMA saída combinada.
//
// Onde cada guard roda (`mode` em `GUARDS`):
// - `worker`: numa Worker própria (`pretooluse-bash-dispatch-worker.mjs`),
//   fora do event loop daqui. Só guard puro (injeção de `--session-id`, laço
//   de `gh pr checks`, review cru): travado num laço, `terminate()` no teto
//   dele e ele fica sem saída.
// - `spawn-if-applies`: todo guard que toca disco ou git, em processo
//   próprio, só quando o filtro dele (`appliesTo`, exportado pelo hook, puro,
//   sem disco) diz que ele tem o que decidir. Os filtros de todos esses
//   guards rodam numa Worker única (`pretooluse-bash-dispatch-filter.mjs`),
//   com teto por passo e teto da fase (#14302): filtro travado é terminado
//   e os seguintes continuam numa Worker nova. No Bash comum nenhum se
//   aplica e não há spawn de processo, só essa thread. Processo travado em
//   disco, git ou rede é morto no teto dele com a árvore de filhos
//   (`killProcessTree`), como o harness fazia.
//
// O que é preservado, guard a guard:
// - Mesma entrada: cada guard recebe o stdin CRU original (no harness os 16
//   rodavam em paralelo e nenhum via o `updatedInput` de outro).
// - Mesma decisão e mensagem: a saída é a que o CLI do guard escreveria (o
//   CLI de cada um chama o mesmo `runHook`).
// - Mesma composição (`combineHookOutputs`): deny > ask > allow; no empate,
//   o primeiro na ordem de `GUARDS` (a ordem antiga do settings.json);
//   `updatedInput` só sem deny; `systemMessage`/`additionalContext` somados.
// - Mesmo teto por guard (`timeoutMs` = o `timeout` antigo), e todos correm
//   em paralelo: o pior caso do grupo é o maior teto, não a soma.
//
// O que mudou de propósito (review da PR #14107):
// - Deny sai NA HORA: assim que um guard nega e nenhum anterior a ele na
//   ordem está pendente, a saída é escrita e o processo sai. Um guard lento
//   ou travado depois dele não atrasa nem apaga o deny.
// - Falha de guard (não carregou, lançou, passou do teto, filtro lançou)
//   aparece no `systemMessage`, além do stderr: nunca é silêncio com exit 0.
// - Filtro que lança ou não decide no teto dele (#14302): o guard de PII e
//   o de merge rodam mesmo assim (`onFilterError: "run"`, fail-closed), com
//   o teto do CLI inteiro; os demais ficam sem decisão, com o aviso.
//
// Por que nenhum guard de disco roda em Worker: uma Worker presa numa chamada
// nativa bloqueante não termina com `terminate()`, e o Node espera a thread
// antes de sair, com qualquer forma de saída que devolva código 0 (ver o
// docblock de `GUARDS`). A Worker de filtros só roda `appliesTo`, que é puro
// por contrato; o resíduo é um import preso em I/O nativo (disco travado),
// que antes do #14302 travava a própria thread principal. Um processo por
// filtro cobriria esse caso, mas custava ~3x a latência de todo Bash
// (medição na PR #14326). Teste: `test/pretooluse-bash-dispatch-14045.test.ts`
// trava que os guards de `worker` não importam `node:fs` nem
// `node:child_process`.
//
// Equivalência travada em `test/pretooluse-bash-dispatch-14045.test.ts`.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { hookBlockLogDisabled, logHookBlock } from "./lib/hook-block-log.mjs";
import { hookFailureReason } from "./lib/hook-failure-warning.mjs";

const HOOK_DIR = dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = join(HOOK_DIR, "pretooluse-bash-dispatch-worker.mjs");
const FILTER_SCRIPT = join(HOOK_DIR, "pretooluse-bash-dispatch-filter.mjs");

/**
 * Teto de um passo da Worker de filtros (import + `appliesTo` de um guard),
 * em ms (#14302). Um filtro normal decide em milissegundos; o primeiro passo
 * inclui o import das libs comuns. A partida da thread não entra: o passo só
 * conta a partir do `ready` da Worker (#14451); antes dele, só o teto da fase.
 */
export const FILTER_STEP_TIMEOUT_MS = 2_000;

/** Teto da fase de filtros inteira, em ms (#14302): soma-se ao maior teto de CLI no pior caso. */
export const FILTER_TOTAL_TIMEOUT_MS = 5_000;

/**
 * Os guards, na ordem do settings.json antes do #14045 (guard novo entra no
 * fim, #14216). `timeoutMs` é o
 * `timeout` que o hook tinha lá. `onFilterError` (só `spawn-if-applies`):
 * `"run"` roda o guard quando o `appliesTo` lança; `"skip"` (padrão) não.
 * `onTimeout: "deny"` (#16747): CLI que passa do teto NEGA, quando o filtro
 * confirmou que o guard se aplica (nos dois que usam: `gh pr create`). O motivo
 * vem do `timeoutDenyReason(payload)` do guard, que devolve `null` quando não
 * há o que negar (escape hatch, PR de outro repo, comprovante da conferência
 * à mão; `onAllow(saída)` leva o aviso dele, #16784). Os `git` desses motivos
 * dividem `TIMEOUT_DENY_BUDGET_MS`, com uma fatia reservada a cada guard.
 * `failureAsContext`: a falha do guard vai também no `additionalContext`
 * (o `inject-session-id` que falha deixa o comando sem `--session-id`, e o
 * modelo precisa saber disso para não ler o erro seguinte como outra coisa).
 *
 * Só guard PURO (sem disco, sem git, sem rede) roda em `worker`: travado num
 * laço, `terminate()` o encerra. Uma Worker presa numa chamada nativa não
 * encerraria, e o Node espera a thread antes de sair (medido em 26/11/2026:
 * `process.exit`, `process.reallyExit` e `unref()` esperam; matar o próprio
 * processo sai com código 1, e o harness descarta o JSON de saída com código
 * diferente de 0). Por isso todo guard que toca disco ou git roda em
 * processo próprio.
 */
export const GUARDS = Object.freeze([
  { file: "inject-session-id.mjs", mode: "worker", timeoutMs: 10_000, failureAsContext: true },
  { file: "block-gh-pr-merge-subagent.mjs", mode: "spawn-if-applies", timeoutMs: 10_000, onFilterError: "run" },
  { file: "block-gh-comment-secrets.mjs", mode: "spawn-if-applies", timeoutMs: 10_000, onFilterError: "run" },
  { file: "block-branch-checkout-main.mjs", mode: "spawn-if-applies", timeoutMs: 10_000 },
  { file: "block-pr-create-pii-runtime-artifacts.mjs", mode: "spawn-if-applies", timeoutMs: 30_000, onFilterError: "run" },
  // #16726: teto maior que o do `tsc` dele (75 s), e roda mesmo com o filtro estourado sob carga.
  { file: "block-pr-create-tsc-failure.mjs", mode: "spawn-if-applies", timeoutMs: 90_000, onFilterError: "run", onTimeout: "deny" },
  { file: "block-pr-create-orchestrator-snapshot-stale.mjs", mode: "spawn-if-applies", timeoutMs: 30_000 },
  { file: "block-pr-create-test-runner-import.mjs", mode: "spawn-if-applies", timeoutMs: 30_000 },
  { file: "block-unsafe-shared-checkout-ops.mjs", mode: "spawn-if-applies", timeoutMs: 10_000, onFilterError: "run" },
  { file: "block-worktree-bare-push.mjs", mode: "spawn-if-applies", timeoutMs: 10_000 },
  { file: "block-npm-install-node-modules-symlink.mjs", mode: "spawn-if-applies", timeoutMs: 10_000 },
  { file: "block-worktree-alien-commit.mjs", mode: "spawn-if-applies", timeoutMs: 10_000, onFilterError: "run" },
  { file: "block-continuo-master-commit.mjs", mode: "spawn-if-applies", timeoutMs: 10_000 },
  { file: "block-handwritten-pr-checks-loop.mjs", mode: "worker", timeoutMs: 10_000 },
  { file: "block-raw-pr-review-comment.mjs", mode: "worker", timeoutMs: 10_000 },
  { file: "block-bash-protected-path-write.mjs", mode: "spawn-if-applies", timeoutMs: 10_000, onFilterError: "run" },
  // Depois do #14045 (fora da lista antiga): preflight de invariantes e removal-declaration (#14216).
  // #16701: teto maior que o do CLI dele (75 s), e roda mesmo com o filtro estourado sob carga.
  { file: "block-pr-create-preflight.mjs", mode: "spawn-if-applies", timeoutMs: 90_000, onFilterError: "run", onTimeout: "deny" },
  // #16803: rembg/birefnet fora do run-heavy.
  { file: "block-heavy-model-outside-run-heavy.mjs", mode: "worker", timeoutMs: 10_000 },
  // #17805: `tsx --test` direto deixa pastas no temporário.
  { file: "block-tsx-test-direct.mjs", mode: "worker", timeoutMs: 10_000 },
]);

/** Folga sobre o maior teto: partida do node, das Workers e dos processos. */
export const STARTUP_MARGIN_MS = 15_000;

/**
 * Tempo, em ms, para os `git` de TODOS os `timeoutDenyReason` de uma chamada
 * (#16747). Eles são síncronos e rodam em série nesta thread, então somam ao
 * pior caso, ao contrário dos CLIs. Cada guard com `onTimeout: "deny"` ainda
 * pendente tem total/n reservado; o que já terminou libera a fatia (#16784).
 */
export const TIMEOUT_DENY_BUDGET_MS = 9_000;

/**
 * Pior caso do grupo, em ms. Os guards correm todos em paralelo (nenhum
 * espera outro), então a cadeia em série de cada guard é o filtro (teto da
 * fase de filtros, #14302) e depois o CLI (o teto dele): o pior caso é a
 * fase de filtros mais o maior teto, mais os motivos de deny por estouro e a
 * folga de partida.
 */
export function worstCaseMs(guards = GUARDS) {
  const denyMs = guards.some((g) => g.onTimeout === "deny") ? TIMEOUT_DENY_BUDGET_MS : 0;
  return FILTER_TOTAL_TIMEOUT_MS + Math.max(0, ...guards.map((g) => g.timeoutMs)) + denyMs + STARTUP_MARGIN_MS;
}

const DECISION_RANK = { deny: 3, ask: 2, allow: 1 };

/** Lê a saída de um guard como objeto JSON; texto que não é objeto JSON é ignorado (o harness também não tirava decisão dele). */
function parseHookOutput(text) {
  if (typeof text !== "string" || text.trim() === "") return null;
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Combina as saídas dos guards (texto cru, na ordem de `GUARDS`) numa saída
 * só, com a semântica que o harness aplicava a vários hooks do mesmo evento:
 * - decisão: a mais restritiva (deny > ask > allow); no empate, a primeira,
 *   com o motivo dela;
 * - `updatedInput`: o do primeiro guard que reescreveu o comando, só sem
 *   deny (comando negado não roda, a reescrita não importa);
 * - `systemMessage` e `additionalContext`: todos, um por linha;
 * - outra chave de topo (`continue`, `stopReason`...): a primeira.
 * `notices` (falhas do próprio despachante) entram no fim do `systemMessage`;
 * `contextNotices` (falha de guard cujo silêncio o modelo precisa saber, ex.
 * `--session-id` não injetado) também no fim do `additionalContext`.
 * Uma saída única, sem aviso, volta igual. Nada a dizer: `null`.
 */
export function combineHookOutputs(outputs, notices = [], contextNotices = []) {
  const parsed = outputs.map(parseHookOutput).filter((o) => o !== null);
  if (parsed.length === 0 && notices.length === 0 && contextNotices.length === 0) return null;

  let decided = null;
  for (const o of parsed) {
    const rank = DECISION_RANK[o.hookSpecificOutput?.permissionDecision] ?? 0;
    if (rank > 0 && (decided === null || rank > DECISION_RANK[decided.permissionDecision])) {
      decided = o.hookSpecificOutput;
    }
  }

  const result = {};
  const messages = parsed.map((o) => o.systemMessage).filter((m) => typeof m === "string" && m !== "");
  messages.push(...notices);
  if (messages.length > 0) result.systemMessage = messages.join("\n");
  for (const o of parsed) {
    for (const [key, value] of Object.entries(o)) {
      if (key === "systemMessage" || key === "hookSpecificOutput" || key in result) continue;
      result[key] = value;
    }
  }

  const specific = { hookEventName: "PreToolUse" };
  if (decided !== null) {
    specific.permissionDecision = decided.permissionDecision;
    if (decided.permissionDecisionReason !== undefined) {
      specific.permissionDecisionReason = decided.permissionDecisionReason;
    }
  }
  if (decided?.permissionDecision !== "deny") {
    const rewrite = parsed.find((o) => o.hookSpecificOutput?.updatedInput !== undefined);
    if (rewrite) specific.updatedInput = rewrite.hookSpecificOutput.updatedInput;
  }
  const contexts = parsed
    .map((o) => o.hookSpecificOutput?.additionalContext)
    .filter((c) => typeof c === "string" && c !== "");
  contexts.push(...contextNotices);
  if (contexts.length > 0) specific.additionalContext = contexts.join("\n");
  if (Object.keys(specific).length > 1) result.hookSpecificOutput = specific;

  return Object.keys(result).length > 0 ? result : null;
}

function isDeny(text) {
  return parseHookOutput(text)?.hookSpecificOutput?.permissionDecision === "deny";
}

function notice(file, what, outcome = "guard sem decisão nesta chamada") {
  const line = `pretooluse-bash-dispatch (#14045): ${file} ${what}; ${outcome}.`;
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    // stderr indisponível: o aviso ainda vai no systemMessage.
  }
  return line;
}

/**
 * Guard numa Worker. Resolve `{ out, notice?, stop }`; `stop()` encerra a
 * Worker (quando a decisão sai antes de ela terminar).
 */
function runInWorker(guard, raw, hooksDir) {
  let worker;
  // #17150: depois da resposta (ou do encerramento pedido aqui), `exit`/`error`
  // não viram aviso: `notice()` escreve no stderr antes de `finish` descartar.
  let settled = false;
  let stopped = false;
  let timer;
  const terminate = () => {
    try {
      worker?.terminate();
    } catch {
      // já saiu
    }
  };
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    terminate();
  };
  const done = new Promise((resolve) => {
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => {
      terminate();
      finish({ out: "", notice: notice(guard.file, `passou de ${guard.timeoutMs} ms`) });
    }, guard.timeoutMs);
    try {
      worker = new Worker(WORKER_SCRIPT, {
        workerData: { url: pathToFileURL(join(hooksDir, guard.file)).href, raw },
        // stdout da Worker separado e descartado: só a mensagem dela conta,
        // e escrita solta não corrompe o JSON do despachante.
        stdout: true,
        stderr: false,
      });
      worker.stdout.resume();
    } catch (err) {
      finish({ out: "", notice: notice(guard.file, `não abriu a Worker (${err?.message ?? err})`) });
      return;
    }
    worker.on("message", (m) =>
      finish(m?.error !== undefined ? { out: "", notice: notice(guard.file, String(m.error)) } : { out: String(m?.out ?? "") }),
    );
    const fail = (what) => {
      if (!settled && !stopped) finish({ out: "", notice: notice(guard.file, what) });
    };
    worker.on("error", (err) => fail(`falhou (${err?.message ?? err})`));
    worker.on("exit", () => fail("saiu sem resposta"));
  });
  return { done, stop };
}

/**
 * Mata o processo do guard E os filhos dele (tsc, node --test, git): no
 * win32 `taskkill /T /F`, no POSIX o grupo de processos (o filho nasce
 * `detached`, líder do próprio grupo). Sem isso, matar só o guard deixaria
 * o tsc ou o teste órfão rodando.
 */
export function killProcessTree(child, { platform = process.platform, spawnFn = spawn, killFn = process.kill } = {}) {
  if (!child || typeof child.pid !== "number" || child.exitCode !== null || child.signalCode !== null) return;
  const fallback = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // já saiu
    }
  };
  try {
    if (platform === "win32") {
      const k = spawnFn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
      k.on?.("error", fallback);
      k.unref?.();
    } else {
      killFn(-child.pid, "SIGKILL");
    }
  } catch {
    fallback();
  }
}

/**
 * Avalia os filtros (`import` + `appliesTo`) dos guards `spawn-if-applies`
 * numa Worker única (#14302): uma thread por Bash, sem processo por filtro.
 * Os filtros são puros, então `terminate()` encerra qualquer um travado
 * (laço síncrono, import que nunca resolve).
 *
 * A Worker decide os guards em série, na ordem de `entries`. Um passo que
 * passa de `stepMs` sem resposta é do primeiro guard pendente: a Worker é
 * terminada, esse guard sai com `{ timeout }` e outra Worker segue com os
 * demais. `totalMs` limita a fase inteira: quem não decidiu até lá sai com
 * `{ timeout }`. Erro ou saída da Worker sem resposta caem no primeiro
 * pendente do mesmo jeito. O passo só começa a contar quando a Worker manda
 * `{ ready }` (#14451): a partida da thread, paga de novo a cada Worker nova,
 * corre só contra `totalMs`, sem ser cobrada do guard da vez.
 *
 * Devolve `{ results, stop }`: `results` mapeia o índice do guard para uma
 * promessa de `{ applies } | { error } | { timeout }`; `stop()` encerra a
 * Worker viva (as promessas pendentes ficam sem resolver).
 */
function startFilters(entries, raw, hooksDir, { stepMs, totalMs, script = FILTER_SCRIPT }) {
  const resolvers = new Map();
  const results = new Map();
  for (const { i } of entries) results.set(i, new Promise((resolve) => resolvers.set(i, resolve)));
  let pending = entries.slice();
  let worker = null;
  let stepTimer;
  let stopped = false;
  const started = Date.now();

  const settle = (i, value) => {
    const resolve = resolvers.get(i);
    if (!resolve) return;
    resolvers.delete(i);
    pending = pending.filter((e) => e.i !== i);
    resolve(value);
  };
  const terminate = () => {
    clearTimeout(stepTimer);
    const w = worker;
    worker = null;
    if (!w) return;
    w.removeAllListeners();
    w.on("error", () => {});
    try {
      w.terminate();
    } catch {
      // já saiu
    }
  };
  const failHead = (value) => {
    terminate();
    if (pending.length > 0) settle(pending[0].i, value);
    launch();
  };
  const expireAll = () => {
    terminate();
    for (const { i } of [...pending]) settle(i, { timeout: totalMs });
  };
  // Antes do `ready` da Worker (#14451), só o teto da fase corre: a partida
  // da thread não é cobrada do passo do guard da vez, senão uma partida lenta
  // estoura o passo de cada Worker nova e derruba os pendentes em cascata.
  const armStartup = () => {
    clearTimeout(stepTimer);
    const left = totalMs - (Date.now() - started);
    if (left <= 0) return expireAll();
    stepTimer = setTimeout(expireAll, left);
  };
  const arm = () => {
    clearTimeout(stepTimer);
    const left = totalMs - (Date.now() - started);
    if (left <= 0) {
      expireAll();
      return;
    }
    const wait = Math.min(stepMs, left);
    stepTimer = setTimeout(() => {
      if (Date.now() - started >= totalMs) {
        terminate();
        for (const { i } of [...pending]) settle(i, { timeout: totalMs });
      } else {
        failHead({ timeout: wait });
      }
    }, wait);
  };
  const launch = () => {
    if (stopped || pending.length === 0) return;
    let w;
    try {
      w = new Worker(script, {
        workerData: {
          raw,
          entries: pending.map(({ i, guard }) => ({ i, url: pathToFileURL(join(hooksDir, guard.file)).href })),
        },
        // Escrita solta de um import não corrompe o JSON do despachante.
        stdout: true,
        stderr: false,
      });
      w.stdout.resume();
    } catch (err) {
      for (const { i } of [...pending]) settle(i, { error: `não abriu a Worker de filtros (${err?.message ?? err})` });
      return;
    }
    worker = w;
    w.on("message", (m) => {
      if (worker !== w) return;
      if (m?.ready === true) {
        arm();
        return;
      }
      if (m?.error !== undefined) settle(m.i, { error: String(m.error) });
      else settle(m?.i, { applies: m?.applies === true });
      if (pending.length > 0) arm();
      else terminate();
    });
    w.on("error", (err) => worker === w && failHead({ error: `Worker de filtros falhou (${err?.message ?? err})` }));
    w.on("exit", () => worker === w && failHead({ error: "filtro saiu sem resposta" }));
    armStartup();
  };

  launch();
  return {
    results,
    stop: () => {
      stopped = true;
      terminate();
    },
  };
}

/**
 * Saída do guard com `onTimeout: "deny"` que passou do teto (#16747), ou `""`
 * quando não há o que negar. `confirmed`: o filtro já disse que se aplica. Sem
 * isso (filtro estourado, guard rodado por precaução) o `appliesTo` é
 * conferido aqui, e só um `true` nega. Confirmado, guard sem
 * `timeoutDenyReason`, ou que lança, nega com o motivo genérico. Motivo `null`
 * com `onAllow` chamado devolve essa saída (aviso do comprovante, #16784).
 */
async function timeoutDenyOutput(guard, raw, hooksDir, confirmed, budget) {
  let reason;
  let allowed = "";
  try {
    const mod = await import(pathToFileURL(join(hooksDir, guard.file)).href);
    const payload = JSON.parse(raw);
    if (!confirmed) {
      if (mod.appliesTo(payload) !== true) return "";
      confirmed = true;
    }
    const started = Date.now();
    // Só o que sobra depois das fatias dos outros guards ainda pendentes (#16784).
    budget.pending.delete(guard);
    const slice = Math.max(0, budget.leftMs - budget.pending.size * budget.sliceMs);
    try {
      reason = mod.timeoutDenyReason(payload, {
        deadline: started + slice,
        onAllow: (output) => (allowed = JSON.stringify(output)),
      });
    } finally {
      budget.leftMs -= Date.now() - started;
    }
  } catch (err) {
    if (!confirmed) return "";
    reason =
      `gh pr create bloqueado: ${guard.file} passou de ${guard.timeoutMs} ms e não montou o comando da conferência à mão ` +
      `(${err?.message ?? err}). Repita quando a máquina estiver com menos carga.`;
  }
  if (reason === null) return allowed;
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  });
}

/**
 * Guard em processo próprio, só quando o filtro dele diz que se aplica.
 * `filterResult` é a promessa de `startFilters` para este guard. O teto do
 * guard (`timeoutMs`) conta a partir do spawn do CLI; o filtro tem o teto
 * dele (#14302). Filtro que não decide a tempo é tratado como filtro que
 * lançou: com `onFilterError: "run"` o CLI roda por precaução (fail-closed).
 */
function runSpawnIfApplies(guard, raw, payloadError, hooksDir, filterResult, denyBudget) {
  let child;
  let stopped = false;
  let timer;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    killProcessTree(child);
  };
  const done = new Promise((resolve) => {
    let filterNotice;
    let out = "";
    let settled = false;
    let confirmed = false;
    let timedOut = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      denyBudget.pending.delete(guard); // terminou: a fatia dele fica livre
      const notices = [filterNotice, value.notice].filter(Boolean);
      resolve({ out: value.out, notice: notices.length > 0 ? notices.join("\n") : undefined });
    };
    const runCli = () => {
      if (stopped || settled) return;
      timer = setTimeout(() => {
        stop();
        // O `close` do processo morto chega antes do motivo: não pode decidir.
        timedOut = true;
        const what = `passou de ${guard.timeoutMs} ms`;
        if (guard.onTimeout === "deny") {
          timeoutDenyOutput(guard, raw, hooksDir, confirmed, denyBudget).then((decided) => {
            const outcome = isDeny(decided) ? "gh pr create negado" : decided ? "liberado pelo comprovante" : undefined;
            finish({ out: decided, notice: notice(guard.file, what, outcome) });
          });
        } else finish({ out: "", notice: notice(guard.file, what) });
      }, guard.timeoutMs);
      try {
        child = spawn(process.execPath, [join(hooksDir, guard.file)], {
          stdio: ["pipe", "pipe", "inherit"],
          windowsHide: true,
          // POSIX: líder do próprio grupo, para `killProcessTree` levar os netos.
          detached: process.platform !== "win32",
        });
      } catch (err) {
        finish({ out: "", notice: notice(guard.file, `não spawnou (${err?.message ?? err})`) });
        return;
      }
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => (out += c));
      child.on("error", (err) => finish({ out: "", notice: notice(guard.file, `falhou (${err?.message ?? err})`) }));
      child.on("close", () => {
        if (!timedOut) finish({ out });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(raw);
    };
    const filterFailed = (what) => {
      const run = guard.onFilterError === "run";
      filterNotice = notice(guard.file, `${what}${run ? ", guard rodado por precaução" : ""}`);
      if (run) runCli();
      else finish({ out: "" });
    };
    if (payloadError !== null || !filterResult) {
      if (guard.onFilterError === "run") runCli();
      else finish({ out: "" });
    } else {
      filterResult.then((res) => {
        if (settled || stopped) return;
        if (res.timeout !== undefined) filterFailed(`filtro não decidiu em ${res.timeout} ms`);
        else if (res.error !== undefined) filterFailed(`filtro lançou (${res.error})`);
        else if (res.applies === true) {
          confirmed = true;
          runCli();
        } else finish({ out: "" });
      });
    }
  });
  return { done, stop };
}

/**
 * Roda os guards em paralelo e resolve assim que a decisão está fechada:
 * - um deny cujos anteriores na ordem já terminaram (sem deny): na hora;
 * - senão, quando todos terminaram.
 * Devolve `{ outputs, notices, early }` (saídas na ordem de `guards`; as de
 * guard ainda pendente numa saída antecipada ficam `""`). Os pendentes são
 * encerrados antes de resolver.
 */
export function runGuards(
  raw,
  {
    guards = GUARDS,
    hooksDir = HOOK_DIR,
    filterStepMs = FILTER_STEP_TIMEOUT_MS,
    filterTotalMs = FILTER_TOTAL_TIMEOUT_MS,
    filterScript = FILTER_SCRIPT,
    denyBudgetMs = TIMEOUT_DENY_BUDGET_MS,
  } = {},
) {
  // Parse só para detectar stdin inválido; cada filtro faz o próprio parse.
  let payloadError = null;
  try {
    JSON.parse(raw || "{}");
  } catch (err) {
    payloadError = err;
  }
  const outputs = new Array(guards.length).fill("");
  const noticesByGuard = new Array(guards.length).fill(null);
  const settled = new Array(guards.length).fill(false);
  const filterEntries =
    payloadError === null
      ? guards.flatMap((guard, i) => (guard.mode === "spawn-if-applies" ? [{ i, guard }] : []))
      : [];
  const filters =
    filterEntries.length > 0
      ? startFilters(filterEntries, raw, hooksDir, { stepMs: filterStepMs, totalMs: filterTotalMs, script: filterScript })
      : null;
  const denyGuards = guards.filter((g) => g.onTimeout === "deny");
  const denyBudget = {
    leftMs: denyBudgetMs,
    sliceMs: Math.floor(denyBudgetMs / Math.max(1, denyGuards.length)),
    pending: new Set(denyGuards),
  };
  const runs = guards.map((g, i) =>
    g.mode === "spawn-if-applies"
      ? runSpawnIfApplies(g, raw, payloadError, hooksDir, filters?.results.get(i), denyBudget)
      : runInWorker(g, raw, hooksDir),
  );
  return new Promise((resolve) => {
    let resolved = false;
    const conclude = (early) => {
      if (resolved) return;
      resolved = true;
      filters?.stop();
      for (const [i, r] of runs.entries()) if (!settled[i]) r.stop();
      const notices = noticesByGuard.filter(Boolean);
      if (payloadError !== null) notices.unshift(notice("stdin", `não é JSON (${hookFailureReason(payloadError)})`));
      const contextNotices = noticesByGuard.filter((n, i) => n && guards[i].failureAsContext === true);
      resolve({ outputs: [...outputs], notices, contextNotices, early });
    };
    const check = () => {
      for (let i = 0; i < guards.length; i++) {
        if (!settled[i]) return; // anterior pendente: não decide ainda
        if (isDeny(outputs[i])) return conclude(i < guards.length - 1 && settled.some((s) => !s));
      }
      conclude(false);
    };
    runs.forEach((r, i) =>
      r.done.then((res) => {
        outputs[i] = res.out;
        noticesByGuard[i] = res.notice ?? null;
        settled[i] = true;
        check();
      }),
    );
    if (guards.length === 0) conclude(false);
  });
}

/** Um `hook_block` por guard que negou (#16655). Pendente encerrado numa saída antecipada não conta. */
async function logDenies(outputs, { guards = GUARDS, hooksDir = HOOK_DIR } = {}) {
  // Só carrega o código dos guards; quem toca `data/` é o filho do logHookBlock.
  if (hookBlockLogDisabled()) return;
  for (const [i, out] of outputs.entries()) {
    if (!isDeny(out)) continue;
    let constants = {};
    try {
      constants = await import(pathToFileURL(join(hooksDir, guards[i].file)).href);
    } catch {
      // sem as constantes o código sai "dinamico"
    }
    logHookBlock(guards[i].file, parseHookOutput(out).hookSpecificOutput.permissionDecisionReason, constants);
  }
}

/** Saída final do despachante (texto JSON) ou `""` quando ninguém tem o que dizer. */
export async function dispatch(raw, opts) {
  const { outputs, notices, contextNotices } = await runGuards(raw, opts);
  await logDenies(outputs, opts);
  const combined = combineHookOutputs(outputs, notices, contextNotices);
  return combined === null ? "" : JSON.stringify(combined);
}

const _argv1 = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) ||
  import.meta.url === `file://${_argv1}` ||
  import.meta.url === `file:///${_argv1.replace(/^\//, "")}`
) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", async () => {
    let out = "";
    try {
      out = await dispatch(data);
    } catch (err) {
      // O despachante quebrado não trava Bash, mas avisa.
      out = JSON.stringify({ systemMessage: notice("despachante", `lançou (${err?.message ?? err})`) });
    }
    // Sai explicitamente: Worker encerrada ou processo morto podem deixar
    // handle vivo por um instante.
    if (out) process.stdout.write(out, () => process.exit(0));
    else process.exit(0);
  });
}

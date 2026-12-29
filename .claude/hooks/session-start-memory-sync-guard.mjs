#!/usr/bin/env node
// SessionStart hook — avisa quando o diretório de memória local
// (`~/.claude/projects/{slug}/memory/`) está FORA do mecanismo de sync do
// #7533 (repo git próprio + `_index.json` como manifesto de curadoria),
// item 2 do resíduo #7759.
//
// Wired em .claude/settings.json sob hooks.SessionStart — SEGUNDO hook
// desse tipo neste repo, ao lado de `session-start-claude-config-sync.mjs`
// (não substitui, os dois coexistem no mesmo array).
//
// ─────────────────────────────────────────────────────────────────────────
// POR QUE UM HOOK VENDORADO AQUI, EM VEZ DE UM ITEM NO ALARME DE DRIFT
// EXISTENTE (a 2ª opção que a issue oferecia)
// ─────────────────────────────────────────────────────────────────────────
//
// Um alarme de drift, neste repo, é uma scheduled task — e scheduled tasks
// só rodam no `300`/servidor (decisão já em vigor: máquinas locais não
// rodam mais tasks agendadas, ver CLAUDE.md e
// `docs/scheduled-tasks-registry.md`). O `300` já É uma máquina
// conectada — um alarme rodando lá nunca alcança o estado LOCAL de uma
// máquina que está justamente fora do mecanismo (não há como o `300`
// enxergar `~/.claude/projects/.../memory/` do ZenBook sem que o ZenBook
// primeiro sincronize algo, o que é exatamente o que falhou em acontecer).
// Um `SessionStart` vendorado no `diaria-studio`, em vez disso, chega a
// QUALQUER máquina via `git pull` normal do próprio repo de trabalho —
// mesma inversão de dependência que `session-start-claude-config-sync.mjs`
// já usou pro problema irmão (#6310, ver `docs/claude-config-sync.md`
// §"Auto-arme via `diaria-studio`"). É por isso que este hook, e não um
// item no alarme de drift, é a escolha deste PR.
//
// ─────────────────────────────────────────────────────────────────────────
// CONTRATO DE SEGURANÇA (fail-soft obrigatório, #7759)
// ─────────────────────────────────────────────────────────────────────────
//
//   - NUNCA bloqueia nem atrasa o início da sessão: leitura local e `git`
//     sem rede, com teto de tempo por chamada. A sincronização (#16525), que
//     usa rede, roda num processo destacado que a sessão não espera.
//   - O hook em si não escreve nada em disco. Repetir o aviso a cada sessão
//     até a causa sumir é aceito de propósito: debounce silencioso do aviso
//     reintroduziria o "verde silencioso" que a issue proíbe.
//   - NUNCA lança: todo o corpo roda dentro de um try/catch único; qualquer
//     falha inesperada (JSON de stdin malformado, erro de IO não previsto)
//     vira silêncio — nunca um `exit != 0` nem um throw não capturado.
//   - NUNCA conecta máquina (não roda `git init`, não escreve `_index.json`,
//     não adiciona remote). Só dispara o sync num repo já conectado, fora do
//     `300` (lá quem sincroniza é a task), no máximo uma vez por hora; as
//     garantias do sync estão em `scripts/lib/memory-sync.ts`.
//
// ─────────────────────────────────────────────────────────────────────────
// TRI-ESTADO (regra inegociável do dispatch — ver scripts/lib/memory-sync-guard.ts)
// ─────────────────────────────────────────────────────────────────────────
//
//   - "ok": diretório existe, tem `.git` E `_index.json` -> só avisa se houver
//     pendência local ou sync parado (#16525).
//   - "not-connected": diretório existe mas falta `.git` e/ou
//     `_index.json` -> avisa (additionalContext).
//   - "cannot-verify": diretório ausente (sessão cloud/CI/worktree efêmero
//     — o caso comum) ou ilegível -> silencioso de propósito (ver
//     docstring de `scripts/lib/memory-sync-guard.ts`: alarmar em toda
//     sessão cloud/worktree seria ruído puro, mas o status nunca é
//     maquiado como "ok").
//
// A lógica de decisão é DUPLICADA (não importada) de
// `scripts/lib/memory-sync-guard.ts` — mesmo padrão do hook irmão: um
// import estático de `.ts` quebraria este hook, em silêncio, num Node sem
// type-stripping nativo. `test/memory-sync-guard.test.ts` é a fonte da
// verdade do comportamento esperado; ao editar a decisão, editar os DOIS
// lugares e conferir que continuam batendo.

import { execFileSync, spawn } from "node:child_process";
import { statSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

// Espelham as constantes de scripts/lib/memory-sync-guard.ts.
const STALE_SYNC_DAYS = 3;
const AUTOSTART_DEBOUNCE_MS = 60 * 60 * 1000;

function memoryGit(memoryDir, args) {
  const env = { ...process.env };
  delete env.GIT_INDEX_FILE; // herdado, faria o status ler o índice de outro repo
  try {
    return execFileSync(
      "git",
      ["--no-optional-locks", `--git-dir=${join(memoryDir, ".git")}`, `--work-tree=${memoryDir}`, ...args],
      { env, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
  } catch {
    return null;
  }
}

// Espelha probeMemoryPending().
function probeMemoryPending(git) {
  const status = git(["status", "--porcelain"]);
  const dirty = status === null ? null : status.split("\n").filter((l) => l.trim()).length;
  const branch = git(["symbolic-ref", "--short", "-q", "HEAD"])?.trim();
  const count = branch ? git(["rev-list", "--count", `refs/remotes/origin/${branch}..HEAD`]) : null;
  const unpushed = count === null || !Number.isFinite(Number(count)) ? null : Number(count);
  return { dirty, unpushed };
}

// Espelha buildMemoryPendingWarning().
function buildPendingWarning(pending, sync, memoryDir, nowMs) {
  const parts = [];
  if (sync.failedStep) parts.push(`a última sincronização falhou em ${sync.failedStep}`);
  if (pending.dirty === null || pending.unpushed === null) {
    parts.push("não deu para conferir se há pendência local (o git falhou)");
  }
  if (pending.dirty) parts.push(`${pending.dirty} arquivo(s) sem commit`);
  if (pending.unpushed) parts.push(`${pending.unpushed} commit(s) sem push`);
  const lastOk = sync.lastOkAt ? Date.parse(sync.lastOkAt) : NaN;
  if (Number.isNaN(lastOk)) parts.push("nenhuma sincronização bem-sucedida registrada");
  else if (nowMs - lastOk > STALE_SYNC_DAYS * 86_400_000) {
    parts.push(`última sincronização bem-sucedida há ${Math.floor((nowMs - lastOk) / 86_400_000)} dias`);
  }
  if (parts.length === 0) return null;
  return (
    `Memória local (${memoryDir}) com pendência de sync (#16525): ${parts.join("; ")}. ` +
    `Conferir com \`npx tsx scripts/memory-sync.ts --memory-dir "${memoryDir}"\`.`
  );
}

// Espelha shouldAutostartMemorySync().
function shouldAutostartMemorySync(input) {
  if (!input.connected || input.hasSyncTask || input.testContext) return false;
  const last = input.lastAttemptAt ? Date.parse(input.lastAttemptAt) : NaN;
  return Number.isNaN(last) || input.nowMs - last >= AUTOSTART_DEBOUNCE_MS;
}

// Último resultado gravado pelo sync (scripts/lib/memory-sync-state.ts).
function readSyncStatus(memoryDir) {
  try {
    const raw = JSON.parse(readFileSync(join(memoryDir, ".git", "memory-sync-status.json"), "utf8"));
    return typeof raw?.step === "string" && typeof raw?.ok === "boolean" ? raw : null;
  } catch {
    return null;
  }
}

function startSync(memoryDir) {
  const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const child = spawn(
    process.execPath,
    ["--import", "tsx", join(root, "scripts", "memory-sync.ts"), "--memory-dir", memoryDir],
    { cwd: root, detached: true, stdio: "ignore", windowsHide: true },
  );
  child.on("error", () => {});
  child.unref();
}

// Espelha encodeProjectDirName() de scripts/lib/session-transcript.ts.
function encodeProjectDirName(cwd) {
  return cwd.replace(/[:\\/]/g, "-");
}

// Espelha resolveMemoryDir() de scripts/lib/memory-sync-guard.ts.
function resolveMemoryDir(cwd, homeDir) {
  return join(homeDir, ".claude", "projects", encodeProjectDirName(cwd), "memory");
}

// Espelha probeMemoryDirState() — distingue ausente de ilegível via código
// de erro, nunca via existsSync (que engole toda exceção e devolve só
// `false`, apagando a distinção que este guard precisa preservar).
function probeMemoryDirState(memoryDir) {
  let stats;
  try {
    stats = statSync(memoryDir);
  } catch (e) {
    return e && e.code === "ENOENT" ? "missing" : "unreadable";
  }
  if (!stats.isDirectory()) return "missing";
  return "present";
}

// Espelha evaluateMemorySyncGuard() + checkMemorySyncGuardOnDisk().
function checkMemorySyncGuard(memoryDir) {
  const dirState = probeMemoryDirState(memoryDir);
  if (dirState !== "present") {
    return { status: "cannot-verify", missing: [] };
  }
  const missing = [];
  if (!existsSync(join(memoryDir, ".git"))) missing.push(".git");
  if (!existsSync(join(memoryDir, "_index.json"))) missing.push("_index.json");
  if (missing.length === 0) return { status: "ok", missing: [] };
  return { status: "not-connected", missing };
}

// Espelha buildMemorySyncGuardWarning().
function buildWarning(result, memoryDir) {
  if (result.status !== "not-connected") return null;
  return (
    `Memória local (${memoryDir}) está fora do mecanismo de sync (#7533/#7759): ` +
    `faltando ${result.missing.join(" e ")}. Editar MEMORY.md à mão aqui parece funcionar, ` +
    `mas some na próxima regeneração e nenhuma outra máquina enxerga o que for escrito. ` +
    `Setup de 1x nesta máquina: docs/claude-config-sync.md §"Política de \`memory/\`" ` +
    `(bloco "nas demais máquinas").`
  );
}

// Um único JSON no stdout: o aviso de falha (#17625) vai junto do contexto.
function emitOutput(text, failure) {
  const output = failure ? { systemMessage: failure } : {};
  if (text) output.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: text };
  if (failure || text) process.stdout.write(JSON.stringify(output));
}

function run(rawStdin) {
  let cwd = process.cwd();
  let failure;
  try {
    const payload = JSON.parse(rawStdin || "{}");
    if (typeof payload.cwd === "string" && payload.cwd.trim() !== "") cwd = payload.cwd;
  } catch (err) {
    // Segue com process.cwd() como fallback, nunca lança.
    warnHookFailure("session-start-memory-sync-guard", err, {
      write: (out) => (failure = JSON.parse(out).systemMessage),
      effect: "a conferência usou o diretório do processo",
    });
  }

  const memoryDir = resolveMemoryDir(cwd, homedir());
  const result = checkMemorySyncGuard(memoryDir);
  let warning = buildWarning(result, memoryDir);
  if (result.status === "ok") {
    const status = readSyncStatus(memoryDir);
    const pending = probeMemoryPending((args) => memoryGit(memoryDir, args));
    const sync = { failedStep: status && !status.ok ? status.step : null, lastOkAt: status?.lastOkAt ?? null };
    warning = buildPendingWarning(pending, sync, memoryDir, Date.now());
    const start = shouldAutostartMemorySync({
      connected: true,
      hasSyncTask: existsSync(join(homedir(), ".config", "systemd", "user", "diaria-backlog-reconcile.timer")),
      testContext: Boolean(process.env.NODE_TEST_CONTEXT),
      lastAttemptAt: status?.at ?? null,
      nowMs: Date.now(),
    });
    if (start) startSync(memoryDir);
  }
  emitOutput(warning, failure);
  // Nada a avisar: sem output nenhum -> harness trata como sucesso
  // silencioso (exit 0 padrão, sem hookSpecificOutput).
}

let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (data += chunk));
process.stdin.on("end", () => {
  try {
    run(data);
  } catch (err) {
    // nunca propagar — este hook não pode atrapalhar a sessão. Avisa (#17625).
    warnHookFailure("session-start-memory-sync-guard", err, { effect: "a memória não foi conferida" });
  }
});
// Sem stdin conectado (raro, mas defensivo): garante que 'end' dispare mesmo
// se nada for escrito.
process.stdin.on("error", () => {
  try {
    run(data);
  } catch (err) {
    warnHookFailure("session-start-memory-sync-guard", err, { effect: "a memória não foi conferida" });
  }
});

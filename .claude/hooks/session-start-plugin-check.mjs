#!/usr/bin/env node
// #16661: leitura local apenas; nunca instala, acessa rede ou bloqueia.
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { hookFailureReason } from "./lib/hook-failure-warning.mjs";

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// docs/setup.md 3b: sem ele o review cai no general-purpose.
const OPTIONAL = new Set(["pr-review-toolkit@claude-plugins-official"]);

// Num worktree, `.git` é um arquivo apontando para `<raiz>/.git/worktrees/<nome>`.
// Devolve a raiz do checkout principal, ou null (checkout comum, submódulo, erro).
function mainCheckoutRoot() {
  try {
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(projectDir, ".git"), "utf8"));
    if (!match) return null;
    const worktrees = dirname(resolve(projectDir, match[1]));
    const gitDir = dirname(worktrees);
    return basename(worktrees) === "worktrees" && basename(gitDir) === ".git" ? dirname(gitDir) : null;
  } catch {
    return null;
  }
}

// Symlink: o Node resolve import.meta.url para o caminho real e o registro pode guardar o link.
// Windows: a caixa da letra de unidade varia entre o git e o registro de plugins.
function pathKey(path) {
  let real = resolve(path);
  try { real = realpathSync(real); } catch { /* caminho que não existe mais: compara como está */ }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function localEnabledPlugins(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, ".claude/settings.local.json"), "utf8")).enabledPlugins ?? {};
  } catch {
    return {};
  }
}

function run() {
  const settings = JSON.parse(readFileSync(join(projectDir, ".claude/settings.json"), "utf8"));
  const mainRoot = mainCheckoutRoot();
  // settings.local.json vence por chave. Em worktree fora do Windows o Claude Code usa o da raiz principal
  // (https://code.claude.com/docs/en/settings, "Where Claude Code keeps the local file").
  const merged = {
    ...settings.enabledPlugins,
    ...localEnabledPlugins(projectDir),
    ...(mainRoot && process.platform !== "win32" ? localEnabledPlugins(mainRoot) : {}),
  };
  const enabled = Object.entries(merged).filter(([, value]) => value === true).map(([id]) => id);
  if (!enabled.length) return;
  // https://code.claude.com/docs/en/plugins/loading documenta `scope`, `installPath` e `version` por instalação;
  // o `version: 2` do topo e o `projectPath` são observação na v2.1.341.
  let registry;
  try {
    registry = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || homedir() + "/.claude", "plugins/installed_plugins.json"), "utf8"));
    if (registry.version !== 2 || !registry.plugins || typeof registry.plugins !== "object") throw new Error("schema");
  } catch {
    emit("Não foi possível conferir os plugins habilitados: installed_plugins.json ausente, ilegível ou inválido. O editor pode conferir com `claude plugin list` (docs/setup.md 3b/3c). A sessão pode continuar.");
    return;
  }
  const projectKeys = [projectDir, mainRoot].filter(Boolean).map(pathKey);
  const missing = enabled.filter((id) => {
    const entries = registry.plugins[id];
    return !Array.isArray(entries) || !entries.some((entry) =>
      entry && (entry.scope === "user" ||
        (["project", "local"].includes(entry.scope) && typeof entry.projectPath === "string" && projectKeys.includes(pathKey(entry.projectPath)))) &&
      typeof entry.installPath === "string" && existsSync(entry.installPath));
  });
  if (missing.length) emit(missing.map((id) =>
    `Plugin habilitado e ausente nesta máquina/projeto: ${id}${OPTIONAL.has(id) ? " (opcional)" : ""}. O editor pode instalar com \`claude plugin install ${JSON.stringify(id)} --scope user\` e reabrir a sessão (docs/setup.md 3b/3c).`
  ).join("\n"));
}

// systemMessage aparece para o editor; additionalContext entra só no contexto do modelo.
function emit(message) {
  process.stdout.write(JSON.stringify({ systemMessage: message, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: message } }));
}
try {
  run();
} catch (error) {
  // Fail-soft (exit 0), mas sem parecer "tudo instalado". stderr com exit 0 só vai ao log de debug.
  try {
    process.stderr.write(`session-start-plugin-check: conferência não feita: ${hookFailureReason(error)}\n`);
    emit(`Não foi possível conferir os plugins habilitados: ${hookFailureReason(error)}.O editor pode conferir com \`claude plugin list\` (docs/setup.md 3b/3c). A sessão pode continuar.`);
  } catch { /* a emissão do aviso nunca bloqueia a sessão */ }
}

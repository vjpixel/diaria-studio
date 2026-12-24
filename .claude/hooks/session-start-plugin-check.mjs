#!/usr/bin/env node
// #16661: leitura local apenas; nunca instala, acessa rede ou bloqueia.
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function run() {
  const settings = JSON.parse(readFileSync(join(projectDir, ".claude/settings.json"), "utf8"));
  const enabled = Object.entries(settings.enabledPlugins ?? {}).filter(([, value]) => value === true).map(([id]) => id);
  if (!enabled.length) return;
  let registry;
  try {
    registry = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || homedir() + "/.claude", "plugins/installed_plugins.json"), "utf8"));
    if (registry.version !== 2 || !registry.plugins || typeof registry.plugins !== "object") throw new Error("schema");
  } catch {
    emit("Não foi possível conferir os plugins habilitados: installed_plugins.json ausente, ilegível ou inválido. Confira com `claude plugin list`; docs/setup.md (3b/3c). A sessão pode continuar.");
    return;
  }
  const missing = enabled.filter((id) => {
    const entries = registry.plugins[id];
    return !Array.isArray(entries) || !entries.some((entry) =>
      entry && (entry.scope === "user" ||
        (["project", "local"].includes(entry.scope) && typeof entry.projectPath === "string" && resolve(entry.projectPath) === projectDir)) &&
      typeof entry.installPath === "string" && existsSync(entry.installPath));
  });
  if (missing.length) emit(missing.map((id) =>
    `Plugin habilitado e ausente nesta máquina/projeto: ${id}. Instale manualmente com: claude plugin install ${JSON.stringify(id)} --scope user. Depois reabra a sessão. Veja docs/setup.md (3b/3c).`
  ).join("\n"));
}

function emit(additionalContext) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }));
}
try { run(); } catch { /* fail-soft, inclusive settings ausente/ilegível */ }

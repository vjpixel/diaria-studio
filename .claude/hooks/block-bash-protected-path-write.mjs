// PreToolUse hook (matcher Bash) — nega escrita via Bash em caminho protegido
// (`.claude/skills|agents|hooks|commands|...`, `.claude/settings*.json`,
// `.mcp.json`, `.git/hooks`, `.git/config`) em qualquer sessão (#12009).
//
// Incidente de origem: overnight 261103, unidade #11990 — o subagente alterou
// `.claude/skills/diaria-video-montagem/SKILL.md` por script Python no Bash,
// contornando a checagem de caminho protegido que o Claude Code aplica ao
// Edit/Write. Decisão do editor (briefing 261103): hook no Bash que nega.
//
// A lógica (lista de caminhos protegidos + detecção) é pura e mora em
// `scripts/lib/protected-path-bash-write.mjs`, JS sem dependência para rodar
// com o `node` cru do PATH do harness (#7836). Teste:
// `test/protected-path-bash-write-12009.test.ts`.
//
// Só nega quando o caminho protegido é ALVO de escrita; leitura segue livre.
// Fail-open em erro: um hook quebrado não pode travar Bash legítimo.

import { existsSync, readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  protectedPathWriteReason,
  shouldBlockProtectedPathWrite,
} from "../../scripts/lib/protected-path-bash-write.mjs";

const MAX_SCRIPT_BYTES = 512 * 1024;

/**
 * Lê script fora do projeto (`/tmp/fix.py`) ou arquivo de patch para a
 * análise; `null` se não der. Só arquivo regular: FIFO e `/dev/zero` travariam
 * o `readFileSync` (e o hook) — re-review da PR #12846, #12812.
 */
export function readScript(path) {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_SCRIPT_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Filtro do despachante único (#14045): roda a mesma análise do `runHook`
 * abaixo com uma leitura de arquivo que só anota, sem disco. `true` quando
 * ela já acha escrita em caminho protegido ou quando precisaria ler um
 * script/patch para decidir; o despachante só roda o hook, em processo
 * próprio, nesse caso.
 */
export function appliesTo(payload) {
  let wantsRead = false;
  const finding = shouldBlockProtectedPathWrite(payload, {
    projectDirs: [process.env.CLAUDE_PROJECT_DIR ?? ""],
    readFile: () => {
      wantsRead = true;
      return null;
    },
  });
  return Boolean(finding) || wantsRead;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => runHook(data));
}

/**
 * Corpo do hook (#14045): recebe o stdin cru do PreToolUse e escreve a saída
 * JSON por `write`. O despachante único dos guards de Bash
 * (`pretooluse-bash-dispatch.mjs`) chama esta função no próprio processo; o
 * CLI acima passa o `process.stdout.write` de sempre. O corpo mantém a
 * indentação de antes do #14045 para o diff ficar só nas bordas.
 */
export function runHook(data, write = (s) => process.stdout.write(s)) {
    try {
      const payload = JSON.parse(data || "{}");
      const finding = shouldBlockProtectedPathWrite(payload, {
        projectDirs: [process.env.CLAUDE_PROJECT_DIR ?? ""],
        readFile: readScript,
        // #15546: o `.git` de um clone no scratchpad devolve o cwd à raiz do projeto.
        exists: existsSync,
      });
      if (!finding) return;
      write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: protectedPathWriteReason(finding, payload.tool_input?.command),
          },
        }),
      );
    } catch (err) {
      // Fail-open, mas nunca calado: o erro vai para o stderr (review da PR
      // #12846). Erro de UM comando já não chega aqui — o laço da lib isola
      // por comando e bloqueia o que crashou citando caminho protegido.
      process.stderr.write(`block-bash-protected-path-write (#12009): erro, comando liberado: ${err?.stack ?? err}\n`);
    }
}

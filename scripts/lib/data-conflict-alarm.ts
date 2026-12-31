/** #14566: only metadata under data/, never follows internal symlinks. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { AlarmFinding } from "./alarm-issues.ts";

export function scanDataConflicts(dataDir: string): string[] {
  const found: string[] = [];
  function walk(dir: string, prefix: string): void {
    // Read errors abort the entire scan: partial results must never resolve an alarm.
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (entry.isDirectory() && !entry.name.startsWith("_conflitos-")) walk(join(dir, entry.name), relative + "/");
      else if (entry.isFile() && /\.conflict[0-9]/.test(entry.name)) found.push(relative);
    }
  }
  walk(dataDir, "");
  return found.sort();
}

export function isControlFile(path: string): boolean {
  return /(^|\/)clarice-subscribers\//.test(path) || /\.db(?:$|[.-])|checkpoint|(^|\/)brave-credits\.jsonl$|(^|\/)\.credentials\.json$/i.test(path);
}

export function groupDataConflicts(current: readonly string[], previous: readonly string[]) {
  const seen = new Set(previous);
  const groups = new Map<string, { source: string; copies: string[]; added: string[]; control: boolean }>();
  for (const copy of [...new Set(current)].sort()) {
    const source = copy.replace(/\.conflict[0-9].*$/, "");
    const group = groups.get(source) ?? { source, copies: [], added: [], control: isControlFile(source) };
    group.copies.push(copy);
    if (!seen.has(copy)) group.added.push(copy);
    groups.set(source, group);
  }
  return [...groups.values()].sort((a, b) => Number(b.control) - Number(a.control) || b.copies.length - a.copies.length || a.source.localeCompare(b.source));
}

/**
 * #14678: abaixo da 1.76.0 o `rclone bisync` tira o vencedor de um conflito das
 * duas listagens quando vence o Path2 (a pasta local), e o arquivo que segue
 * sendo gravado vira `.conflictN` de novo em toda rodada.
 */
export const RCLONE_MIN_VERSION = "1.76.0";

/**
 * Aviso para o corpo do alarme; `null` quando a versão é suficiente.
 * `output` é a saída de `rclone version` (1ª linha `rclone v1.75.2`).
 */
export function rcloneVersionWarning(output: string | null): string | null {
  const found = output === null ? null : /^rclone v(\d+)\.(\d+)\.(\d+)/.exec(output);
  if (!found) return `Não consegui ler a versão do rclone; o mínimo é ${RCLONE_MIN_VERSION} (#14678).`;
  const version = [Number(found[1]), Number(found[2]), Number(found[3])];
  const min = RCLONE_MIN_VERSION.split(".").map(Number);
  const diff = version.map((v, i) => v - min[i]).find((d) => d !== 0) ?? 0;
  if (diff >= 0) return null;
  return `**Causa conhecida ativa (#14678):** o rclone desta máquina é ${version.join(".")}. Abaixo da ${RCLONE_MIN_VERSION}, um conflito vencido pela cópia local se repete a cada rodada do bisync enquanto o arquivo for regravado. Atualizar o rclone.`;
}

export function dataConflictFindings(
  current: readonly string[],
  previous: readonly string[],
  rcloneWarning: string | null = null,
): AlarmFinding[] {
  const groups = groupDataConflicts(current, previous);
  if (!groups.length) return [];
  return [{
    check: "data-conflict-copies", fingerprint: "pending", family: "estado", priority: "P2", labels: ["bug"],
    title: "[diar.ia.br] data/: cópias de conflito pendentes",
    contentSignature: createHash("sha256").update(JSON.stringify([...new Set(current)].sort())).digest("hex"),
    body: [
      "Varredura local de data/ no 300 (#14566). Não segue links internos nem entra em _conflitos-*.",
      `${current.length} cópia(s); ${groups.reduce((n, g) => n + g.added.length, 0)} nova(s) desde a última varredura entregue. Primeira varredura considera todas novas.`,
      "Stores/controle primeiro; depois maior quantidade por origem. Nenhum conteúdo foi lido ou alterado.",
      ...(rcloneWarning ? ["", rcloneWarning] : []),
      "", "| Origem em data/ | Cópias | Novas | Tipo |", "| --- | ---: | ---: | --- |",
      ...groups.map(g => `| ${g.source.replaceAll("|", "\\|").replaceAll("\n", " ")} | ${g.copies.length} | ${g.added.length} | ${g.control ? "store/controle" : "arquivo"} |`),
      "", "Conferir as versões antes de resolver manualmente. Fecha após duas varreduras completas sem cópias; falha de leitura não conta como recuperação.",
    ].join("\n"),
  }];
}

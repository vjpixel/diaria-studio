/**
 * edition-tool-name.ts (#17907)
 *
 * Nome da ferramenta que conduziu a edição, citado no PARA ENCERRAR da diária.
 * Sinal: `DIARIA_EDITION_BACKEND=agy`, que o runner das etapas passa aos filhos
 * e o guard do `agy` (`.agents/hooks/guard.mjs`) exporta em cada comando. Sem
 * o sinal, Claude Code. Só vale na hora em que o texto é escrito (stitch): o
 * render pode rodar em outra ferramenta e não reaplica o nome.
 */
// Mesmo nome de `BACKEND_ENV` (agy-stage-exec.ts), repetido porque `lib/shared/`
// não pode alcançar aquele módulo (test/lib-boundary.test.ts); paridade no teste.
export const EDITION_BACKEND_ENV = "DIARIA_EDITION_BACKEND";

/** Placeholder aceito no snippet de encerramento, além do nome por extenso. */
export const EDITION_TOOL_PLACEHOLDER = "{{EDITION_TOOL}}";

export function editionToolName(env: NodeJS.ProcessEnv = process.env): string {
  return env[EDITION_BACKEND_ENV] === "agy" ? "Antigravity" : "Claude Code";
}

/** Ancorado em "para automatizar": menção à ferramenta em outra frase fica como está. */
export function applyEditionToolToCredits(text: string, name: string): string {
  return text
    .split(EDITION_TOOL_PLACEHOLDER).join(name)
    .replace(/(?:Claude Code|Antigravity)(?= para automatizar)/g, name);
}

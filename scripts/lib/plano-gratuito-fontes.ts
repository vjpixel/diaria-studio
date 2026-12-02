/**
 * scripts/lib/plano-gratuito-fontes.ts (#14538)
 *
 * O que conta como fonte oficial para o selo "Plano gratuito: sim/não" fora do
 * Claude em Dia (que usa só `isOfficialClaudeUrl`): Atualiza AI (itens da
 * Stack) e Manual de Bolso. União do site do fabricante (`isManufacturerUrl`:
 * blog, changelog, docs e central de ajuda oficiais) com as páginas da
 * Anthropic/Claude (`isOfficialClaudeUrl`), porque `claude.com/pricing`, a
 * página que diz o que cada plano inclui, não está no registro de lançamentos.
 * Módulo à parte para `plano-gratuito-selo.ts` não importar `claude-semanal.ts`
 * (que importa o selo).
 */
import { isManufacturerUrl } from "./official-domains.ts";
import { isOfficialClaudeUrl } from "./claude-semanal.ts";

/** Pure: a URL é fonte oficial aceita para o selo de plano gratuito? */
export function isPlanoGratuitoSourceUrl(url: string): boolean {
  return isManufacturerUrl(url) || isOfficialClaudeUrl(url);
}

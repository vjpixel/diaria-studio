/**
 * page-csp.ts (#16368): CSP das páginas HTML montadas no servidor. Os assets
 * estáticos da SPA usam `SECURITY_HEADERS` (static-serve.ts).
 *
 * Script inline só roda nos painéis, e só o texto FIXO listado aqui, por hash:
 * markup injetado por dado externo não casa com nenhum. Painel novo com
 * `<script>` inline precisa exportar o texto e entrar em `PANEL_INLINE_SCRIPTS`.
 */

import { createHash } from "node:crypto";
import { DIARIA_EIA_REFRESH_SCRIPT, DIARIA_TABS_SCRIPT } from "../lib/shared/diaria-dashboard-render.ts";
import {
  BREVO_TABS_SCRIPT,
  DAY_OPENRATE_CHART_SCRIPT,
  ENVIOS_PAGINATION_SCRIPT,
} from "../lib/shared/brevo-dashboard-sections-core.ts";
import { EXPERIMENT_CONVERSIONS_SCRIPT } from "../lib/shared/brevo-dashboard-experiment-cta.ts";
import { SCRIPT_CLIENTE as AULA_INSCRITOS_SCRIPT } from "./studio-aula-inscritos.ts";

export const PANEL_INLINE_SCRIPTS: readonly string[] = [
  DIARIA_TABS_SCRIPT,
  DIARIA_EIA_REFRESH_SCRIPT,
  BREVO_TABS_SCRIPT,
  DAY_OPENRATE_CHART_SCRIPT,
  ENVIOS_PAGINATION_SCRIPT,
  EXPERIMENT_CONVERSIONS_SCRIPT,
  AULA_INSCRITOS_SCRIPT,
];

/** Hash CSP do conteúdo de um `<script>` (o parser HTML troca CRLF por LF). */
export function cspScriptHash(source: string): string {
  return `'sha256-${createHash("sha256").update(source.replace(/\r\n/g, "\n"), "utf8").digest("base64")}'`;
}

/** Painéis: sem restringir imagem/estilo externos, só script. */
export const PANEL_CSP =
  `script-src 'self' ${PANEL_INLINE_SCRIPTS.map(cspScriptHash).join(" ")}; ` +
  "object-src 'none'; base-uri 'none'; frame-ancestors 'self'";

/** Relatórios (documento de topo): sandbox sem scripts; links seguem abrindo. */
export const REPORT_CSP =
  "sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox; " +
  "script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";

/**
 * Previews no iframe da revisão: sem scripts, SEM `sandbox` (a edição inline
 * prende listeners no `contentDocument`, e o WebKit não os dispara em
 * documento sandboxed sem `allow-scripts`).
 */
export const PREVIEW_CSP =
  "script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

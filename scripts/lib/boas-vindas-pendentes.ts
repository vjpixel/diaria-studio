/**
 * scripts/lib/boas-vindas-pendentes.ts (vjpixel/fluxo-criativo#67)
 *
 * Avisa o editor quando uma compra ficou sem o e-mail de boas-vindas. O Worker
 * `diaria-site` grava a pendência no KV; sem isto, ninguém a via. Roda dentro
 * de `check-brevo-diaria-guardrail.ts` (a cada 4h).
 *
 * O repo é público: o código da transação fica só no log local, nunca na
 * issue. Reenvio à mão: `docs/boas-vindas-reenvio.md`.
 */
import { createHash } from "node:crypto";
import { BOAS_VINDAS_PENDENTES_PATH, parsePendencia, type Pendencia } from "./shared/hotmart-boas-vindas.ts";
import type { NotifyEditorFinding } from "./editor-notify.ts";

export const PENDENTES_TIMEOUT_MS = 30_000;
const DOC = "docs/boas-vindas-reenvio.md";

export interface PendentesDeps {
  token: string | undefined;
  baseUrl?: string;
  /** Deve lançar quando o aviso não ficou registrado. */
  notify: (finding: NotifyEditorFinding) => Promise<void>;
  isDryRun: boolean;
  log: (msg: string) => void;
  fetchImpl?: typeof fetch;
}

/** Achado por transação: cada compra nova sem boas-vindas gera um e-mail, e só um. */
export function achadoDaPendencia(p: Pendencia): NotifyEditorFinding {
  return {
    check: "boas-vindas-pendentes",
    fingerprint: `pendente:${createHash("sha256").update(p.transacao).digest("hex").slice(0, 16)}`,
    severity: "urgente",
    priority: "P1",
    subject: "[diar.ia.br] Compra na Hotmart sem o e-mail de boas-vindas",
    body: [
      `Uma compra ficou sem o e-mail de boas-vindas. Motivo: \`${p.motivo}\`. Última tentativa: ${p.registrado_em}.`,
      "",
      `O código da transação está no log da task \`Diaria-Brevo-Diaria-Guardrail\`. Passo a passo do reenvio: \`${DOC}\`.`,
      "",
      "Fechar quando a pendência sair do KV.",
    ].join("\n"),
  };
}

function achadoDesarmado(motivo: string): NotifyEditorFinding {
  return {
    check: "boas-vindas-pendentes-desarmado",
    fingerprint: "desarmado:config",
    severity: "acao",
    priority: "P2",
    subject: "[diar.ia.br] Aviso de boas-vindas pendentes não está rodando",
    body: `A consulta de compras sem boas-vindas não roda: ${motivo}. Conferir \`HOTMART_VENDAS_TOKEN\` no ambiente do \`300\` e no Worker \`diaria-site\`.`,
  };
}

/** Nunca lança. Devolve quantas pendências há, ou `null` se a consulta não rodou. */
export async function avisarBoasVindasPendentes(deps: PendentesDeps): Promise<number | null> {
  const { log } = deps;
  const notificar = async (achado: NotifyEditorFinding) => {
    if (deps.isDryRun) return log(`--dry-run: não avisa (${achado.check}).`);
    try {
      await deps.notify(achado);
    } catch (e) {
      log(`ERRO: falha ao avisar (${achado.check}): ${(e as Error).message}`);
    }
  };

  const token = deps.token?.trim();
  if (!token) {
    log("ERRO: HOTMART_VENDAS_TOKEN ausente; boas-vindas pendentes não conferidas.");
    await notificar(achadoDesarmado("token ausente"));
    return null;
  }
  let pendentes: Pendencia[];
  try {
    const res = await (deps.fetchImpl ?? fetch)(new URL(BOAS_VINDAS_PENDENTES_PATH, deps.baseUrl ?? "https://diar.ia.br"), {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "diaria-studio-boas-vindas-pendentes/1.0 (+https://diar.ia.br)" },
      signal: AbortSignal.timeout(PENDENTES_TIMEOUT_MS),
    });
    if (res.status === 401) {
      log("ERRO: token recusado (401); boas-vindas pendentes não conferidas.");
      await notificar(achadoDesarmado("token recusado (401)"));
      return null;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const corpo = (await res.json()) as { pendentes?: unknown };
    if (!Array.isArray(corpo?.pendentes)) throw new Error("resposta sem a lista `pendentes`");
    pendentes = corpo.pendentes.map((x) => {
      const p = parsePendencia((x as { transacao?: unknown } | null)?.transacao, x);
      if (!p) throw new Error("pendência fora do formato");
      return p;
    });
  } catch (e) {
    log(`AVISO: boas-vindas pendentes não conferidas: ${(e as Error).message}`);
    return null;
  }
  log(`boas-vindas pendentes: ${pendentes.length}.`);
  for (const p of pendentes) {
    log(`  - ${p.transacao}: ${p.motivo} (${p.registrado_em})`);
    await notificar(achadoDaPendencia(p));
  }
  return pendentes.length;
}

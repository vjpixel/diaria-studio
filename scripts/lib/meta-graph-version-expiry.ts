/**
 * scripts/lib/meta-graph-version-expiry.ts (#16620)
 *
 * Aviso de expiração das versões da Graph API da Meta registradas em
 * `shared/meta-graph.ts`. Pura, exceto pelos tipos de `alarm-issues.ts`.
 *
 * Um achado por versão: o `fingerprint` é `constante:versão`, então a issue
 * é criada uma vez e reusada nas execuções seguintes. Quando a constante sobe,
 * o achado some e a issue fecha sozinha (`family: "estado"`).
 *
 * Versão sem data anunciada (`expiresOn: null`) pede reconferência depois de
 * `RECHECK_DAYS` dias: sem isso, a data nunca seria registrada e o aviso
 * ficaria mudo para sempre.
 */

import {
  META_ADS_GRAPH_VERSION,
  META_ADS_GRAPH_VERSION_EXPIRES_ON,
  META_GRAPH_VERSION,
  META_GRAPH_VERSION_EXPIRES_ON,
  META_GRAPH_VERSIONS_CHECKED_ON,
} from "./shared/meta-graph.ts";
import type { AlarmFinding } from "./alarm-issues.ts";

export const WARN_DAYS = 60;
/** 30 = 90 (mínimo que a Marketing API mantém a versão anterior depois de
 * lançar a seguinte) menos `WARN_DAYS`: reconferir nesse passo garante os 60
 * dias de antecedência. */
export const RECHECK_DAYS = 30;

export interface MetaGraphVersionRecord {
  constant: string;
  version: string;
  /** `YYYY-MM-DD`, ou `null` quando a Meta não anunciou. */
  expiresOn: string | null;
  checkedOn: string;
}

export const META_GRAPH_VERSION_RECORDS: readonly MetaGraphVersionRecord[] = [
  {
    constant: "META_GRAPH_VERSION",
    version: META_GRAPH_VERSION,
    expiresOn: META_GRAPH_VERSION_EXPIRES_ON,
    checkedOn: META_GRAPH_VERSIONS_CHECKED_ON,
  },
  {
    constant: "META_ADS_GRAPH_VERSION",
    version: META_ADS_GRAPH_VERSION,
    expiresOn: META_ADS_GRAPH_VERSION_EXPIRES_ON,
    checkedOn: META_GRAPH_VERSIONS_CHECKED_ON,
  },
];

/** Dias de calendário (UTC) de `from` até `to`. Data ilegível lança: um
 * `NaN` aqui viraria silêncio. */
function daysBetween(from: string, to: string): number {
  const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  if (Number.isNaN(ms)) throw new Error(`data inválida no registro de versões da Graph: "${from}" / "${to}"`);
  return Math.round(ms / 86_400_000);
}

export function metaGraphVersionFindings(
  now: Date,
  records: readonly MetaGraphVersionRecord[] = META_GRAPH_VERSION_RECORDS,
): AlarmFinding[] {
  const today = now.toISOString().slice(0, 10);
  const findings: AlarmFinding[] = [];
  for (const r of records) {
    let title: string;
    let signal: string;
    let fingerprint = `${r.constant}:${r.version}`;
    if (r.expiresOn !== null) {
      const left = daysBetween(today, r.expiresOn);
      if (left > WARN_DAYS) continue;
      title = `[diar.ia.br] Graph API da Meta ${r.version} expira em ${r.expiresOn} (${r.constant})`;
      signal = `\`${r.constant}\` = ${r.version} sai do ar em ${r.expiresOn} (${left} dia(s) a partir de ${today}).`;
    } else {
      const age = daysBetween(r.checkedOn, today);
      if (age < RECHECK_DAYS) continue;
      fingerprint += `:sem-data:${r.checkedOn}`;
      title = `[diar.ia.br] Reconferir a expiração da Graph API da Meta ${r.version} (${r.constant})`;
      signal = `\`${r.constant}\` = ${r.version} não tinha data de expiração em ${r.checkedOn}, há ${age} dia(s).`;
    }
    findings.push({
      check: "meta-graph-version-expiry",
      fingerprint,
      family: "estado",
      title,
      body: [
        "Achado automático de `Diaria-Meta-Capi-Staleness-Alarm` (`scripts/lib/meta-graph-version-expiry.ts`, #16620).",
        "",
        signal,
        "",
        "O que fazer: conferir a tabela e o changelog da Meta, subir a constante se for o caso e atualizar a data e",
        "`META_GRAPH_VERSIONS_CHECKED_ON` em `scripts/lib/shared/meta-graph.ts` (os `wrangler.toml` acompanham).",
        "",
        "- https://developers.facebook.com/documentation/development/graph-api/changelog",
        "- https://developers.facebook.com/documentation/ads-commerce/marketing-api/marketing-api-changelog",
      ].join("\n"),
      labels: ["bug"],
      priority: "P2",
    });
  }
  return findings;
}

/**
 * Resultado da pergunta de frequência (#16510). Só leitura no Kit (API v4).
 *
 *   npx tsx scripts/pergunta-frequencia-resultado.ts [--json]
 *
 * Acha os broadcasts enviados desde `pergunta_frequencia.first_edition` cujo
 * conteúdo tem os links da pergunta (testes ficam de fora; a semanal de `frio`
 * não leva o bloco) e apura em `lib/pergunta-frequencia-resultado.ts`. A saída
 * tem só contagens e avisos.
 *
 * Divergências: filtro por link que devolve ZERO pessoas num link com clique, e
 * `sent` vazio, são erro. Contagem diferente sem zerar vira aviso, porque pode
 * ser legítima: assinante apagado do Kit depois de clicar ou de receber sai do
 * filtro e continua contado no número agregado.
 *
 * Filtro por link (`POST /v4/subscribers/filter`) conferido ao vivo em
 * 23/12/2026, broadcast 27802876: num link exclusivo daquela edição o filtro
 * devolveu 15 pessoas, igual aos 15 cliques únicos do Kit; num link repetido
 * entre edições (rodapé de apoio) devolveu 2 contra 1, porque a URL casa em
 * qualquer broadcast. Por isso os links da pergunta levam `?ed=AAMMDD`.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hasFlag, isMainModule } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import {
  getBroadcast,
  getBroadcastStats,
  listBroadcasts,
  type KitBroadcastClick,
  type KitBroadcastSummary,
} from "./lib/kit-client.ts";
import { hasKitTestSubjectPrefix } from "./lib/shared/kit-test-broadcast.ts";
import { verifyKitIngestion } from "./lib/kit-subscribers-ingest.ts";
import { createRequestPacer, fetchAudience, fetchUrlClicks, type DrainResult } from "./kit-provider-split.ts";
import { getAllBroadcastLinkClicks } from "./diaria-subscribers-ingest-kit.ts";
import { parseFrequenciaUrl, FREQUENCIA_BASE_URL, type PerguntaFrequenciaConfig } from "./lib/pergunta-frequencia.ts";
import { apurarFrequencia, formatarResultado, type BroadcastVotos } from "./lib/pergunta-frequencia-resultado.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KIT_MIN_INTERVAL_MS = 600;

export interface ResultadoDeps {
  /** Broadcasts enviados, todas as páginas. */
  listCompleted: () => Promise<KitBroadcastSummary[]>;
  getContent: (id: number) => Promise<string>;
  getRecipients: (id: number) => Promise<number>;
  getLinkClicks: (id: number) => Promise<KitBroadcastClick[]>;
  clickers: (id: number, url: string) => Promise<DrainResult>;
  audience: (id: number, type: "sent" | "opens") => Promise<DrainResult>;
}

export async function coletarVotos(
  firstEdition: string,
  deps: ResultadoDeps,
): Promise<{ broadcasts: BroadcastVotos[]; avisos: string[] }> {
  const desde = `20${firstEdition.slice(0, 2)}-${firstEdition.slice(2, 4)}-${firstEdition.slice(4, 6)}`;
  const broadcasts: BroadcastVotos[] = [];
  const avisos: string[] = [];
  const emailsDe = (r: DrainResult, rotulo: string) => {
    if (r.descartadas > 0) avisos.push(`${rotulo}: ${r.descartadas} linha(s) sem e-mail descartada(s).`);
    return r.emails;
  };
  for (const b of await deps.listCompleted()) {
    const enviado = b.send_at ?? b.published_at ?? "";
    if (enviado.slice(0, 10) < desde || hasKitTestSubjectPrefix(b.subject)) continue;
    const content = await deps.getContent(b.id);
    const m = content.match(new RegExp(`${FREQUENCIA_BASE_URL}/[a-z-]+\\?ed=(\\d{6})`));
    if (!m) continue;
    const edition = m[1];
    const votes: BroadcastVotos["votes"] = {};
    let comClique = 0;
    for (const link of await deps.getLinkClicks(b.id)) {
      if (!link.url.includes("/frequencia/") || link.unique_clicks <= 0) continue;
      const parsed = parseFrequenciaUrl(link.url);
      if (!parsed || parsed.edition !== edition) {
        avisos.push(`broadcast ${b.id}: link ${link.url} com ${link.unique_clicks} clique(s) não reconhecido, fora da apuração.`);
        continue;
      }
      comClique++;
      const emails = emailsDe(await deps.clickers(b.id, link.url), `broadcast ${b.id}, cliques em ${parsed.slug}`);
      if (emails.length === 0) {
        throw new Error(
          `broadcast ${b.id}, ${parsed.slug}: o Kit conta ${link.unique_clicks} clique(s) e o filtro por link não devolveu ninguém.`,
        );
      }
      if (emails.length !== link.unique_clicks) {
        avisos.push(
          `broadcast ${b.id}, ${parsed.slug}: filtro devolveu ${emails.length} e o Kit conta ${link.unique_clicks} clique(s) único(s).`,
        );
      }
      // O mesmo link pode aparecer mais de uma vez na lista (variantes de URL).
      votes[parsed.slug] = [...(votes[parsed.slug] ?? []), ...emails];
    }
    if (comClique === 0) avisos.push(`broadcast ${b.id} (${edition}): o Kit não lista clique em nenhum link da pergunta.`);
    const sent = emailsDe(await deps.audience(b.id, "sent"), `broadcast ${b.id}, enviados`);
    if (sent.length === 0) throw new Error(`broadcast ${b.id}: o filtro de enviados veio vazio.`);
    const guard = verifyKitIngestion(sent.length, await deps.getRecipients(b.id));
    if (!guard.ok) avisos.push(`broadcast ${b.id}: enviados pelo filtro (${sent.length}) diferem de stats.recipients do Kit.`);
    const opens = emailsDe(await deps.audience(b.id, "opens"), `broadcast ${b.id}, aberturas`);
    broadcasts.push({ edition, sent, opens, votes });
  }
  return { broadcasts, avisos };
}

function realDeps(): ResultadoDeps {
  const pace = createRequestPacer(KIT_MIN_INTERVAL_MS);
  const paced = async <T>(fn: () => Promise<T>) => {
    await pace();
    return fn();
  };
  return {
    listCompleted: async () => {
      const all: KitBroadcastSummary[] = [];
      let after: string | undefined;
      for (;;) {
        const { broadcasts, pagination } = await paced(() => listBroadcasts({ status: "completed", perPage: 100, after }));
        all.push(...broadcasts);
        if (!pagination.has_next_page) return all;
        if (!pagination.end_cursor) throw new Error("listagem de broadcasts truncada (sem end_cursor)");
        after = pagination.end_cursor;
      }
    },
    getContent: async (id) => (await paced(() => getBroadcast(id))).content ?? "",
    getRecipients: async (id) => (await paced(() => getBroadcastStats(id))).recipients,
    getLinkClicks: async (id) => (await paced(() => getAllBroadcastLinkClicks(id))).clicks,
    clickers: (id, url) => fetchUrlClicks(id, url, { beforeRequest: pace }),
    audience: (id, type) => fetchAudience(id, type, { beforeRequest: pace }),
  };
}

async function main(): Promise<void> {
  loadProjectEnv();
  const config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"))
    .pergunta_frequencia as PerguntaFrequenciaConfig | undefined;
  if (!config?.first_edition) throw new Error("platform.config.json sem pergunta_frequencia.first_edition");
  const { broadcasts, avisos } = await coletarVotos(config.first_edition, realDeps());
  const resultado = apurarFrequencia(broadcasts);
  console.log(
    hasFlag(process.argv.slice(2), "json")
      ? JSON.stringify({ ...resultado, avisos }, null, 2)
      : formatarResultado(resultado, avisos),
  );
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[pergunta-frequencia] erro: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}

/**
 * Resultado da pergunta de frequência (#16510). Só leitura no Kit (API v4).
 *
 *   npx tsx scripts/pergunta-frequencia-resultado.ts [--json]
 *
 * Acha os broadcasts enviados desde `pergunta_frequencia.first_edition` cujo
 * conteúdo tem os links da pergunta (testes ficam de fora), separa a semanal
 * de `frio` pela `description`, e apura em `lib/pergunta-frequencia-resultado.ts`.
 * A saída tem só contagens.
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
import { getBroadcast, listBroadcasts, type KitBroadcastClick, type KitBroadcastSummary } from "./lib/kit-client.ts";
import { KIT_SEMANAL_FRIO_DESCRIPTION_PREFIX } from "./lib/shared/kit-extra-send.ts";
import { KIT_TEST_SUBJECT_PREFIX } from "./lib/shared/kit-test-broadcast.ts";
import { fetchAudience, fetchUrlClicks } from "./kit-provider-split.ts";
import { getAllBroadcastLinkClicks } from "./diaria-subscribers-ingest-kit.ts";
import { parseFrequenciaUrl, FREQUENCIA_BASE_URL, type PerguntaFrequenciaConfig } from "./lib/pergunta-frequencia.ts";
import { apurarFrequencia, formatarResultado, type BroadcastVotos } from "./lib/pergunta-frequencia-resultado.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface ResultadoDeps {
  /** Broadcasts enviados, todas as páginas. */
  listCompleted: () => Promise<KitBroadcastSummary[]>;
  getContent: (id: number) => Promise<string>;
  getLinkClicks: (id: number) => Promise<KitBroadcastClick[]>;
  clickers: (id: number, url: string) => Promise<string[]>;
  audience: (id: number, type: "sent" | "opens") => Promise<string[]>;
  warn: (msg: string) => void;
}

export async function coletarVotos(firstEdition: string, deps: ResultadoDeps): Promise<BroadcastVotos[]> {
  const desde = `20${firstEdition.slice(0, 2)}-${firstEdition.slice(2, 4)}-${firstEdition.slice(4, 6)}`;
  const out: BroadcastVotos[] = [];
  for (const b of await deps.listCompleted()) {
    const enviado = b.send_at ?? b.published_at ?? "";
    if (enviado.slice(0, 10) < desde || b.subject.startsWith(KIT_TEST_SUBJECT_PREFIX)) continue;
    const content = await deps.getContent(b.id);
    const m = content.match(new RegExp(`${FREQUENCIA_BASE_URL}/[a-z-]+\\?ed=(\\d{6})`));
    if (!m) continue;
    const edition = m[1];
    const votes: BroadcastVotos["votes"] = {};
    for (const link of await deps.getLinkClicks(b.id)) {
      const parsed = parseFrequenciaUrl(link.url);
      if (!parsed || parsed.edition !== edition || link.unique_clicks <= 0) continue;
      const emails = await deps.clickers(b.id, link.url);
      if (emails.length > link.unique_clicks) {
        deps.warn(
          `broadcast ${b.id}, ${parsed.slug}: filtro devolveu ${emails.length} e o Kit conta ` +
            `${link.unique_clicks} clique(s) único(s) — conferir.`,
        );
      }
      // O mesmo link pode aparecer mais de uma vez na lista (variantes de URL).
      votes[parsed.slug] = [...(votes[parsed.slug] ?? []), ...emails];
    }
    const [sent, opens] = [await deps.audience(b.id, "sent"), await deps.audience(b.id, "opens")];
    const publico = b.description?.startsWith(KIT_SEMANAL_FRIO_DESCRIPTION_PREFIX) ? "frio" : "diaria";
    out.push({ edition, publico, sent, opens, votes });
  }
  return out;
}

function realDeps(): ResultadoDeps {
  return {
    listCompleted: async () => {
      const all: KitBroadcastSummary[] = [];
      let after: string | undefined;
      for (;;) {
        const { broadcasts, pagination } = await listBroadcasts({ status: "completed", perPage: 100, after });
        all.push(...broadcasts);
        if (!pagination.has_next_page) return all;
        if (!pagination.end_cursor) throw new Error("listagem de broadcasts truncada (sem end_cursor)");
        after = pagination.end_cursor;
      }
    },
    getContent: async (id) => (await getBroadcast(id)).content ?? "",
    getLinkClicks: async (id) => (await getAllBroadcastLinkClicks(id)).clicks,
    clickers: async (id, url) => (await fetchUrlClicks(id, url)).emails,
    audience: async (id, type) => (await fetchAudience(id, type)).emails,
    warn: (msg) => console.error(`[pergunta-frequencia] aviso: ${msg}`),
  };
}

async function main(): Promise<void> {
  loadProjectEnv();
  const config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"))
    .pergunta_frequencia as PerguntaFrequenciaConfig | undefined;
  if (!config?.first_edition) throw new Error("platform.config.json sem pergunta_frequencia.first_edition");
  const resultado = apurarFrequencia(await coletarVotos(config.first_edition, realDeps()));
  console.log(hasFlag(process.argv.slice(2), "json") ? JSON.stringify(resultado, null, 2) : formatarResultado(resultado));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[pergunta-frequencia] erro: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}

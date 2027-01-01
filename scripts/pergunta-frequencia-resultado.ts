/**
 * Resultado da pergunta de frequência (#16510). Só leitura no Kit (API v4).
 *
 *   npx tsx scripts/pergunta-frequencia-resultado.ts [--json] [--seguir-sem-votante]
 *
 * Acha os broadcasts enviados desde `pergunta_frequencia.first_edition` cujo
 * conteúdo tem os links da pergunta (testes ficam de fora; a semanal de `frio`
 * não leva o bloco) e apura em `lib/pergunta-frequencia-resultado.ts`. A saída
 * tem só contagens e avisos.
 *
 * Divergências: nenhum broadcast com a pergunta, `sent` vazio e filtro por link
 * que devolve ZERO pessoas num link com clique são erro. O último tem uma causa
 * legítima (o único votante da opção foi apagado do Kit): `--seguir-sem-votante`
 * apura o resto e avisa, só num link com 1 ou 2 cliques e com outro link do
 * mesmo broadcast respondendo. Contagem diferente sem zerar vira aviso pelo mesmo
 * motivo: quem foi apagado sai do filtro e continua no número agregado.
 * Aberturas vazias e edição da janela já passada sem broadcast também avisam.
 *
 * E-mail de teste (#16537): o link é o mesmo da edição (`?ed=`) e o filtro por
 * URL casa em qualquer broadcast, então não há como separar o clique de teste
 * do voto de quem também recebeu a edição. O voto fica na conta e o script diz
 * quantos vieram de endereço de teste (`publishing.newsletter.test_email` e a
 * tag `diaria-test-email`).
 *
 * Campos do Kit usados, conferidos em https://developers.kit.com/api-reference/
 * (broadcasts/list-broadcasts, broadcasts/get-link-clicks-for-a-broadcast,
 * subscribers/filter-subscribers-based-on-engagement, tags/list-tags,
 * tags/list-subscribers-for-a-tag) em 23/12/2026.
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
import { hasFlag, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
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
import {
  parseFrequenciaUrl,
  edicoesDaJanela,
  FREQUENCIA_BASE_URL,
  type PerguntaFrequenciaConfig,
} from "./lib/pergunta-frequencia.ts";
import { findTagIdByName, KIT_TEST_SEND_TAG_NAME } from "./lib/kit-broadcasts.ts";
import { fetchTagMembers } from "./lib/kit-apoio-tag-sync.ts";
import { apurarFrequencia, formatarResultado, type BroadcastVotos } from "./lib/pergunta-frequencia-resultado.ts";
refuseDryRunEntrypoint(import.meta.url, "pergunta-frequencia-resultado.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KIT_MIN_INTERVAL_MS = 600;
const MAX_CLIQUES_APAGADOS = 2;

export interface ResultadoDeps {
  /** Broadcasts enviados, todas as páginas. */
  listCompleted: () => Promise<KitBroadcastSummary[]>;
  getContent: (id: number) => Promise<string>;
  getRecipients: (id: number) => Promise<number>;
  getLinkClicks: (id: number) => Promise<KitBroadcastClick[]>;
  clickers: (id: number, url: string) => Promise<DrainResult>;
  audience: (id: number, type: "sent" | "opens") => Promise<DrainResult>;
  /** Endereços que recebem o e-mail de teste da edição. */
  testEmails: () => Promise<string[]>;
}

export interface ColetaOptions {
  /** `pergunta_frequencia.editions`: avisa de edição da janela sem broadcast. */
  editions?: number;
  now?: Date;
  seguirSemVotante?: boolean;
}

/** Envio da edição: 06:00 BRT (09:00 UTC) do dia. */
const jaEnviada = (edition: string, now: Date) =>
  Date.parse(`20${edition.slice(0, 2)}-${edition.slice(2, 4)}-${edition.slice(4, 6)}T09:00:00Z`) <= now.getTime();

export async function coletarVotos(
  firstEdition: string,
  deps: ResultadoDeps,
  opts: ColetaOptions = {},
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
    const vazios: { msg: string; cliques: number }[] = [];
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
        const msg = `broadcast ${b.id}, ${parsed.slug}: o Kit conta ${link.unique_clicks} clique(s) e o filtro por link não devolveu ninguém.`;
        vazios.push({ msg, cliques: link.unique_clicks });
        continue;
      }
      if (emails.length !== link.unique_clicks) {
        avisos.push(
          `broadcast ${b.id}, ${parsed.slug}: filtro devolveu ${emails.length} e o Kit conta ${link.unique_clicks} clique(s) único(s).`,
        );
      }
      // O mesmo link pode aparecer mais de uma vez na lista (variantes de URL).
      votes[parsed.slug] = [...(votes[parsed.slug] ?? []), ...emails];
    }
    // Vazio só é "votante apagado" com 1 ou 2 cliques e outro link respondendo;
    // fora disso é o filtro que falhou.
    for (const { msg, cliques } of vazios) {
      if (cliques > MAX_CLIQUES_APAGADOS || vazios.length === comClique) {
        throw new Error(`${msg} Não parece votante apagado (muitos cliques, ou todos os links vazios): conferir o filtro do Kit.`);
      }
      if (!opts.seguirSemVotante) {
        throw new Error(`${msg} Se quem votou foi apagado do Kit, rode de novo com --seguir-sem-votante.`);
      }
      avisos.push(`${msg} Esses votos ficaram de fora (--seguir-sem-votante).`);
    }
    if (comClique === 0) avisos.push(`broadcast ${b.id} (${edition}): o Kit não lista clique em nenhum link da pergunta.`);
    const sent = emailsDe(await deps.audience(b.id, "sent"), `broadcast ${b.id}, enviados`);
    if (sent.length === 0) throw new Error(`broadcast ${b.id}: o filtro de enviados veio vazio.`);
    const guard = verifyKitIngestion(sent.length, await deps.getRecipients(b.id));
    if (!guard.ok) avisos.push(`broadcast ${b.id}: enviados pelo filtro (${sent.length}) diferem de stats.recipients do Kit.`);
    const opens = emailsDe(await deps.audience(b.id, "opens"), `broadcast ${b.id}, aberturas`);
    if (opens.length === 0) {
      avisos.push(
        `broadcast ${b.id} (${edition}): o filtro de aberturas veio vazio; nesta edição todos contam como quem não abriu, ` +
          "então o recorte de leitura não é confiável.",
      );
    }
    broadcasts.push({ edition, sent, opens, votes });
  }
  if (broadcasts.length === 0) {
    throw new Error(`nenhum broadcast enviado com a pergunta de frequência desde ${desde}: não há o que apurar.`);
  }
  if (opts.editions !== undefined) {
    const achadas = new Set(broadcasts.map((x) => x.edition));
    for (const edition of edicoesDaJanela({ first_edition: firstEdition, editions: opts.editions })) {
      if (!achadas.has(edition) && jaEnviada(edition, opts.now ?? new Date())) {
        avisos.push(
          `edição ${edition}: a data já passou e não há broadcast enviado com a pergunta. Se houve edição nesse dia, o resultado está incompleto.`,
        );
      }
    }
  }
  const votantes = new Set(broadcasts.flatMap((x) => Object.values(x.votes).flat()).map((e) => e.trim().toLowerCase()));
  if (votantes.size > 0) {
    try {
      const teste = new Set((await deps.testEmails()).map((e) => e.trim().toLowerCase()));
      const n = [...votantes].filter((e) => teste.has(e)).length;
      if (n > 0) {
        avisos.push(
          `${n} votante(s) são endereços que recebem o e-mail de teste: o voto pode ser clique de conferência. Continua(m) na conta.`,
        );
      }
    } catch (e) {
      avisos.push(`endereços de teste não lidos (${(e as Error).message}): pode haver clique de teste entre os votos.`);
    }
  }
  return { broadcasts, avisos };
}

export function realDeps(testEmail: string | undefined): ResultadoDeps {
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
    testEmails: async () => {
      const tagId = await paced(() => findTagIdByName(KIT_TEST_SEND_TAG_NAME));
      const tagged = tagId === null ? [] : await paced(() => fetchTagMembers(tagId));
      return [...(testEmail ? [testEmail] : []), ...tagged.map((m) => m.email)];
    },
  };
}

async function main(): Promise<void> {
  loadProjectEnv();
  const platform = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as {
    pergunta_frequencia?: PerguntaFrequenciaConfig;
    publishing?: { newsletter?: { test_email?: string } };
  };
  const config = platform.pergunta_frequencia;
  if (!config?.first_edition) throw new Error("platform.config.json sem pergunta_frequencia.first_edition");
  const argv = process.argv.slice(2);
  const { broadcasts, avisos } = await coletarVotos(config.first_edition, realDeps(platform.publishing?.newsletter?.test_email), {
    editions: config.editions,
    seguirSemVotante: hasFlag(argv, "seguir-sem-votante"),
  });
  const resultado = apurarFrequencia(broadcasts);
  console.log(
    hasFlag(argv, "json")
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

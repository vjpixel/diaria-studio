#!/usr/bin/env node
/**
 * scripts/sync-semanais-apoio.ts (#16298)
 *
 * Leva para a web as edições já ENVIADAS do Atualiza AI e do Claude em Dia. A
 * fonte é o próprio broadcast no Kit (o que o apoiador recebeu), e não o fluxo
 * de envio: edição revogada, reagendada ou enviada à mão entra (ou não) pelo que
 * de fato saiu, e a carga das antigas é a mesma execução.
 *
 * Para cada edição nova: grava a página em `semanal:{produto}:AAMMDD` (KV
 * `ARTICLES`), confere por releitura e só então a põe no índice
 * `semanal:{produto}:index`, que a página do apoiador lê. A página sai sem
 * preheader, sem o rodapé do e-mail e sem merge tag; se sobrar alguma, a edição
 * é recusada. Idempotente: edição já no índice com o mesmo broadcast é pulada.
 * O índice nunca encolhe, e índice ilegível é erro, não índice vazio.
 *
 * Uso:
 *   npx tsx scripts/sync-semanais-apoio.ts            # dry-run: lê Kit e KV, não grava
 *   npx tsx scripts/sync-semanais-apoio.ts --push
 *   npx tsx scripts/sync-semanais-apoio.ts --push --refazer   # regrava também as que já estão lá
 *
 * Agendado como 2º passo de `Diaria-Artigos-Apoio-Kv-Sync` (diária, 10:17) e como
 * `Diaria-Claude-Semanal-Paginas` (domingo 18:47, depois do Claude em Dia das 18:00).
 * Exit: 0 ok · 1 alguma edição falhou (as outras foram gravadas) ou erro.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, hasFlag, isMainModule, type CliSpec } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { getBroadcast, listAllBroadcasts, type KitBroadcastSummary } from "./lib/kit-client.ts";
import { KV_READBACK_MISSING_RETRY_DELAYS_MS, getTextFromWorkerKV, uploadTextToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { readRetrospectivaNamespaceId } from "./lib/shared/retrospectiva-kv-namespaces.ts";
import {
  SEMANAIS,
  SEMANAL_PRODUTOS,
  parseSemanalIndex,
  semanalDataBr,
  semanalIndexKvKey,
  semanalKvKey,
  type SemanalEdicao,
  type SemanalProduto,
} from "./lib/shared/semanais-apoio.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG = "[sync-semanais-apoio]";

/** Pure: AAMMDD em Brasília (UTC-3 fixo) de um instante ISO. */
export function dataBrasilia(iso: string): string {
  const d = new Date(Date.parse(iso) - 3 * 3_600_000);
  return d.toISOString().slice(2, 10).replaceAll("-", "");
}

/** Pure: título da edição a partir do assunto, sem o nome do produto. */
export function tituloDoAssunto(produto: SemanalProduto, assunto: string): string {
  const s = assunto.trim();
  const prefixo = SEMANAIS[produto].assuntoPrefixos.find((p) => s.startsWith(p));
  return prefixo ? s.slice(prefixo.length).trim() : s;
}

type Enviado = Pick<KitBroadcastSummary, "id" | "subject" | "status" | "send_at" | "published_at" | "description">;

/**
 * Pure: as edições já enviadas do produto, da mais recente para a mais antiga.
 * Teste (`[teste]`) e envio ainda não concluído ficam fora; dois envios do mesmo
 * ciclo contam como um, e vale o último. Broadcast do produto com campo faltando
 * vai para `problema`, para nunca sumir em silêncio.
 */
export function edicoesEnviadas(
  produto: SemanalProduto,
  broadcasts: readonly Enviado[],
  problema: (msg: string) => void = () => {},
): SemanalEdicao[] {
  const { descriptionPrefix } = SEMANAIS[produto];
  const porCiclo = new Map<string, { quando: number; edicao: SemanalEdicao }>();
  for (const b of broadcasts) {
    if (!b.description?.startsWith(descriptionPrefix) || /^\[teste\]/i.test(b.subject ?? "")) continue;
    if (!b.status) {
      problema(`broadcast ${b.id} veio sem status`);
      continue;
    }
    if (b.status !== "completed") continue;
    const quandoIso = b.send_at ?? b.published_at;
    const ciclo = b.description.slice(descriptionPrefix.length).trim().split(/\s/)[0];
    const titulo = tituloDoAssunto(produto, b.subject ?? "");
    if (!ciclo || !titulo || !quandoIso || Number.isNaN(Date.parse(quandoIso))) {
      problema(`broadcast ${b.id} enviado sem ciclo, assunto ou data`);
      continue;
    }
    const quando = Date.parse(quandoIso);
    if ((porCiclo.get(ciclo)?.quando ?? -Infinity) >= quando) continue;
    porCiclo.set(ciclo, { quando, edicao: { data: dataBrasilia(quandoIso), titulo, ciclo, broadcastId: b.id } });
  }
  return [...porCiclo.values()].map((x) => x.edicao).sort((a, b) => b.data.localeCompare(a.data));
}

const PREHEADER = /<div\b[^>]*display:\s*none[^>]*>[\s\S]*?<\/div>/i;

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Pure: HTML do e-mail vira página. Tira o preheader e tudo do rodapé "Você
 * recebe este e-mail…" até o fim da célula (inclui o link pessoal de
 * preferências) e põe `<head>` com `noindex`. Lança se o formato não for o
 * esperado ou se sobrar merge tag: nunca publica um HTML que não entendeu.
 */
export function paginaDoEmail(produto: SemanalProduto, edicao: Pick<SemanalEdicao, "data" | "titulo">, html: string): string {
  const info = SEMANAIS[produto];
  const rodape = /<p\b[^>]*>\s*Voc(?:ê|&ecirc;) recebe este e-mail[\s\S]*?(?=<\/td>\s*<\/tr>)/gi;
  if ((html.match(rodape) ?? []).length !== 1) throw new Error("rodapé do e-mail não encontrado (ou repetido)");
  if (!/<body\b/i.test(html) || !/<h1\b/i.test(html)) throw new Error("HTML sem <body> ou sem <h1>");
  const head = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${escHtml(`${edicao.titulo} · ${info.nome}`)}</title>
</head>
`;
  const rotulo = info.rotularPagina
    ? `<p style="margin:0 0 6px;font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:13px;color:#171411;opacity:.7;">${escHtml(info.nome)} · ${semanalDataBr(edicao.data)}</p>\n`
    : "";
  const pagina = (head + html.slice(html.search(/<body\b/i)))
    .replace(rodape, "")
    .replace(PREHEADER, "")
    .replace(/<h1\b/i, (m) => rotulo + m);
  const antesDoTitulo = html.slice(html.search(/<body\b/i), html.search(/<h1\b/i));
  const sobra = antesDoTitulo.replace(PREHEADER, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  // Antes do título só cabe o período da semana ("12/dez a 18/dez").
  if (/display:\s*none/i.test(pagina) || sobra.length > 40 || /exclusivo para apoiadores/i.test(sobra)) {
    throw new Error("sobrou preheader no HTML");
  }
  if (/\{\{|\{%/.test(pagina)) throw new Error("sobrou merge tag no HTML");
  return pagina;
}

export interface SyncSemanaisDeps {
  listarEnviados: () => Promise<Enviado[]>;
  lerConteudo: (broadcastId: number) => Promise<string | null>;
  lerKv: (key: string) => Promise<string | null>;
  gravarKv: (key: string, value: string, contentType: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  log: (msg: string) => void;
}

/** Leitura do KV com 2 novas tentativas: um erro passageiro não custa a rodada. */
async function lerKvComRetry(key: string, deps: SyncSemanaisDeps): Promise<string | null> {
  for (const espera of [1000, 3000]) {
    try {
      return await deps.lerKv(key);
    } catch {
      await deps.sleep(espera);
    }
  }
  return deps.lerKv(key);
}

/** Grava e relê até bater: a leitura REST pode devolver o valor antigo por ~60 s, e a chave nova, 404 pelo mesmo tempo. */
async function gravarConferido(key: string, value: string, contentType: string, deps: SyncSemanaisDeps): Promise<void> {
  await deps.gravarKv(key, value, contentType);
  for (const espera of [0, ...KV_READBACK_MISSING_RETRY_DELAYS_MS]) {
    if (espera) await deps.sleep(espera);
    if ((await lerKvComRetry(key, deps)) === value) return;
  }
  throw new Error(`a releitura de ${key} não bate com o que foi gravado`);
}

/** Devolve quantas edições foram gravadas (ou seriam, no dry-run) e quantas falharam. */
export async function syncSemanaisApoio(
  opts: { push: boolean; refazer?: boolean },
  deps: SyncSemanaisDeps,
): Promise<{ novas: number; falhas: number }> {
  const broadcasts = await deps.listarEnviados();
  let novas = 0;
  let falhas = 0;
  const falhou = (msg: string) => {
    falhas++;
    deps.log(`ERRO: ${msg}`);
  };
  for (const produto of SEMANAL_PRODUTOS) {
    // Um produto com problema não impede o outro.
    try {
      const enviadas = edicoesEnviadas(produto, broadcasts, (m) => falhou(`${produto}: ${m}`));
      const indexKey = semanalIndexKvKey(produto);
      const raw = await lerKvComRetry(indexKey, deps);
      const atual = parseSemanalIndex(raw, (n) => {
        throw new Error(`índice ${indexKey} com ${n} item(ns) malformado(s); nada foi regravado`);
      });
      if (raw && !atual) throw new Error(`índice ${indexKey} ilegível; nada foi regravado`);
      const indice = new Map((atual ?? []).map((e) => [e.ciclo, e]));
      if (enviadas.length === 0 && indice.size > 0) {
        throw new Error(`o Kit não devolveu nenhuma edição, e o índice tem ${indice.size}`);
      }
      let mudou = false;
      for (const e of enviadas) {
        if (!opts.refazer && indice.get(e.ciclo)?.broadcastId === e.broadcastId) continue;
        try {
          const outra = [...indice.values()].find((x) => x.data === e.data && x.ciclo !== e.ciclo);
          if (outra) throw new Error(`a data já é da edição ${outra.ciclo}`);
          const conteudo = await deps.lerConteudo(e.broadcastId);
          if (!conteudo) throw new Error("o Kit devolveu o broadcast sem conteúdo");
          const pagina = paginaDoEmail(produto, e, conteudo);
          if (opts.push) await gravarConferido(semanalKvKey(produto, e.data), pagina, "text/html; charset=utf-8", deps);
          indice.set(e.ciclo, e);
          mudou = true;
          novas++;
          deps.log(`${opts.push ? "gravada" : "[dry-run] gravaria"} ${produto}/${e.data}: ${e.titulo}`);
        } catch (err) {
          falhou(`${produto}/${e.data} (broadcast ${e.broadcastId}): ${(err as Error).message}`);
        }
      }
      if (mudou && opts.push) {
        const lista = [...indice.values()].sort((a, b) => b.data.localeCompare(a.data));
        await gravarConferido(indexKey, JSON.stringify(lista), "application/json", deps);
      }
      deps.log(`${SEMANAIS[produto].nome}: ${enviadas.length} enviada(s) no Kit, ${indice.size} no índice.`);
    } catch (err) {
      falhou(`${produto}: ${(err as Error).message}`);
    }
  }
  return { novas, falhas };
}

const CLI: CliSpec = {
  script: "scripts/sync-semanais-apoio.ts",
  booleans: ["push", "refazer"],
  values: [],
  errorExit: 2,
  usage: "uso: npx tsx scripts/sync-semanais-apoio.ts [--push] [--refazer]\n\nSem --push é dry-run (lê Kit e KV, não grava).",
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const sair = applyCliAction(argv, CLI);
  if (sair !== null) process.exit(sair);
  loadProjectEnv(ROOT);
  const kit = resolveKitConfig();
  if (!kit.ok) throw new Error(kit.reason);
  const kvNamespaceId = readRetrospectivaNamespaceId("ARTICLES");
  const r = await syncSemanaisApoio(
    { push: hasFlag(argv, "push"), refazer: hasFlag(argv, "refazer") },
    {
      listarEnviados: async () => {
        const r = await listAllBroadcasts({ config: kit.config });
        if (r.truncated) throw new Error("a listagem de broadcasts do Kit veio truncada");
        return r.broadcasts;
      },
      lerConteudo: async (id) => (await getBroadcast(id, kit.config)).content,
      lerKv: (key) => getTextFromWorkerKV(key, { kvNamespaceId }),
      gravarKv: (key, value, contentType) => uploadTextToWorkerKV(value, key, { kvNamespaceId, contentType }),
      sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
      log: (m) => console.error(`${LOG} ${m}`),
    },
  );
  console.log(JSON.stringify(r));
  if (r.falhas > 0) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`${LOG} erro: ${(e as Error).message}`);
    process.exitCode = 1;
  });
}

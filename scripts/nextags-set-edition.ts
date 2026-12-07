/**
 * scripts/nextags-set-edition.ts (#14918, opção B do caso 2)
 *
 * Grava o permalink da edição no campo de conta da NexTags AI que a mensagem
 * pronta "edição" do chatbot do Instagram lê. Passo OPCIONAL e FAIL-SOFT da
 * Etapa 6: sem chave, sem id de campo, sem URL ou com a API fora do ar, avisa e
 * sai com 0, nunca derruba o agendamento. O `diar.ia.br/edicao` (sem API) já
 * cobre o caso; este script só existe para o texto da mensagem poder citar o
 * link direto da edição do dia.
 *
 * #14980: só grava depois que a edição EXISTE para o leitor. Até o #14980 o
 * passo rodava na Etapa 5, antes de a página `/p/{slug}` nascer (o PR do site
 * só mergeia na trava §6c-site da Etapa 6) e antes do Schedule: o chatbot
 * entregava um link 404, e um `abortar` no gate da Etapa 6 deixava o campo
 * apontando para uma edição que não sai, com o link do dia anterior já
 * sobrescrito. Agora `checkEditionReady` exige o broadcast Kit agendado
 * (`newsletter-kit-published.json`, `status: "scheduled"`) e o PR da página
 * mergeado para o mesmo slug (`site-page-published.json`, `merged: true`);
 * faltando um dos dois, `skipped` e o campo segue com o link anterior, que
 * funciona. A URL gravada leva `NEXTAGS_EDICAO_UTM` (`nextagsEditionPermalink`),
 * para o clique entrar no emissor `instagram-nextags-edicao-14918`.
 *
 * Uso:
 *   npx tsx scripts/nextags-set-edition.ts --edition-dir data/editions/AAMMDD [--apply]
 *   npx tsx scripts/nextags-set-edition.ts --check          # GET /accounts/me
 *
 * Ambiente (`.env` do projeto, sincronizado do Doppler; carregado por
 * `loadProjectEnv`): NEXTAGS_API_KEY, NEXTAGS_EDITION_FIELD_ID (id numérico do
 * campo de conta, em Configurações > Campos). Sem `--apply` é dry-run.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getAccount, setAccountField, type NextagsDeps } from "./lib/nextags.ts";
import { nextagsEditionPermalink } from "./lib/shared/latest-edition-redirect.ts";

const EDITION_URL_RE = /^https:\/\/diar\.ia\.br\/p\/[A-Za-z0-9-]+$/;

export type SetEditionStatus = "written" | "would_write" | "skipped";

export interface SetEditionResult {
  status: SetEditionStatus;
  reason?: string;
  url?: string;
}

/** Lê e valida a URL da edição de `_internal/05-edition-url.txt`; `null` se ausente ou fora de `https://diar.ia.br/p/{slug}`. */
export function readEditionUrl(editionDir: string): string | null {
  const p = join(editionDir, "_internal", "05-edition-url.txt");
  try {
    if (!existsSync(p)) return null;
    const url = readFileSync(p, "utf8").trim();
    return EDITION_URL_RE.test(url) ? url : null;
  } catch {
    return null;
  }
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * #14980: `null` quando a edição de `url` já está agendada no Kit e com a
 * página `/p/{slug}` mergeada; senão, o motivo de ainda não gravar. Nunca lança.
 */
export function checkEditionReady(editionDir: string, url: string): string | null {
  const kit = readJson(join(editionDir, "_internal", "newsletter-kit-published.json"));
  if (!kit || kit.status !== "scheduled" || typeof kit.scheduled_at !== "string") {
    return "edição ainda não agendada no Kit (newsletter-kit-published.json sem status scheduled): o passo roda depois do Schedule da Etapa 6";
  }
  const site = readJson(join(editionDir, "_internal", "site-page-published.json"));
  if (!site || site.published !== true || site.merged !== true) {
    return "página /p/{slug} ainda não mergeada (site-page-published.json sem merged: true)";
  }
  const slug = url.slice(url.lastIndexOf("/") + 1);
  if (typeof site.slug === "string" && site.slug !== slug) {
    return `página mergeada é de outro slug (${site.slug}) que o da URL da edição (${slug})`;
  }
  return null;
}

/** Núcleo testável: nunca lança; falha vira `skipped` com motivo. */
export async function setEditionField(opts: {
  editionDir: string;
  apiKey: string | undefined;
  fieldId: string | undefined;
  apply: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<SetEditionResult> {
  if (!opts.apiKey) return { status: "skipped", reason: "NEXTAGS_API_KEY ausente" };
  const fieldId = Number(opts.fieldId);
  if (!Number.isInteger(fieldId) || fieldId <= 0) return { status: "skipped", reason: "NEXTAGS_EDITION_FIELD_ID ausente ou inválido" };
  const permalink = readEditionUrl(opts.editionDir);
  if (!permalink) return { status: "skipped", reason: "05-edition-url.txt ausente ou fora de https://diar.ia.br/p/{slug}" };
  const notReady = checkEditionReady(opts.editionDir, permalink);
  if (notReady) return { status: "skipped", reason: notReady, url: permalink };
  const url = nextagsEditionPermalink(permalink);
  if (!opts.apply) return { status: "would_write", url };
  try {
    const deps: NextagsDeps = { apiKey: opts.apiKey, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs };
    await setAccountField(deps, fieldId, url);
    return { status: "written", url };
  } catch (err) {
    return { status: "skipped", reason: err instanceof Error ? err.message : String(err), url };
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const arg = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  // #14980: rodado direto (`npx tsx`), o processo não herda o `.env`; sem isto
  // o script dizia "NEXTAGS_API_KEY ausente" com a chave no `.env`. Dentro do
  // main (não no topo do módulo) para o import nos testes não ler o `.env` real.
  loadProjectEnv();
  const apiKey = process.env.NEXTAGS_API_KEY;
  if (argv.includes("--check")) {
    if (!apiKey) {
      console.error("[nextags] NEXTAGS_API_KEY ausente");
      process.exit(1);
    }
    try {
      await getAccount({ apiKey });
      console.log("[nextags] conexão ok (GET /accounts/me)");
    } catch (err) {
      console.error(`[nextags] falha: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    return;
  }
  const editionDir = arg("--edition-dir");
  if (!editionDir) {
    console.error("uso: nextags-set-edition.ts --edition-dir data/editions/AAMMDD [--apply]");
    process.exit(2);
  }
  const r = await setEditionField({ editionDir, apiKey, fieldId: process.env.NEXTAGS_EDITION_FIELD_ID, apply: argv.includes("--apply") });
  console.log(JSON.stringify(r));
  // Com a chave configurada, um skip é sinal de problema: vai pro stderr para o resumo da Etapa 6 citar.
  if (r.status === "skipped" && apiKey) console.error(`[nextags] AVISO: skipped (${r.reason})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[nextags] erro inesperado: ${err instanceof Error ? err.message : String(err)}`);
  });
}

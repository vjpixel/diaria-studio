#!/usr/bin/env node
/**
 * scripts/ping-indexnow.ts (#4909 item 2)
 *
 * CLI chamado por `.github/workflows/deploy-arquivo.yml` DEPOIS do deploy,
 * só no step gated por "o diff do push tocou
 * `workers/arquivo/src/hubs/*.generated.ts`?" — o próprio workflow decide
 * SE roda este script; este script decide (via `buildIndexNowPayload`,
 * `scripts/lib/indexnow.ts`) SE há algo a pingar dentro da lista recebida
 * (defesa em profundidade: mesmo chamado sem gate, um input sem
 * `.generated.ts` não pinga nada).
 *
 * **NUNCA rodar isto localmente contra produção.** É o mesmo princípio do
 * guard de publishers do overnight/develop (`context/overnight-dispatch-rules.md`
 * regra 1) aplicado aqui: código de ping é ok de editar/testar (com fetch
 * mockado), EXECUTAR contra o endpoint real é ação exclusiva do workflow do
 * GitHub Actions.
 *
 * O Google NÃO participa do IndexNow — quem recebe é o Bing
 * (api.indexnow.org, que replica pros demais motores participantes:
 * Yandex, Seznam), e por tabela alimenta o ChatGPT via parceria de busca da
 * OpenAI com a Microsoft. Não é garantia de citação — é só um aviso "isto
 * mudou, quando puder revisite" (ver `docs/seo-notes.md` Fato 3 pra mesma
 * ressalva já registrada sobre `<lastmod>`).
 *
 * Uso (host `arquivo`, gate por hub — default, sem `--watch-prefix`):
 *   npx tsx scripts/ping-indexnow.ts --changed-files-file /caminho/lista.txt --key <chave>
 *   npx tsx scripts/ping-indexnow.ts --changed-file workers/arquivo/src/hubs/x.generated.ts --key <chave>
 *
 * Uso (host de página única — cursos/livros, #5703): passar `--host` E pelo
 * menos 1 `--watch-prefix` (repetível) troca pro gate genérico de página
 * única (`buildSinglePageIndexNowPayload`) — pinga só `{baseUrl}/`, uma
 * única URL, quando algum path listado em `--watch-prefix` aparece na lista
 * de arquivos alterados:
 *   npx tsx scripts/ping-indexnow.ts --changed-files-file lista.txt --key <chave> \
 *     --host cursos.diar.ia.br --watch-prefix workers/cursos/src/courses-full.generated.ts
 *
 * Uso (host `site`, MUITAS páginas — apex `diar.ia.br`/`/p/{slug}`, #8355):
 * passar `--archive-pages` troca pro gate `buildArchivePagesIndexNowPayload`
 * — pinga 1 URL por slug de `workers/site/public/p/{slug}/index.html`
 * alterado na lista de arquivos (pode ser MUITAS URLs num push só, ex: uma
 * regeneração em massa do acervo). `--host` opcional (default `diar.ia.br`):
 *   npx tsx scripts/ping-indexnow.ts --changed-files-file lista.txt --key <chave> --archive-pages
 *
 * `--key` opcional na CLI — se omitido, cai pra `process.env.INDEXNOW_KEY`
 * (é assim que o workflow passa o secret). Sem chave (nem flag nem env) =
 * gate fechado, exit 0 sem pingar (ver docstring de `buildIndexNowPayload`
 * pro racional de tratar isso como "ainda não provisionado", não erro).
 *
 * Exit: 0 quando o payload foi montado com sucesso e pingado (ou quando o
 * gate fechou — nada a pingar, isso NÃO é falha); 1 em falha de rede/API
 * com payload não-vazio.
 */
import { readFileSync } from "node:fs";
import { getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import {
  buildIndexNowPayload,
  buildSinglePageIndexNowPayload,
  buildArchivePagesIndexNowPayload,
  ARQUIVO_HOST,
  SITE_HOST,
  type IndexNowPayload,
} from "./lib/indexnow.ts";

const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
const LOG_PREFIX = "[ping-indexnow]";

/** Lê a lista de arquivos alterados de `--changed-files-file` (1 path por
 * linha — formato cru de `git diff --name-only`) e/ou de `--changed-file`
 * repetido (útil em teste/uso manual pontual). Concatena as duas fontes se
 * ambas forem passadas. */
export function readChangedFiles(argv: string[]): string[] {
  const files: string[] = [];
  const filePath = getStringArg(argv, "changed-files-file");
  if (filePath) {
    files.push(
      ...readFileSync(filePath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    );
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--changed-file" && argv[i + 1] !== undefined) files.push(argv[i + 1]);
  }
  return files;
}

export interface PingResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

/**
 * #5620: a IndexNow API responde **202** para "URL recebida, validação de
 * chave PENDENTE" — não é sucesso confirmado, e `res.ok` (que cobre todo o
 * range 200-299) não distinguia os dois, deixando o step do CI verde pra
 * sempre mesmo quando a chave nunca validou (achado ao vivo: arquivo de
 * chave 404ando em produção com o ping reportando sucesso). Só 200 é
 * sucesso confirmado aqui; 202 vira falha explícita com essa explicação.
 */
export const INDEXNOW_PENDING_KEY_VALIDATION_STATUS = 202;

/** I/O isolado — o único ponto deste módulo que faz uma chamada de rede
 * real. `fetchFn` injetável pra teste (nunca chamado com o `fetch` global
 * em teste — ver `test/ping-indexnow.test.ts`). `payload === null` (gate
 * fechado) é NO-OP, sempre `ok: true`. */
export async function pingIndexNow(
  payload: IndexNowPayload | null,
  fetchFn: typeof fetch = fetch,
): Promise<PingResult> {
  if (!payload) return { ok: true, status: null, error: null };
  try {
    const res = await fetchFn(INDEXNOW_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
    });
    if (res.status === INDEXNOW_PENDING_KEY_VALIDATION_STATUS) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        status: res.status,
        error:
          "202 — URL recebida mas validação de chave PENDENTE (não é sucesso confirmado); " +
          "confira se GET {keyLocation} responde 200 com o conteúdo da chave",
      };
    }
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      return { ok: false, status: res.status, error: body };
    }
    return { ok: true, status: res.status, error: null };
  } catch (e) {
    return { ok: false, status: null, error: (e as Error).message };
  }
}

export interface KeyLocationCheckResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

/**
 * #5620: confirma que `GET {keyLocation}` responde 200 com o CONTEÚDO da
 * própria chave antes de pingar — sem isso, o IndexNow aceita o POST (200 ou
 * 202) mesmo que a chave nunca vá validar, porque a validação da chave é
 * assíncrona do lado do Bing. Checar o arquivo aqui, síncrono e antes do
 * ping, é o único jeito de saber ANTES de reportar sucesso.
 */
export async function checkKeyLocationServed(
  keyLocation: string,
  expectedKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<KeyLocationCheckResult> {
  try {
    const res = await fetchFn(keyLocation);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, error: `GET ${keyLocation} → ${res.status} (esperado 200)` };
    }
    const body = (await res.text()).trim();
    if (body !== expectedKey) {
      return {
        ok: false,
        status: res.status,
        error: `GET ${keyLocation} respondeu 200 mas o corpo não bate com a chave esperada`,
      };
    }
    return { ok: true, status: res.status, error: null };
  } catch (e) {
    return { ok: false, status: null, error: (e as Error).message };
  }
}

/** `--watch-prefix` repetível (mesmo padrão de `--changed-file` em
 * `readChangedFiles`) — presença de pelo menos 1 troca pro gate genérico de
 * página única (ver docstring do topo). */
export function readWatchPrefixes(argv: string[]): string[] {
  const prefixes: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--watch-prefix" && argv[i + 1] !== undefined) prefixes.push(argv[i + 1]);
  }
  return prefixes;
}

/**
 * #9274: desfecho da checagem do arquivo de chave. Com `--key-check-soft`
 * (usado pelo deploy do site), arquivo de chave inacessível vira
 * `::warning::` do GitHub Actions e exit 0 — o deploy em si funcionou e o
 * job vermelho mascarava falha real de deploy. Causa conhecida: secret
 * `INDEXNOW_KEY` não provisionado no Worker (`wrangler secret put
 * INDEXNOW_KEY --name diaria-site`, ação do editor, #8905). Sem a flag o
 * comportamento é o de sempre (erro, exit 1). Falha do POST em si continua
 * exit 1 em qualquer modo.
 *
 * #9325: o soft cobre SÓ a causa conhecida — arquivo de chave ausente, que o
 * Worker serve como 404 (sem o secret, `matchIndexNowKeyPath` nunca casa e o
 * request cai no 404 do `[assets]`). Chave divergente (200 com corpo errado,
 * o caso do `\n` final do #5620), 5xx do Worker e erro de rede
 * (`status: null`) continuam exit 1 mesmo com a flag: são defeitos que o
 * provisionamento pendente não explica e que, rebaixados a warning, não
 * deixariam registro nenhum.
 */
export function keyCheckFailureOutcome(
  message: string,
  soft: boolean,
  status: number | null,
): { exitCode: number; line: string } {
  return soft && status === 404
    ? { exitCode: 0, line: `::warning title=IndexNow não pingado::${message}` }
    : { exitCode: 1, line: message };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const changedFiles = readChangedFiles(argv);
  const key = getStringArg(argv, "key") ?? process.env.INDEXNOW_KEY ?? "";
  const watchPrefixes = readWatchPrefixes(argv);
  const host = getStringArg(argv, "host");
  const archivePages = hasFlag(argv, "archive-pages");
  const keyCheckSoft = hasFlag(argv, "key-check-soft");

  // #5703: `--watch-prefix` presente troca pro gate genérico de página
  // única (host obrigatório, sem default — ao contrário do modo hub, que
  // cai em ARQUIVO_HOST quando `--host` é omitido). Faltar `--host` aqui é
  // erro de invocação (workflow mal configurado), não "gate fechado" — sem
  // isso `buildSinglePageIndexNowPayload` montaria `keyLocation`/`urlList`
  // com `https://` cru, um payload inválido que só falharia (silenciosamente
  // pro autor do erro) na checagem de `keyLocation` mais abaixo.
  if (watchPrefixes.length > 0 && !host) {
    console.error(`${LOG_PREFIX} erro: --watch-prefix requer --host explícito (modo página única, #5703).`);
    return 1;
  }
  // #8355: os 3 modos são mutuamente exclusivos — misturar `--archive-pages`
  // com `--watch-prefix` seria ambíguo sobre qual gate decide o payload.
  if (archivePages && watchPrefixes.length > 0) {
    console.error(`${LOG_PREFIX} erro: --archive-pages e --watch-prefix são mutuamente exclusivos (#8355 vs #5703).`);
    return 1;
  }

  const payload = archivePages
    ? buildArchivePagesIndexNowPayload(changedFiles, key, { host: host ?? SITE_HOST })
    : watchPrefixes.length > 0
      ? buildSinglePageIndexNowPayload(changedFiles, key, { host: host!, watchPrefixes })
      : buildIndexNowPayload(changedFiles, key, { host: host ?? ARQUIVO_HOST });

  if (!payload) {
    console.log(
      `${LOG_PREFIX} gate fechado (nenhum arquivo relevante na lista de ${changedFiles.length} alterado(s), ou --key/INDEXNOW_KEY ausente) — nada a pingar.`,
    );
    return 0;
  }

  // #5620: confirma que o arquivo de chave está de fato servido ANTES de
  // pingar — sem isso, um 404 no keyLocation (ex: secret gravada com \n de
  // sobra no Worker) só seria descoberto quando o Bing tentasse validar,
  // assíncrono e invisível pro CI.
  const keyCheck = await checkKeyLocationServed(payload.keyLocation, payload.key);
  if (!keyCheck.ok) {
    const outcome = keyCheckFailureOutcome(
      `${LOG_PREFIX} falha: arquivo de chave não está acessível em ${payload.keyLocation} — ${keyCheck.error} ` +
        `(a submissão IndexNow nunca vai validar; regrave a secret no Worker antes de tentar de novo)`,
      keyCheckSoft,
      keyCheck.status,
    );
    (outcome.exitCode === 0 ? console.log : console.error)(outcome.line);
    return outcome.exitCode;
  }

  console.log(
    `${LOG_PREFIX} pingando IndexNow (Bing — Google não participa) — ${payload.urlList.length} URL(s): ${payload.urlList.join(", ")}`,
  );
  const result = await pingIndexNow(payload);
  if (!result.ok) {
    console.error(`${LOG_PREFIX} falha: status=${result.status} error=${result.error}`);
    return 1;
  }
  console.log(`${LOG_PREFIX} ok (status=${result.status}).`);
  return 0;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "ping-indexnow.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e) => {
      console.error(`${LOG_PREFIX} erro:`, e);
      process.exitCode = 1;
    });
}

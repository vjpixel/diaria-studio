#!/usr/bin/env node
/**
 * scripts/publish-manual-de-bolso.ts (#14545)
 *
 * Publica o **Manual de Bolso** do mês atrás do gate de apoio R$ 25+, no mesmo
 * Worker da Retrospectiva (`workers/retrospectiva`; decisão do editor de
 * 01/12/2026: o guia fica atrás do gate de apoio, como a Retrospectiva, e não
 * mais no Drive por link). Grava no KV `ARTICLES`, nesta ordem:
 *
 *   - `manual-de-bolso:AAMM:pdf`  → o PDF, em base64 (default) ou binário (`--pdf-binario`, #14596)
 *   - `manual-de-bolso:AAMM`      → o HTML do guia (o mesmo da produção)
 *
 * O PDF sobe ANTES: o HTML servido já traz o link do PDF, e um upload de PDF
 * que falhasse depois do HTML deixaria o guia no ar com o link quebrado.
 *
 * e confere por releitura que o KV guardou exatamente o que foi enviado (o 2xx
 * do upload não é prova). URL pública: `retrospectiva.diar.ia.br/manual-de-bolso/AAMM`.
 *
 * NÃO faz deploy de Worker (só KV) e NÃO mexe na allowlist: quem pode ler é
 * decidido por `build-apoiador-allowlist.ts --manual-de-bolso --push`.
 *
 * Uso:
 *   npx tsx scripts/publish-manual-de-bolso.ts --aamm 2612 --dir data/manual-de-bolso/2612-guia-de-prompts          # dry-run
 *   npx tsx scripts/publish-manual-de-bolso.ts --aamm 2612 --dir data/manual-de-bolso/2612-guia-de-prompts --push
 *   npx tsx scripts/publish-manual-de-bolso.ts --aamm 2612 --check       # só lê: as 2 chaves estão no KV?
 *
 * A pasta precisa ter exatamente 1 `.html` e 1 `.pdf` (a saída do `gerar.py`),
 * e no máximo 1 `.md` (a fonte do guia).
 *
 * `--sem-pdf` (#15910): modo só com link. O guia fica num lugar só (o PDF no
 * Drive, linkado pela própria página). Não exige `.pdf` na pasta (se houver, é
 * ignorado), grava só `manual-de-bolso:AAMM` e NÃO grava `:pdf`; o `--check`
 * confere só a chave do HTML. O Worker, sem a chave `:pdf`, não injeta o
 * "Baixar o guia em PDF" e `/manual-de-bolso/AAMM.pdf` redireciona para a
 * página. Publicar em `--sem-pdf` um mês que já tinha `:pdf` NÃO apaga a chave
 * antiga: apagá-la é ação operacional à parte.
 *
 * Gate do selo "Plano gratuito: sim/não" (#14538), no dry-run e no `--push`,
 * antes de gravar: o `.md` passa pelo lint de `check-plano-gratuito-selo.ts`
 * (link oficial, trecho literal entre aspas que fala do plano e está na página
 * da fonte, buscada por GET) e o HTML tem de ter os mesmos selos que o `.md`,
 * na mesma ordem e com o mesmo texto (`Planos: Pro e Max` incluído, #15501).
 * Problema = exit 2, nada publicado. Regra:
 * `context/selo-plano-gratuito.md`.
 *
 * `--pdf-binario` (#14596, opt-in): grava o PDF em bytes, sem base64, e confere
 * por releitura binária. O default segue base64 de propósito: o Worker antigo só
 * lê base64 e serviria 500 para um PDF binário. Ordem de rollout: merge, deploy
 * do Worker `retrospectiva` que lê os dois formatos (workflow deploy-*.yml, pelo
 * push no master), e só então republicar com `--pdf-binario`.
 *
 * `--check` (read-only) sai 0 com as duas chaves presentes, 1 com alguma ausente.
 *
 * Exit: 0 ok (dry-run ou push conferido) · 1 erro de execução/releitura
 * divergente · 2 entrada inválida (AAMM, pasta, arquivos).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { uploadTextToWorkerKV, getTextFromWorkerKV, putBinaryToWorkerKV, getBinaryFromWorkerKV, listWorkerKVKeys, KV_READBACK_STALE_RETRY_DELAYS_MS } from "./lib/cloudflare-kv-upload.ts";
import { readRetrospectivaNamespaceId } from "./lib/shared/retrospectiva-kv-namespaces.ts";
import {
  manualDeBolsoKvKey,
  avisoManualForaDaLista,
  manualDeBolsoUrl,
  parseManualDeBolsoAamm,
} from "./lib/shared/manual-de-bolso.ts";
import { checkGuideSelos, defaultFetchSourceHtml, type FetchSourceHtml } from "./lib/plano-gratuito-guia.ts";
import { guideSeloTextos, htmlSeloTextos, htmlSelosForaDeLinha } from "./lib/plano-gratuito-selo.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG = "[publish-manual-de-bolso]";

export class ManualDeBolsoInputError extends Error {}

/**
 * Pura: escolhe o HTML e o PDF da pasta. Exatamente um de cada; `desktop.ini` e
 * afins são ignorados por extensão. Mais de um é erro, nunca "o primeiro":
 * publicar a versão errada do guia é pior que parar.
 *
 * @pure
 */
export function pickManualDeBolsoFiles(
  fileNames: readonly string[],
  opts: { semPdf?: boolean } = {},
): { html: string; pdf: string | null } {
  const html = fileNames.filter((f) => extname(f).toLowerCase() === ".html");
  const pdf = fileNames.filter((f) => extname(f).toLowerCase() === ".pdf");
  if (html.length !== 1) {
    throw new ManualDeBolsoInputError(
      `a pasta precisa ter exatamente 1 arquivo .html (achei ${html.length}: ${html.join(", ") || "nenhum"})`,
    );
  }
  if (opts.semPdf) return { html: html[0], pdf: null };
  if (pdf.length !== 1) {
    throw new ManualDeBolsoInputError(
      `a pasta precisa ter exatamente 1 arquivo .pdf (achei ${pdf.length}: ${pdf.join(", ") || "nenhum"})`,
    );
  }
  return { html: html[0], pdf: pdf[0] };
}

export interface ManualDeBolsoUpload {
  key: string;
  /** Texto gravado (HTML ou PDF em base64). Vazio quando `bytes` está presente. */
  value: string;
  /** #14596: PDF gravado em binário (`--pdf-binario`). Ausente = grava `value` como texto. */
  bytes?: Uint8Array;
  contentType: string;
  /** Tamanho do arquivo de origem, em bytes (para o log). */
  sourceBytes: number;
}

/**
 * Pura: monta as duas gravações do KV e valida o conteúdo. O HTML precisa de
 * `</body>` (o Worker injeta ali o link do PDF) e o PDF precisa começar com a
 * assinatura `%PDF-`.
 *
 * @pure
 */
export function planManualDeBolsoUpload(
  aamm: string,
  html: string,
  pdf: Uint8Array | null,
  opts: { pdfBinario?: boolean } = {},
): ManualDeBolsoUpload[] {
  if (!parseManualDeBolsoAamm(aamm)) {
    throw new ManualDeBolsoInputError(`--aamm inválido: "${aamm}" (esperado AAMM, ex. 2612)`);
  }
  if (!/<\/body\s*>/i.test(html)) {
    throw new ManualDeBolsoInputError("o HTML do guia não tem </body> (é o documento completo gerado pelo gerar.py?)");
  }
  const htmlUpload: ManualDeBolsoUpload = {
    key: manualDeBolsoKvKey(aamm, "html"),
    value: html,
    contentType: "text/html; charset=utf-8",
    sourceBytes: Buffer.byteLength(html, "utf-8"),
  };
  // #15910: sem PDF (modo só com link), só o HTML.
  if (pdf === null) return [htmlUpload];
  const head = Buffer.from(pdf.subarray(0, 5)).toString("latin1");
  if (head !== "%PDF-") {
    throw new ManualDeBolsoInputError("o arquivo .pdf não começa com a assinatura %PDF- (arquivo corrompido ou errado)");
  }
  // Ordem = ordem de upload: PDF primeiro (ver cabeçalho).
  return [
    {
      key: manualDeBolsoKvKey(aamm, "pdf"),
      ...(opts.pdfBinario
        ? { value: "", bytes: pdf, contentType: "application/octet-stream" }
        : { value: Buffer.from(pdf).toString("base64"), contentType: "text/plain; charset=utf-8" }),
      sourceBytes: pdf.byteLength,
    },
    htmlUpload,
  ];
}

/**
 * Pura (#14538): o `.md` fonte do guia na pasta, se houver. Mais de um é erro
 * (o lint do selo conferiria o arquivo errado); nenhum devolve `null`.
 * `divulgacao/` é subpasta e não aparece como `.md` aqui.
 *
 * @pure
 */
export function pickManualDeBolsoMarkdown(fileNames: readonly string[]): string | null {
  const md = fileNames.filter((f) => extname(f).toLowerCase() === ".md");
  if (md.length > 1) {
    throw new ManualDeBolsoInputError(
      `a pasta tem ${md.length} arquivos .md (${md.join(", ")}): deixe só a fonte do guia, para o lint do selo de plano gratuito conferir o arquivo certo`,
    );
  }
  return md[0] ?? null;
}

export interface ManualDeBolsoSeloCheck {
  /** Recusas: com qualquer uma, o guia não é publicado. */
  problems: string[];
  /** Avisos que não bloqueiam. */
  warnings: string[];
}

/**
 * Gate do selo "Plano gratuito: sim/não" no guia (#14538). Roda no dry-run e
 * no `--push`, antes de qualquer gravação:
 *   - com o `.md`: `checkGuideSelos` (link oficial, trecho entre aspas que
 *     fala do plano e está na página buscada) e a mesma SEQUÊNCIA de selos
 *     no HTML gerado, com o texto que o leitor lê ("Plano gratuito: sim",
 *     "Planos: Pro e Max", #15501), lida com a mesma regra de linha (selo a
 *     mais, trocado ou com outra lista de planos no HTML foi escrito à mão,
 *     por fora do lint);
 *   - sem o `.md`: HTML com selo é recusado (não há fonte para conferir).
 * Guia sem selo no topo só gera aviso: sem fonte oficial que confirme, o selo
 * fica de fora (`context/selo-plano-gratuito.md`).
 */
export async function checkManualDeBolsoSelos(
  markdown: string | null,
  html: string,
  fetchHtml: FetchSourceHtml,
): Promise<ManualDeBolsoSeloCheck> {
  const htmlTextos = htmlSeloTextos(html);
  const foraDeLinha = htmlSelosForaDeLinha(html).map(
    (l) => `o HTML tem selo de plano gratuito fora de linha própria ("${l.slice(0, 80)}"): o lint não confere selo assim; ponha-o numa linha só dele no .md e gere o HTML de novo`,
  );
  if (foraDeLinha.length > 0) return { problems: foraDeLinha, warnings: [] };
  if (markdown === null) {
    if (htmlTextos.length > 0) {
      return {
        problems: [`o HTML tem ${htmlTextos.length} selo(s) de plano gratuito, mas a pasta não tem o .md fonte para conferir a fonte de cada um`],
        warnings: [],
      };
    }
    return { problems: [], warnings: ["a pasta não tem o .md fonte do guia: o selo de plano gratuito não foi conferido"] };
  }
  const { problems, semSeloNoTopo } = await checkGuideSelos(markdown, fetchHtml);
  const mdTextos = guideSeloTextos(markdown);
  const out = [...problems];
  if (JSON.stringify(htmlTextos) !== JSON.stringify(mdTextos)) {
    out.push(
      `os selos de plano gratuito do HTML (${htmlTextos.join("; ") || "nenhum"}) não batem com os do .md (${mdTextos.join("; ") || "nenhum"}): gere o HTML de novo a partir do .md conferido`,
    );
  }
  return {
    problems: out,
    warnings: semSeloNoTopo ? ["o guia não diz no topo se roda no plano gratuito (sem fonte oficial que confirme, fica sem selo)"] : [],
  };
}

/**
 * Pura: aviso quando o nome da pasta começa com outro AAMM (ex.: `--aamm 2701`
 * apontando para `2612-guia-de-prompts`). Aviso, não erro: a pasta pode ter
 * nome livre, mas o descompasso costuma ser engano de mês.
 *
 * @pure
 */
export function folderMonthMismatch(aamm: string, dir: string): string | null {
  const prefix = /^(\d{4})-/.exec(basename(dir.replace(/[\\/]+$/, "")))?.[1];
  if (!prefix || prefix === aamm) return null;
  return `a pasta começa com ${prefix}, mas --aamm é ${aamm}; confira o mês antes do --push`;
}

/**
 * `getStringArg` lança `Error` comum para flag sem valor ou repetida; aqui é
 * entrada inválida (exit 2, como o cabeçalho promete), não erro de execução.
 */
function inputArg(argv: string[], key: string, example: string): string | undefined {
  try {
    return getStringArg(argv, key, { example });
  } catch (e) {
    throw new ManualDeBolsoInputError((e as Error).message);
  }
}

/** I/O injetável do publicador (#14579): os testes trocam disco e KV. */
export interface PublishManualDeBolsoDeps {
  rootDir: string;
  exists: (path: string) => boolean;
  listDir: (dir: string) => string[];
  readText: (path: string) => string;
  readBytes: (path: string) => Uint8Array;
  loadEnv: () => void;
  namespaceId: () => string;
  upload: (value: string, key: string, cfg: { kvNamespaceId: string; contentType: string }) => Promise<void>;
  read: (key: string, cfg: { kvNamespaceId: string }) => Promise<string | null>;
  /** #14596: escrita/releitura binárias do PDF (`--pdf-binario`). */
  uploadBinary: (bytes: Uint8Array, key: string, cfg: { kvNamespaceId: string }) => Promise<void>;
  readBinary: (key: string, cfg: { kvNamespaceId: string }) => Promise<Uint8Array | null>;
  /**
   * #15932: a chave existe? Conferência que não baixa o valor (o `:pdf` tem vários
   * MB): listagem por prefixo, nome exato. Ausente = cai em `read` (testes antigos).
   */
  keyExists?: (key: string, cfg: { kvNamespaceId: string }) => Promise<boolean>;
  /** Espera entre releituras do PDF binário (#15704). Ausente = `setTimeout` real. */
  sleep?: (ms: number) => Promise<void>;
  /** GET da página da fonte oficial de cada selo (#14538). Ausente = `defaultFetchSourceHtml`. */
  fetchSourceHtml?: FetchSourceHtml;
  /** stderr */
  log: (msg: string) => void;
  /** stdout (JSON de resultado) */
  out: (line: string) => void;
}

export function defaultPublishManualDeBolsoDeps(): PublishManualDeBolsoDeps {
  return {
    rootDir: REPO_ROOT,
    exists: existsSync,
    listDir: (dir) => readdirSync(dir),
    readText: (path) => readFileSync(path, "utf-8"),
    readBytes: (path) => new Uint8Array(readFileSync(path)),
    loadEnv: () => loadProjectEnv(REPO_ROOT),
    namespaceId: () => readRetrospectivaNamespaceId("ARTICLES"),
    upload: (value, key, cfg) => uploadTextToWorkerKV(value, key, cfg),
    read: (key, cfg) => getTextFromWorkerKV(key, cfg),
    uploadBinary: (bytes, key, cfg) => putBinaryToWorkerKV(key, bytes, cfg),
    readBinary: (key, cfg) => getBinaryFromWorkerKV(key, cfg),
    keyExists: async (key, cfg) => (await listWorkerKVKeys(key, cfg)).includes(key),
    log: (msg) => console.error(`${LOG} ${msg}`),
    out: (line) => console.log(line),
  };
}

/**
 * Corpo do CLI, com o I/O injetado. Devolve o exit code: 0 ok · 1 erro de
 * execução ou releitura divergente · 2 entrada inválida. Nunca chama
 * `process.exit`.
 */
export async function runPublishManualDeBolso(argv: string[], deps: PublishManualDeBolsoDeps): Promise<number> {
  try {
    return await publishManualDeBolso(argv, deps);
  } catch (e) {
    const input = e instanceof ManualDeBolsoInputError;
    deps.log(`${input ? "ERRO" : "erro fatal"}: ${(e as Error).message}`);
    return input ? 2 : 1;
  }
}

/**
 * #15704: a leitura REST de uma chave sobrescrita devolve o valor antigo (o
 * base64 do rollout, ou 404 em chave nova) do cache de borda por ~60 s
 * (#15412, #15683). Relê com a janela estendida do módulo do KV até bater;
 * esgotada, devolve a última leitura e o chamador reporta divergência como
 * antes. Erro de leitura (throw) não retenta: segue como falha da releitura.
 */
async function readBinaryUntilMatch(
  key: string,
  expected: Uint8Array,
  kvNamespaceId: string,
  deps: PublishManualDeBolsoDeps,
): Promise<Uint8Array | null> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const want = Buffer.from(expected);
  let lido = await deps.readBinary(key, { kvNamespaceId });
  for (const delay of KV_READBACK_STALE_RETRY_DELAYS_MS) {
    if (lido !== null && Buffer.from(lido).equals(want)) return lido;
    deps.log(`${key}: releitura ainda não bate (cache de borda); nova tentativa em ${delay} ms.`);
    await sleep(delay);
    lido = await deps.readBinary(key, { kvNamespaceId });
  }
  return lido;
}

/**
 * O guia do mês está no KV `ARTICLES`? Fonte única do `--check` e da trava do
 * e-mail (#15907): `publish-manual-de-bolso-kit.ts --push` recusa criar o
 * rascunho para os apoiadores se isto não passar. Só lê o KV. `semPdf` confere só
 * o HTML (modo só com link, #15910). O chamador carrega o env antes.
 */
export async function checkManualDeBolsoGuideInKv(
  aamm: string,
  deps: Pick<PublishManualDeBolsoDeps, "namespaceId" | "read" | "keyExists">,
  opts: { semPdf?: boolean } = {},
): Promise<{ ok: boolean; presentes: Record<string, boolean>; missing: string[] }> {
  const kvNamespaceId = deps.namespaceId();
  const presentes: Record<string, boolean> = {};
  const formatos = opts.semPdf ? (["html"] as const) : (["html", "pdf"] as const);
  for (const formato of formatos) {
    const key = manualDeBolsoKvKey(aamm, formato);
    // #15932: sem baixar o valor quando há `keyExists` (o PDF tem vários MB).
    presentes[key] = deps.keyExists
      ? await deps.keyExists(key, { kvNamespaceId })
      : (await deps.read(key, { kvNamespaceId })) !== null;
  }
  const missing = Object.entries(presentes).filter(([, ok]) => !ok).map(([key]) => key);
  return { ok: missing.length === 0, presentes, missing };
}

async function publishManualDeBolso(argv: string[], deps: PublishManualDeBolsoDeps): Promise<number> {
  const aamm = inputArg(argv, "aamm", "2612");
  if (hasFlag(argv, "check")) {
    if (!aamm || !parseManualDeBolsoAamm(aamm)) throw new ManualDeBolsoInputError(`--aamm inválido: "${aamm ?? ""}"`);
    deps.loadEnv();
    const { presentes, ok } = await checkManualDeBolsoGuideInKv(aamm, deps, { semPdf: hasFlag(argv, "sem-pdf") });
    deps.out(JSON.stringify({ aamm, url: manualDeBolsoUrl(aamm), presentes }));
    // #16286: guia no ar e fora da lista não aparece na página do apoiador.
    const foraDaLista = ok ? avisoManualForaDaLista(aamm) : null;
    if (foraDaLista) deps.log(`AVISO: ${foraDaLista}`);
    return ok ? 0 : 1;
  }
  const dirArg = inputArg(argv, "dir", "data/manual-de-bolso/2612-guia-de-prompts");
  if (!aamm || !dirArg) {
    throw new ManualDeBolsoInputError("uso: --aamm AAMM --dir <pasta do guia> [--push]");
  }
  const dir = resolve(deps.rootDir, dirArg);
  if (!deps.exists(dir)) throw new ManualDeBolsoInputError(`pasta não encontrada: ${dir}`);

  const mismatch = folderMonthMismatch(aamm, dir);
  if (mismatch) deps.log(`AVISO: ${mismatch}`);

  const fileNames = deps.listDir(dir);
  const semPdf = hasFlag(argv, "sem-pdf");
  const files = pickManualDeBolsoFiles(fileNames, { semPdf });
  const mdName = pickManualDeBolsoMarkdown(fileNames);
  const html = deps.readText(join(dir, files.html));
  const pdf = files.pdf === null ? null : deps.readBytes(join(dir, files.pdf));
  const pdfBinario = hasFlag(argv, "pdf-binario");
  if (semPdf && pdfBinario) throw new ManualDeBolsoInputError("--sem-pdf e --pdf-binario são excludentes");
  const uploads = planManualDeBolsoUpload(aamm, html, pdf, { pdfBinario });

  // Selo "Plano gratuito" (#14538): recusa antes de qualquer gravação, também no dry-run.
  const selo = await checkManualDeBolsoSelos(
    mdName === null ? null : deps.readText(join(dir, mdName)),
    html,
    deps.fetchSourceHtml ?? defaultFetchSourceHtml,
  );
  for (const w of selo.warnings) deps.log(`AVISO: ${w}`);
  if (selo.problems.length > 0) {
    deps.log(`ERRO: selo de plano gratuito recusado (context/selo-plano-gratuito.md), nada publicado:`);
    for (const p of selo.problems) deps.log(`  - ${p}`);
    return 2;
  }

  for (const u of uploads) {
    deps.log(`${u.key} ← ${u.sourceBytes} bytes (${u.bytes ? "binário" : `${u.value.length} chars`} no KV)`);
  }
  if (pdfBinario) {
    deps.log("PDF em BINÁRIO (--pdf-binario): só vale com o Worker retrospectiva que lê os dois formatos já no ar (#14596).");
  }
  deps.log(semPdf ? `URL: ${manualDeBolsoUrl(aamm)} (--sem-pdf: sem cópia do PDF no KV)` : `URL: ${manualDeBolsoUrl(aamm)} (PDF: ${manualDeBolsoUrl(aamm, "pdf")})`);

  if (!hasFlag(argv, "push")) {
    deps.log("dry-run — nada gravado. Use --push para publicar no KV ARTICLES.");
    return 0;
  }

  deps.loadEnv();
  const kvNamespaceId = deps.namespaceId();
  for (const u of uploads) {
    if (u.bytes) await deps.uploadBinary(u.bytes, u.key, { kvNamespaceId });
    else await deps.upload(u.value, u.key, { kvNamespaceId, contentType: u.contentType });
  }
  // Releitura: o 2xx do upload não prova o que ficou gravado.
  const divergentes: string[] = [];
  for (const u of uploads) {
    try {
      if (u.bytes) {
        const lido = await readBinaryUntilMatch(u.key, u.bytes, kvNamespaceId, deps);
        if (lido === null || !Buffer.from(lido).equals(Buffer.from(u.bytes))) {
          divergentes.push(`${u.key} (lido ${lido === null ? "ausente" : `${lido.byteLength} bytes`}, enviado ${u.bytes.byteLength})`);
        }
      } else {
        const lido = await deps.read(u.key, { kvNamespaceId });
        if (lido !== u.value) divergentes.push(`${u.key} (lido ${lido === null ? "ausente" : `${lido.length} chars`})`);
      }
    } catch (e) {
      divergentes.push(`${u.key} (releitura falhou: ${(e as Error).message})`);
    }
  }
  if (divergentes.length > 0) {
    deps.log(`ERRO: releitura do KV não bate com o enviado: ${divergentes.join("; ")}`);
    return 1;
  }
  deps.log(`publicado e conferido por releitura. ${manualDeBolsoUrl(aamm)}`);
  const foraDaLista = avisoManualForaDaLista(aamm);
  if (foraDaLista) deps.log(`AVISO: ${foraDaLista}`);
  deps.out(JSON.stringify({ aamm, url: manualDeBolsoUrl(aamm), pdf_url: semPdf ? null : manualDeBolsoUrl(aamm, "pdf"), keys: uploads.map((u) => u.key) }));
  return 0;
}

if (isMainModule(import.meta.url)) {
  if (refuseDryRun(process.argv.slice(2), "publish-manual-de-bolso.ts", ["push"])) process.exit(2); // #17292
  runPublishManualDeBolso(process.argv.slice(2), defaultPublishManualDeBolsoDeps()).then((code) => process.exit(code));
}

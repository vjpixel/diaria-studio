#!/usr/bin/env node
/**
 * scripts/publish-manual-de-bolso-kit.ts (#14545)
 *
 * Cria no Kit o RASCUNHO do e-mail da rotina mensal do Manual de Bolso:
 *
 *   --publico guia          → aviso do guia a Conselho + Núcleo
 *   --publico hora-pratica  → convite da Hora Prática ao Núcleo
 *
 * Links do corpo para o gate de apoio (`retrospectiva.diar.ia.br/manual-de-bolso/…`
 * ou `/AAMM`) saem como link mágico, `?t={{ subscriber.apoio_token }}` (#14576).
 *
 * Sempre rascunho (`send_at: null`) e `public: false`; test send e
 * Send/Schedule são do editor no painel do Kit. Assunto e corpo vêm do gate da
 * skill `/diaria-manual-bolso` (o formato do e-mail é decisão do editor no
 * gate, não deste script).
 *
 * Audiência é TAG (#6126): resolve a tag por nome (nunca cria), recusa tag
 * vazia, cria o broadcast com `subscriber_filter` de tag e RELÊ o broadcast para
 * conferir o filtro aplicado (o 2xx não é prova). Estado em
 * `data/manual-de-bolso/_state/{AAMM}.json`, um registro por público; com
 * broadcast já registrado, recusa criar outro sem `--force` (envio duplo).
 *
 * Uso:
 *   npx tsx scripts/publish-manual-de-bolso-kit.ts --aamm 2612 --publico guia --assunto "..." --corpo /caminho/email.html            # dry-run
 *   npx tsx scripts/publish-manual-de-bolso-kit.ts --aamm 2612 --publico guia --assunto "..." --corpo /caminho/email.html --push
 *
 * Link mágico (#14647): com link do gate no corpo, o `--push` confere no Kit,
 * só leitura, ANTES de criar o rascunho, que o custom field `apoio_token`
 * existe e que todo membro da tag do público tem o token preenchido. Faltando
 * qualquer um, recusa (exit 2) e manda rodar `apoio-gate-tokens.ts --push`:
 * sem isso o e-mail sairia com `?t=` vazio e o assinante cairia no form.
 *
 * Trava do guia (#15907): o `--push` lê o KV e recusa (exit 2) se `manual-de-bolso:{AAMM}`
 * ou `:pdf` faltarem, antes de criar o rascunho (por listagem de chaves, sem baixar o PDF, #15932);
 * `--sem-pdf` confere só o HTML (#15910) e recusa corpo que linka a URL `.pdf` do mês (#15932).
 *
 * Exit: 0 ok · 1 erro de execução / audiência não confirmada · 2 guard (entrada, tag, idempotência, token, guia fora do KV).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { resolveKitConfig, type KitConfig } from "./lib/kit-config.ts";
import {
  buildTagFilter,
  countKitTagMembers,
  createBroadcast,
  findTagIdByName,
  listAllTagSubscriberEmails,
  type CreateBroadcastInput,
} from "./lib/kit-broadcasts.ts";
import { getBroadcast } from "./lib/kit-client.ts";
import { listAllKitSubscribers } from "./lib/kit-subscribers.ts";
import { kitHasGateTokenField, selectGateTokenMembers } from "./apoio-gate-tokens.ts";
import { kitHasApoiadorConteudoField, selectApoiadorTokenMembers } from "./apoiador-tokens.ts"; // #15950, #16024
import { kitFetch } from "./lib/kit-client.ts";
import { fetchKitCustomFieldKeys } from "./lib/kit-worker-custom-fields-guard.ts";
import { APOIADOR_CONTEUDO_KIT_FIELD } from "./lib/shared/apoiador-token.ts";
import { countGateHrefsSemToken, withConteudoOuGateLinks } from "./lib/shared/apoiador-links.ts";
import type { SelectableKitSubscriber } from "./lib/shared/kit-apoio-tag.ts";
import { resolveVerifiedAudience } from "./lib/shared/kit-apoio-tag.ts";
import { manualDeBolsoUrl, parseManualDeBolsoAamm } from "./lib/shared/manual-de-bolso.ts";
import { checkManualDeBolsoGuideInKv, defaultPublishManualDeBolsoDeps } from "./publish-manual-de-bolso.ts";
import {
  APOIO_GATE_TOKEN_KIT_FIELD,
  APOIO_GATE_TOKEN_MERGE_TAG,
  normalizeApoioGateEmail,
  withApoioGateTokenLinks,
} from "./lib/shared/apoio-gate-token.ts";
import { loadApoioPreferenciasConfig, withApoioPrefFooter } from "./lib/apoio-preferencias-store.ts"; // #14537
import {
  MANUAL_DE_BOLSO_PUBLICO_CONFIG_KEY,
  MANUAL_DE_BOLSO_PUBLICO_NIVEIS,
  MANUAL_DE_BOLSO_TAG_SYNC_COMMAND,
  ManualDeBolsoGuardError,
  buildManualDeBolsoBroadcastInput,
  manualDeBolsoTagConfigPath,
  parseManualDeBolsoPublico,
  readManualDeBolsoConfig,
  verifyManualDeBolsoAudience,
  type KitManualDeBolsoConfig,
  type ManualDeBolsoPublico,
} from "./lib/manual-de-bolso-channel.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[publish-manual-de-bolso-kit]";
const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);

export interface ManualDeBolsoKitStateEntry {
  broadcastId: number;
  tagName: string;
  audienceConfirmed: boolean;
  createdAt: string;
}

export type ManualDeBolsoKitState = Partial<Record<ManualDeBolsoPublico, ManualDeBolsoKitStateEntry>>;

export function stateFilePath(rootDir: string, aamm: string): string {
  return resolve(rootDir, "data", "manual-de-bolso", "_state", `${aamm}.json`);
}

/**
 * Pura: lê o estado gravado. Ausente = `{}`. JSON inválido, conteúdo que não é
 * objeto ou entrada sem `broadcastId` numérico LANÇA `ManualDeBolsoGuardError`
 * (exit 2): tratar lixo como "nada criado" abriria caminho pro rascunho duplicado.
 *
 * @pure
 */
export function parseManualDeBolsoKitState(raw: string | null): ManualDeBolsoKitState {
  if (raw === null || !raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new ManualDeBolsoGuardError(`estado do Manual de Bolso corrompido (JSON inválido: ${(e as Error).message})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ManualDeBolsoGuardError("estado do Manual de Bolso corrompido (não é um objeto JSON)");
  }
  for (const [publico, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const id = (entry as { broadcastId?: unknown } | null)?.broadcastId;
    if (typeof id !== "number" || !Number.isInteger(id)) {
      throw new ManualDeBolsoGuardError(`estado do Manual de Bolso corrompido (entrada "${publico}" sem broadcastId numérico)`);
    }
  }
  return parsed as ManualDeBolsoKitState;
}

/**
 * Pura: recusa criar um 2º rascunho para o mesmo público e mês sem `--force`.
 *
 * @pure
 */
export function checkIdempotency(
  state: ManualDeBolsoKitState,
  publico: ManualDeBolsoPublico,
  force: boolean,
): { ok: true } | { ok: false; reason: string } {
  const prev = state[publico];
  if (!prev || force) return { ok: true };
  return {
    ok: false,
    reason:
      `já existe broadcast ${prev.broadcastId} para o público ${publico} (criado ${prev.createdAt}). ` +
      "Edite o rascunho no painel do Kit, ou use --force para criar outro (o anterior NÃO é apagado).",
  };
}

export const APOIO_GATE_TOKENS_PUSH_COMMAND = "npx tsx scripts/apoio-gate-tokens.ts --push";

/**
 * Pura (#14647): o link mágico do corpo vai funcionar para a tag inteira? Recusa
 * quando o custom field `apoio_token` não existe no Kit (`kitHasGateTokenField`)
 * ou quando algum membro da tag não está entre os `selectGateTokenMembers` com
 * token preenchido.
 *
 * A recusa separa dois grupos (#14658), porque o conserto de cada um é outro
 * comando:
 * - fora dos níveis do gate (caiu de nível, inativo, ou não listado): a TAG
 *   está defasada, e o `apoio-gate-tokens.ts` nunca grava token para ele —
 *   manda rodar o `syncCommand` (sync da tag do público);
 * - no nível certo, sem token: manda rodar `apoio-gate-tokens.ts --push`.
 *
 * `syncCommand` é obrigatório: não há público padrão para a recuperação (#14770).
 * @pure
 */
export function checkGateTokensReady(
  subs: readonly SelectableKitSubscriber[],
  tagEmails: readonly string[],
  syncCommand: string,
): { ok: true } | { ok: false; reason: string } {
  if (!kitHasGateTokenField(subs)) {
    return {
      ok: false,
      reason:
        `custom field "${APOIO_GATE_TOKEN_KIT_FIELD}" não existe no Kit — o link mágico sairia com ?t= vazio (#14647, #9663). ` +
        `Criar o campo no painel do Kit (Subscribers > Custom fields), rodar \`${APOIO_GATE_TOKENS_PUSH_COMMAND}\` e repetir.`,
    };
  }
  const gateMembers = selectGateTokenMembers(subs);
  const noNivel = new Set(gateMembers.map((m) => m.email));
  const comToken = new Set(gateMembers.filter((m) => m.currentToken !== "").map((m) => m.email));
  const emails = tagEmails.map(normalizeApoioGateEmail).filter((e) => e !== "");
  const foraDoNivel = emails.filter((e) => !noNivel.has(e));
  const semToken = emails.filter((e) => noNivel.has(e) && !comToken.has(e));
  if (foraDoNivel.length === 0 && semToken.length === 0) return { ok: true };
  const amostra = (lista: readonly string[]) => `${lista.slice(0, 5).join(", ")}${lista.length > 5 ? ", …" : ""}`;
  const partes: string[] = [];
  if (foraDoNivel.length > 0) {
    partes.push(
      `${foraDoNivel.length} membro(s) da tag fora dos níveis do gate (${amostra(foraDoNivel)}) — a tag está defasada ` +
        `e o \`apoio-gate-tokens.ts\` não grava token para eles (#14658). Rodar \`${syncCommand}\` e repetir.`,
    );
  }
  if (semToken.length > 0) {
    partes.push(
      `${semToken.length} membro(s) da tag sem "${APOIO_GATE_TOKEN_KIT_FIELD}" no Kit (${amostra(semToken)}) — ` +
        `o link mágico sairia com ?t= vazio para eles (#14647). Rodar \`${APOIO_GATE_TOKENS_PUSH_COMMAND}\` e repetir.`,
    );
  }
  return { ok: false, reason: partes.join(" ") };
}

export const APOIADOR_TOKENS_PUSH_COMMAND = "npx tsx scripts/apoiador-tokens.ts --push";

/**
 * Pura (#15950, #16024): o link de entrega com o token de CONTEÚDO
 * (`withConteudoOuGateLinks`, só leitura, `<a>` por ramo; nunca o `apoiador_token` de escrita)
 * vai funcionar para a tag inteira? Vale quando `apoio_preferencias.pagina_apoiador`
 * está ligado. Recusa quando:
 * - o custom field `apoiador_conteudo_token` não está em `GET /v4/custom_fields`
 *   (`fieldKeys`; o Kit descarta campo desconhecido em silêncio, #9663);
 * - algum membro da tag não tem NENHUM dos dois tokens: o link cairia no
 *   fallback `apoio_token` vazio e o assinante, no form do gate. Quem só tem o
 *   `apoio_token` passa: o link usa o fallback (compatibilidade, só leitura).
 *
 * @pure
 */
export function checkApoiadorLinkTokensReady(
  subs: readonly SelectableKitSubscriber[],
  tagEmails: readonly string[],
  fieldKeys: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  if (!kitHasApoiadorConteudoField(fieldKeys)) {
    return {
      ok: false,
      reason:
        `custom field "${APOIADOR_CONTEUDO_KIT_FIELD}" não existe no Kit — o link de entrega sairia sem o token de conteúdo (#16024, #9663). ` +
        `Criar o campo no painel do Kit (Subscribers > Custom fields), rodar \`${APOIADOR_TOKENS_PUSH_COMMAND}\` e repetir.`,
    };
  }
  const unico = new Map(selectApoiadorTokenMembers(subs).map((m) => [m.email, m.currentConteudoToken]));
  const gate = new Map(selectGateTokenMembers(subs).map((m) => [m.email, m.currentToken]));
  const emails = tagEmails.map(normalizeApoioGateEmail).filter((e) => e !== "");
  const semToken = emails.filter((e) => !(unico.get(e) ?? "") && !(gate.get(e) ?? ""));
  if (semToken.length === 0) return { ok: true };
  const amostra = `${semToken.slice(0, 5).join(", ")}${semToken.length > 5 ? ", …" : ""}`;
  return {
    ok: false,
    reason:
      `${semToken.length} membro(s) da tag sem "${APOIADOR_CONTEUDO_KIT_FIELD}" nem "${APOIO_GATE_TOKEN_KIT_FIELD}" no Kit (${amostra}) — ` +
      `o link de entrega sairia com ?t= vazio para eles (#15950, #16024). Rodar \`${APOIADOR_TOKENS_PUSH_COMMAND}\` e repetir.`,
  };
}

/** `getStringArg` lança `Error` comum (flag sem valor/repetida): aqui é
 *  entrada inválida, exit 2 como o cabeçalho promete. */
function guardArg(argv: string[], key: string, example: string): string | undefined {
  try {
    return getStringArg(argv, key, { example });
  } catch (e) {
    throw new ManualDeBolsoGuardError((e as Error).message);
  }
}

/** I/O injetável do publicador (#14579): os testes trocam disco e Kit. */
export interface PublishManualDeBolsoKitDeps {
  rootDir: string;
  loadEnv: () => void;
  exists: (path: string) => boolean;
  readText: (path: string) => string;
  writeState: (path: string, content: string) => void;
  readConfig: () => KitManualDeBolsoConfig;
  resolveKit: () => ReturnType<typeof resolveKitConfig>;
  findTagIdByName: (name: string, config: KitConfig) => Promise<number | null>;
  countKitTagMembers: (tagId: number, config: KitConfig) => Promise<number>;
  createBroadcast: (input: CreateBroadcastInput, config: KitConfig) => Promise<{ id: number }>;
  getBroadcast: (id: number, config: KitConfig) => Promise<{ subscriber_filter?: unknown }>;
  /** Só leitura (#14647): assinantes ativos, com os custom fields. */
  listKitSubscribers: (config: KitConfig) => Promise<SelectableKitSubscriber[]>;
  /** Só leitura (#14647): e-mails de quem tem a tag do público. */
  listTagSubscriberEmails: (tagId: number, config: KitConfig) => Promise<string[]>;
  /** Só leitura (#15950): chaves de `GET /v4/custom_fields`, para conferir o
   *  campo `apoiador_conteudo_token` quando o link de entrega usa o token de conteúdo (#16024).
   *  Opcional para os fakes anteriores; ausente com o token único ligado, o
   *  `--push` recusa. */
  fetchCustomFieldKeys?: (config: KitConfig) => Promise<string[]>;
  /** Só leitura (#15907): o guia do mês está no KV? Trava do `--push`. */
  checkGuideInKv: (aamm: string, opts: { semPdf: boolean }) => Promise<{ ok: boolean; missing: string[] }>;
  now: () => Date;
  log: (msg: string) => void;
  out: (line: string) => void;
}

export function defaultPublishManualDeBolsoKitDeps(): PublishManualDeBolsoKitDeps {
  return {
    rootDir: ROOT,
    loadEnv: () => loadProjectEnv(ROOT),
    exists: existsSync,
    readText: (path) => readFileSync(path, "utf-8"),
    writeState: (path, content) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileAtomic(path, content);
    },
    readConfig: () => readManualDeBolsoConfig(ROOT),
    resolveKit: () => resolveKitConfig(),
    findTagIdByName,
    countKitTagMembers,
    createBroadcast,
    getBroadcast,
    listKitSubscribers: (config) => listAllKitSubscribers(config),
    listTagSubscriberEmails: (tagId, config) => listAllTagSubscriberEmails(tagId, config),
    fetchCustomFieldKeys: (config) => fetchKitCustomFieldKeys((path) => kitFetch(path, { config })),
    checkGuideInKv: (aamm, opts) => checkManualDeBolsoGuideInKv(aamm, defaultPublishManualDeBolsoDeps(), opts),
    now: () => new Date(),
    log,
    out: (line) => console.log(line),
  };
}

/**
 * Corpo do CLI, com o I/O injetado. Devolve o exit code: 0 ok · 1 erro de
 * execução / audiência não confirmada · 2 guard. Nunca chama `process.exit`.
 */
export async function runPublishManualDeBolsoKit(argv: string[], deps: PublishManualDeBolsoKitDeps): Promise<number> {
  try {
    await publishManualDeBolsoKit(argv, deps);
    return 0;
  } catch (e) {
    const guard = e instanceof ManualDeBolsoGuardError;
    deps.log(`${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}`);
    return guard ? 2 : 1;
  }
}

/**
 * #14537: os dois públicos são e-mails da central de preferências (o aviso do
 * guia, kind `guia`; o convite da Hora Prática, kind `hora-pratica`, desde
 * 02/12/2026). Com o piloto ligado, levam o link da página no rodapé.
 */
function withManualPrefFooter(html: string, deps: PublishManualDeBolsoKitDeps): string {
  try {
    return withApoioPrefFooter(deps.rootDir, html, deps.log);
  } catch (e) {
    throw new ManualDeBolsoGuardError((e as Error).message);
  }
}

/** #15950: `apoio_preferencias.pagina_apoiador` liga o token único nos links de
 *  entrega (o mesmo interruptor do rodapé). Config inválida é guard (exit 2). */
function linksUsamTokenUnico(deps: PublishManualDeBolsoKitDeps): boolean {
  try {
    return loadApoioPreferenciasConfig(deps.rootDir).paginaApoiador === true;
  } catch (e) {
    throw new ManualDeBolsoGuardError((e as Error).message);
  }
}

async function publishManualDeBolsoKit(argv: string[], deps: PublishManualDeBolsoKitDeps): Promise<void> {
  deps.loadEnv();
  const aamm = guardArg(argv, "aamm", "2612");
  if (!aamm || !parseManualDeBolsoAamm(aamm)) throw new ManualDeBolsoGuardError(`--aamm inválido: "${aamm ?? ""}"`);
  const publico = parseManualDeBolsoPublico(guardArg(argv, "publico", "guia"));
  const subject = guardArg(argv, "assunto", "Manual de Bolso de dezembro") ?? "";
  const corpoPath = guardArg(argv, "corpo", "/tmp/email.html");
  if (!corpoPath || !deps.exists(corpoPath)) throw new ManualDeBolsoGuardError(`--corpo ausente ou inexistente: "${corpoPath ?? ""}"`);
  // #14576: link para o guia (ou a Retrospectiva) sai como link mágico, com
  // `?t={{ subscriber.apoio_token }}` no lugar de `?email=` ou de URL seca —
  // quem escreveu o corpo não precisa lembrar da merge tag. Roda antes do
  // rodapé de preferências (#14537), que é acrescentado ao corpo já reescrito.
  // #15950: com `apoio_preferencias.pagina_apoiador` ligado, o link leva o
  // token único e cai no `apoio_token` de quem ainda não o tem.
  const tokenUnico = linksUsamTokenUnico(deps);
  const magic = tokenUnico
    ? withConteudoOuGateLinks(deps.readText(corpoPath))
    : withApoioGateTokenLinks(deps.readText(corpoPath));
  if (magic.rewritten > 0) {
    deps.log(
      tokenUnico
        ? `${magic.rewritten} link(s) para o gate de apoio com o token de conteúdo, só leitura (${APOIADOR_CONTEUDO_KIT_FIELD}, com ${APOIO_GATE_TOKEN_KIT_FIELD} de reserva). ` +
            `O --push confere o campo e os tokens da tag antes do rascunho (#15950); \`${APOIADOR_TOKENS_PUSH_COMMAND}\` preenche.`
        : `${magic.rewritten} link(s) para o gate de apoio com o token (${APOIO_GATE_TOKEN_MERGE_TAG}). ` +
            `O --push confere o campo e os tokens da tag antes do rascunho (#14647); \`${APOIO_GATE_TOKENS_PUSH_COMMAND}\` preenche.`,
    );
  }
  const html = withManualPrefFooter(magic.html, deps);
  const push = hasFlag(argv, "push");
  // #16128: link do gate que a reescrita não alcança (botão VML do Outlook, `<area>`,
  // link já dentro de um bloco condicional sem `?t=`) sairia sem token e o leitor
  // cairia no formulário do gate. No dry-run avisa; no `--push` recusa (exit 2).
  const semToken = tokenUnico ? countGateHrefsSemToken(magic.html) : 0;
  if (semToken > 0) {
    const msg =
      `${semToken} link(s) do gate de apoio ficaram SEM token no corpo (fora de um <a>...</a> fechado, como botão VML ` +
      `<v:roundrect href> ou <area href>, ou dentro de um bloco {% if subscriber.apoiador_conteudo_token != blank %} sem ?t={{ }}). ` +
      `Troque por <a href> comum ou ponha ?t={{ subscriber.apoio_token }} à mão.`;
    if (push) throw new ManualDeBolsoGuardError(msg);
    deps.log(`[AVISO] ${msg} O --push vai recusar.`);
  }

  // #15932: sem cópia do PDF no KV a URL `.pdf` do mês dá 404; o corpo não pode linká-la.
  if (hasFlag(argv, "sem-pdf") && html.toLowerCase().includes(manualDeBolsoUrl(aamm, "pdf").toLowerCase())) {
    throw new ManualDeBolsoGuardError(
      `--sem-pdf, mas o corpo do e-mail linka ${manualDeBolsoUrl(aamm, "pdf")}, que daria 404 sem o PDF no KV. ` +
        `Tire o link do PDF do corpo ou publique o PDF (sem --sem-pdf).`,
    );
  }

  const statePath = stateFilePath(deps.rootDir, aamm);
  const state = parseManualDeBolsoKitState(deps.exists(statePath) ? deps.readText(statePath) : null);
  const idem = checkIdempotency(state, publico, hasFlag(argv, "force"));
  if (!idem.ok) throw new ManualDeBolsoGuardError(idem.reason);

  const config = deps.readConfig();
  const rawTag = config[MANUAL_DE_BOLSO_PUBLICO_CONFIG_KEY[publico]];
  const configPath = manualDeBolsoTagConfigPath(publico);
  const syncCommand = MANUAL_DE_BOLSO_TAG_SYNC_COMMAND.replace("{publico}", publico);

  if (!push) {
    // Valida o payload sem Kit: assunto/corpo vazios recusam já no dry-run.
    buildManualDeBolsoBroadcastInput({ aamm, publico, subject, html, filter: buildTagFilter(1) });
    deps.log(`[DRY RUN] público ${publico} (${MANUAL_DE_BOLSO_PUBLICO_NIVEIS[publico].join("/")}), tag de ${configPath}.`);
    deps.log(`[DRY RUN] assunto: ${subject}`);
    deps.log(`[DRY RUN] corpo: ${html.length} bytes. Rascunho (send_at: null), public: false. Nada criado.`);
    return;
  }

  // #15907: o e-mail leva o apoiador à página do guia. Sem o guia no KV o rascunho
  // sairia com link que cai em 404; recusa antes de criar qualquer coisa no Kit.
  const guide = await deps.checkGuideInKv(aamm, { semPdf: hasFlag(argv, "sem-pdf") });
  if (!guide.ok) {
    throw new ManualDeBolsoGuardError(
      `o guia ${aamm} não está inteiro no KV (faltando: ${guide.missing.join(", ")}). ` +
        `Rode o Passo 5.2 (publish-manual-de-bolso.ts --aamm ${aamm} --dir <pasta> --push) e confira com --check antes do e-mail. ` +
        `Mês só com link, sem cópia do PDF: --sem-pdf aqui.`,
    );
  }

  const kitConfigResult = deps.resolveKit();
  if (!kitConfigResult.ok) throw new Error(kitConfigResult.reason);
  const kitConfig = kitConfigResult.config;

  const audience = await resolveVerifiedAudience(
    rawTag,
    configPath,
    syncCommand,
    async (tagName) => {
      const tagId = await deps.findTagIdByName(tagName, kitConfig);
      return { tagId, memberCount: tagId === null ? 0 : await deps.countKitTagMembers(tagId, kitConfig) };
    },
    MANUAL_DE_BOLSO_PUBLICO_NIVEIS[publico],
  );
  if (!audience.ok) throw new ManualDeBolsoGuardError(audience.reason);

  if (magic.rewritten > 0) {
    const [subs, tagEmails] = await Promise.all([
      deps.listKitSubscribers(kitConfig),
      deps.listTagSubscriberEmails(audience.audience.tagId, kitConfig),
    ]);
    if (tokenUnico) {
      if (!deps.fetchCustomFieldKeys) {
        throw new ManualDeBolsoGuardError("o link com o token único precisa conferir os custom fields do Kit e o publicador não tem como (#15950).");
      }
      const tokens = checkApoiadorLinkTokensReady(subs, tagEmails, await deps.fetchCustomFieldKeys(kitConfig));
      if (!tokens.ok) throw new ManualDeBolsoGuardError(tokens.reason);
      deps.log(`link mágico: campo "${APOIADOR_CONTEUDO_KIT_FIELD}" presente e ${tagEmails.length} membro(s) da tag com algum token.`);
    } else {
      const tokens = checkGateTokensReady(subs, tagEmails, syncCommand);
      if (!tokens.ok) throw new ManualDeBolsoGuardError(tokens.reason);
      deps.log(`link mágico: campo "${APOIO_GATE_TOKEN_KIT_FIELD}" presente e ${tagEmails.length} membro(s) da tag com token.`);
    }
  }

  const filter = buildTagFilter(audience.audience.tagId);
  const input = buildManualDeBolsoBroadcastInput({ aamm, publico, subject, html, filter });
  const created = await deps.createBroadcast(input, kitConfig);
  deps.log(`broadcast criado: id=${created.id} (rascunho, tag "${audience.audience.tagName}", ${audience.audience.memberCount} membros).`);

  let confirmed = false;
  let reason = "releitura não tentada.";
  for (let tentativa = 1; tentativa <= 2; tentativa++) {
    try {
      const reread = await deps.getBroadcast(created.id, kitConfig);
      const check = verifyManualDeBolsoAudience(reread.subscriber_filter, filter);
      confirmed = check.verified === true;
      reason = check.verified === true ? "" : check.reason;
      break;
    } catch (e) {
      reason = `releitura falhou (tentativa ${tentativa}): ${(e as Error).message}`;
    }
  }

  // Grava ANTES de decidir o exit: o broadcast existe no Kit mesmo sem a
  // audiência confirmada, e o estado é o que impede o 2º rascunho.
  state[publico] = {
    broadcastId: created.id,
    tagName: audience.audience.tagName,
    audienceConfirmed: confirmed,
    createdAt: deps.now().toISOString(),
  };
  deps.writeState(statePath, JSON.stringify(state, null, 2) + "\n");

  if (!confirmed) {
    throw new Error(
      `broadcast id=${created.id} FOI CRIADO mas a audiência NÃO foi confirmada — ${reason} NÃO dispare sem conferir no painel do Kit.`,
    );
  }
  deps.log("audiência conferida por releitura. Test send e disparo são do editor no painel do Kit.");
  deps.out(JSON.stringify({ aamm, publico, broadcastId: created.id, tagName: audience.audience.tagName }));
}

if (isMainModule(import.meta.url)) {
  if (refuseDryRun(process.argv.slice(2), "publish-manual-de-bolso-kit.ts", ["push"])) process.exit(2); // #17292
  runPublishManualDeBolsoKit(process.argv.slice(2), defaultPublishManualDeBolsoKitDeps()).then((code) => process.exit(code));
}

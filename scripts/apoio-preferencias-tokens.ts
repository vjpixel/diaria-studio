#!/usr/bin/env node
/**
 * scripts/apoio-preferencias-tokens.ts (#14537, fatia 1)
 *
 * Gera o token da central de preferências para quem está no piloto
 * (`platform.config.json` → `apoio_preferencias.piloto_niveis`, hoje só o
 * Núcleo): grava a tabela reversa `preftoken:{token} -> email` no KV e o
 * custom field `pref_token` no Kit, que o link do rodapé dos e-mails do apoio
 * usa (`?t={{ subscriber.pref_token }}`). Mesmo desenho de `voto-tema-open.ts`.
 *
 * É este script que faz valer o gate do piloto: quem não está nos níveis do
 * piloto não ganha entrada reversa, e a página recusa um token sem ela.
 *
 * Ordem de escrita (mesmo racional de `voto-tema-open.ts`): KV antes do Kit.
 * O pior caso de falha no meio é uma entrada KV órfã, nunca um link no e-mail
 * que a página não reconhece.
 *
 * `--push` (fora do `--test-send`) exige `apoio_preferencias.enabled = true`
 * (a página no ar). Sem
 * `--push`, só mostra quem receberia token.
 *
 * `--test-send` (passo 2 do rollout, antes de ligar `enabled`) é o teste da
 * merge tag `{{ subscriber.pref_token }}`, no mesmo desenho do `--test-send`
 * de `publish-voto-tema-kit.ts` (#9261): grava token (KV `preftoken:` e depois
 * o campo `pref_token`) SÓ para os membros da tag `diaria-test-email`, cria um
 * broadcast `[TESTE]` filtrado só nessa tag com o rodapé de
 * `appendApoioPrefFooter` (forçado aqui, mesmo com `enabled = false`), relê o
 * `subscriber_filter` e, só se ele bater, agenda o envio para daqui a 2 min.
 * Não exige `enabled = true` e não lê a base inteira do Kit. É a única
 * exceção ao gate do piloto (#14679 item 1): os membros da tag de teste ganham
 * entrada reversa e podem gravar escolha, e o opt-out gravado por um endereço
 * de teste que também apoie vale na tag real dele. Sem `--push` é
 * dry-run: lê a tag de teste e mostra o que faria, sem gravar nada. Resultado
 * esperado no e-mail: o rodapé aparece e o link abre a página com o e-mail
 * mascarado. Rodapé ausente = o campo não foi preenchido; página "tag de
 * e-mail não resolvida" = o Kit não substituiu a merge tag.
 *
 * Uso:
 *   npx tsx scripts/apoio-preferencias-tokens.ts           # dry-run
 *   npx tsx scripts/apoio-preferencias-tokens.ts --push
 *   npx tsx scripts/apoio-preferencias-tokens.ts --test-send          # dry-run do teste
 *   npx tsx scripts/apoio-preferencias-tokens.ts --test-send --push   # teste da merge tag
 *
 * Env (no --push, com ou sem --test-send; o dry-run do --test-send só lê o
 * Kit e precisa só da KIT_API_KEY): POLL_SECRET, CLOUDFLARE_ACCOUNT_ID,
 * CLOUDFLARE_WORKERS_TOKEN, KIT_API_KEY. O custom field `pref_token` precisa
 * existir no Kit (este script só preenche): sem ele o `--push` aborta antes de
 * gravar, porque o Kit descarta campo desconhecido em silêncio (#14655).
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { getSubscriberById, listAllKitSubscribers, updateSubscriberFields } from "./lib/kit-subscribers.ts";
import { putTextToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import {
  KIT_TEST_SEND_TAG_NAME,
  buildTestSendFilter,
  createBroadcast,
  findTagIdByName,
  updateBroadcast,
  type CreateBroadcastInput,
} from "./lib/kit-broadcasts.ts";
import { getBroadcast } from "./lib/kit-client.ts";
import { fetchTagMembers } from "./lib/kit-apoio-tag-sync.ts";
import { APOIO_EXCLUSIVE_PREVIEW_TEXT } from "./lib/shared/apoio-preview-text.ts";
import { KIT_APOIO_NIVEL_FIELD_KEY } from "./lib/apoio-segments-canonical-kit.ts";
import {
  ApoioPreferenciasError,
  loadApoioPreferenciasConfig,
  resolveApoioPrefKvConfig,
} from "./lib/apoio-preferencias-store.ts";
import {
  APOIADOR_KV_TTL_SEGUNDOS,
  assertSegredoCoerente,
  makeEpocaReader,
  registrarRenovacao,
  resolveApoiadorSecrets,
  type EpocaDe,
} from "./lib/apoiador-credenciais.ts";
import {
  KIT_PREF_TOKEN_FIELD,
  appendApoioPrefFooter,
  computePrefToken,
  isNivelNoPiloto,
  prefTokenKvKey,
  type ApoioPreferenciasConfig,
  type PrefToken,
} from "./lib/shared/apoio-preferencias.ts";
import type { KitTagMember, SelectableKitSubscriber } from "./lib/shared/kit-apoio-tag.ts";
import { separarEsquecidos, makeRemoverChaves, type RemoverChaves } from "./lib/apoiador-esquecidos.ts";
import { splitForgotten } from "./lib/lgpd-forget-ledger.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[apoio-preferencias-tokens]";
const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);

export interface PilotMember {
  id: number;
  email: string;
  /** Valor atual do custom field, para pular quem já está em dia. */
  currentToken: string;
}

/** Pure: assinantes ativos cujo `apoio_nivel` está no piloto. */
export function selectPilotMembers(
  subs: readonly SelectableKitSubscriber[],
  config: ApoioPreferenciasConfig,
): PilotMember[] {
  return subs
    .filter((s) => s.state === "active")
    .filter((s) => isNivelNoPiloto(config, s.fields?.[KIT_APOIO_NIVEL_FIELD_KEY]))
    .map((s) => ({
      id: s.id,
      email: s.email_address.trim().toLowerCase(),
      currentToken: (s.fields?.[KIT_PREF_TOKEN_FIELD] ?? "").trim(),
    }));
}

export interface TokenDeps {
  /** Época de revogação da pessoa (#16386); ausente = 0 (nunca revogada). */
  epocaDe?: EpocaDe;
  /** Apaga o que já estava no KV de quem pediu exclusão (#16499). */
  removeForgotten?: RemoverChaves;
  putReverse: (token: PrefToken, email: string) => Promise<void>;
  patchKit: (id: number, token: PrefToken) => Promise<void>;
}

export interface TokenRunResult {
  written: number;
  skipped: number;
  failed: number;
}

/**
 * I/O via deps: grava KV e depois Kit para cada membro do piloto. A entrada
 * reversa é regravada mesmo quando o custom field já está certo (é barata e
 * idempotente, e cobre o caso de KV limpo com Kit intacto); só o PATCH no Kit
 * é pulado quando o valor já confere.
 */
export async function writePrefTokens(
  members: readonly PilotMember[],
  secret: string,
  deps: TokenDeps,
  logFn: (msg: string) => void = log,
): Promise<TokenRunResult> {
  let written = 0;
  let skipped = 0;
  // #16499: quem pediu exclusão não é gravado, nem com nível de apoio.
  const lgpd = await separarEsquecidos(members, (m) => m.email, deps.removeForgotten, logFn);
  let failed = lgpd.failed;
  for (const m of lgpd.kept) {
    try {
      const token = await computePrefToken(secret, m.email, (await deps.epocaDe?.(m.email)) ?? 0);
      await deps.putReverse(token, m.email);
      if (m.currentToken === token) {
        skipped++;
        continue;
      }
      await deps.patchKit(m.id, token);
      written++;
    } catch (e) {
      failed++;
      logFn(`FALHA em ${m.email}: ${(e as Error).message}`);
    }
  }
  return { written, skipped, failed };
}

/**
 * Pure: o custom field `pref_token` existe no Kit? O Kit devolve TODOS os
 * custom fields da conta em `fields` de cada assinante (com `null` quando
 * vazio), então a chave ausente em todos os assinantes listados quer dizer que
 * o campo não foi criado, e o PATCH seria descartado em silêncio (#9663,
 * #14655). Lista vazia não prova nada: devolve `true` e deixa o resto decidir.
 * Mesmo guard de `kitHasGateTokenField` (`apoio-gate-tokens.ts`).
 */
export function kitHasPrefTokenField(subs: readonly SelectableKitSubscriber[]): boolean {
  if (subs.length === 0) return true;
  return subs.some((s) => s.fields !== undefined && Object.prototype.hasOwnProperty.call(s.fields, KIT_PREF_TOKEN_FIELD));
}

/**
 * Recusa gravar tokens enquanto o campo `pref_token` não estiver visível na API
 * do Kit (#15962). Mesma orientação de `assertGateTokenFieldReady`
 * (`apoio-gate-tokens.ts`, #15951): pode ser atraso de propagação do Kit.
 */
export function assertPrefTokenFieldReady(subs: readonly SelectableKitSubscriber[]): void {
  if (!kitHasPrefTokenField(subs)) {
    throw new ApoioPreferenciasError(
      `custom field "${KIT_PREF_TOKEN_FIELD}" ainda não aparece no Kit — o PATCH seria descartado em silêncio (#9663). ` +
        "Pode ser atraso de propagação do Kit: se acabou de criar o campo, aguarde até 5 minutos e repita " +
        "apenas apoio-preferencias-tokens.ts --push, sem recriar o campo nem refazer o sync. " +
        "Se continuar ausente, confira o campo no painel do Kit (Subscribers > Custom fields) antes de criar.",
    );
  }
}

export interface PrefTokensRunInput {
  push: boolean;
  config: ApoioPreferenciasConfig;
  /** Todos os assinantes do Kit (não só o piloto): o guard do campo olha a lista inteira. */
  subs: readonly SelectableKitSubscriber[];
  secret: string | undefined;
  /** Chamado só depois dos guards, para nenhuma escrita (nem resolver o KV) antes deles. */
  makeDeps: () => TokenDeps;
  logFn?: (msg: string) => void;
}

/**
 * Orquestra dry-run e --push a partir da lista do Kit já lida. `null` no
 * dry-run; guard violado lança `ApoioPreferenciasError` antes de qualquer
 * escrita no KV ou no Kit.
 */
export async function runPrefTokens(input: PrefTokensRunInput): Promise<TokenRunResult | null> {
  const logFn = input.logFn ?? log;
  const { config } = input;
  const members = selectPilotMembers(input.subs, config);
  logFn(`piloto: níveis ${config.pilotoNiveis.join("/") || "(nenhum)"} → ${members.length} assinante(s) ativo(s).`);
  for (const m of splitForgotten(members, (m) => m.email).kept) logFn(`  ${m.email}${m.currentToken ? " (já tem token)" : ""}`);

  if (!input.push) {
    logFn("dry-run (default) — nada gravado. Use --push para gravar.");
    return null;
  }
  if (!config.enabled) {
    throw new ApoioPreferenciasError(
      "apoio_preferencias.enabled = false — recusando --push. Ligar só com a página de preferências no ar: " +
        "token gravado sem página leva o apoiador a um link que não funciona.",
    );
  }
  assertPrefTokenFieldReady(input.subs);
  const secret = input.secret;
  if (!secret) throw new ApoioPreferenciasError("POLL_SECRET ausente — necessário para calcular o token.");

  const result = await writePrefTokens(members, secret, input.makeDeps(), logFn);
  logFn(`concluído: ${result.written} gravado(s), ${result.skipped} já em dia, ${result.failed} falha(s).`);
  return result;
}

/** Atraso do envio agendado do `--test-send`: o mesmo do voto
 *  (`TEST_SEND_DELAY_MS` de `publish-voto-tema-kit.ts`), curto para conferir
 *  na hora e longo o bastante para o Kit aceitar o agendamento. */
export const PREF_TEST_SEND_DELAY_MS = 2 * 60 * 1000;

/**
 * Pure: corpo mínimo do e-mail de teste, no formato de cartão dos e-mails do
 * apoio (tabela de canvas com o cartão dentro), com o rodapé de
 * `appendApoioPrefFooter` FORÇADO (`enabled: true` só aqui): o teste existe
 * para rodar antes de ligar o piloto. Lança se o rodapé não entrar, porque um
 * teste sem a merge tag não prova nada.
 */
export function renderPrefTestSendHtml(): string {
  const card =
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center">` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;"><tr>` +
    `<td style="padding:24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;font-size:16px;line-height:1.6;color:#171411;">` +
    `<p style="margin:0 0 12px;">E-mail de teste da central de preferências do apoio (#14537).</p>` +
    `<p style="margin:0;">O link do rodapé abaixo precisa abrir a página com o seu e-mail mascarado.</p>` +
    `</td></tr></table></td></tr></table>`;
  const { html, placement } = appendApoioPrefFooter(card, { enabled: true });
  if (placement === "skipped" || !html.includes(`subscriber.${KIT_PREF_TOKEN_FIELD}`)) {
    throw new ApoioPreferenciasError("rodapé de preferências não entrou no corpo do teste — nada a testar.");
  }
  return html;
}

/** I/O injetável do `--test-send`: produção usa os clientes reais; o teste
 *  passa mocks e nunca toca Kit nem KV. */
export interface PrefTestSendDeps {
  findTagIdByName: (name: string) => Promise<number | null>;
  fetchTagMembers: (tagId: number) => Promise<KitTagMember[]>;
  /** Lê o assinante (com `fields`) para o guard do campo e o token atual. */
  getSubscriber: (id: number) => Promise<SelectableKitSubscriber>;
  /** Escritas: chamadas só no `--push`, só para membros da tag de teste. */
  makeWriteDeps: () => TokenDeps;
  createBroadcast: (input: CreateBroadcastInput) => Promise<{ id: number }>;
  getBroadcast: (id: number) => Promise<{ subscriber_filter?: unknown }>;
  updateBroadcast: (id: number, input: { send_at: string }) => Promise<unknown>;
  now: () => Date;
}

export interface PrefTestSendInput {
  push: boolean;
  secret: string | undefined;
  deps: PrefTestSendDeps;
  logFn?: (msg: string) => void;
}

export interface PrefTestSendResult {
  tagId: number;
  members: number;
  tokens: TokenRunResult;
  broadcastId: number;
  sendAt: string;
}

/**
 * Passo 2 do rollout do #14537: teste da merge tag `pref_token`. Ordem (a do
 * voto, #9261): tag de teste resolvida sem criar (inexistente ou vazia = erro)
 * → leitura dos membros e guard do campo `pref_token` (#14655) → dry-run para
 * aqui → token por membro (KV antes do Kit, via `writePrefTokens`) → broadcast
 * `[TESTE]` como rascunho filtrado só na tag → releitura do
 * `subscriber_filter` → só então `send_at`. Qualquer falha antes do
 * agendamento deixa o broadcast em rascunho (ou nem o cria). Não olha
 * `apoio_preferencias.enabled`: é o teste de antes de ligar. `null` no dry-run.
 */
export async function runPrefTestSend(input: PrefTestSendInput): Promise<PrefTestSendResult | null> {
  const logFn = input.logFn ?? log;
  const { deps } = input;
  const tagId = await deps.findTagIdByName(KIT_TEST_SEND_TAG_NAME);
  if (tagId === null) {
    throw new ApoioPreferenciasError(`tag "${KIT_TEST_SEND_TAG_NAME}" não existe no Kit — crie-a com o e-mail de teste antes.`);
  }
  const tagMembers = await deps.fetchTagMembers(tagId);
  if (tagMembers.length === 0) {
    throw new ApoioPreferenciasError(`tag "${KIT_TEST_SEND_TAG_NAME}" (id=${tagId}) está vazia — nada a testar.`);
  }
  const subs: SelectableKitSubscriber[] = [];
  for (const m of tagMembers) subs.push(await deps.getSubscriber(m.id));
  assertPrefTokenFieldReady(subs);
  // Só quem veio da tag de teste: o id da lista da tag manda, o e-mail vem dela também.
  const members: PilotMember[] = tagMembers.map((m, i) => ({
    id: m.id,
    email: m.email.trim().toLowerCase(),
    currentToken: (subs[i]?.fields?.[KIT_PREF_TOKEN_FIELD] ?? "").trim(),
  }));
  logFn(`test-send: tag "${KIT_TEST_SEND_TAG_NAME}" (id=${tagId}) → ${members.length} membro(s); campo "${KIT_PREF_TOKEN_FIELD}" existe.`);
  for (const m of splitForgotten(members, (m) => m.email).kept) logFn(`  ${m.email}${m.currentToken ? " (já tem token)" : ""}`);

  const html = renderPrefTestSendHtml();
  const filter = buildTestSendFilter(tagId);
  if (!input.push) {
    logFn(
      `[DRY RUN] gravaria o token (KV preftoken: e campo ${KIT_PREF_TOKEN_FIELD}) só desses membros, criaria o broadcast ` +
        `[TESTE] (${html.length} bytes, rodapé com {{ subscriber.${KIT_PREF_TOKEN_FIELD} }}) filtrado só na tag ` +
        `${JSON.stringify(filter)} e o agendaria para +${PREF_TEST_SEND_DELAY_MS / 60000} min. Use --push para executar.`,
    );
    return null;
  }
  const secret = input.secret;
  if (!secret) throw new ApoioPreferenciasError("POLL_SECRET ausente — necessário para calcular o token.");

  const tokens = await writePrefTokens(members, secret, deps.makeWriteDeps(), logFn);
  if (tokens.failed > 0) {
    throw new ApoioPreferenciasError(`${tokens.failed} falha(s) ao gravar o token na tag de teste — broadcast não criado.`);
  }
  logFn(`token "${KIT_PREF_TOKEN_FIELD}": ${tokens.written} gravado(s), ${tokens.skipped} já em dia.`);

  const created = await deps.createBroadcast({
    subject: "[TESTE] Central de preferências do apoio",
    content: html,
    preview_text: APOIO_EXCLUSIVE_PREVIEW_TEXT,
    description: "diar.ia.br central de preferências — test-send da merge tag pref_token (#14537)",
    send_at: null,
    subscriber_filter: filter,
    public: false,
  });

  let reread: { subscriber_filter?: unknown };
  try {
    reread = await deps.getBroadcast(created.id);
  } catch (e) {
    throw new Error(
      `broadcast de teste id=${created.id} criado como RASCUNHO, mas a releitura falhou (${(e as Error).message}) — NÃO foi agendado. Apague-o no painel do Kit.`,
    );
  }
  if (JSON.stringify(reread.subscriber_filter) !== JSON.stringify(filter)) {
    throw new Error(
      `broadcast de teste id=${created.id} criado como RASCUNHO com subscriber_filter divergente ` +
        `(${JSON.stringify(reread.subscriber_filter)}) — NÃO foi agendado. Apague-o no painel do Kit.`,
    );
  }

  const sendAt = new Date(deps.now().getTime() + PREF_TEST_SEND_DELAY_MS).toISOString();
  await deps.updateBroadcast(created.id, { send_at: sendAt });
  logFn(
    `broadcast de teste id=${created.id} agendado para ${sendAt} (só tag "${KIT_TEST_SEND_TAG_NAME}"). ` +
      "Esperado: rodapé presente e o link abrindo a página com o e-mail mascarado. Rodapé ausente = campo não preenchido; " +
      '"tag de e-mail não resolvida" = o Kit não substituiu a merge tag.',
  );
  return { tagId, members: members.length, tokens, broadcastId: created.id, sendAt };
}

export async function main(rootDir: string = ROOT): Promise<void> {
  loadProjectEnv(rootDir);
  const argv = process.argv.slice(2);
  const push = hasFlag(argv, "push");

  if (hasFlag(argv, "test-send")) {
    const kit = resolveKitConfig();
    if (!kit.ok) throw new ApoioPreferenciasError(kit.reason);
    const kc = kit.config;
    const secrets = resolveApoiadorSecrets();
    if (push) await assertSegredoCoerente(secrets, { registrar: true });
    await runPrefTestSend({
      push,
      secret: secrets.atual,
      deps: {
        findTagIdByName: (name) => findTagIdByName(name, kc),
        fetchTagMembers: (id) => fetchTagMembers(id, kc),
        getSubscriber: (id) => getSubscriberById(id, kc),
        makeWriteDeps: () => {
          const kv = resolveApoioPrefKvConfig();
          return {
            epocaDe: makeEpocaReader(),
            removeForgotten: makeRemoverChaves(),
            putReverse: (token, email) =>
              putTextToWorkerKV(prefTokenKvKey(token), email, { ...kv, expirationTtl: APOIADOR_KV_TTL_SEGUNDOS }),
            patchKit: async (id, token) => {
              await updateSubscriberFields(id, { [KIT_PREF_TOKEN_FIELD]: token }, kc);
            },
          };
        },
        createBroadcast: (bc) => createBroadcast(bc, kc),
        getBroadcast: (id) => getBroadcast(id, kc),
        updateBroadcast: (id, bc) => updateBroadcast(id, bc, kc),
        now: () => new Date(),
      },
    });
    return;
  }

  const config = loadApoioPreferenciasConfig(rootDir);

  const kit = resolveKitConfig();
  if (!kit.ok) throw new ApoioPreferenciasError(kit.reason);

  const secrets = resolveApoiadorSecrets();
  // Com enabled=false o `runPrefTokens` recusa; nada é registrado antes disso.
  if (push && config.enabled) await assertSegredoCoerente(secrets, { registrar: true });
  const result = await runPrefTokens({
    push,
    config,
    subs: await listAllKitSubscribers(kit.config),
    secret: secrets.atual,
    makeDeps: () => {
      const kv = resolveApoioPrefKvConfig();
      return {
        epocaDe: makeEpocaReader(),
        removeForgotten: makeRemoverChaves(),
        putReverse: (token, email) =>
          putTextToWorkerKV(prefTokenKvKey(token), email, { ...kv, expirationTtl: APOIADOR_KV_TTL_SEGUNDOS }),
        patchKit: async (id, token) => {
          await updateSubscriberFields(id, { [KIT_PREF_TOKEN_FIELD]: token }, kit.config);
        },
      };
    },
  });
  if (result) await registrarRenovacao("preferencias", result.failed);
  if (result && result.failed > 0) process.exit(1);
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "apoio-preferencias-tokens.ts", ["push"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    const guard = e instanceof ApoioPreferenciasError;
    process.stderr.write(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`);
    process.exit(guard ? 2 : 1);
  });
}

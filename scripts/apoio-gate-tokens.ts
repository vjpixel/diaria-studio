#!/usr/bin/env node
/**
 * scripts/apoio-gate-tokens.ts (#14576)
 *
 * Gera o token do **link mágico** do gate de apoio de `retrospectiva.diar.ia.br`
 * (Retrospectiva do Mês e Manual de Bolso) para cada assinante ativo do Kit com
 * `apoio_nivel` em `APOIO_GATE_TOKEN_NIVEIS` (Clube, Conselho, Núcleo) e grava:
 *
 *   1. a entrada reversa `apoiotoken:{token}` → e-mail no KV `ALLOWLIST` do
 *      Worker `retrospectiva` (namespace lido do `wrangler.toml`);
 *   2. o custom field `apoio_token` do assinante no Kit, que o link do e-mail
 *      de entrega usa (`?t={{ subscriber.apoio_token }}`).
 *
 * Mesmo desenho de `voto-tema-open.ts` e `apoio-preferencias-tokens.ts`,
 * inclusive a ordem: KV antes do Kit. O pior caso de falha no meio é uma
 * entrada KV órfã, nunca um link no e-mail que o Worker não reconhece.
 *
 * O token sozinho não abre nada: o Worker resolve o e-mail e confere a
 * allowlist do produto (`build-apoiador-allowlist.ts`). Por isso rodar este
 * script não muda quem tem acesso, só COMO a pessoa prova quem é.
 *
 * Rodar antes de cada e-mail de entrega que leve link para o gate (o aviso do
 * Manual de Bolso, Passo 6 da `/diaria-manual-bolso`): quem entrou num nível
 * desde a última rodada precisa do custom field preenchido, senão o link sai
 * com o token vazio e cai no form. É idempotente: só faz PATCH no Kit de quem
 * está com o valor diferente.
 *
 * Uso:
 *   npx tsx scripts/apoio-gate-tokens.ts           # dry-run: lista quem receberia token
 *   npx tsx scripts/apoio-gate-tokens.ts --push
 *
 * Env (só no --push): POLL_SECRET (o mesmo do voto, com domínio próprio
 * `apoiogate:`), CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WORKERS_TOKEN, KIT_API_KEY.
 * Pressupõe o custom field `apoio_token` já criado no Kit: o Kit descarta campo
 * desconhecido em silêncio (#9663), então o `--push` recusa se o campo não
 * aparece no catálogo de custom fields da conta.
 *
 * Exit: 0 ok · 1 falha em algum assinante / erro fatal · 2 guard (config, campo, segredo).
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { kitFetch } from "./lib/kit-client.ts";
import { fetchKitCustomFieldKeys } from "./lib/kit-worker-custom-fields-guard.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { listAllKitSubscribers, updateSubscriberFields } from "./lib/kit-subscribers.ts";
import { putTextToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { KIT_APOIO_NIVEL_FIELD_KEY } from "./lib/apoio-segments-canonical-kit.ts";
import { readRetrospectivaNamespaceId } from "./lib/shared/retrospectiva-kv-namespaces.ts";
import { isApoioNivel } from "./lib/shared/apoio-nivel-types.ts";
import {
  APOIO_GATE_TOKEN_KIT_FIELD,
  APOIO_GATE_TOKEN_NIVEIS,
  apoioGateTokenKvKey,
  computeApoioGateToken,
  normalizeApoioGateEmail,
  type ApoioGateToken,
} from "./lib/shared/apoio-gate-token.ts";
import {
  APOIADOR_KV_TTL_SEGUNDOS,
  assertSegredoCoerente,
  makeEpocaReader,
  registrarRenovacao,
  resolveApoiadorSecrets,
  type EpocaDe,
} from "./lib/apoiador-credenciais.ts";
import type { SelectableKitSubscriber } from "./lib/shared/kit-apoio-tag.ts";
import { separarEsquecidos, makeRemoverChaves, type RemoverChaves } from "./lib/apoiador-esquecidos.ts";
import { splitForgotten } from "./lib/lgpd-forget-ledger.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[apoio-gate-tokens]";
const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);

export class ApoioGateTokensError extends Error {}

export interface GateTokenMember {
  id: number;
  email: string;
  /** Valor atual do custom field, para pular quem já está em dia. */
  currentToken: string;
}

/** Pure: assinantes ativos cujo `apoio_nivel` está em `APOIO_GATE_TOKEN_NIVEIS`. */
export function selectGateTokenMembers(subs: readonly SelectableKitSubscriber[]): GateTokenMember[] {
  return subs
    .filter((s) => s.state === "active")
    .filter((s) => {
      const v = (s.fields?.[KIT_APOIO_NIVEL_FIELD_KEY] ?? "").trim().toLowerCase();
      return isApoioNivel(v) && APOIO_GATE_TOKEN_NIVEIS.includes(v);
    })
    .map((s) => ({
      id: s.id,
      email: normalizeApoioGateEmail(s.email_address),
      currentToken: (s.fields?.[APOIO_GATE_TOKEN_KIT_FIELD] ?? "").trim(),
    }))
    .filter((m) => m.email !== "");
}

/**
 * Heurística legada usada pelo publicador do Manual de Bolso.
 * Não usar para validar o catálogo: campos vazios podem ser omitidos (#16027).
 */
export function kitHasGateTokenField(subs: readonly SelectableKitSubscriber[]): boolean {
  if (subs.length === 0) return true;
  return subs.some((s) => s.fields !== undefined && Object.prototype.hasOwnProperty.call(s.fields, APOIO_GATE_TOKEN_KIT_FIELD));
}

/** Recusa gravar tokens enquanto o campo não estiver visível na API do Kit. */
export function assertGateTokenFieldReady(fieldKeys: readonly string[]): void {
  if (!fieldKeys.includes(APOIO_GATE_TOKEN_KIT_FIELD)) {
    throw new ApoioGateTokensError(
      `custom field "${APOIO_GATE_TOKEN_KIT_FIELD}" ainda não aparece no Kit — o PATCH seria descartado em silêncio (#9663). ` +
        "Pode ser atraso de propagação do Kit: se acabou de criar o campo, aguarde até 5 minutos e repita " +
        "apenas apoio-gate-tokens.ts --push, sem recriar o campo nem refazer o sync. " +
        "Se continuar ausente, confira o campo no painel do Kit (Subscribers > Custom fields) antes de criar.",
    );
  }
}

export interface GateTokenDeps {
  /** Época de revogação da pessoa (#16386); ausente = 0 (nunca revogada). */
  epocaDe?: EpocaDe;
  /** Apaga o que já estava no KV de quem pediu exclusão (#16499). */
  removeForgotten?: RemoverChaves;
  putReverse: (token: ApoioGateToken, email: string) => Promise<void>;
  patchKit: (id: number, token: ApoioGateToken) => Promise<void>;
}

export interface GateTokenRunResult {
  written: number;
  skipped: number;
  failed: number;
}

/**
 * I/O via deps: grava KV e depois Kit para cada membro. A entrada reversa é
 * regravada mesmo quando o custom field já está certo (barata e idempotente,
 * cobre KV limpo com Kit intacto); só o PATCH no Kit é pulado quando o valor
 * já confere.
 */
export async function writeGateTokens(
  members: readonly GateTokenMember[],
  secret: string,
  deps: GateTokenDeps,
  logFn: (msg: string) => void = log,
): Promise<GateTokenRunResult> {
  let written = 0;
  let skipped = 0;
  // #16499: quem pediu exclusão não é gravado, nem com nível de apoio.
  const lgpd = await separarEsquecidos(members, (m) => m.email, deps.removeForgotten, logFn);
  let failed = lgpd.failed;
  for (const m of lgpd.kept) {
    try {
      const token = await computeApoioGateToken(secret, m.email, (await deps.epocaDe?.(m.email)) ?? 0);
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

export async function main(rootDir: string = ROOT): Promise<void> {
  loadProjectEnv(rootDir);
  const push = hasFlag(process.argv.slice(2), "push");

  const kit = resolveKitConfig();
  if (!kit.ok) throw new ApoioGateTokensError(kit.reason);

  const subs = await listAllKitSubscribers(kit.config);
  const members = selectGateTokenMembers(subs);
  log(`níveis ${APOIO_GATE_TOKEN_NIVEIS.join("/")} → ${members.length} assinante(s) ativo(s).`);
  for (const m of splitForgotten(members, (m) => m.email).kept) log(`  ${m.email}${m.currentToken ? " (já tem token)" : ""}`);

  if (!push) {
    log("dry-run (default) — nada gravado. Use --push para gravar.");
    return;
  }
  assertGateTokenFieldReady(await fetchKitCustomFieldKeys((path) => kitFetch(path, { config: kit.config })));
  const secrets = resolveApoiadorSecrets();
  const secret = secrets.atual;
  if (!secret || !secret.trim()) throw new ApoioGateTokensError("POLL_SECRET ausente — necessário para calcular o token.");
  await assertSegredoCoerente(secrets, { registrar: true });

  const kv = { kvNamespaceId: readRetrospectivaNamespaceId("ALLOWLIST") };
  const result = await writeGateTokens(members, secret, {
    epocaDe: makeEpocaReader(),
    removeForgotten: makeRemoverChaves(),
    putReverse: (token, email) =>
      putTextToWorkerKV(apoioGateTokenKvKey(token), email, { ...kv, expirationTtl: APOIADOR_KV_TTL_SEGUNDOS }),
    patchKit: async (id, token) => {
      await updateSubscriberFields(id, { [APOIO_GATE_TOKEN_KIT_FIELD]: token }, kit.config);
    },
  });
  log(`concluído: ${result.written} gravado(s), ${result.skipped} já em dia, ${result.failed} falha(s).`);
  await registrarRenovacao("gate", result.failed);
  if (result.failed > 0) process.exit(1);
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "apoio-gate-tokens.ts", ["push"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    const guard = e instanceof ApoioGateTokensError;
    process.stderr.write(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`);
    process.exit(guard ? 2 : 1);
  });
}

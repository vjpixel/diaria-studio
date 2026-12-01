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
 * `--push` exige `apoio_preferencias.enabled = true` (a página no ar). Sem
 * `--push`, só mostra quem receberia token.
 *
 * Uso:
 *   npx tsx scripts/apoio-preferencias-tokens.ts           # dry-run
 *   npx tsx scripts/apoio-preferencias-tokens.ts --push
 *
 * Env (só no --push): POLL_SECRET, CLOUDFLARE_ACCOUNT_ID,
 * CLOUDFLARE_WORKERS_TOKEN, KIT_API_KEY. Pressupõe o custom field `pref_token`
 * já criado no Kit (este script só preenche).
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, isMainModule } from "./lib/cli-args.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { listAllKitSubscribers, updateSubscriberFields } from "./lib/kit-subscribers.ts";
import { putTextToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { KIT_APOIO_NIVEL_FIELD_KEY } from "./lib/apoio-segments-canonical-kit.ts";
import {
  ApoioPreferenciasError,
  loadApoioPreferenciasConfig,
  resolveApoioPrefKvConfig,
} from "./lib/apoio-preferencias-store.ts";
import {
  KIT_PREF_TOKEN_FIELD,
  computePrefToken,
  isNivelNoPiloto,
  prefTokenKvKey,
  type ApoioPreferenciasConfig,
  type PrefToken,
} from "./lib/shared/apoio-preferencias.ts";
import type { SelectableKitSubscriber } from "./lib/shared/kit-apoio-tag.ts";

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
  let failed = 0;
  for (const m of members) {
    try {
      const token = await computePrefToken(secret, m.email);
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
  const config = loadApoioPreferenciasConfig(rootDir);

  const kit = resolveKitConfig();
  if (!kit.ok) throw new ApoioPreferenciasError(kit.reason);

  const members = selectPilotMembers(await listAllKitSubscribers(kit.config), config);
  log(`piloto: níveis ${config.pilotoNiveis.join("/") || "(nenhum)"} → ${members.length} assinante(s) ativo(s).`);
  for (const m of members) log(`  ${m.email}${m.currentToken ? " (já tem token)" : ""}`);

  if (!push) {
    log("dry-run (default) — nada gravado. Use --push para gravar.");
    return;
  }
  if (!config.enabled) {
    throw new ApoioPreferenciasError(
      "apoio_preferencias.enabled = false — recusando --push. Ligar só com a página de preferências no ar: " +
        "token gravado sem página leva o apoiador a um link que não funciona.",
    );
  }
  const secret = process.env.POLL_SECRET;
  if (!secret) throw new ApoioPreferenciasError("POLL_SECRET ausente — necessário para calcular o token.");

  const kv = resolveApoioPrefKvConfig();
  const result = await writePrefTokens(members, secret, {
    putReverse: (token, email) => putTextToWorkerKV(prefTokenKvKey(token), email, kv),
    patchKit: async (id, token) => {
      await updateSubscriberFields(id, { [KIT_PREF_TOKEN_FIELD]: token }, kit.config);
    },
  });
  log(`concluído: ${result.written} gravado(s), ${result.skipped} já em dia, ${result.failed} falha(s).`);
  if (result.failed > 0) process.exit(1);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    const guard = e instanceof ApoioPreferenciasError;
    process.stderr.write(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`);
    process.exit(guard ? 2 : 1);
  });
}

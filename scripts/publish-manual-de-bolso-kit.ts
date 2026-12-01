#!/usr/bin/env node
/**
 * scripts/publish-manual-de-bolso-kit.ts (#14545)
 *
 * Cria no Kit o RASCUNHO do e-mail da rotina mensal do Manual de Bolso:
 *
 *   --publico guia          → aviso do guia a Conselho + Núcleo
 *   --publico hora-pratica  → convite da Hora Prática ao Núcleo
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
 * Exit: 0 ok · 1 erro de execução / audiência não confirmada · 2 guard (entrada, tag, idempotência).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { buildTagFilter, countKitTagMembers, createBroadcast, findTagIdByName } from "./lib/kit-broadcasts.ts";
import { getBroadcast } from "./lib/kit-client.ts";
import { resolveVerifiedAudience } from "./lib/shared/kit-apoio-tag.ts";
import { parseManualDeBolsoAamm } from "./lib/shared/manual-de-bolso.ts";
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

async function main(): Promise<void> {
  loadProjectEnv(ROOT);
  const argv = process.argv.slice(2);
  const aamm = getStringArg(argv, "aamm", { example: "2612" });
  if (!aamm || !parseManualDeBolsoAamm(aamm)) throw new ManualDeBolsoGuardError(`--aamm inválido: "${aamm ?? ""}"`);
  const publico = parseManualDeBolsoPublico(getStringArg(argv, "publico", { example: "guia" }));
  const subject = getStringArg(argv, "assunto", { example: "Manual de Bolso de dezembro" }) ?? "";
  const corpoPath = getStringArg(argv, "corpo", { example: "/tmp/email.html" });
  if (!corpoPath || !existsSync(corpoPath)) throw new ManualDeBolsoGuardError(`--corpo ausente ou inexistente: "${corpoPath ?? ""}"`);
  const html = readFileSync(corpoPath, "utf-8");
  const push = hasFlag(argv, "push");

  const statePath = stateFilePath(ROOT, aamm);
  const state = parseManualDeBolsoKitState(existsSync(statePath) ? readFileSync(statePath, "utf-8") : null);
  const idem = checkIdempotency(state, publico, hasFlag(argv, "force"));
  if (!idem.ok) throw new ManualDeBolsoGuardError(idem.reason);

  const config = readManualDeBolsoConfig(ROOT);
  const rawTag = config[MANUAL_DE_BOLSO_PUBLICO_CONFIG_KEY[publico]];
  const configPath = manualDeBolsoTagConfigPath(publico);
  const syncCommand = MANUAL_DE_BOLSO_TAG_SYNC_COMMAND.replace("{publico}", publico);

  if (!push) {
    // Valida o payload sem Kit: assunto/corpo vazios recusam já no dry-run.
    buildManualDeBolsoBroadcastInput({ aamm, publico, subject, html, filter: buildTagFilter(1) });
    log(`[DRY RUN] público ${publico} (${MANUAL_DE_BOLSO_PUBLICO_NIVEIS[publico].join("/")}), tag de ${configPath}.`);
    log(`[DRY RUN] assunto: ${subject}`);
    log(`[DRY RUN] corpo: ${html.length} bytes. Rascunho (send_at: null), public: false. Nada criado.`);
    return;
  }

  const kitConfigResult = resolveKitConfig();
  if (!kitConfigResult.ok) throw new Error(kitConfigResult.reason);
  const kitConfig = kitConfigResult.config;

  const audience = await resolveVerifiedAudience(
    rawTag,
    configPath,
    syncCommand,
    async (tagName) => {
      const tagId = await findTagIdByName(tagName, kitConfig);
      return { tagId, memberCount: tagId === null ? 0 : await countKitTagMembers(tagId, kitConfig) };
    },
    MANUAL_DE_BOLSO_PUBLICO_NIVEIS[publico],
  );
  if (!audience.ok) throw new ManualDeBolsoGuardError(audience.reason);

  const filter = buildTagFilter(audience.audience.tagId);
  const input = buildManualDeBolsoBroadcastInput({ aamm, publico, subject, html, filter });
  const created = await createBroadcast(input, kitConfig);
  log(`broadcast criado: id=${created.id} (rascunho, tag "${audience.audience.tagName}", ${audience.audience.memberCount} membros).`);

  let confirmed = false;
  let reason = "releitura não tentada.";
  for (let tentativa = 1; tentativa <= 2; tentativa++) {
    try {
      const reread = await getBroadcast(created.id, kitConfig);
      const check = verifyManualDeBolsoAudience(reread.subscriber_filter, filter);
      confirmed = check.verified === true;
      reason = check.verified === true ? "" : check.reason;
      break;
    } catch (e) {
      reason = `releitura falhou (tentativa ${tentativa}): ${(e as Error).message}`;
    }
  }

  state[publico] = {
    broadcastId: created.id,
    tagName: audience.audience.tagName,
    audienceConfirmed: confirmed,
    createdAt: new Date().toISOString(),
  };
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileAtomic(statePath, JSON.stringify(state, null, 2) + "\n");

  if (!confirmed) {
    throw new Error(
      `broadcast id=${created.id} FOI CRIADO mas a audiência NÃO foi confirmada — ${reason} NÃO dispare sem conferir no painel do Kit.`,
    );
  }
  log("audiência conferida por releitura. Test send e disparo são do editor no painel do Kit.");
  console.log(JSON.stringify({ aamm, publico, broadcastId: created.id, tagName: audience.audience.tagName }));
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    const guard = e instanceof ManualDeBolsoGuardError;
    process.stderr.write(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`);
    process.exit(guard ? 2 : 1);
  });
}

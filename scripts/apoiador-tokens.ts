#!/usr/bin/env node
/**
 * scripts/apoiador-tokens.ts (#15950)
 *
 * Gera o **token único do apoiador** (o do link da página
 * `apoiador.diar.ia.br`, que também abre o gate de `retrospectiva.diar.ia.br`)
 * para cada assinante ativo do Kit com `apoio_nivel` em qualquer nível
 * (`APOIADOR_TOKEN_NIVEIS`, inclusive `amigo`: a central vale para todos) e grava:
 *
 *   1. a entrada reversa `apoiadortoken:{token}` → e-mail no KV `POLL` (Workers
 *      `apoiador`; mesmo namespace do `artigos`) e no KV `ALLOWLIST` (Worker
 *      `retrospectiva`, que resolve o `?t=` do gate), os dois ANTES do Kit;
 *   2. o custom field `apoiador_token` do assinante no Kit, que o link do e-mail
 *      usa (`?t={{ subscriber.apoiador_token }}`).
 *
 * Mesmo desenho e mesma ordem de `apoio-gate-tokens.ts` e
 * `apoio-preferencias-tokens.ts`: o pior caso de falha no meio é uma entrada KV
 * órfã, nunca um link no e-mail que nenhum Worker reconhece.
 *
 * Dois tokens por pessoa (#16024). O de ESCRITA (`apoiador_token`, rodapé) grava
 * preferência e voto; o de CONTEÚDO (`apoiador_conteudo_token`, só leitura) é o
 * que todo link de conteúdo leva, porque link de conteúdo é encaminhável. O
 * script grava, para o de conteúdo: a entrada reversa `apoiadorconteudo:{token}`
 * → e-mail em `POLL` e `ALLOWLIST`, a entrada direta
 * `apoiadorconteudo-de:{sha256(email)}` → token em `POLL` (a página aberta com o
 * token de escrita monta os links do arquivo a partir dela) e o custom field
 * `apoiador_conteudo_token` no Kit. Os DOIS campos precisam existir no Kit.
 *
 * É ADITIVO: não toca `apoio_token`, `pref_token` nem `voto_token`. Os três
 * seguem preenchidos durante a janela de compatibilidade (os links já enviados
 * continuam valendo), e a retirada deles é outro passo (README do Worker).
 *
 * O token sai do e-mail do KIT (é para onde a newsletter vai). Quem apoia com um
 * e-mail e lê com outro tem o nível pelo vínculo do `contacts.jsonl`, que o
 * `sync-artigos-apoio-kv.ts` espalha para todos os e-mails do contato; o token
 * não carrega esse vínculo.
 *
 * Uso:
 *   npx tsx scripts/apoiador-tokens.ts           # dry-run: lista quem receberia token
 *   npx tsx scripts/apoiador-tokens.ts --push
 *   npx tsx scripts/apoiador-tokens.ts --help    # só o uso, sem ler nada (#17806)
 *
 * Env (só no --push): POLL_SECRET (o mesmo do voto, com domínio próprio
 * `apoiador:`), CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WORKERS_TOKEN, KIT_API_KEY.
 * Pressupõe os custom fields `apoiador_token` e `apoiador_conteudo_token` já
 * criados no Kit: o Kit descarta campo desconhecido em silêncio (#9663), então o
 * `--push` recusa se algum não aparece em `GET /v4/custom_fields` (#16023).
 *
 * Exit: 0 ok · 1 falha em algum assinante / erro fatal · 2 guard (campo, segredo) ou argumento recusado.
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { applyCliAction, hasFlag, isMainModule, refuseDryRun, type CliSpec } from "./lib/cli-args.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { kitFetch } from "./lib/kit-client.ts";
import { fetchKitCustomFieldKeys } from "./lib/kit-worker-custom-fields-guard.ts";
import { listAllKitSubscribers, updateSubscriberFields } from "./lib/kit-subscribers.ts";
import { putTextToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { KIT_APOIO_NIVEL_FIELD_KEY } from "./lib/apoio-segments-canonical-kit.ts";
import { resolveApoioPrefKvConfig } from "./lib/apoio-preferencias-store.ts";
import { readRetrospectivaNamespaceId } from "./lib/shared/retrospectiva-kv-namespaces.ts";
import {
  APOIADOR_CONTEUDO_KIT_FIELD,
  APOIADOR_TOKEN_KIT_FIELD,
  APOIADOR_TOKEN_NIVEIS,
  apoiadorConteudoKvKey,
  apoiadorConteudoPorEmailKvKey,
  apoiadorTokenKvKey,
  computeApoiadorConteudoToken,
  computeApoiadorToken,
  isNivelComToken,
  normalizeApoiadorEmail,
  type ApoiadorToken,
} from "./lib/shared/apoiador-token.ts";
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
const LOG_PREFIX = "[apoiador-tokens]";
const log = (msg: string) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`);

const CLI_SPEC: CliSpec = {
  script: "scripts/apoiador-tokens.ts",
  booleans: ["push", "dry-run"],
  errorExit: 2,
  usage: [
    "uso: npx tsx scripts/apoiador-tokens.ts [--push | --dry-run] [--help | -h]",
    "",
    "Sem --push (ou com --dry-run) só lista quem receberia token: lê o Kit e não grava nada.",
    "Com --push grava as entradas nos KVs e os dois campos de token no Kit.",
  ].join("\n"),
};

export class ApoiadorTokensError extends Error {}

export interface ApoiadorTokenMember {
  id: number;
  email: string;
  /** Valor atual do custom field de escrita, para pular quem já está em dia. */
  currentToken: string;
  /** Valor atual do custom field do token de conteúdo (#16024). */
  currentConteudoToken: string;
}

/** Pure: assinantes ativos cujo `apoio_nivel` recebe token (todos os níveis). */
export function selectApoiadorTokenMembers(subs: readonly SelectableKitSubscriber[]): ApoiadorTokenMember[] {
  return subs
    .filter((s) => s.state === "active")
    .filter((s) => isNivelComToken(s.fields?.[KIT_APOIO_NIVEL_FIELD_KEY]))
    .map((s) => ({
      id: s.id,
      email: normalizeApoiadorEmail(s.email_address),
      currentToken: (s.fields?.[APOIADOR_TOKEN_KIT_FIELD] ?? "").trim(),
      currentConteudoToken: (s.fields?.[APOIADOR_CONTEUDO_KIT_FIELD] ?? "").trim(),
    }))
    .filter((m) => m.email !== "");
}

/**
 * Pure: o custom field `apoiador_token` existe na conta do Kit? Confere a lista
 * de custom fields da conta (`GET /v4/custom_fields`), nunca os `fields` dos
 * assinantes: o Kit pode omitir a chave vazia em `fields` (o exemplo oficial de
 * List subscribers mostra `fields: {}`), então no 1º `--push`, com ninguém
 * preenchido, deduzir da lista de inscritos recusava sempre (#16023). Campo
 * ausente aqui = o PATCH seria descartado em silêncio (#9663).
 */
export function kitHasApoiadorTokenField(fieldKeys: readonly string[]): boolean {
  return fieldKeys.includes(APOIADOR_TOKEN_KIT_FIELD);
}

/** Pure (#16024): o custom field do token de CONTEÚDO existe na conta do Kit? */
export function kitHasApoiadorConteudoField(fieldKeys: readonly string[]): boolean {
  return fieldKeys.includes(APOIADOR_CONTEUDO_KIT_FIELD);
}

export function assertApoiadorTokenFieldReady(fieldKeys: readonly string[]): void {
  for (const [campo, existe] of [
    [APOIADOR_TOKEN_KIT_FIELD, kitHasApoiadorTokenField(fieldKeys)],
    [APOIADOR_CONTEUDO_KIT_FIELD, kitHasApoiadorConteudoField(fieldKeys)],
  ] as const) {
    if (!existe) {
      throw new ApoiadorTokensError(
        `custom field "${campo}" não existe na conta do Kit — o PATCH seria descartado em silêncio (#9663). ` +
          "Crie o campo no painel do Kit (Subscribers > Custom fields) e, se acabou de criar, aguarde até 5 minutos " +
          "antes de repetir apoiador-tokens.ts --push.",
      );
    }
  }
}

export interface ApoiadorTokenDeps {
  /** Época de revogação da pessoa (#16386); ausente = 0 (nunca revogada). */
  epocaDe?: EpocaDe;
  /** Apaga o que já estava no KV de quem pediu exclusão (#16499). */
  removeForgotten?: RemoverChaves;
  /** Grava a entrada reversa em TODOS os KVs que resolvem o token. */
  putReverse: (token: ApoiadorToken, email: string) => Promise<void>;
  /** Grava as entradas do token de CONTEÚDO (#16024): reversa nos KVs que o
   *  resolvem e direta e-mail → token no `POLL`. */
  putConteudo: (token: ApoiadorToken, email: string) => Promise<void>;
  patchKit: (id: number, tokens: { escrita: ApoiadorToken; conteudo: ApoiadorToken }) => Promise<void>;
}

/** As gravações KV de produção dos dois tokens (usadas aqui e no `--test-send`
 *  de `publish-voto-tema-kit.ts`, #16344). */
export function defaultApoiadorKvDeps(): Pick<ApoiadorTokenDeps, "epocaDe" | "removeForgotten" | "putReverse" | "putConteudo"> {
  const ttl = { expirationTtl: APOIADOR_KV_TTL_SEGUNDOS };
  const pollKv = { ...resolveApoioPrefKvConfig(), ...ttl };
  const allowlistKv = { kvNamespaceId: readRetrospectivaNamespaceId("ALLOWLIST"), ...ttl };
  return {
    epocaDe: makeEpocaReader(),
    removeForgotten: makeRemoverChaves(),
    putReverse: async (token, email) => {
      await putTextToWorkerKV(apoiadorTokenKvKey(token), email, pollKv);
      await putTextToWorkerKV(apoiadorTokenKvKey(token), email, allowlistKv);
    },
    putConteudo: async (token, email) => {
      await putTextToWorkerKV(apoiadorConteudoKvKey(token), email, pollKv);
      await putTextToWorkerKV(apoiadorConteudoKvKey(token), email, allowlistKv);
      await putTextToWorkerKV(await apoiadorConteudoPorEmailKvKey(email), token, pollKv);
    },
  };
}

export interface ApoiadorTokenRunResult {
  written: number;
  skipped: number;
  failed: number;
}

/**
 * I/O via deps: grava KV e depois Kit para cada membro. A entrada reversa é
 * regravada mesmo quando o custom field já está certo (barata e idempotente,
 * cobre KV limpo com Kit intacto); só o PATCH no Kit é pulado quando o valor já
 * confere.
 */
export async function writeApoiadorTokens(
  members: readonly ApoiadorTokenMember[],
  secret: string,
  deps: ApoiadorTokenDeps,
  logFn: (msg: string) => void = log,
): Promise<ApoiadorTokenRunResult> {
  let written = 0;
  let skipped = 0;
  // #16499: quem pediu exclusão não é gravado, nem com nível de apoio.
  const lgpd = await separarEsquecidos(members, (m) => m.email, deps.removeForgotten, logFn);
  let failed = lgpd.failed;
  for (const m of lgpd.kept) {
    try {
      const epoca = (await deps.epocaDe?.(m.email)) ?? 0;
      const token = await computeApoiadorToken(secret, m.email, epoca);
      const conteudo = await computeApoiadorConteudoToken(secret, m.email, epoca);
      await deps.putReverse(token, m.email);
      await deps.putConteudo(conteudo, m.email);
      if (m.currentToken === token && m.currentConteudoToken === conteudo) {
        skipped++;
        continue;
      }
      await deps.patchKit(m.id, { escrita: token, conteudo });
      written++;
    } catch (e) {
      failed++;
      logFn(`FALHA em ${m.email}: ${(e as Error).message}`);
    }
  }
  return { written, skipped, failed };
}

export async function main(rootDir: string = ROOT): Promise<void> {
  // #17806: antes do .env, do Kit e de qualquer arquivo.
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv(rootDir);
  const push = hasFlag(process.argv.slice(2), "push");

  const kit = resolveKitConfig();
  if (!kit.ok) throw new ApoiadorTokensError(kit.reason);

  const subs = await listAllKitSubscribers(kit.config);
  const members = selectApoiadorTokenMembers(subs);
  log(`níveis ${APOIADOR_TOKEN_NIVEIS.join("/")} → ${members.length} assinante(s) ativo(s).`);
  const listados = splitForgotten(members, (m) => m.email).kept;
  for (const m of listados) {
    const tem = [m.currentToken ? "escrita" : "", m.currentConteudoToken ? "conteúdo" : ""].filter(Boolean);
    log(`  ${m.email}${tem.length ? ` (já tem token: ${tem.join(", ")})` : ""}`);
  }
  const semConteudo = listados.filter((m) => !m.currentConteudoToken).length;
  log(`${semConteudo} sem o token de conteúdo (#16024): o --push grava as entradas KV e o campo "${APOIADOR_CONTEUDO_KIT_FIELD}".`);

  if (!push) {
    log("dry-run (default) — nada gravado. Use --push para gravar.");
    return;
  }
  assertApoiadorTokenFieldReady(await fetchKitCustomFieldKeys((path) => kitFetch(path, { config: kit.config })));
  const secrets = resolveApoiadorSecrets();
  const secret = secrets.atual;
  if (!secret || !secret.trim()) throw new ApoiadorTokensError("POLL_SECRET ausente — necessário para calcular o token.");
  await assertSegredoCoerente(secrets, { registrar: true });

  const result = await writeApoiadorTokens(members, secret, {
    ...defaultApoiadorKvDeps(),
    patchKit: async (id, tokens) => {
      await updateSubscriberFields(
        id,
        { [APOIADOR_TOKEN_KIT_FIELD]: tokens.escrita, [APOIADOR_CONTEUDO_KIT_FIELD]: tokens.conteudo },
        kit.config,
      );
    },
  });
  log(`concluído: ${result.written} gravado(s), ${result.skipped} já em dia, ${result.failed} falha(s).`);
  await registrarRenovacao("apoiador", result.failed);
  if (result.failed > 0) process.exit(1);
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "apoiador-tokens.ts", ["push"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    const guard = e instanceof ApoiadorTokensError;
    process.stderr.write(`${LOG_PREFIX} ${guard ? "ERRO" : "erro fatal"}: ${(e as Error).message}\n`);
    process.exit(guard ? 2 : 1);
  });
}

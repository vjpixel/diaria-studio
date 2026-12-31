/**
 * scripts/mark-retrospectiva-channel.ts (#9474)
 *
 * Wrapper CLI fino pra gravar o resultado de um canal no state por canal de
 * `/diaria-mensal-apoiadores` (`data/monthly/{ciclo}/_internal/divulgacao-published.json`,
 * `scripts/lib/mensal/retrospectiva-divulgacao.ts`). Existe porque
 * os canais sem script próprio (`apoiase` via Claude in Chrome,
 * `linkedin_perfil` no composer manual) não podem depender de o agente
 * "lembrar de escrever o JSON certo" — 1 comando auditável no histórico do
 * Bash, nunca edição manual do arquivo.
 *
 * Modo `--sync-email`: projeta o state do publisher Kit
 * (`_internal/beehiiv-apoiadores-state.json`, `publish-monthly-apoiadores-kit.ts`)
 * no canal `email` via `deriveEmailChannelState` — o publisher continua sendo
 * a fonte de verdade do broadcast e não foi alterado.
 *
 * Uso:
 *   npx tsx scripts/mark-retrospectiva-channel.ts --cycle 2609-10 \
 *     --channel apoiase --status done --url https://apoia.se/diaria/contents/view/...
 *   npx tsx scripts/mark-retrospectiva-channel.ts --cycle 2609-10 \
 *     --channel linkedin_perfil --status failed --reason "composer recusou a imagem"
 *   npx tsx scripts/mark-retrospectiva-channel.ts --cycle 2611-12 \
 *     --channel apoiase --status skipped --reason "editor preferiu o e-mail Kit no gate"
 *   npx tsx scripts/mark-retrospectiva-channel.ts --cycle 2609-10 --sync-email
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMainModule, getStringArg, hasFlag, refuseDryRun } from "./lib/cli-args.ts";
import { loadResolvedFacebookPages } from "./lib/facebook-pages.ts";
import { monthlyDir, requireMonthlyCycleArg } from "./lib/mensal/monthly-paths.ts";
import { readApoiadoresState } from "./lib/mensal/monthly-apoiadores-state.ts";
import {
  buildDoneChannelState,
  buildFailedChannelState,
  buildSkippedChannelState,
  type ChannelStatus,
  withChannelState,
} from "./lib/artigo-especial-state.ts";
import {
  RETROSPECTIVA_DIVULGACAO_CHANNELS,
  type RetrospectivaStateKey,
  deriveEmailChannelState,
  isRetrospectivaStateKey,
  normalizeRetrospectivaStateKey,
  retrospectivaDivulgacaoStatePath,
  retrospectivaFacebookPageSlug,
  readRetrospectivaDivulgacaoState,
  writeRetrospectivaDivulgacaoState,
} from "./lib/mensal/retrospectiva-divulgacao.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

/** Canal fixo ou post do Facebook numa página não-default (`facebook@{slug}:d{N}`, #10458). */
function isChannel(v: string): v is RetrospectivaStateKey {
  return isRetrospectivaStateKey(v);
}

/**
 * Pura (#10503 item 3): o slug de `facebook@{slug}:d{N}` existe em
 * `publishing.social.facebook.pages`? Devolve o slug desconhecido, ou `null`
 * (chave sem página, ou página conhecida). Sem isto um typo
 * (`facebook@memlab:d1 --status done`) gravava chave órfã e a página real
 * seguia `pending` — o publisher agendaria o post de novo.
 */
export function unknownFacebookPageInChannel(channel: string, knownSlugs: readonly string[]): string | null {
  const slug = retrospectivaFacebookPageSlug(channel);
  return slug !== null && !knownSlugs.includes(slug) ? slug : null;
}

/**
 * Pura (#10542 item 1): valida a página de `facebook@{slug}:d{N}` carregando
 * a lista de páginas SÓ quando o canal nomeia uma. Antes a lista era carregada
 * pra todo `--channel`, e uma config de páginas inválida (slug duplicado,
 * `enabled` não booleano) fazia `--channel x:d1 --status done` abortar — o post
 * do X ficava `pending` e a próxima rodada o entregava de novo.
 */
export function unknownFacebookPageInChannelLazy(
  channel: string,
  loadKnownSlugs: () => readonly string[],
): { unknown: string; known: readonly string[] } | null {
  if (retrospectivaFacebookPageSlug(channel) === null) return null;
  const known = loadKnownSlugs();
  const unknown = unknownFacebookPageInChannel(channel, known);
  return unknown === null ? null : { unknown, known };
}

const ROOT = resolve(import.meta.dirname, "..");

function configuredFacebookPageSlugs(root: string): string[] {
  let config: unknown = {};
  try {
    config = JSON.parse(readFileSync(resolve(root, "platform.config.json"), "utf8"));
  } catch {
    // config ausente/ilegível → fallback de compat do helper (só a `diaria`).
  }
  return loadResolvedFacebookPages(root, config).pages.map((p) => p.slug);
}

export const MARKABLE_STATUSES = ["done", "failed", "skipped"] as const;
export type MarkableStatus = (typeof MARKABLE_STATUSES)[number];

export function isMarkableStatus(v: string): v is MarkableStatus {
  return (MARKABLE_STATUSES as readonly string[]).includes(v);
}

export interface MarkRetrospectivaChannelOptions {
  cycle: string;
  cycleDir: string;
  channel: RetrospectivaStateKey;
  /** `skipped` (#14734): canal pulado de propósito pelo editor, terminal como `done`. */
  status: MarkableStatus;
  url?: string;
  reason?: string;
}

/** Corpo testável: grava 1 canal. `failed` e `skipped` exigem `reason`. */
export function runMarkRetrospectivaChannel(o: MarkRetrospectivaChannelOptions): { statePath: string } {
  if (o.status === "failed" && !o.reason) {
    throw new Error("--status failed exige --reason (é o que o próximo run/editor lê pra decidir se retenta).");
  }
  if (o.status === "skipped" && !o.reason) {
    throw new Error("--status skipped exige --reason (a decisão do editor que tirou o canal desta rodada).");
  }
  const statePath = retrospectivaDivulgacaoStatePath(o.cycleDir);
  const state = readRetrospectivaDivulgacaoState(statePath, o.cycle);
  const at = new Date().toISOString();
  const ch =
    o.status === "done"
      ? buildDoneChannelState(at, o.url ?? null)
      : o.status === "skipped"
        ? buildSkippedChannelState(at, o.reason!)
        : buildFailedChannelState(at, o.reason!);
  // `facebook@diaria:dN` grava em `facebook:dN`, a chave que o publisher lê pra página default (#10458).
  writeRetrospectivaDivulgacaoState(statePath, withChannelState(state, normalizeRetrospectivaStateKey(o.channel), ch));
  return { statePath };
}

export type SyncEmailResult =
  | { action: "written"; status: ChannelStatus; reason: string | null }
  | { action: "kept-manual-done" }
  | { action: "nothing" };

/**
 * Corpo testável do `--sync-email`: lê o state do publisher Kit e projeta no
 * canal `email`.
 *
 * Preserva um `done` já gravado quando a projeção só diria "audiência não
 * confirmável" (`kitAudienceVerified: null`): é exatamente o caso em que o
 * SKILL manda o editor conferir no painel e marcar `done` à mão — reverter
 * isso a cada execução faria a skill entrar em loop num falso `failed`
 * (achado do review do PR #9475). `kitAudienceVerified: false` (audiência
 * DIVERGENTE, incidente) sempre sobrescreve.
 */
export function runSyncEmailChannel(cycle: string, cycleDir: string): SyncEmailResult {
  const apoiadores = readApoiadoresState(cycleDir);
  const derived = deriveEmailChannelState(apoiadores);
  if (!derived) return { action: "nothing" };
  const statePath = retrospectivaDivulgacaoStatePath(cycleDir);
  const state = readRetrospectivaDivulgacaoState(statePath, cycle);
  if (derived.status === "failed" && state.channels.email?.status === "done" && apoiadores?.kitAudienceVerified !== false) {
    return { action: "kept-manual-done" };
  }
  writeRetrospectivaDivulgacaoState(statePath, withChannelState(state, "email", derived));
  return { action: "written", status: derived.status, reason: derived.reason };
}

function main(): void {
  const argv = process.argv.slice(2);
  const cycle = requireMonthlyCycleArg(argv);
  const cycleDir = monthlyDir(cycle);

  if (hasFlag(argv, "sync-email")) {
    const r = runSyncEmailChannel(cycle, cycleDir);
    if (r.action === "nothing") {
      console.log("Canal `email`: nenhum broadcast Kit registrado ainda pra este ciclo — nada gravado (segue pendente).");
    } else if (r.action === "kept-manual-done") {
      console.log("Canal `email`: mantido o `done` marcado à mão (audiência conferida no painel) — a releitura do publisher segue sem confirmação.");
    } else {
      console.log(`Canal \`email\` gravado como "${r.status}"${r.reason ? ` — ${r.reason}` : ""}.`);
      if (r.status === "failed") process.exitCode = 1;
    }
    return;
  }

  const channelArg = getStringArg(argv, "channel", { example: "apoiase" });
  const statusArg = getStringArg(argv, "status", { example: "done" });
  if (!channelArg || !statusArg) {
    console.error(
      `Uso: --cycle YYMM-MM --channel {${RETROSPECTIVA_DIVULGACAO_CHANNELS.join("|")}} --status {${MARKABLE_STATUSES.join("|")}} ` +
        '[--url https://...] [--reason "..."]  |  --cycle YYMM-MM --sync-email',
    );
    process.exit(2);
  }
  if (!isChannel(channelArg)) {
    console.error(
      `--channel inválido: "${channelArg}" — esperado um de {${RETROSPECTIVA_DIVULGACAO_CHANNELS.join(", ")}}, ou facebook@{página}:d{1,2,3} (#10458).`,
    );
    process.exit(2);
  }
  const unknownPage = unknownFacebookPageInChannelLazy(channelArg, () => configuredFacebookPageSlugs(ROOT));
  if (unknownPage !== null) {
    console.error(
      `--channel inválido: página Facebook "${unknownPage.unknown}" não existe em publishing.social.facebook.pages ` +
        `(tem: ${unknownPage.known.join(", ")}) — nada gravado (#10503).`,
    );
    process.exit(2);
  }
  if (!isMarkableStatus(statusArg)) {
    console.error(`--status inválido: "${statusArg}" — esperado um de {${MARKABLE_STATUSES.join(", ")}}.`);
    process.exit(2);
  }
  const { statePath } = runMarkRetrospectivaChannel({
    cycle,
    cycleDir,
    channel: channelArg,
    status: statusArg,
    url: getStringArg(argv, "url", { example: "https://apoia.se/diaria/contents/view/..." }),
    reason: getStringArg(argv, "reason", { example: "DOM do painel mudou" }),
  });
  console.log(`OK — canal "${channelArg}" gravado como "${statusArg}" em ${statePath}.`);
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "mark-retrospectiva-channel.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

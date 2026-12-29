#!/usr/bin/env node
/**
 * scripts/email-avulso.ts (#15793)
 *
 * E-mail avulso aos assinantes (convite, aviso) pelo Kit (API v4, nunca o MCP,
 * #15273) e, com `--brevo`, pela Brevo para quem só recebe por lá. Miolo,
 * premissas e orçamento da Brevo em `scripts/lib/email-avulso.ts`.
 *
 * DRY-RUN POR PADRÃO: sem `--push` só LÊ (Kit e lista Brevo) e mostra o público
 * em números COM e SEM frios, mais o que faria. Escrever exige `--push`.
 *
 * Uso:
 *   npx tsx scripts/email-avulso.ts --slug aula-delegue --assunto "..." \
 *     --preheader "..." --corpo corpo.html --publico sem-frios --brevo
 *   ... --push                                      # rascunho Kit (+ lista e rascunho Brevo)
 *   ... --push --teste --teste-email SEU_EMAIL   # teste (Kit: tag diaria-test-email)
 *   ... --push --horario 2026-12-16T12:00 --confirmo-total N   # agenda (BRT)
 *
 * `--horario` lê `AAAA-MM-DDTHH:mm` em BRT (ou ISO com offset). `--confirmo-total`
 * tem de ser igual ao total mostrado para o público escolhido.
 *
 * Saídas: 0 ok; 1 erro de execução (rede, releitura divergente); 2 argumento ou
 * configuração; 3 público vazio; 4 `--confirmo-total` ausente/diferente;
 * 5 estado incompatível ou broadcast já enviado.
 *
 * @uso-manual: e-mail avulso aos assinantes, a pedido do editor
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { resolveKitConfig, type KitConfig } from "./lib/kit-config.ts";
import { getBroadcast, getBroadcastStats, listSubscribers } from "./lib/kit-client.ts";
import { createBroadcast, listSegments, resolveTestSendTagId, updateBroadcast } from "./lib/kit-broadcasts.ts";
import { parseDiariaExclusionSegment, resolveDiariaAudience, type DiariaExclusionSegmentConfig } from "./lib/kit-diaria-audience.ts";
import { brevoGetCampaign, brevoListContacts, brevoPost, brevoPut, resolveOrCreateBrevoFolder } from "./lib/brevo-client.ts";
import {
  AVULSO_PUBLICOS,
  AvulsoRefusal,
  BREVO_AVULSO_CAMPAIGN_REQUESTS_MAX,
  kitFilterForPublico,
  parseAvulsoSendAt,
  runAvulso,
  type AvulsoDeps,
  type AvulsoInput,
  type AvulsoPublico,
  type AvulsoState,
  type BrevoSenderConfig,
  type KitActiveSubscriber,
} from "./lib/email-avulso.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[email-avulso]";

interface PlatformSlice {
  kit?: { diaria_exclusion_segment?: unknown };
  brevo_diaria?: BrevoSenderConfig & { api_key_env: string; list_id: number };
}

export function avulsoStatePath(rootDir: string, slug: string): string {
  return resolve(rootDir, "data", "email-avulso", slug, "state.json");
}

function readState(rootDir: string, slug: string): AvulsoState | null {
  const p = avulsoStatePath(rootDir, slug);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as AvulsoState;
}

function writeState(rootDir: string, state: AvulsoState): void {
  const p = avulsoStatePath(rootDir, state.slug);
  mkdirSync(dirname(p), { recursive: true });
  writeFileAtomic(p, `${JSON.stringify(state, null, 2)}\n`);
}

async function listAllKitActive(config: KitConfig): Promise<KitActiveSubscriber[]> {
  const out: KitActiveSubscriber[] = [];
  let after: string | undefined;
  for (let page = 0; page < 100; page++) {
    const { subscribers, pagination } = await listSubscribers({ status: "active", include: ["tags"], perPage: 1000, after, config });
    for (const s of subscribers) out.push({ email: s.email_address, tags: (s.tags ?? []).map((t) => t.name) });
    if (!pagination.has_next_page || !pagination.end_cursor) return out;
    after = pagination.end_cursor;
  }
  throw new Error(`${LOG_PREFIX} paginação de inscritos do Kit não terminou em 100 páginas.`);
}

export function productionDeps(rootDir: string, platform: PlatformSlice, kit: KitConfig, brevoKey: string | undefined): AvulsoDeps {
  const brevo = platform.brevo_diaria;
  const needKey = (): string => {
    if (!brevoKey) throw new Error(`${brevo?.api_key_env ?? "BREVO_DIARIA_API_KEY"} não definido no ambiente.`);
    return brevoKey;
  };
  return {
    listKitActive: () => listAllKitActive(kit),
    listBrevoListEmails: () => {
      if (!brevo) throw new Error("brevo_diaria ausente em platform.config.json.");
      return brevoListContacts(needKey(), brevo.list_id);
    },
    resolveKitFilter: async (publico: AvulsoPublico) => {
      if (publico === "todos") return kitFilterForPublico("todos", null);
      const parsed = parseDiariaExclusionSegment(platform.kit?.diaria_exclusion_segment);
      if ("error" in parsed) throw new AvulsoRefusal(parsed.error, 2);
      if (!parsed.enabled) return kitFilterForPublico("sem-frios", null);
      const res = await resolveDiariaAudience(platform.kit?.diaria_exclusion_segment as DiariaExclusionSegmentConfig, { listSegments: () => listSegments(kit) });
      if (!res.ok) throw new AvulsoRefusal(res.reason, 2);
      return kitFilterForPublico("sem-frios", parsed.segmentId);
    },
    resolveTestTagId: () => resolveTestSendTagId(kit),
    kitCreateBroadcast: (input) => createBroadcast(input, kit),
    kitUpdateBroadcast: (id, input) => updateBroadcast(id, input, kit),
    kitGetBroadcast: (id) => getBroadcast(id, kit),
    kitGetStats: (id) => getBroadcastStats(id, kit),
    brevoSender: () => (brevo ? { sender_name: brevo.sender_name, sender_email: brevo.sender_email, reply_to: brevo.reply_to } : null),
    brevoCreateList: async (name) => {
      const key = needKey();
      const folderId = await resolveOrCreateBrevoFolder(key, "Avulsos");
      const created = (await brevoPost(key, "/contacts/lists", { name, folderId })) as { id?: unknown };
      if (typeof created.id !== "number" || created.id <= 0) throw new Error(`POST /contacts/lists devolveu id inválido: ${JSON.stringify(created)}`);
      return created.id;
    },
    brevoAddContacts: async (listId, emails) => {
      await brevoPost(needKey(), `/contacts/lists/${listId}/contacts/add`, { emails });
    },
    brevoListContactsOf: (listId) => brevoListContacts(needKey(), listId),
    brevoRemoveContacts: async (listId, emails) => {
      await brevoPost(needKey(), `/contacts/lists/${listId}/contacts/remove`, { emails });
    },
    brevoCreateCampaign: async (payload) => {
      const resp = (await brevoPost(needKey(), "/emailCampaigns", payload)) as { id?: unknown };
      if (typeof resp.id !== "number") throw new Error(`POST /emailCampaigns sem id: ${JSON.stringify(resp)}`);
      return resp.id;
    },
    brevoSendTest: async (campaignId, emailTo) => {
      await brevoPost(needKey(), `/emailCampaigns/${campaignId}/sendTest`, { emailTo });
    },
    brevoUpdateContent: async (campaignId, content) => {
      await brevoPut(needKey(), `/emailCampaigns/${campaignId}`, content);
    },
    brevoSchedule: async (campaignId, scheduledAtIso) => {
      await brevoPut(needKey(), `/emailCampaigns/${campaignId}`, { scheduledAt: scheduledAtIso });
    },
    brevoGetCampaign: (campaignId) => brevoGetCampaign(needKey(), campaignId),
    readState: (slug) => readState(rootDir, slug),
    writeState: (state) => writeState(rootDir, state),
    log: (msg) => process.stderr.write(`${LOG_PREFIX} ${msg}\n`),
  };
}

export interface ParsedAvulsoCli {
  input: AvulsoInput;
  push: boolean;
  brevo: boolean;
  teste: boolean;
  testeEmail?: string;
  horario?: string;
  confirmoTotal?: number;
}

/** Pura — lê o argv e devolve o pedido, ou o texto do erro de uso. */
export function parseAvulsoCli(argv: string[], readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): ParsedAvulsoCli | { error: string } {
  const slug = getStringArg(argv, "slug", { example: "aula-delegue" });
  const assunto = getStringArg(argv, "assunto", { example: "Convite" });
  const preheader = getStringArg(argv, "preheader", { example: "Resumo curto" });
  const corpo = getStringArg(argv, "corpo", { example: "corpo.html" });
  const publico = (getStringArg(argv, "publico", { example: "sem-frios" }) ?? "sem-frios") as AvulsoPublico;
  if (!slug || !assunto || !preheader || !corpo) {
    return { error: "uso: email-avulso.ts --slug S --assunto A --preheader P --corpo arquivo.html [--publico todos|sem-frios] [--brevo] [--push] [--teste --teste-email E] [--horario AAAA-MM-DDTHH:mm --confirmo-total N]" };
  }
  if (!AVULSO_PUBLICOS.includes(publico)) return { error: `--publico ${JSON.stringify(publico)} inválido: use ${AVULSO_PUBLICOS.join(" ou ")}.` };
  let bodyHtml: string;
  try {
    bodyHtml = readFile(corpo);
  } catch (e) {
    return { error: `não consegui ler --corpo ${corpo}: ${(e as Error).message}` };
  }
  const confirmoRaw = getStringArg(argv, "confirmo-total", { example: "1189" });
  const confirmoTotal = confirmoRaw === undefined ? undefined : Number(confirmoRaw);
  if (confirmoTotal !== undefined && !Number.isInteger(confirmoTotal)) return { error: `--confirmo-total ${JSON.stringify(confirmoRaw)} não é um inteiro.` };
  return {
    input: { slug, subject: assunto, previewText: preheader, bodyHtml, publico },
    push: hasFlag(argv, "push"),
    brevo: hasFlag(argv, "brevo"),
    teste: hasFlag(argv, "teste"),
    testeEmail: getStringArg(argv, "teste-email", { example: "SEU_EMAIL" }),
    horario: getStringArg(argv, "horario", { example: "2026-12-16T12:00" }),
    confirmoTotal,
  };
}

async function main(): Promise<void> {
  loadProjectEnv(ROOT);
  const argv = process.argv.slice(2);
  const parsed = parseAvulsoCli(argv);
  if ("error" in parsed) {
    process.stderr.write(`${LOG_PREFIX} ${parsed.error}\n`);
    process.exit(2);
  }
  let sendAtIso: string | null = null;
  if (parsed.horario !== undefined) {
    const at = parseAvulsoSendAt(parsed.horario);
    if (!at.ok) {
      process.stderr.write(`${LOG_PREFIX} ${at.reason}\n`);
      process.exit(2);
    }
    sendAtIso = at.iso;
  }
  const kit = resolveKitConfig();
  if (!kit.ok) {
    process.stderr.write(`${LOG_PREFIX} ${kit.reason}\n`);
    process.exit(2);
  }
  const platform = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as PlatformSlice;
  const brevoKey = platform.brevo_diaria ? process.env[platform.brevo_diaria.api_key_env] : undefined;
  if (parsed.brevo) {
    process.stderr.write(`${LOG_PREFIX} Brevo: até ${BREVO_AVULSO_CAMPAIGN_REQUESTS_MAX} requisições /emailCampaigns nesta rodada (limite 100/h por conta).\n`);
  }
  try {
    const report = await runAvulso(
      parsed.input,
      { push: parsed.push, brevo: parsed.brevo, teste: parsed.teste, testeEmail: parsed.testeEmail, sendAtIso, confirmoTotal: parsed.confirmoTotal },
      productionDeps(ROOT, platform, kit.config, brevoKey),
    );
    for (const s of report.steps) process.stderr.write(`${LOG_PREFIX} ${s}\n`);
    for (const w of report.warnings) process.stderr.write(`${LOG_PREFIX} AVISO: ${w}\n`);
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    process.exitCode = e instanceof AvulsoRefusal ? e.code : 1;
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "email-avulso.ts", ["push"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  void main();
}

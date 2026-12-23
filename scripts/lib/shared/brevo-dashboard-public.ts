/**
 * scripts/lib/shared/brevo-dashboard-public.ts (#16360)
 *
 * Allowlist de campos das respostas JSON de `/api/campaigns` e
 * `/api/postmaster-spam` (Worker `brevo-dashboard`). A lista é o que os
 * consumidores de `scripts/clarice-*` leem (`BrevoCampaign` + `listName`/
 * `listSize`; a leitura de `fetchPostmasterSpamEntryDetailed`). Campo novo que
 * a Brevo ou o KV passem a devolver fica de fora até ser listado aqui.
 *
 * Forma da listagem da Brevo: https://developers.brevo.com/reference/get-email-campaigns
 *
 * Entra no bundle do Worker: listado no `paths:` de
 * `.github/workflows/deploy-brevo-dashboard.yml`.
 */
import type { BrevoCampaignStats, BrevoGlobalStats } from "./brevo-dashboard-types.ts";
import type { PostmasterSpamEntry } from "../dashboard-kv-types.ts";

export const PUBLIC_CAMPAIGN_KEYS = [
  "id",
  "name",
  "subject",
  "status",
  "sentDate",
  "scheduledAt",
  "createdAt",
  "listName",
  "listSize",
] as const;

export const PUBLIC_CAMPAIGN_STATS_KEYS = [
  "listId",
  "sent",
  "delivered",
  "hardBounces",
  "softBounces",
  "deferred",
  "uniqueViews",
  "viewed",
  "trackableViews",
  "uniqueClicks",
  "clickers",
  "unsubscriptions",
  "complaints",
] as const satisfies readonly (keyof BrevoCampaignStats)[];

export const PUBLIC_GLOBAL_STATS_KEYS = [
  "sent",
  "delivered",
  "hardBounces",
  "softBounces",
  "uniqueViews",
  "viewed",
  "trackableViews",
  "uniqueClicks",
  "clickers",
  "unsubscriptions",
  "complaints",
  "appleMppOpens",
  "opensRate",
  "estimatedViews",
] as const satisfies readonly (keyof BrevoGlobalStats)[];

export const PUBLIC_POSTMASTER_KEYS = [
  "date",
  "spamRatePct",
  "recordedAt",
  "producedBy",
  "daysWithData",
  "daysProbed",
  "worstCampaignSpamRatePct",
  "worstCampaignFeedbackLoopId",
  "worstCampaignDaysWithData",
] as const satisfies readonly (keyof PostmasterSpamEntry)[];

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Copia só as chaves listadas, e só com valor escalar (objeto aninhado não passa). */
function pickScalars(source: Rec, keys: readonly string[]): Rec {
  const out: Rec = {};
  for (const key of keys) {
    const value = source[key];
    if (value === undefined) continue;
    if (value !== null && typeof value === "object") continue;
    out[key] = value;
  }
  return out;
}

export function toPublicCampaign(raw: unknown): Rec {
  if (!isRec(raw)) return {};
  const out = pickScalars(raw, PUBLIC_CAMPAIGN_KEYS);
  if (isRec(raw.recipients)) {
    const lists = raw.recipients.lists;
    out.recipients = { lists: Array.isArray(lists) ? lists.filter((id) => typeof id === "number") : [] };
  }
  if (isRec(raw.statistics)) {
    const { campaignStats, globalStats } = raw.statistics;
    out.statistics = {
      ...(Array.isArray(campaignStats)
        ? { campaignStats: campaignStats.filter(isRec).map((s) => pickScalars(s, PUBLIC_CAMPAIGN_STATS_KEYS)) }
        : {}),
      ...(isRec(globalStats) ? { globalStats: pickScalars(globalStats, PUBLIC_GLOBAL_STATS_KEYS) } : {}),
    };
  }
  return out;
}

export function toPublicPostmasterEntry(entry: PostmasterSpamEntry | null): Rec | null {
  return entry ? pickScalars(entry as unknown as Rec, PUBLIC_POSTMASTER_KEYS) : null;
}

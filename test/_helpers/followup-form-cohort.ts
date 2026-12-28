/**
 * Coorte do convite D+6 do formulário para os testes de janela do executor das
 * sequências. Desde o #12569 o apoio não tem janela: `form` é a única etapa que
 * vence, então as regressões de janela (#10652, #10660, #10676, #10773) rodam nela.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFollowupSnippet, type FollowupConfigRaw, type FollowupSnippets } from "../../scripts/lib/onboarding-followup.ts";
import { emptyStore, writeStore, type OnboardingEntry } from "../../scripts/lib/onboarding-store.ts";
import type { FollowupRoundDeps } from "../../scripts/onboarding-followup-run.ts";

const form = parseFollowupSnippet(`<!--\nassunto: "A"\npreview_text: "P"\n-->\nCorpo {{FORM_URL}}`);
export const FORM_SNIPPETS: FollowupSnippets = { form, form_lembrete: form, form_lembrete2: form, form_lembrete3: form };
export const FORM_SECRET = "segredo-de-teste-com-32-caracteres-ou-mais";
export const FORM_CFG: FollowupConfigRaw = {
  enabled: true,
  form_first_days: 6,
  form_url: "https://form.example/",
  form_responses_url: "https://form.example/api/respostas",
};

/** Store com `anchors.length` pessoas da escada; id = posição + 1, âncora em epoch s. */
export function formCohortStore(anchors: readonly number[]): string {
  const store = emptyStore();
  anchors.forEach((sec, i) => {
    const id = String(i + 1);
    const at = new Date(sec * 1000).toISOString();
    const entry: OnboardingEntry = {
      subscription_id: id, email: `${id}@x.com`, status_detectado: "active", created_at: sec, detected_at: at,
      email1_sent_at: at, email1_brevo_id: null, email2_sent_at: null, email2_brevo_id: null,
      email3_state: "pending", email3_campaign_id: null, email3_decided_at: null,
    };
    store.entries[id] = entry;
  });
  const p = join(mkdtempSync(join(tmpdir(), "followup-form-")), "store.json");
  writeStore(store, p);
  return p;
}

/** Kit e Worker fingidos; `lots` = destinatários de cada lote criado. */
export function formCohortDeps(over: Partial<FollowupRoundDeps> = {}): FollowupRoundDeps & { lots: string[][] } {
  const lots: string[][] = [];
  return {
    lots,
    listActiveSubscribers: async () => [],
    getSubscriber: async () => ({ state: "active", apoioNivel: "" }),
    listEnvioBrevoEmails: async () => [],
    fetchFormResponses: async () => [],
    probeFormLink: async () => ({ status: 200, bodyHasForm: true }),
    setFormSig: async (_id: number, sig: string) => ({ kind: "stored" as const, value: sig }),
    async runLot(lot) {
      lots.push([...lot.recipient_subscription_ids]);
      lot.broadcast_id = 9000 + lots.length;
      lot.tag_id = 5;
      lot.status = "scheduled";
      lot.send_at = lot.created_at;
    },
    ...over,
  };
}

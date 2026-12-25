/**
 * scripts/lib/kit-inactive-reativacao.ts (#8192)
 *
 * Seleção PURA do pool "inactive do Kit que já recebeu o e-mail de
 * confirmação (DOI) há mais de 72h" — compartilhada entre
 * `scripts/verify-kit-inactive-emails-mv.ts` (verifica no MillionVerifier) e
 * `scripts/sync-kit-inactive-to-brevo.ts` (ingere na lista Brevo diária), pra
 * que os dois scripts operem sobre EXATAMENTE o mesmo conjunto. Se cada um
 * filtrasse por conta própria, a cobertura de MV medida pelo sync poderia
 * divergir do que o verify processou.
 *
 * ## Por que `created_at` é o proxy de "e-mail de confirmação enviado"
 *
 * A API v4 do Kit não expõe quando o incentive email (DOI) saiu. Nos 3
 * workers de cadastro (`poll`/`cursos`/`reativar`, #7723) o assinante nasce
 * `inactive` e é vinculado ao designer form no MESMO request — é esse
 * vínculo que dispara o e-mail. Então `created_at` ≈ momento do envio.
 *
 * Ressalva ERRADA, corrigida em 19/09/2026: dizia que o worker `reativar`
 * faz DELETE+CREATE e por isso quem clica de novo no botão ganha
 * `created_at` novo e recomeça as 72h. DELETE+CREATE é só o caminho
 * BEEHIIV (`activateSubscription`, legado — `SUBSCRIBE_BACKEND = "kit"` em
 * produção desde #6048). O caminho Kit (`activateSubscriptionKit`) faz
 * upsert por e-mail, sem DELETE: o assinante mantém id e `created_at`, e o
 * relógio das 72h nunca reinicia por clique.
 *
 * O que o clique de fato faz, por via (#8194) — MEDIDO ao vivo em
 * 19/09/2026 contra o worker deployado (`reativar.diaria.workers.dev`), com
 * 2 probes na convenção `+probe-{issue}-{data}` de `kit-fixture-patterns.ts`:
 * - COM token assinado válido (o caso normal — `inject-reativar-token-brevo.ts`
 *   popula `REATIVAR_TOKEN` em toda a lista 7 a cada campanha): vincula ao
 *   form de SISTEMA `KIT_ACTIVATE_FORM_ID` (9839463) e promove a `active`
 *   sem e-mail nenhum — o equivalente exato a clicar no link do DOI. Medido:
 *   `inactive` -> `active`, mesmo id, mesmo `created_at`.
 * - SEM token (`t=` vazio, link copiado/reencaminhado): desde o #16372 o
 *   worker pede o clique num botão antes; depois re-vincula ao
 *   `KIT_DOI_FORM_ID` e segue `inactive`, com id e `created_at` intactos —
 *   ou seja, continua elegível pro Brevo se já tinha passado das 72h.
 *   Medido: o re-vínculo NÃO disparou um 2º e-mail de confirmação (probe
 *   recém-vinculado ao form; não testado com dias de intervalo, então não
 *   afirma nada sobre re-envio depois de janela longa).
 *
 * A premissa `created_at` ≈ envio do DOI também foi medida nessa rodada: o
 * e-mail de confirmação chegou 4s e 2s depois do `created_at` dos 2 probes.
 */

import { matchFixtureEmail } from "./kit-fixture-patterns.ts";
import { DIARIA_APEX_SOURCE } from "./shared/utm-registry.ts";
import type { KitSubscriberSummary } from "./kit-subscribers.ts";
import { buildOrigin } from "./shared/brevo-diaria-origin.ts";

/** Janela entre o envio do DOI e a entrada no canal Brevo (decisão do editor, #8192). */
export const KIT_DOI_WAIT_HOURS = 72;

/** #16560: cadastros automáticos no formulário de assinatura, da 1ª leva
 * (11/12/2026) até o bloqueio entrar no ar (#16563). O Kit não guarda o país,
 * então todo `inactive` de origem `diaria-apex` criado nesse intervalo fica de
 * fora: quase todos são endereço de quem não pediu nada. */
export const BOT_SIGNUP_WINDOW = {
  utmSource: DIARIA_APEX_SOURCE,
  fromIso: "2026-12-11T00:00:00-03:00",
  untilIso: "2026-12-23T16:25:00Z",
} as const;

export function isBotWindowSignup(sub: KitSubscriberSummary): boolean {
  if (sub.fields?.utm_source !== BOT_SIGNUP_WINDOW.utmSource) return false;
  const created = Date.parse(sub.created_at ?? "");
  return created >= Date.parse(BOT_SIGNUP_WINDOW.fromIso) && created < Date.parse(BOT_SIGNUP_WINDOW.untilIso);
}

/**
 * #16560 (decisão do editor, 25/12): quem é da janela, nunca confirmou e já
 * está na fila da Brevo. `active` fica: confirmou, sai pelo caminho normal.
 * Casa pelo id do Kit da origem `kit:{id}`, não pelo e-mail.
 */
export function selectBotWindowQueueExits<T extends { status: string; beehiiv_subscription_id: string }>(
  contacts: readonly T[],
  subs: readonly KitSubscriberSummary[],
): T[] {
  const cohort = new Set(
    subs.filter((s) => s.state !== "active" && isBotWindowSignup(s)).map((s) => buildOrigin("kit", String(s.id))),
  );
  return contacts.filter((c) => c.status === "in_brevo" && cohort.has(c.beehiiv_subscription_id));
}

export interface KitInactiveSelection {
  /** Passaram do corte (created_at ≤ now − 72h), não são fixture. */
  eligible: KitSubscriberSummary[];
  /** Criados há menos de 72h — ainda dentro da janela do DOI. */
  tooRecent: number;
  /** `created_at` ausente/não parseável — excluídos (fail-safe: sem data
   *  não dá pra afirmar que o DOI já teve 72h). */
  invalidCreatedAt: number;
  /** Endereços de sonda/teste (`kit-fixture-patterns.ts`). */
  fixtures: number;
  /** Cadastros automáticos do #16560 (`isBotWindowSignup`), nunca reativados. */
  botWindow: number;
}

/**
 * Pura — aplica o corte de 72h e exclui fixtures. Borda: exatamente 72h
 * completas conta como elegível (`<=`).
 */
export function selectKitInactivePastDoiWindow(
  subs: readonly KitSubscriberSummary[],
  nowMs: number,
  waitHours: number = KIT_DOI_WAIT_HOURS,
): KitInactiveSelection {
  const cutoffMs = nowMs - waitHours * 3600 * 1000;
  const eligible: KitSubscriberSummary[] = [];
  let tooRecent = 0;
  let invalidCreatedAt = 0;
  let fixtures = 0;
  let botWindow = 0;
  for (const s of subs) {
    if (matchFixtureEmail(s.email_address) !== null) {
      fixtures++;
      continue;
    }
    if (isBotWindowSignup(s)) {
      botWindow++;
      continue;
    }
    const createdMs = Date.parse(s.created_at ?? "");
    if (!Number.isFinite(createdMs)) {
      invalidCreatedAt++;
      continue;
    }
    if (createdMs > cutoffMs) {
      tooRecent++;
      continue;
    }
    eligible.push(s);
  }
  return { eligible, tooRecent, invalidCreatedAt, fixtures, botWindow };
}

export function formatKitInactiveSelection(sel: KitInactiveSelection, waitHours = KIT_DOI_WAIT_HOURS): string {
  // Total derivado das partes — nunca um argumento separado que possa divergir.
  const total = sel.eligible.length + sel.tooRecent + sel.fixtures + sel.invalidCreatedAt + sel.botWindow;
  return (
    `${total} inactive no Kit → ${sel.eligible.length} elegível(is) (DOI há ≥${waitHours}h); ` +
    `fora: ${sel.tooRecent} dentro da janela, ${sel.fixtures} fixture(s), ${sel.invalidCreatedAt} sem created_at válido, ` +
    `${sel.botWindow} cadastro(s) automático(s) (#16560).`
  );
}

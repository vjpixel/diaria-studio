/**
 * apoiador-ativo.ts (#16244)
 *
 * Quem as limpezas por INATIVIDADE nunca removem (sunset, supressão por score
 * na Brevo, tags `frio`/`suprimido`, movimentação Kit → Brevo). Um apoiador
 * pago foi removido pela nossa própria limpeza e ficou meses sem edição nem
 * recompensa (#16186).
 *
 * Só vale para a regra de inatividade: descadastro pedido pela pessoa, bounce
 * e reclamação de spam continuam valendo para apoiador.
 *
 * ## Definição (a mesma do `apoio_nivel`, sem segunda régua)
 *
 * `resolveDesiredApoioLevels` (mês corrente OU anterior + overrides manuais)
 * sobre os contatos do painel Apoios, lidos SEM rede do cache mensal da
 * apoia.se. A carência do mês anterior cobre a virada do mês. Também contam:
 * qualquer e-mail marcado como pago nesses dois caches e o contato cujo mês
 * corrente não foi resolvido (nível desconhecido não é "não apoia").
 *
 * ## Fail-closed
 *
 * Cache ausente, ilegível, vazio ou velho ⇒ `ok: false`, e
 * {@link motivoProtecaoApoio} protege TODO mundo: ninguém sai por inatividade.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { competenceMonth, readMonthCacheDetailed, type BackerStatus } from "./apoia-se.ts";
import { contactsFilePath, loadContacts } from "./apoio-contacts-store.ts";
import { resolveDesiredApoioLevels } from "./apoio-nivel-sync.ts";
import { loadApoioOverridesDetailed } from "./apoio-overrides.ts";
import { previousMonthKey } from "./apoio-month-key.ts";
import { deriveContactStatus } from "./apoios-data.ts";

/** Idade máxima da consulta mais recente do mês corrente. O alarme diário de
 *  apoios (`Diaria-Apoios-Diff-Alarm`) reconsulta quem não pagou todo dia. */
export const APOIOS_CACHE_MAX_AGE_HOURS = 72;

export type ApoiadoresAtivos =
  | { ok: true; emails: ReadonlySet<string> }
  | { ok: false; reason: string };

/** #16268 — o parâmetro é obrigatório: quem roda sem a proteção (testes) declara. */
export type ProtecaoApoio = ApoiadoresAtivos | "sem-protecao";

export type MotivoProtecaoApoio = "apoiador_ativo" | "apoios_indisponiveis";

/** Pura — por que este e-mail não pode sair por inatividade (`null` = pode). */
export function motivoProtecaoApoio(apoiadores: ProtecaoApoio, email: string): MotivoProtecaoApoio | null {
  if (apoiadores === "sem-protecao") return null;
  if (!apoiadores.ok) return "apoios_indisponiveis";
  return apoiadores.emails.has(email.trim().toLowerCase()) ? "apoiador_ativo" : null;
}

export interface LoadApoiadoresOptions {
  now?: Date;
  /** Campanha da apoia.se (subpasta do cache). Default: `APOIA_SE_CAMPAIGN`. */
  campaign?: string;
  maxAgeHours?: number;
}

/** I/O só de leitura local (`data/`), nunca rede. Nunca lança. */
export function loadApoiadoresAtivos(rootDir: string, opts: LoadApoiadoresOptions = {}): ApoiadoresAtivos {
  const fail = (reason: string): ApoiadoresAtivos => ({ ok: false, reason });
  const now = opts.now ?? new Date();
  const campaign = (opts.campaign ?? process.env.APOIA_SE_CAMPAIGN ?? "").trim();
  if (!campaign) return fail("APOIA_SE_CAMPAIGN ausente no ambiente");
  try {
    if (!existsSync(contactsFilePath(rootDir))) return fail("base de contatos de apoio (data/apoia-se/contacts.jsonl) ausente");
    const contacts = loadContacts(rootDir);
    const cacheDir = resolve(rootDir, "data", "apoia-se", campaign);
    const currentMonth = competenceMonth(now);
    const months: Record<string, Record<string, BackerStatus>> = {};
    for (const month of [currentMonth, previousMonthKey(currentMonth)]) {
      const { cache, corrupted } = readMonthCacheDetailed(cacheDir, month);
      if (corrupted) return fail(`cache de apoios de ${month} ilegível`);
      if (Object.keys(cache).length === 0) return fail(`cache de apoios de ${month} ausente ou vazio`);
      months[month] = cache;
    }
    const current = months[currentMonth]!;
    const newest = Math.max(
      0,
      ...Object.values(current).map((s) => Date.parse((s as BackerStatus & { fetchedAt?: string }).fetchedAt ?? "") || 0),
    );
    const maxAge = opts.maxAgeHours ?? APOIOS_CACHE_MAX_AGE_HOURS;
    if (now.getTime() - newest > maxAge * 3600 * 1000) {
      return fail(`cache de apoios de ${currentMonth} velho (sem consulta nas últimas ${maxAge}h)`);
    }

    const pastSnapshots = [{ month: previousMonthKey(currentMonth), statuses: months[previousMonthKey(currentMonth)]! }];
    const { active: overrides } = loadApoioOverridesDetailed(rootDir, undefined, now);
    const desired = resolveDesiredApoioLevels(
      contacts.map((c) => {
        let status = deriveContactStatus(c.emails, current, pastSnapshots);
        const unresolved = c.emails.some((e) => !current[e.trim().toLowerCase()]);
        if (status.label === "nao_apoia" && unresolved) status = { label: "sem_dados" };
        return { id: c.id, name: c.name, emails: c.emails, status };
      }),
      pastSnapshots,
      currentMonth,
      overrides,
    );

    const emails = new Set<string>();
    for (const d of desired) {
      if (d.level === null && !d.unresolved) continue;
      for (const e of d.emails) emails.add(e);
    }
    for (const statuses of Object.values(months)) {
      for (const [email, s] of Object.entries(statuses)) {
        if (s.isPaidThisMonth) emails.add(email.trim().toLowerCase());
      }
    }
    if (emails.size === 0) return fail("nenhum apoiador ativo no cache (leitura suspeita)");
    return { ok: true, emails };
  } catch (e) {
    // Só a classe do erro e o começo da mensagem: erro de override pode citar e-mail.
    return fail(`leitura dos apoios falhou (${(e as Error).message.split(/[;{]/)[0]!.trim()})`);
  }
}

/** Aviso único para quando a lista não pôde ser montada. */
export function avisoApoiosIndisponiveis(reason: string): string {
  return `AVISO (#16244): apoios indisponíveis (${reason}). NINGUÉM é removido por inatividade nesta rodada. ` +
    "Atualize com: npx tsx scripts/sync-apoio-nivel-kit.ts (dry-run já reconsulta a apoia.se).";
}

/**
 * scripts/lib/prev-social-status.ts (#5756)
 *
 * Classifica os posts sociais da edição ANTERIOR para o check 0l do Stage 0,
 * separando o que exige ação do editor do que é estado terminal por desenho.
 *
 * **O problema que isto resolve.** O check 0l era prosa no playbook: "posts
 * com `status === "scheduled"` e `scheduled_at < now` → alertar o editor".
 * Essa regra assume que todo canal eventualmente vira `published` — e quatro
 * dos cinco nunca viravam, por construção:
 *
 *   - **LinkedIn, Instagram, Threads** roteiam via fila do Worker Cloudflare.
 *     O script local grava `scheduled` no momento do enqueue e nunca voltava a
 *     consultar: o disparo real acontece dentro do Worker, sem callback para
 *     o repo.
 *   - **Twitter** (via Buffer) tem o mesmo padrão — `scheduled` na criação,
 *     sem poll de confirmação.
 *   - **Facebook** é a exceção: a Graph API permite poll do status real, e o
 *     `verify-facebook-posts.ts` do check 0k de fato atualiza para `published`.
 *
 * Medição que fecha o caso (edições de agosto/2026, `06-social-published.json`):
 * Facebook aparece como `published` 31 vezes e `scheduled` 11; LinkedIn,
 * Instagram, Threads e Twitter aparecem como `scheduled` **42 de 42 vezes
 * cada, e `published` zero**. Não é um canal atrasado — é um canal que não
 * reporta.
 *
 * Consequência do check antigo: um warning de "12 posts sociais atrasados"
 * em TODA edição, TODO dia, indefinidamente — sobre um estado correto. Alarme
 * que sempre dispara não é alarme; ele treina o leitor a ignorar a categoria
 * inteira, e o dia em que o Facebook de fato falhar o aviso vai estar no meio
 * do mesmo ruído.
 *
 * **#5766 — LinkedIn/Instagram/Threads saíram deste conjunto.** O check 0k
 * ganhou um vizinho, `verify-social-worker-dispatch.ts` (0k-2), que reconcilia
 * esses 3 canais contra `GET /list`/`GET /dlq` do Worker `diaria-linkedin-cron`
 * ANTES deste check 0l rodar — o mesmo papel que `verify-facebook-posts.ts`
 * cumpre pro Facebook, reusando endpoints que o Worker já expõe (não precisou
 * tocar o Worker). Instagram/Threads saem de lá como `published` com
 * confirmação real de entrega (a chamada de publish da própria Graph API já
 * respondeu com sucesso); LinkedIn sai como `published` com confiança mais
 * fraca (só confirma que o webhook Make foi aceito — ver `verification_note`
 * na entry). Falha genuína (DLQ do Worker) vira `failed` nos 3. Consequência
 * pra este módulo: se depois dessa reconciliação uma entry desses 3 canais
 * AINDA está `scheduled` e vencida, isso agora significa algo real (Worker
 * inalcançável, cron/alarm ainda não processou, ou reconciliação não rodou) —
 * voltou a ser `overdue-pollable`, não mais terminal-by-design.
 *
 * **#6152 — Twitter saiu deste conjunto também.** Estava desatualizado desde
 * o próprio #5766: `verify-twitter-posts.ts` (via API GraphQL do Buffer) já
 * reconcilia Twitter no check 0k, exatamente como `verify-social-worker-dispatch.ts`
 * faz para LinkedIn/Instagram/Threads — só que o docstring nunca foi
 * atualizado pra refletir isso. Consequência prática enquanto ficou parado:
 * um post de Twitter `scheduled` vencido DEPOIS da reconciliação (falha real
 * de publicação) era contado como `terminalByDesign` e nunca virava achado —
 * ver #6152 pro incidente que expôs isso (post que falhou no Buffer, ninguém
 * percebeu). Removido só depois de #6152 Parte 1+2 garantirem que a
 * reconciliação de fato roda (sem gate silencioso por env ausente) — tirar
 * antes trocaria silêncio por alarme falso diário.
 */

/** Canais cujo `scheduled` é ESTADO TERMINAL — não há poll pós-dispatch.
 * Ver #5766/#6152 acima: LinkedIn/Instagram/Threads e (desde #6152) Twitter
 * saíram deste conjunto porque cada um tem reconciliador rodando no check 0k
 * antes deste check 0l. A forma "canal sem reconciliador ainda" voltou com o
 * TikTok (#14859): o carrossel sai pela Buffer (`append-tiktok-published.ts`
 * grava `scheduled` com o `buffer_post_id`) e nenhum check do Stage 0 consulta
 * a Buffer depois, então a entry nunca sai de `scheduled` e acusá-la como
 * vencida seria alarme falso todo dia. A conferência do post no ar é manual na
 * primeira edição real (#14859, `classifyTikTokBufferPost`). Desde o resíduo
 * da #14859 o check 0k roda `verify-tiktok-posts.ts`, que promove a entry a
 * `published` (com o link do post) ou `failed` (erro da Buffer); o `tiktok`
 * só sai daqui depois que uma edição real confirmar que a Buffer devolve o
 * `externalLink` dos posts de foto — sem ele, o post no ar fica em `sending`
 * e o `scheduled` vencido viraria alarme falso diário. */
// `youtube` (#16582): o Short do destaque publica pelo `publishAt` e nenhum check o consulta.
export const FIRE_AND_FORGET_PLATFORMS = new Set<string>(["tiktok", "youtube"]);

export interface SocialPostLike {
  route?: string;
  platform?: string;
  destaque?: string;
  status?: string;
  scheduled_at?: string | null;
  url?: string | null;
  failure_reason?: string | null;
  /** #14897 — motivo de uma entry `skipped` (ex.: `deferred_lead: dueAt ...` do TikTok). */
  reason?: string | null;
  /** #13076 — `published` com prova de disparo que a reconciliação não achou no feed (#13074). */
  feed_absent_at?: string | null;
  feed_absent_reason?: string | null;
}

export interface PrevSocialFinding {
  platform: string;
  destaque: string;
  status: string;
  scheduled_at: string | null;
  reason:
    | "failed"
    | "overdue-pollable"
    | "send-unknown"
    | "absent-from-feed"
    | "published-absent-from-feed"
    | "deferred-pending-rerun"
    | "deferred-never-rerun";
}

/** Prefixo do `reason` que `prep-tiktok-posts.ts` grava no post adiado pelo horizonte da fila da Buffer (#14859). */
export const DEFERRED_LEAD_PREFIX = "deferred_lead:";

/**
 * #14897 — extrai o `dueAt` de um `reason` `deferred_lead: dueAt <ISO> ...`.
 * A entry adiada é gravada com `scheduled_at: null`; o horário só vive no
 * texto do motivo. `null` quando o formato não casa ou a data não é válida.
 */
export function parseDeferredLeadDueAt(reason: string | null | undefined): string | null {
  if (typeof reason !== "string" || !reason.startsWith(DEFERRED_LEAD_PREFIX)) return null;
  const m = reason.match(/\bdueAt\s+(\S+)/);
  if (!m) return null;
  const iso = m[1].replace(/[,;]$/, "");
  return Number.isFinite(Date.parse(iso)) ? iso : null;
}

/**
 * #14897 — horário a partir do qual o post adiado já pode ser reexecutado
 * (`rode de novo depois de <ISO>` no motivo, que o prep grava com
 * `tiktokDeferredUntil` = `dueAt - 36 h`). Sem esse trecho legível, deriva de
 * `dueAt - DEFERRED_LEAD_RERUN_FALLBACK_HOURS`. `null` se nem o `dueAt` é legível.
 */
export const DEFERRED_LEAD_RERUN_FALLBACK_HOURS = 36;

export function parseDeferredLeadRunAfter(reason: string | null | undefined): string | null {
  if (typeof reason !== "string" || !reason.startsWith(DEFERRED_LEAD_PREFIX)) return null;
  const m = reason.match(/rode de novo depois de\s+(\S+)/);
  if (m) {
    const iso = m[1].replace(/[,;.]$/, "");
    if (Number.isFinite(Date.parse(iso))) return iso;
  }
  const dueAt = parseDeferredLeadDueAt(reason);
  if (dueAt === null) return null;
  return new Date(Date.parse(dueAt) - DEFERRED_LEAD_RERUN_FALLBACK_HOURS * 3_600_000).toISOString();
}

/**
 * #14897/#14982 — classifica o `reason` de uma entry `skipped` adiada pelo
 * horizonte da fila da Buffer (`deferred_lead: ...`). `null` quando o motivo
 * não é `deferred_lead` ou quando ainda não chegou a hora de reexecutar.
 *   - antes do `dueAt`, já depois do "rode de novo depois de": `deferred-pending-rerun`;
 *   - depois do `dueAt` (ou `dueAt` ilegível): `deferred-never-rerun`.
 * Compartilhada pelo check da edição diária anterior e pelo do carrossel
 * semanal (`analyzeWeeklyDeferred`), que gravam o mesmo formato de motivo. @pure
 */
export function classifyDeferredLead(
  reason: string | null | undefined,
  now: Date,
): { reason: "deferred-pending-rerun" | "deferred-never-rerun"; dueAt: string | null } | null {
  const reasonText = typeof reason === "string" ? reason : "";
  if (!reasonText.startsWith(DEFERRED_LEAD_PREFIX)) return null;
  const dueAt = parseDeferredLeadDueAt(reasonText);
  const runAfter = parseDeferredLeadRunAfter(reasonText);
  const nowMs = now.getTime();
  if (dueAt === null || Date.parse(dueAt) <= nowMs) return { reason: "deferred-never-rerun", dueAt };
  if (runAfter !== null && Date.parse(runAfter) <= nowMs) return { reason: "deferred-pending-rerun", dueAt };
  return null;
}

export interface PrevSocialReport {
  /** Exige ação do editor. */
  findings: PrevSocialFinding[];
  /** `scheduled` vencido em canal fire-and-forget — esperado, nunca alertado. */
  terminalByDesign: number;
  /** Total examinado. */
  total: number;
}

/**
 * `overdue-pollable` só existe para canal que REPORTA status. Para os
 * fire-and-forget, "vencido" não é informação: o registro local congela em
 * `scheduled` no enqueue e nunca mais muda, então `scheduled_at < now` é
 * verdadeiro para 100% dos posts de toda edição passada — a condição não
 * distingue nada.
 */
export function analyzePrevSocial(posts: SocialPostLike[], now: Date): PrevSocialReport {
  const findings: PrevSocialFinding[] = [];
  let terminalByDesign = 0;

  for (const post of posts) {
    const platform = (post.platform ?? "").toLowerCase();
    const status = post.status ?? "";
    const destaque = post.destaque ?? "?";
    const scheduledAt = post.scheduled_at ?? null;

    // `failed` é acionável em qualquer canal — é o script local dizendo que o
    // dispatch não saiu, não uma inferência sobre estado remoto.
    // #13008: a reconciliação pelo feed (`reconcile-social-permalinks.ts`)
    // marca como `send_unknown` (nunca `failed`, que uma retomada repostaria)
    // o post agendado que não está no feed da conta — rótulo próprio, porque o
    // registro local dizia "agendado/publicado". Aceita também `failed` com o
    // mesmo prefixo, por registro gravado antes dessa troca.
    const absent = typeof post.failure_reason === "string" && post.failure_reason.startsWith("absent_from_feed:");

    if (status === "failed") {
      findings.push({ platform, destaque, status, scheduled_at: scheduledAt, reason: absent ? "absent-from-feed" : "failed" });
      continue;
    }

    // #11129: envio ambíguo (local, #11105, ou reconciliado da DLQ do Worker
    // pelo check 0k) — o post pode ter saído; o editor confere o perfil.
    if (status === "send_unknown") {
      findings.push({ platform, destaque, status, scheduled_at: scheduledAt, reason: absent ? "absent-from-feed" : "send-unknown" });
      continue;
    }

    // #13076: `published` com prova de disparo (`ig_media_id`/`threads_media_id`)
    // fica `published` mesmo ausente do feed (#13074) e ganha só
    // `feed_absent_at`. Sem este aviso, um post removido pela Meta sumia do
    // Stage 0 em silêncio. É aviso: o post saiu, não se refaz sem conferir.
    if (status === "published") {
      if (typeof post.feed_absent_at === "string" && post.feed_absent_at) {
        findings.push({ platform, destaque, status, scheduled_at: scheduledAt, reason: "published-absent-from-feed" });
      }
      continue;
    }

    // #14897: o prep do TikTok grava como `skipped` (`deferred_lead: ...`) o
    // post cujo horário está além do horizonte da fila da Buffer e pede para
    // rodar de novo depois de `dueAt - 36 h`. Nenhuma etapa faz essa 2ª
    // rodada, e uma retomada que agendasse faria upsert por cima da entry.
    // Acusa a partir do horário de reexecução, não só depois do `dueAt`: o
    // check 0l só olha a edição ANTERIOR, e o Stage 0 seguinte pode rodar
    // antes do `dueAt` do D3 (21:00 do dia da edição); esperar o `dueAt`
    // deixaria o post sumir em silêncio do mesmo jeito.
    //   - antes do `dueAt`: `deferred-pending-rerun` (ainda dá para agendar pelo §5c-3e);
    //   - depois do `dueAt`: `deferred-never-rerun` (o post não saiu).
    // `dueAt` ilegível com o prefixo acusa como `never-rerun`: não há como
    // provar que ainda está no prazo.
    if (status === "skipped") {
      const deferred = classifyDeferredLead(post.reason, now);
      if (deferred) findings.push({ platform, destaque, status, scheduled_at: deferred.dueAt ?? scheduledAt, reason: deferred.reason });
      continue;
    }

    if (status !== "scheduled") continue;

    // #16582: o vídeo agendado à mão no LinkedIn não tem fila nem poll.
    if (FIRE_AND_FORGET_PLATFORMS.has(platform) || post.route === "linkedin_guiado") {
      terminalByDesign++;
      continue;
    }

    // Canal pollable (Facebook) ainda em `scheduled` depois da hora: aqui
    // "vencido" significa alguma coisa, porque o verify-facebook-posts.ts do
    // check 0k teria atualizado para `published` se o post tivesse saído.
    const ts = scheduledAt ? Date.parse(scheduledAt) : NaN;
    if (Number.isFinite(ts) && ts < now.getTime()) {
      findings.push({ platform, destaque, status, scheduled_at: scheduledAt, reason: "overdue-pollable" });
    }
  }

  return { findings, terminalByDesign, total: posts.length };
}

/** Rótulo em pt-BR por motivo — a frase é lida pelo editor, não pelo código. */
const REASON_LABEL: Record<PrevSocialFinding["reason"], string> = {
  failed: "dispatch falhou",
  "overdue-pollable": "agendado e não publicado",
  "send-unknown": "envio ambíguo, conferir o perfil antes de refazer",
  "absent-from-feed": "agendado e ausente do feed da conta",
  "published-absent-from-feed": "publicado, mas não está mais no feed da conta (removido?), conferir o perfil",
  // #14901: só o prep não agenda nada (devolve a lista e não grava entry para
  // os posts dela); quem agenda é o §5c-3e inteiro. `{edicao}` vira o AAMMDD.
  "deferred-pending-rerun":
    "adiado pelo horizonte da fila e ainda não reexecutado, agendar agora com /diaria-5-publicacao social {edicao} ou o §5c-3e inteiro (prep + create_post da Buffer + append-tiktok-published.ts); só o prep-tiktok-posts.ts não agenda nada",
  "deferred-never-rerun": "adiado pelo horizonte da fila e nunca reexecutado, o post não saiu",
};

/** Resumo de uma linha para o log/terminal. `null` quando não há o que dizer. */
export function formatPrevSocialSummary(report: PrevSocialReport, prevEdition: string): string | null {
  if (report.findings.length === 0) return null;
  const parts = report.findings.map(
    (f) => `${f.platform}/${f.destaque} (${REASON_LABEL[f.reason].replaceAll("{edicao}", prevEdition)})`,
  );
  return `edição anterior ${prevEdition}: ${report.findings.length} post(s) social(is) exigem atenção — ${parts.join(", ")}`;
}

/**
 * #14982 — o mesmo buraco do #14897, no carrossel SEMANAL.
 *
 * `prep-weekly-tiktok.ts` grava `skipped` com `deferred_lead: ...` quando o
 * `dueAt` está a mais de 36 h do dispatch. A `/diaria-retro-semanal` roda na
 * quinta à noite e os dois modos saem no fim de semana (`highlights` sábado
 * 19:00, `clicked` domingo 19:00), ~45 h e ~69 h depois: os dois são adiados
 * toda semana. A retomada (Passo 4b de novo) só existia em prosa, e o check 0l
 * só lia o store da edição DIÁRIA anterior — sem segunda rodada, o carrossel
 * semanal não chegava ao TikTok e nada avisava.
 *
 * Este analisador lê os `06-weekly-published.json` recentes e acusa só as
 * entries `deferred_lead` (as outras entries do semanal têm reconciliadores e
 * alarmes próprios; olhar `scheduled` vencido aqui traria de volta o alarme
 * falso que o #5756 tirou). Janela: `never-rerun` só enquanto o `dueAt` (ou,
 * ilegível, o sábado da semana) for dos últimos `windowDays` dias, para o
 * aviso não ficar para sempre no Stage 0; `pending-rerun` é limitado pelo
 * próprio `dueAt`.
 */
export interface WeeklyDeferredFinding {
  /** AAMMDD do sábado da semana (nome do diretório em `data/weekly/`). */
  saturday: string;
  platform: string;
  /** `weekly-highlights` ou `weekly-clicked`. */
  destaque: string;
  due_at: string | null;
  reason: "deferred-pending-rerun" | "deferred-never-rerun";
}

export const WEEKLY_DEFERRED_WINDOW_DAYS = 7;

/** Meio-dia UTC do AAMMDD; `null` se o formato não casa. @pure */
function aammddToMs(aammdd: string): number | null {
  const m = /^(\d{2})(\d{2})(\d{2})$/.exec(aammdd);
  if (!m) return null;
  const ms = Date.UTC(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  return Number.isFinite(ms) ? ms : null;
}

/** @pure */
export function analyzeWeeklyDeferred(
  stores: Array<{ saturday: string; posts: SocialPostLike[] }>,
  now: Date,
  windowDays: number = WEEKLY_DEFERRED_WINDOW_DAYS,
): WeeklyDeferredFinding[] {
  const out: WeeklyDeferredFinding[] = [];
  const floor = now.getTime() - windowDays * 86_400_000;
  for (const store of stores) {
    for (const post of store.posts) {
      if (post.status !== "skipped") continue;
      const deferred = classifyDeferredLead(post.reason, now);
      if (!deferred) continue;
      if (deferred.reason === "deferred-never-rerun") {
        const anchor = deferred.dueAt !== null ? Date.parse(deferred.dueAt) : aammddToMs(store.saturday);
        if (anchor === null || anchor < floor) continue;
      }
      out.push({
        saturday: store.saturday,
        platform: (post.platform ?? "").toLowerCase(),
        destaque: post.destaque ?? "?",
        due_at: deferred.dueAt,
        reason: deferred.reason,
      });
    }
  }
  return out;
}

const WEEKLY_REASON_LABEL: Record<WeeklyDeferredFinding["reason"], string> = {
  // `{sabado}`/`{modo}` viram o AAMMDD da semana e o modo do carrossel.
  "deferred-pending-rerun":
    "adiado pelo horizonte da fila e ainda não reexecutado, agendar agora com o Passo 4b inteiro da /diaria-retro-semanal (prep-weekly-tiktok.ts --saturday {sabado} --mode {modo} + create_post da Buffer + append-tiktok-published.ts); só o prep não agenda nada",
  "deferred-never-rerun": "adiado pelo horizonte da fila e nunca reexecutado, o carrossel semanal não saiu",
};

/** Resumo de uma linha para o log/terminal. `null` quando não há achado. */
export function formatWeeklyDeferredSummary(findings: WeeklyDeferredFinding[]): string | null {
  if (findings.length === 0) return null;
  const parts = findings.map((f) => {
    const mode = f.destaque.startsWith("weekly-") ? f.destaque.slice("weekly-".length) : f.destaque;
    const label = WEEKLY_REASON_LABEL[f.reason].replaceAll("{sabado}", f.saturday).replaceAll("{modo}", mode);
    return `${f.platform}/${f.destaque} da semana ${f.saturday}${f.due_at ? ` (dueAt ${f.due_at})` : ""}: ${label}`;
  });
  return `carrossel semanal: ${findings.length} post(s) adiado(s) exigem atenção — ${parts.join("; ")}`;
}

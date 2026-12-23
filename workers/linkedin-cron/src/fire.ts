import { recordDispatch } from "./dispatch-record";
import type { Env, QueueEntry, ReelsContainerRef } from "./index";
import { buildDlqKey, MAX_RETRIES, DLQ_TTL_SECONDS, sameQueueContent } from "./index";
import {
  fireQueueEntry,
  pickReelsContainer,
  type PreparedCarousel,
  resolveInstagramCreds,
  resolveInstagramVjpixelCreds,
  resolveThreadsCreds,
  resolveLinkedInCreds,
} from "./dispatch";
import { alertInstagramVideoFallback, alertLinkedInDocumentFallback } from "./maintenance";

// ── Cron handler — fira items maduros ──────────────────────────────────────

/** #14301 — resultado do `/mark-dlq` visto pelo cron. */
type CronMarkDlq =
  | { kind: "marked" }
  /** DO terminal: outra volta publicou (`sendUnknown: null`) ou terminou ambígua. */
  | { kind: "terminal"; sendUnknown: string | null }
  /** Claim vivo de outro dono, ou entry de outro enqueue armada no DO. */
  | { kind: "refused"; why: string }
  /** DO indisponível ou resposta inesperada: nada confirmado. */
  | { kind: "failed" };

/**
 * #880 — move entry pra dlq:{uuid} após esgotar retries.
 * #881 — fetch (Make ou Instagram Graph API, via dispatch.ts) tem timeout via
 * AbortSignal (FETCH_TIMEOUT_MS).
 * #3817 — o disparo em si (linkedin vs instagram) é delegado a
 * fireQueueEntry() (dispatch.ts), compartilhado com alarm() (durable-object.ts).
 */
export async function fireDueItems(env: Env): Promise<{ fired: number; errors: number; dlq: number }> {
  const now = Date.now();
  const list = await env.LINKEDIN_QUEUE.list({ prefix: "queue:" });
  let fired = 0;
  let errors = 0;
  let dlq = 0;

  for (const k of list.keys) {
    const raw = await env.LINKEDIN_QUEUE.get(k.name);
    if (!raw) continue;

    let entry: QueueEntry;
    try {
      entry = JSON.parse(raw) as QueueEntry;
    } catch (e) {
      console.error(`[fire] invalid JSON in ${k.name}: ${(e as Error).message}`);
      errors++;
      continue;
    }

    const scheduledMs = Date.parse(entry.scheduled_at);
    if (isNaN(scheduledMs)) {
      console.error(`[fire] invalid scheduled_at in ${k.name}: ${entry.scheduled_at}`);
      errors++;
      continue;
    }

    // (#2230 bug 2 fix) Verificar tombstone de cancelamento.
    // Se handleQueueDelete gravou um tombstone (cancelled=true) porque o KV.delete
    // falhou após o DO cancel, o cron deve pular e limpar esta entry sem postar.
    // (#2293 self-review HIGH): movido ANTES da guarda `scheduledMs > now`.
    // Bug original: tombstone com scheduled_at no FUTURO era `continue`d pela guarda
    // de horário sem jamais ser deletado — acumulava no KV indefinidamente.
    // Fix: verificar cancelled antes do skip de horário — tombstone futuro ou passado → deletar sempre.
    if (entry.cancelled) {
      // (#2235 fix F5) Garantir DO /cancel best-effort ao limpar tombstone: mesmo que o DO
      // cancel já tenha sido feito no handleQueueDelete, o DO pode ter re-armado (rearm).
      // Limpar o payload do DO ao remover o tombstone é a defesa final contra post-após-delete.
      try {
        const doId = env.LINKEDIN_SCHEDULER.idFromName(k.name);
        const doStub = env.LINKEDIN_SCHEDULER.get(doId);
        await doStub.fetch("https://do/cancel", { method: "POST" });
      } catch { /* non-fatal — DO pode não estar disponível */ }
      await env.LINKEDIN_QUEUE.delete(k.name);
      console.log(`[fire] ${k.name} is a cancellation tombstone — DO cancelled + deleted without firing`);
      continue;
    }

    if (scheduledMs > now) continue; // ainda não chegou a hora

    // (#2219 bug 2) Exactly-once via /claim atômico no DO.
    // O cron usa POST /claim em vez de GET /status-then-fire: o DO testa-e-seta
    // `claiming` dentro de blockConcurrencyWhile, eliminando a janela de corrida
    // onde cron lê fired=false, alarm() também lê fired=false, e ambos postam.
    //
    // Resultado possível:
    //   claimed=true  → este caller (cron) ganhou; pode postar
    //   claimed=false → alarm() ou outro cron já ganhou o claim; apenas limpar KV
    //   DO unavailable → fallback: cron dispara normalmente (compat com deploys antigos)
    //
    // (#2219 bug 3) Telemetria de item-loss: se o DO reporta claiming=true sem
    // fired=true (crash mid-flight do alarm), o cron detecta via /status e loga
    // error pra o editor investigar (em vez de silenciosamente pular).
    let cronShouldFire = true; // default = fallback (DO indisponível)
    // #10922 — container de Reels que o alarm do DO deixou em processamento.
    let doReelsContainer: ReelsContainerRef | null = null;
    // #14219 — token do claim deste cron; o `/release-claim` só libera com ele.
    let claimToken: string | undefined;
    let carouselContainer: PreparedCarousel | undefined; // #16511 — montado pelo alarm antes do horário
    try {
      const doId = env.LINKEDIN_SCHEDULER.idFromName(k.name);
      const doStub = env.LINKEDIN_SCHEDULER.get(doId);

      // Verificar estado atual antes de tentar claim:
      // Se fired=true → alarm já completou com sucesso, apenas limpar KV.
      // Se claiming=true mas fired=false → crash mid-flight detectado, logar.
      const statusRes = await doStub.fetch("https://do/status", { method: "GET" });
      if (statusRes.ok) {
        // Fix #F3 (confirmed bug): include `claiming` in the type — previously the cast
        // `as { fired: boolean }` dropped `claiming` from the parsed object, making the
        // crash-detection logic (claiming=true + fired=false) permanently unreachable.
        const status = await statusRes.json() as {
          fired: boolean; claiming: boolean; claimed_at: number | null; send_unknown?: string | null; dlq_reason?: string | null;
        };
        if (typeof status.send_unknown === "string" && status.send_unknown !== "") {
          // #11106 — o alarm teve resposta ambígua no publish e não refez; só
          // ele sabe disso (o DO não escreve no KV). DLQ com o motivo, sem
          // re-disparar — o editor confere o perfil.
          await moveToDlq(env, k.name, entry, status.send_unknown);
          console.error(`[fire] ${k.name} envio ambíguo no alarm — dlq sem refazer: ${status.send_unknown}`);
          dlq++;
          continue;
        }
        // #14301 — `fired` antes de `dlq_reason`: um `/mark-dlq` tardio (antes da
        // recusa em DO terminal) deixava os dois juntos num post publicado, e
        // esta ordem o mandava pra DLQ, convidando a uma republicação manual.
        if (status.fired) {
          // DO já disparou — apenas limpar KV entry sem re-fire
          await env.LINKEDIN_QUEUE.delete(k.name);
          console.log(`[fire] ${k.name} already fired by DO alarm — cleaning KV (idempotency)`);
          fired++; // conta como fired pra estatísticas
          continue;
        }
        if (typeof status.dlq_reason === "string" && status.dlq_reason !== "") {
          // #14218 — o alarm terminou em `dlq` e não refez. Antes o cron via
          // `fired=false`, ganhava o claim e redisparava (o carrossel inteiro,
          // 2ª cópia quando a 1ª tinha saído). DLQ com o motivo do alarm.
          // #14250 — o cron não segura claim aqui: um re-enqueue de recuperação
          // (#14241) pode limpar o DO e gravar a entry nova entre o `/status`
          // acima e o move. Relê antes de mover.
          const stale = await dlqMoveStale(env, k.name, raw, status.dlq_reason);
          if (stale !== null) {
            console.warn(`[fire] ${k.name} dlq do alarm não movido: ${stale} (#14250)`);
            continue;
          }
          await moveToDlq(env, k.name, entry, status.dlq_reason);
          await logIfRecoveredDuringMove(env, k.name, status.dlq_reason);
          console.error(`[fire] ${k.name} dlq no alarm — movido pra DLQ sem refazer: ${status.dlq_reason}`);
          dlq++;
          continue;
        }
        // Telemetria de crash mid-flight: claiming=true + fired=false indica que o alarm()
        // ganhou o claim mas crashou antes de completar o post. Logar erro pra investigação.
        if (status.claiming && !status.fired) {
          const claimedAgo = status.claimed_at ? Date.now() - status.claimed_at : null;
          console.error(`[fire] ${k.name} crash-mid-flight detected: claiming=true, fired=false, claimed_at_ms_ago=${claimedAgo} — cron will attempt re-fire via /claim`);
        }
      }

      // Tentar ganhar o claim atômico. Se alarm() já ganhou (ou está em andamento),
      // não disparamos — evita dup cron↔alarm.
      const claimRes = await doStub.fetch("https://do/claim", { method: "POST" });
      if (claimRes.ok) {
        const claimData = await claimRes.json() as {
          claimed: boolean; claim_token?: string; reels_container?: ReelsContainerRef; carousel_container?: PreparedCarousel; entry?: QueueEntry;
        };
        carouselContainer = claimData.carousel_container;
        doReelsContainer = claimData.reels_container ?? null;
        claimToken = claimData.claim_token;
        if (!claimData.claimed) {
          // Alarm (ou outro cron) ganhou o claim — não postar.
          // Item será limpo na próxima rodada do cron quando fired=true.
          console.log(`[fire] ${k.name} claim lost — alarm or peer cron already claimed, skipping`);
          cronShouldFire = false;
        } else {
          // #11107 — a entry acima foi lida do KV ANTES do /status + /claim. Um
          // re-enqueue completo nessa janela (cancel → put → arm) trocou o
          // conteúdo; disparar a cópia velha publicava o texto antigo e, no
          // sucesso, apagava a key que já tinha o novo. Confere contra o payload
          // armado no DO (strongly consistent) e contra uma releitura do KV; se
          // divergir, libera o claim e deixa a próxima volta disparar o atual.
          const freshRaw = await env.LINKEDIN_QUEUE.get(k.name);
          let fresh: QueueEntry | null = null;
          try { fresh = freshRaw === null ? null : (JSON.parse(freshRaw) as QueueEntry); } catch { fresh = null; }
          const changedInDo = claimData.entry !== undefined && !sameQueueContent(claimData.entry, entry);
          const changedInKv = fresh === null || fresh.cancelled === true || !sameQueueContent(fresh, entry);
          if (changedInDo || changedInKv) {
            try { await releaseClaim(doStub, claimToken); } catch { /* TTL do claim libera */ }
            console.warn(
              `[fire] ${k.name} conteúdo mudou entre a leitura do KV e o claim (${changedInDo ? "payload do DO" : "KV"}) — não dispara a cópia velha; próxima volta usa o atual (#11107)`,
            );
            cronShouldFire = false;
          }
        }
        // Se claimed=true e o conteúdo bate: cronShouldFire permanece true, cron dispara normalmente.
      }
      // Se claimRes não ok: fallback — cron dispara normalmente
    } catch {
      // DO indisponível ou binding ausente — cron dispara normalmente (fallback)
    }

    if (!cronShouldFire) continue;

    // (#2219 bug 1 fix) Helper pra liberar o claim no DO após qualquer saída
    // sem post bem-sucedido (DLQ-path, skip, erro). O padrão try/finally é
    // aplicado abaixo: se o cron ganhou o claim mas NÃO postou com sucesso,
    // o claim é liberado via /release-claim pra não travar o DO permanentemente.
    const releaseCronClaim = async () => {
      // Só libera se cronShouldFire=true (significa que ganhamos o claim)
      try {
        const doId = env.LINKEDIN_SCHEDULER.idFromName(k.name);
        const doStub = env.LINKEDIN_SCHEDULER.get(doId);
        await releaseClaim(doStub, claimToken);
      } catch { /* non-fatal — eviction limpará o DO */ }
    };

    // #14230 — o cron decidiu `dlq`: marca o DO como o alarm faz no mesmo
    // desfecho (#14218, `dlq_reason` + payload apagado + claim liberado pelo
    // token), via `/mark-dlq`. Antes só liberava o claim, e um alarm que
    // disparasse depois refazia o post (o carrossel inteiro). Se a marcação
    // falhar, ao menos libera o claim, como antes.
    // Devolve `marked` quando o DO confirmou a marcação (#14250 usa isso pra
    // saber se o `dlq_reason` relido antes do move é o deste cron).
    // #14301 — a `entry` vai junto: sem claim vivo deste cron (claim vencido
    // pelo TTL, ou fallback sem DO com token null), o DO só marca se ainda
    // guarda a mesma entry. 409 = recusado, nada gravado no DO: `terminal`
    // (outra volta publicou ou terminou ambígua) ou `refused` (claim vivo de
    // outro dono, ou entry de um re-enqueue de recuperação, #14241).
    const markCronDlq = async (reason: string): Promise<CronMarkDlq> => {
      try {
        const doId = env.LINKEDIN_SCHEDULER.idFromName(k.name);
        const res = await env.LINKEDIN_SCHEDULER.get(doId).fetch("https://do/mark-dlq", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason, claim_token: claimToken ?? null, entry }),
        });
        if (res.ok) return { kind: "marked" };
        if (res.status === 409) {
          const body = (await res.json().catch(() => ({}))) as { refused?: unknown; send_unknown?: unknown };
          const refused = typeof body.refused === "string" ? body.refused : "desconhecido";
          console.warn(`[fire] ${k.name} /mark-dlq recusado (${refused}) — DO intacto (#14301)`);
          if (refused === "fired" || refused === "send_unknown") {
            return { kind: "terminal", sendUnknown: typeof body.send_unknown === "string" && body.send_unknown !== "" ? body.send_unknown : null };
          }
          return { kind: "refused", why: refused };
        }
        console.error(`[fire] ${k.name} /mark-dlq devolveu ${res.status} — DO pode manter o payload; alarm tardio pode refazer (#14230)`);
      } catch (e) {
        console.error(`[fire] ${k.name} /mark-dlq falhou: ${String(e)} — DO pode manter o payload; alarm tardio pode refazer (#14230)`);
      }
      await releaseCronClaim();
      return { kind: "failed" };
    };

    // (#3817/#3944 Parte B) fireQueueEntry() é o ponto único de dispatch,
    // compartilhado com alarm() (durable-object.ts) — decide o branch
    // linkedin/instagram/threads a partir de `entry.channel` (default
    // "linkedin") e devolve um outcome puro (fired | failed | dlq). Os
    // guards que antes eram checados inline aqui (pixel sem
    // MAKE_PIXEL_WEBHOOK_URL, #3662/#3667 isUnsupportedCommentTarget) agora
    // moram em dispatch.ts — esta função só decide O QUE FAZER com o
    // outcome (DLQ direto vs incrementar retry vs marcar fired), que é
    // mecânica específica do cron (acesso a KV).
    const config = {
      webhookUrl: env.MAKE_WEBHOOK_URL,
      pixelWebhookUrl: env.MAKE_PIXEL_WEBHOOK_URL,
      apiKey: env.MAKE_WEBHOOK_API_KEY, // #3903
      instagram: resolveInstagramCreds(env),
      instagramVjpixel: resolveInstagramVjpixelCreds(env), // #10823
      threads: resolveThreadsCreds(env),
      linkedin: resolveLinkedInCreds(env), // #8052
      carouselContainer,
    };
    // #10922 — Reels: retoma o container de uma volta anterior (entry do KV ou DO).
    const resumeContainer = pickReelsContainer(entry.reels_container, doReelsContainer, Date.now());
    const hadContainer = Boolean(entry.reels_container || doReelsContainer);
    if (resumeContainer) entry = { ...entry, reels_container: resumeContainer };
    else if (entry.reels_container) {
      const { reels_container: _stale, ...rest } = entry;
      entry = rest;
    }
    const outcome = await fireQueueEntry(entry, config);
    await recordDispatch(env.LINKEDIN_QUEUE, k.name, entry, outcome);

    if (outcome.status === "send_unknown") {
      // #11106 — resposta ambígua do publish: a Meta pode ter publicado. Antes
      // isto era `failed` → retry_count → o cron seguinte refazia container +
      // publish e duplicava o post. Marca o DO como disparado (o alarm não
      // refaz; payload apagado) e vai pra DLQ sem nova tentativa.
      await markDoFired(env, k.name);
      const dlqKey = await moveToDlq(env, k.name, entry, outcome.reason);
      console.error(`[fire] ${k.name} envio ambíguo, não refeito — dlq: ${outcome.reason} (dlq_key=${dlqKey})`);
      dlq++;
      continue;
    }

    // Desfecho `dlq` decidido pelo cron: o do `fireQueueEntry` (abaixo) e o de
    // retries esgotados (#14344). Marca o DO ANTES de mexer no KV e só move se
    // a marcação não foi recusada. `move` faz o PUT dlq + delete da fila e
    // devolve a key da DLQ; o retorno diz qual contador somar.
    const cronToDlq = async (
      reason: string,
      move: () => Promise<string>,
    ): Promise<"dlq" | "fired" | "skipped"> => {
      // (#2219 bug 1 fix) Liberar claim ANTES de ir pro DLQ — sem isso o DO
      // fica com claiming=true permanente e o alarm fica travado até eviction.
      // #14230 — e marcar o DO (`dlq_reason`, sem payload): o alarm não refaz.
      const mark = await markCronDlq(reason);
      if (mark.kind === "terminal" || mark.kind === "refused") {
        // #14301 — o DO recusou: o claim deste cron venceu no meio do disparo e
        // outra volta o retomou (ou já publicou), ou um re-enqueue de
        // recuperação armou a entry nova. Mover esta entry pra DLQ diria
        // "não saiu" de um post que pode ter saído, ou apagaria a nova.
        const stale = await dlqMoveStale(env, k.name, raw, null);
        if (stale !== null) {
          console.warn(`[fire] ${k.name} dlq do cron não movido (DO recusou a marcação): ${stale} (#14301)`);
          return "skipped";
        }
        if (mark.kind === "refused") {
          console.warn(`[fire] ${k.name} dlq do cron não movido: DO recusou (${mark.why}); o dono atual do claim decide (#14301)`);
          return "skipped";
        }
        // Mesma leitura do `/status` no início da volta (#11106, #10992).
        if (mark.sendUnknown !== null) {
          const dlqKey = await moveToDlq(env, k.name, entry, mark.sendUnknown);
          console.error(`[fire] ${k.name} dlq do cron descartado: outra volta terminou ambígua — dlq: ${mark.sendUnknown} (dlq_key=${dlqKey}) (#14301)`);
          return "dlq";
        }
        await env.LINKEDIN_QUEUE.delete(k.name);
        console.warn(`[fire] ${k.name} dlq do cron descartado: outra volta já publicou — KV limpo (#14301)`);
        return "fired";
      }
      const marked = mark.kind === "marked";
      // #14250 — o `/mark-dlq` libera o claim, e a partir daí um re-enqueue de
      // recuperação (#14241) pode limpar o DO e gravar a entry nova antes do
      // move. Relê; sem a marcação confirmada, só o KV é conferido.
      const stale = await dlqMoveStale(env, k.name, raw, marked ? reason : null);
      if (stale !== null) {
        console.warn(`[fire] ${k.name} dlq do cron não movido: ${stale} (#14250)`);
        return "skipped";
      }
      const dlqKey = await move();
      if (marked) await logIfRecoveredDuringMove(env, k.name, reason);
      console.error(`[fire] ${k.name} dropped to dlq: ${reason} (dlq_key=${dlqKey})`);
      return "dlq";
    };

    if (outcome.status === "dlq") {
      const r = await cronToDlq(outcome.reason, () => moveToDlq(env, k.name, entry, outcome.reason));
      if (r === "dlq") dlq++;
      else if (r === "fired") fired++;
      continue;
    }

    let succeeded = false;
    let releaseAfterWrites = false; // #11045
    // (#7626) Capturado fora do narrowing de `outcome.status` porque o uso
    // mais abaixo (DLQ por retry esgotado) acontece após o `if/else` que
    // discrimina fired/failed — nesse ponto TS já não sabe mais que
    // `!succeeded` implica `outcome.status === "failed"`.
    let failureReason: string | undefined;
    if (outcome.status === "fired") {
      await env.LINKEDIN_QUEUE.delete(k.name);
      await markDoFired(env, k.name);
      console.log(
        `[fire] ${k.name} fired (channel=${entry.channel ?? "linkedin"} destaque=${entry.destaque}, scheduled=${entry.scheduled_at})`,
      );
      fired++;
      succeeded = true;
      // #12372 item 2 — o documento falhou e o carrossel saiu no lugar: alerta.
      if (outcome.documentFallback) {
        await alertLinkedInDocumentFallback(env, k.name, entry, outcome.documentFallback);
      }
      if (outcome.videoFallback) {
        await alertInstagramVideoFallback(env, k.name, entry, outcome.videoFallback); // #16273
      }
    } else {
      // outcome.status === "failed" — o claim só é liberado DEPOIS do write-back
      // do container (DO) e do re-put/DLQ da entry (KV) (#11045). Liberar antes
      // abria uma janela em que um enqueue com conteúdo mudado (que o claim
      // segurado recusa com 409 em /status e /arm) rodava inteiro, e o write-back
      // do cron devolvia o container e a entry ANTIGOS por cima do conteúdo novo.
      releaseAfterWrites = true;
      failureReason = outcome.reason;
      console.error(`[fire] ${k.name} fire failed: ${outcome.reason}`);
      // #10922 — o container a retomar vai pra entry (re-write abaixo) e pro DO,
      // pra o /claim seguinte não devolver um container que este disparo descartou.
      const { reels_container: _prev, ...withoutContainer } = entry;
      entry = outcome.reelsContainer ? { ...withoutContainer, reels_container: outcome.reelsContainer } : withoutContainer;
      if (outcome.reelsContainer || hadContainer) {
        try {
          const doId = env.LINKEDIN_SCHEDULER.idFromName(k.name);
          await env.LINKEDIN_SCHEDULER.get(doId).fetch("https://do/reels-container", {
            method: "POST",
            body: JSON.stringify({ reels_container: outcome.reelsContainer ?? null }),
          });
        } catch { /* non-fatal — a entry do KV também guarda o container */ }
      }
    }

    if (succeeded) continue;

    try {
      // #880 — incrementar retry_count e mover pra dlq se esgotou
      const currentRetry = entry.retry_count ?? 0;
      const nextRetry = currentRetry + 1;

      if (nextRetry >= MAX_RETRIES) {
        // #894 P1-A — Move pra DLQ com ordem atômica: PUT dlq primeiro, delete
        // queue depois. Se Worker crashar entre as 2 ops, o item permanece em
        // ambos: o cron seguinte vai re-processar a queue entry (e potencialmente
        // re-mover pra DLQ, gerando duplicata). Trade-off: duplicata é benigna
        // (DLQ é só auditoria, não dispara ação) e o TTL (#894 P1-B) garante que
        // entries antigas evaporam. Inverter a ordem (delete primeiro, put
        // depois) seria pior: crash entre as ops perde o item silenciosamente.
        //
        // Reusa o UUID original pra rastreabilidade (`queue:<ts>:<uuid>` →
        // `dlq:<ts>:<uuid>`). Pra schema legacy (`queue:<uuid>`), usa o uuid
        // direto. Mantém vínculo entre entry da fila e entry no DLQ.
        //
        // #14344 — mesma marcação do outcome `dlq` (#14230), agora ANTES do
        // move e com o retorno conferido (`cronToDlq`). Antes a entry ia pra
        // DLQ e o `/mark-dlq` vinha depois, com o resultado ignorado: se outra
        // volta já tinha publicado (409 `fired`), a DLQ mostrava falha de um
        // post que saiu. `/mark-dlq` libera o claim (ou `markCronDlq` o libera
        // na falha), por isso o release do `finally` sai daqui; o re-enqueue
        // que cabe na janela até o move é pego pela releitura (#14250).
        releaseAfterWrites = false;
        const reason = failureReason ?? `retries esgotados (${nextRetry})`;
        const r = await cronToDlq(reason, async () => {
          const dlqKey = buildDlqKey(k.name, entry.scheduled_at);
          const dlqEntry: QueueEntry = { ...entry, retry_count: nextRetry, last_error: failureReason };
          await env.LINKEDIN_QUEUE.put(dlqKey, JSON.stringify(dlqEntry), {
            expirationTtl: DLQ_TTL_SECONDS, // #894 P1-B
          });
          await env.LINKEDIN_QUEUE.delete(k.name);
          console.error(
            `[fire] ${k.name} moved to dlq after ${nextRetry} retries (destaque=${entry.destaque}, scheduled=${entry.scheduled_at}, dlq_key=${dlqKey})`,
          );
          return dlqKey;
        });
        if (r === "dlq") dlq++;
        else if (r === "fired") fired++;
      } else {
        // Re-write com retry_count incrementado
        const updated: QueueEntry = { ...entry, retry_count: nextRetry };
        await env.LINKEDIN_QUEUE.put(k.name, JSON.stringify(updated));
        console.error(
          `[fire] ${k.name} retry ${nextRetry}/${MAX_RETRIES} (destaque=${entry.destaque})`,
        );
        errors++;
      }
    } finally {
      if (releaseAfterWrites) await releaseCronClaim();
    }
  }

  return { fired, errors, dlq };
}

/**
 * Marca o DO como disparado (`fired=true`, payload apagado), com retry e
 * `/cancel` de fallback. Usado depois de um disparo bem-sucedido do cron e,
 * desde o #11106, depois de um envio ambíguo (`send_unknown`): nos dois casos o
 * alarm não pode refazer o post.
 */
async function markDoFired(env: Env, key: string): Promise<void> {
  // (#2235 fix) Transicionar DO para fired=true + limpar payload com retry robusto.
  // CRÍTICO: alarm() lê o PAYLOAD do DO storage, NÃO do KV. Sem fired=true E sem
  // payload no DO, o alarm não tem o quê postar mesmo se re-disparar via TTL expiry.
  // Dupla proteção (espelhando o alarm path em alarm()):
  //   1. fired=true: tryClaim() retorna false imediatamente.
  //   2. payload deletado por /status-set-fired: alarm re-entry aborta cedo (payload missing).
  // Sem retry aqui, uma falha silenciosa deixa o DO em claiming=true+fired=false+payload
  // presente → cron pode re-clamar via TTL e re-postar (double-post).
  //
  // (#2235 fix F8) DO stub içado pra fora do loop: idFromName()+get() é O(1) mas
  // chamado 3× no loop original sem necessidade — içar evita redundância e simplifica.
  let firedSetOk = false;
  let sfDoStub: { fetch: (url: string, init?: RequestInit) => Promise<Response> } | null = null;
  try {
    const sfDoId = env.LINKEDIN_SCHEDULER.idFromName(key);
    sfDoStub = env.LINKEDIN_SCHEDULER.get(sfDoId);
  } catch { /* binding ausente — sfDoStub permanece null */ }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!sfDoStub) break;
    try {
      const sfRes = await sfDoStub.fetch("https://do/status-set-fired", { method: "POST" });
      if (sfRes.ok) {
        firedSetOk = true;
        break;
      }
      console.warn(`[fire] /status-set-fired attempt ${attempt + 1} returned ${sfRes.status} for key=${key}`);
    } catch (sfErr) {
      // (#2235 fix F9) String(sfErr) em vez de (sfErr as Error).message — undefined pra não-Error
      console.warn(`[fire] /status-set-fired attempt ${attempt + 1} failed for key=${key}: ${String(sfErr)}`);
    }
    if (attempt < 2) await new Promise(r => setTimeout(r, 50 * (attempt + 1)));
  }
  if (!firedSetOk) {
    // Falha persistente: KV já deletado, mas DO ainda tem payload + claiming=true.
    // (#2235 fix F1) Chamar /cancel best-effort: sem payload, alarm re-entry não tem o quê
    // postar mesmo que re-claime via TTL. Invariante: payload limpo ⇒ sem re-post.
    // Se /cancel também falhar, NÃO há mais o que fazer (KV já deletado) — logar crítico.
    let cancelledViaCancel = false;
    if (sfDoStub) {
      try {
        const cancelRes = await sfDoStub.fetch("https://do/cancel", { method: "POST" });
        cancelledViaCancel = cancelRes.ok;
        if (cancelRes.ok) {
          console.warn(`[fire] /status-set-fired failed after 3 attempts for key=${key} — called /cancel to clear payload (double-post prevention)`);
        } else {
          console.error(`[fire] CRITICAL: /status-set-fired AND /cancel failed for key=${key} status=${cancelRes.status} — DO payload may remain, double-post risk if alarm re-fires via TTL`);
        }
      } catch (cancelErr) {
        console.error(`[fire] CRITICAL: /status-set-fired AND /cancel threw for key=${key}: ${String(cancelErr)} — DO payload may remain, double-post risk if alarm re-fires via TTL`);
      }
    } else {
      console.error(`[fire] CRITICAL: /status-set-fired skipped (DO binding absent) for key=${key} — double-post risk if alarm re-fires via TTL`);
    }
    void cancelledViaCancel; // loggado acima
  }
}

/**
 * #14219 — libera no DO o claim que ESTE cron ganhou, apresentando o token
 * devolvido pelo `/claim`. Sem token (DO indisponível no claim), não há claim
 * deste cron a liberar: o DO recusa e o TTL resolve.
 */
async function releaseClaim(
  doStub: { fetch: (url: string, init?: RequestInit) => Promise<Response> },
  claimToken: string | undefined,
): Promise<void> {
  await doStub.fetch("https://do/release-claim", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ claim_token: claimToken ?? null }),
  });
}

/**
 * #14250 — conferência imediatamente antes de mover pra DLQ uma entry cujo
 * desfecho `dlq` está gravado no DO (`dlq_reason`, #14218/#14230). Nesses dois
 * caminhos o cron não segura claim no momento do move, então o re-enqueue de
 * recuperação (#14241: `/cancel` que limpa o `dlq_reason`, KV put da entry
 * nova, `/arm`) pode rodar inteiro entre a leitura do cron e o move, e o
 * `KV.delete` apagaria a entry nova (DO armado sem entry; se o alarm falhasse,
 * ninguém repetia, e o editor tinha recebido 202).
 *
 * Compare-and-set em duas partes: (1) o `dlq_reason` relido no DO tem de ser o
 * mesmo que o cron leu (ou gravou via `/mark-dlq`); (2) o valor atual da chave
 * no KV tem de ser o mesmo `raw` que o cron leu no início da volta. Qualquer
 * divergência → não move (devolve o motivo). `expectedDlqReason = null` pula a
 * parte (1) (marcação não confirmada pelo DO); DO indisponível na releitura
 * também cai só na parte (2), como era antes do #14250.
 *
 * Resta uma janela de milissegundos entre esta releitura e o `KV.delete` (KV
 * não tem compare-and-delete); `logIfRecoveredDuringMove` a torna visível.
 */
async function dlqMoveStale(
  env: Env,
  key: string,
  raw: string,
  expectedDlqReason: string | null,
): Promise<string | null> {
  if (expectedDlqReason !== null) {
    const current = await readDoDlqReason(env, key);
    if (current !== undefined && current !== expectedDlqReason) {
      return current === null
        ? "dlq_reason sumiu do DO (re-enqueue de recuperação, #14241)"
        : `dlq_reason do DO mudou (${current})`;
    }
  }
  const nowRaw = await env.LINKEDIN_QUEUE.get(key);
  if (nowRaw !== raw) {
    return nowRaw === null ? "entry já saiu do KV" : "entry do KV mudou desde a leitura do cron (re-enqueue)";
  }
  return null;
}

/** `dlq_reason` atual do DO: string, `null` (ausente) ou `undefined` (DO ilegível). */
async function readDoDlqReason(env: Env, key: string): Promise<string | null | undefined> {
  try {
    const res = await env.LINKEDIN_SCHEDULER.get(env.LINKEDIN_SCHEDULER.idFromName(key)).fetch("https://do/status", {
      method: "GET",
    });
    if (!res.ok) return undefined;
    const s = (await res.json()) as { dlq_reason?: unknown };
    return typeof s.dlq_reason === "string" && s.dlq_reason !== "" ? s.dlq_reason : null;
  } catch {
    return undefined;
  }
}

/**
 * #14250 — depois do move, se o `dlq_reason` do DO já não é o do move, um
 * re-enqueue de recuperação caiu na janela residual entre `dlqMoveStale` e o
 * `KV.delete`: a entry nova pode ter sido apagada com o DO armado. Só loga
 * (erro), pro editor conferir o post.
 */
async function logIfRecoveredDuringMove(env: Env, key: string, movedReason: string): Promise<void> {
  const current = await readDoDlqReason(env, key);
  if (current !== undefined && current !== movedReason) {
    console.error(`[fire] ${key} re-enqueue de recuperação durante o move pra DLQ — a entry nova pode ter sido apagada com o DO armado; conferir o post (#14250)`);
  }
}

/** Move a entry pra `dlq:` (PUT antes do delete, #894 P1-A) e devolve a key da DLQ. */
async function moveToDlq(env: Env, key: string, entry: QueueEntry, lastError: string): Promise<string> {
  const dlqKey = buildDlqKey(key, entry.scheduled_at);
  await env.LINKEDIN_QUEUE.put(
    dlqKey,
    JSON.stringify({ ...entry, retry_count: MAX_RETRIES, last_error: lastError }),
    { expirationTtl: DLQ_TTL_SECONDS },
  );
  await env.LINKEDIN_QUEUE.delete(key);
  return dlqKey;
}

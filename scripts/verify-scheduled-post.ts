/**
 * verify-scheduled-post.ts (#2074)
 *
 * Verifica o estado real de um post Beehiiv pós-Schedule e detecta se o
 * editor clicou em Publish (envio imediato) em vez de Schedule (agendamento).
 *
 * Caso real (260611): editor respondeu "agendado" após clicar no Beehiiv, mas a
 * API mostrou `status: published` com `scheduled_at = now` — o clique foi Publish
 * (envio imediato às 22:46 BRT), não o agendamento matinal (06:00). A sessão
 * detectou por iniciativa própria (#573) mas nada no playbook exigia isso.
 *
 * Este script codifica a sequência determinística de 260611:
 *   1. GET post via API.
 *   2. resolveBeehiivState(post, now) para distinguir scheduled vs published.
 *   3. Se published (envio imediato detectado): alerta + atualiza 05-published.json.
 *   4. Se scheduled corretamente: confirma com timestamp.
 *
 * Uso:
 *   npx tsx scripts/verify-scheduled-post.ts \
 *     --post-id POST_ID \
 *     --edition-dir data/editions/260611/
 *
 * Flags:
 *   --post-id POST_ID        ID do post Beehiiv (obrigatório)
 *   --edition-dir PATH       diretório da edição (obrigatório — pra atualizar 05-published.json)
 *
 * Variáveis de ambiente:
 *   BEEHIIV_API_KEY          obrigatório
 *   BEEHIIV_PUBLICATION_ID   opcional (fallback: platform.config.json)
 *
 * Exit codes:
 *   0 = scheduled (agendado corretamente no futuro)
 *   1 = published (envio imediato detectado — ação necessária)
 *   2 = config inválida, args inválidos ou erro de API
 *
 * Stdout: JSON com shape { state, post_id, scheduled_at, published_at,
 *
 * Flags:
 *   --post-id ID              (obrigatória)
 *   --edition-dir DIR         (obrigatória)
 *   --expect-scheduled-at ISO (#6098) — OBRIGATÓRIA no caminho de clique
 *     AUTOMATIZADO. Sem ela o script só confere `state`, e um agendamento no
 *     dia ERRADO passa como sucesso: o passo que escolhe a opção de horário
 *     no modal não é lido por ninguém quando o clique é automático.
 *
 * Exit codes:
 *   0 = scheduled (e, com --expect-scheduled-at, no horário certo)
 *   1 = published — envio imediato detectado
 *   2 = unknown / draft / erro
 *   3 = scheduled no horário ERRADO, ou --expect-scheduled-at inválido/não
 *       substituído (#6098). Nada foi enviado — dá pra corrigir no painel.
 *   immediate_send_detected, published_json_updated }
 */

import { loadProjectEnv } from "./lib/env-loader.ts";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBeehiivState } from "./lib/publish-state.ts";
import { loadBeehiivConfig, type BeehiivConfig, beehiivApiBase } from "./lib/beehiiv-config.ts";
refuseDryRunEntrypoint(import.meta.url, "verify-scheduled-post.ts"); // #17821

loadProjectEnv();

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// BEEHIIV_API_URL override permite testes apontarem para mock server. Getter
// lazy chamado AQUI, pós loadProjectEnv() — crítico pra honrar overrides
// carregados via .env (#2850).
const BEEHIIV_API = beehiivApiBase(); // #2834/#2850: base URL centralizada em lib/beehiiv-config.ts

// ── Tipos ─────────────────────────────────────────────────────────────────────

// #2104: Config é agora BeehiivConfig importado de scripts/lib/beehiiv-config.ts
type Config = BeehiivConfig;

interface BeehiivPost {
  id: string;
  title?: string;
  status?: string;
  publish_date?: number | null;
  /** scheduled_at é um campo da API Beehiiv v2 (ISO 8601 string ou null). */
  scheduled_at?: string | null;
  [key: string]: unknown;
}

export interface VerifyResult {
  state: "scheduled" | "published" | "draft" | "unknown";
  post_id: string;
  /** ISO string do agendamento (se scheduled). */
  scheduled_at: string | null;
  /** ISO string de quando foi publicado (se published imediato). */
  published_at: string | null;
  /** true quando detectou envio imediato em vez de agendamento. */
  immediate_send_detected: boolean;
  /** true quando 05-published.json foi atualizado por este script. */
  published_json_updated: boolean;
}

// ── Config ────────────────────────────────────────────────────────────────────

// #2104: delegado ao helper centralizado em scripts/lib/beehiiv-config.ts
function loadConfig(): Config {
  return loadBeehiivConfig("[verify-scheduled-post]");
}

// ── API ───────────────────────────────────────────────────────────────────────

/**
 * GET /publications/{pubId}/posts/{postId}
 * Retorna o objeto post (campo data).
 * Exportado para testes com fetchFn mockado.
 */
export async function fetchPost(
  cfg: Config,
  postId: string,
  fetchFn: typeof fetch = fetch,
): Promise<BeehiivPost> {
  const url = `${BEEHIIV_API}/publications/${cfg.publicationId}/posts/${postId}`;
  const res = await fetchFn(url, {
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `GET post ${postId}: ${res.status} ${res.statusText} — ${body}`,
    );
  }
  const json = (await res.json()) as { data: BeehiivPost | null };
  if (!json.data) {
    throw new Error(
      `GET post ${postId}: API retornou 200 mas sem objeto data`,
    );
  }
  return json.data;
}

// ── Lógica principal ──────────────────────────────────────────────────────────

/**
 * Verifica o estado pós-Schedule de um post Beehiiv.
 *
 * Exportado para uso em testes unitários com post mockado.
 *
 * @param post        Objeto post da API Beehiiv.
 * @param editionDir  Caminho para `data/editions/{AAMMDD}/` (lê+atualiza 05-published.json).
 * @param now         Timestamp atual (injetável para testes).
 * @returns           VerifyResult com state + flags de diagnóstico.
 */
export function verifyScheduledPost(
  post: BeehiivPost,
  editionDir: string,
  now: Date = new Date(),
): VerifyResult {
  const state = resolveBeehiivState(post, now);

  // Derivar timestamps úteis para o report.
  // #2104: guard > 0 alinhado ao resolveBeehiivState — rejeita null, 0 e negativos.
  const publishDateMs =
    post.publish_date != null && post.publish_date > 0
      ? post.publish_date * 1000
      : null;
  const scheduledAtIso =
    state === "scheduled" && publishDateMs != null
      ? new Date(publishDateMs).toISOString()
      : null;
  const publishedAtIso =
    state === "published" && publishDateMs != null
      ? new Date(publishDateMs).toISOString()
      : null;

  const immediateSendDetected = state === "published";

  let publishedJsonUpdated = false;

  if (immediateSendDetected) {
    // Atualizar 05-published.json — tanto path legado (root) quanto path interno.
    const internalPath = resolve(editionDir, "_internal", "05-published.json");
    const rootPath = resolve(editionDir, "05-published.json");
    const publishedPath = existsSync(internalPath)
      ? internalPath
      : existsSync(rootPath)
        ? rootPath
        : null;

    if (publishedPath) {
      try {
        const parsed = JSON.parse(readFileSync(publishedPath, "utf8")) as unknown;
        // Guard: JSON.parse("null") retorna null; spread de null descarta todos os campos
        // existentes silenciosamente. Tratar arquivo corrompido como {} preservando semântica
        // de "só sobrescrever status + published_at".
        const existing: Record<string, unknown> =
          parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
        const updated = {
          ...existing,
          status: "published",
          published_at: publishedAtIso ?? new Date().toISOString(),
          // Preservar campos existentes — só sobrescrever status + published_at.
        };
        writeFileSync(publishedPath, JSON.stringify(updated, null, 2) + "\n", "utf8");
        publishedJsonUpdated = true;
      } catch (e) {
        process.stderr.write(
          `[verify-scheduled-post] warn: não consegui atualizar ${publishedPath}: ${(e as Error).message}\n`,
        );
      }
    } else {
      process.stderr.write(
        `[verify-scheduled-post] warn: 05-published.json não encontrado em ${editionDir} — não atualizei.\n`,
      );
    }
  }

  return {
    state,
    post_id: post.id,
    scheduled_at: scheduledAtIso,
    published_at: publishedAtIso,
    immediate_send_detected: immediateSendDetected,
    published_json_updated: publishedJsonUpdated,
  };
}

// ── CLI ───────────────────────────────────────────────────────────────────────

/**
 * O agendamento confirmado está num INSTANTE diferente do pedido?
 *
 * Exportada de propósito (#6098): o teste importa ESTA função, não uma cópia
 * da regra. Um teste que reimplementa a lógica passa mesmo quando o script
 * quebra — foi o que aconteceu na 1ª versão, e a sabotagem provou.
 *
 * `undefined` (sem `--expect-scheduled-at`) ⇒ nunca diverge: o caminho
 * manual mantém o comportamento anterior ao #6098.
 *
 * Data impossível de parsear ⇒ nunca diverge. Falhar aqui trocaria um
 * agendamento bom por alarme falso; ausência de comparação possível é
 * silêncio, não acusação.
 */
export type ComparacaoHorario =
  | { veredicto: "sem-checagem" }
  | { veredicto: "confere" }
  | { veredicto: "diverge" }
  | { veredicto: "esperado-invalido"; valor: string };

export function compararHorario(esperado: string | undefined, recebido: string | null): ComparacaoHorario {
  // Ausente DE VERDADE (`undefined`) = caminho manual, sem checagem. Único
  // caso legítimo de silêncio.
  if (esperado === undefined) return { veredicto: "sem-checagem" };

  const p = Date.parse(esperado);
  if (!Number.isFinite(p)) {
    // Presente e impossível de parsear = a substituição do orchestrator
    // quebrou (ex.: `{scheduled_at_iso}` literal). NÃO pode virar
    // "sem checagem" — seria o modo de falha que o guard existe pra impedir,
    // com exit 0 dizendo que deu tudo certo.
    return { veredicto: "esperado-invalido", valor: esperado };
  }

  const r = recebido ? Date.parse(recebido) : Number.NaN;
  // `scheduled` com `scheduled_at` inválido não ocorre hoje (mesmo guard de
  // `publish_date > 0` nos dois lados), mas inventar divergência aqui
  // trocaria um agendamento bom por alarme falso.
  if (!Number.isFinite(r)) return { veredicto: "sem-checagem" };

  return p === r ? { veredicto: "confere" } : { veredicto: "diverge" };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const postId = args.values["post-id"];
  const editionDirRaw = args.values["edition-dir"];

  // Windows fix (#4638, mesma classe do #1401 em validate-gemini-config.ts):
  // process.exit() força libuv shutdown enquanto o fetch agent ainda tem
  // sockets keep-alive abertos, disparando a assertion UV_HANDLE_CLOSING
  // (exit 127/134) mesmo com o JSON de resultado já impresso corretamente.
  // Fix: process.exitCode + return, deixando o event loop drenar sozinho —
  // por isso cada `return` explícito abaixo é necessário (process.exitCode
  // não interrompe o fluxo de controle como process.exit fazia).
  if (!postId) {
    process.stderr.write(
      "Uso: verify-scheduled-post.ts --post-id POST_ID --edition-dir data/editions/{AAMMDD}/\n",
    );
    process.exitCode = 2;
    return;
  }
  if (!editionDirRaw) {
    process.stderr.write(
      "Uso: verify-scheduled-post.ts --post-id POST_ID --edition-dir data/editions/{AAMMDD}/\n",
    );
    process.exitCode = 2;
    return;
  }

  const editionDir = resolve(ROOT, editionDirRaw);
  const cfg = loadConfig();

  let post: BeehiivPost;
  try {
    post = await fetchPost(cfg, postId);
  } catch (e) {
    process.stderr.write(`[verify-scheduled-post] erro API: ${(e as Error).message}\n`);
    process.exitCode = 2;
    return;
  }

  const now = new Date();
  // #6098 — opcional por back-compat: sem ele, o comportamento é o de
  // sempre (só confere `state`). Quem automatiza o clique DEVE passar.
  // `args.values[...]` e NÃO `getArg` (achado P1 do review): `getArg` está
  // `@deprecated` desde o #4573 justamente porque colapsa "flag ausente" e
  // "flag presente mas vazia" no mesmo `""` — a nota de depreciação registra
  // 3 incidentes de produção nascidos disso. Com `getArg`, o guard deste
  // arquivo NUNCA dispararia: ausente vira `""`, `Date.parse("")` é NaN, e o
  // caminho de NaN devolvia "não diverge". O guard existiria no código e não
  // no comportamento.
  const expectScheduledAt = args.values["expect-scheduled-at"];

  const result = verifyScheduledPost(post, editionDir, now);

  // Emitir diagnóstico pra stderr (visível ao top-level e ao editor).
  if (result.immediate_send_detected) {
    process.stderr.write(
      `\n⚠️  ENVIO IMEDIATO DETECTADO — post ${postId} foi publicado agora (${result.published_at}), NÃO agendado.\n` +
        `   O editor clicou em "Publish" (envio imediato) em vez de "Schedule" (agendamento).\n` +
        `   05-published.json ${result.published_json_updated ? "atualizado" : "NÃO atualizado (arquivo ausente)"}.\n` +
        `   Próximo passo obrigatório: npx tsx scripts/refresh-dedup.ts\n` +
        `   (regra "publicação manual requer refresh-dedup" do CLAUDE.md)\n\n`,
    );
  } else if (result.state === "scheduled") {
    // #6098 — quando o clique em Schedule passa a ser AUTOMATIZADO, ninguém
    // lê a data no modal. `state === "scheduled"` deixa de ser suficiente:
    // clicar a opção errada ("Next usual send time" quando o alvo era outro
    // dia/horário) produz um agendado perfeitamente válido, no dia errado.
    //
    // Mesma correção que o #6162 fez no canal Kit: comparar INSTANTES, não
    // só existência. Com clique manual o editor via a data; automatizado,
    // este é o único ponto que vê.
    const cmp = compararHorario(expectScheduledAt, result.scheduled_at);
    if (cmp.veredicto === "esperado-invalido") {
      process.stderr.write(
        `\n⚠️  --expect-scheduled-at INVÁLIDO (${JSON.stringify(cmp.valor)}) — não dá pra comparar.\n` +
          `   Provável substituição quebrada no orchestrator (placeholder literal?).\n` +
          `   O post pode estar agendado no dia errado e isto NÃO foi verificado.\n\n`,
      );
      process.stdout.write(JSON.stringify({ ...result, expected_scheduled_at: cmp.valor }, null, 2) + "\n");
      process.exitCode = 3;
      return;
    }
    if (cmp.veredicto === "diverge") {
        process.stderr.write(
          `\n⚠️  HORÁRIO DIVERGENTE — o post está agendado, mas para ${result.scheduled_at},\n` +
            `   e o esperado era ${expectScheduledAt}.\n` +
            `   Provável opção errada escolhida no modal de Schedule.\n` +
            `   O post NÃO está no ar ainda — corrigir o agendamento no painel Beehiiv.\n\n`,
        );
        process.stdout.write(JSON.stringify({ ...result, expected_scheduled_at: expectScheduledAt }, null, 2) + "\n");
      process.exitCode = 3;
      return;
    }
    process.stderr.write(
      `[verify-scheduled-post] OK — post agendado para ${result.scheduled_at} ✓\n`,
    );
  } else {
    process.stderr.write(
      `[verify-scheduled-post] estado inesperado: ${result.state} (post_id=${postId}, publish_date=${post.publish_date})\n`,
    );
  }

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");

  // Exit codes para consumo pelo playbook/orchestrator:
  //   0 = scheduled (agendado corretamente)
  //   1 = published (envio imediato — requer ação)
  //   2 = unknown/draft ou erro (já tratado acima)
  //   3 = scheduled, mas em horário DIFERENTE do esperado (#6098) — só
  //       possível com --expect-scheduled-at
  if (result.state === "scheduled") {
    process.exitCode = 0;
    return;
  }
  if (result.immediate_send_detected) {
    process.exitCode = 1;
    return;
  }
  process.exitCode = 2;
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`Fatal error: ${(e as Error).message}\n`);
    process.exitCode = 2;
  });
}

/**
 * Atomic read-modify-write for 06-social-published.json (#758).
 * Uses a .lock file to prevent race conditions when LinkedIn (agent) and
 * Facebook (script) publish in parallel.
 *
 * #4125 (item 7): acquireLock/releaseLock extraídos pra ./file-lock.ts —
 * mesmo mecanismo agora reusado por scripts/eia-log-used.ts e
 * scripts/sync-eia-used.ts (data/eia-used.json, mesma classe de race).
 */

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { acquireLock, releaseLock } from "./file-lock.ts";
import { join } from "node:path";

/**
 * #14738: espera máxima pelo lock de `06-social-published.json`. Era o
 * default de 10 s do `file-lock`; com 4 publishers concorrentes gravando
 * entradas uma a uma, 30 s dá folga sem esconder um lock preso por muito
 * tempo.
 */
export const SOCIAL_PUBLISHED_LOCK_TIMEOUT_MS = 30_000;

/**
 * #14738: lock de outro host/namespace de PID com mais que isto de idade é
 * tratado como órfão e reclamado. A seção crítica deste store é só
 * leitura + escrita local do JSON (sem rede, milissegundos), então nenhum
 * dono vivo segura o lock por 15 s. Sem o teto, um `.lock` deixado por um
 * publisher morto noutra chamada do Bash (no `300` cada uma tem namespace de
 * PID próprio, e o `file-lock` não confere pid de outro namespace) derrubava
 * os 4 publishers sociais por timeout (edição 261204). Menor que o timeout
 * acima de propósito: um órfão recém-criado ainda é reclamado dentro da
 * espera.
 */
export const SOCIAL_PUBLISHED_FOREIGN_LOCK_STALE_MS = 15_000;

function acquireSocialPublishedLock(lockPath: string): void {
  acquireLock(lockPath, SOCIAL_PUBLISHED_LOCK_TIMEOUT_MS, {
    foreignHostStaleMs: SOCIAL_PUBLISHED_FOREIGN_LOCK_STALE_MS,
  });
}

/**
 * Entrada canônica de post social na pipeline (#650 Tier C).
 *
 * Status union inclui `"published"` pra cobrir verify-facebook-posts (que
 * promove status quando descobre que post agendado já foi enviado pelo
 * Facebook). Campos platform-específicos (`fb_post_id`, `make_request_id`,
 * `published_at`, `failure_reason`) entram via escape hatch
 * `[key: string]: unknown` — caller pode usar Pick<> ou cast pra subset.
 */
/**
 * Subtipo do post dentro de um destaque. Default `"main"` (post principal).
 * LinkedIn (#595) tem subtipos auxiliares: `comment_diaria` (T+3min, CTA + URL,
 * conta diar.ia.br) e `comment_pixel` (T+8min, opinião pessoal, conta vjpixel).
 * Facebook usa só `main`.
 */
export type PostSubtype = "main" | "comment_diaria" | "comment_pixel" | "post_pixel";

export interface PostEntry {
  platform: string;
  destaque: string;
  /** #595 — subtipo do entry; default "main" pra backward-compat. */
  subtype?: PostSubtype;
  /**
   * #10458 — página do Facebook (`slug` de `publishing.social.facebook.pages`).
   * Ausente = `diaria` (`resolvePostPage`). Só o Facebook grava.
   */
  page?: string;
  url: string | null;
  // #8303 — "skipped": canal deliberadamente pulado ANTES de tentar publicar
  // (ex: LinkedIn sem credencial da API direta pro carrossel semanal —
  // publish-weekly-social.ts). Diferente de "failed" (uma tentativa real
  // falhou) — "skipped" nunca tentou, e o `reason` explica por quê. Evita
  // que o store afirme "scheduled" pra algo que o Worker rejeitou no
  // enqueue, e evita rotular como "failed" algo que não é erro transitório
  // (retry não ajudaria).
  // #11076 — "send_unknown": o envio (threads_publish) foi AMBÍGUO (rede/5xx/2xx
  // sem id) — a Meta pode ter publicado. Terminal: nunca re-tentar sem conferir
  // o perfil. Gravam: publish-threads, verify-social-worker-dispatch (DLQ
  // `send_unknown:`) e a reconciliação de feed (`absent_from_feed:`, #13009).
  // Pulado na retomada de todos os publicadores (RESUME_SKIP_STATUSES, #13074).
  // #12417 — "cancelling": o `--reschedule` do carrossel semanal
  // (publish-weekly-social.ts) vai cancelar este agendamento e gravou a
  // intenção ANTES do 1º DELETE. Estado desconhecido (o DELETE pode ou não ter
  // acontecido): nunca é pulado como "scheduled" — a próxima rodada retoma o
  // cancelamento e reagenda. Só o semanal grava.
  status: "draft" | "scheduled" | "failed" | "published" | "deleted" | "skipped" | "send_unknown" | "cancelling";
  scheduled_at: string | null;
  reason?: string;
  /** Campos platform-specific (fb_post_id, make_request_id, published_at,
   *  failure_reason, etc.) entram via escape hatch. */
  [key: string]: unknown;
}

/**
 * #13074 — status que a retomada (`skip-existing`, o default dos publicadores)
 * nunca refaz: o post existe ou pode existir na rede. `send_unknown` entra
 * porque o envio foi ambíguo (#11076) ou a reconciliação de feed não achou o
 * post (`absent_from_feed:`, #13009) — repostar sem conferir o perfil duplica
 * o post. `published` sem `url` idem. Refazer um desses é escolha explícita do
 * editor (`--retry` no Threads, `--no-skip-existing`/`--force` nos demais).
 * Fonte única para publish-threads, publish-instagram, publish-linkedin,
 * publish-weekly-social e publish-retrospectiva-social.
 */
export const RESUME_SKIP_STATUSES: ReadonlySet<PostEntry["status"]> = new Set<PostEntry["status"]>([
  "draft",
  "scheduled",
  "published",
  "send_unknown",
]);

/**
 * Resolve subtype com default "main" (#595 backward-compat). Entries gravadas
 * antes da extensão de schema não têm o field — tratamos como `main`.
 */
export function resolveSubtype(p: Pick<PostEntry, "subtype">): PostSubtype {
  return p.subtype ?? "main";
}

/**
 * #10458: página do Facebook default — a única que existia antes da lista de
 * páginas (`scripts/lib/facebook-pages.ts`, que re-exporta isto). Mora aqui
 * (e não lá) pra o store não puxar o grafo de imports do helper.
 */
export const DEFAULT_FACEBOOK_PAGE_SLUG = "diaria";

/**
 * #10458: página de uma entrada — sem `page` = `diaria`, então edições
 * publicadas antes da lista de páginas seguem válidas. Pras outras
 * plataformas o campo nunca é gravado e as duas pontas resolvem igual.
 */
export function resolvePostPage(entry: { page?: unknown }): string {
  return typeof entry.page === "string" && entry.page ? entry.page : DEFAULT_FACEBOOK_PAGE_SLUG;
}

export interface SocialPublished {
  posts: PostEntry[];
}

/**
 * Atomically appends one or more posts to 06-social-published.json.
 * Uses a .lock file to serialize concurrent writes from parallel publishers.
 *
 * @param publishedPath  Absolute path to 06-social-published.json
 * @param posts          Posts to append ((platform, destaque, subtype, page) uniqueness enforced — #10458)
 */
export function appendSocialPosts(publishedPath: string, posts: PostEntry[]): void {
  if (posts.length === 0) return;
  const lockPath = publishedPath + ".lock";

  acquireSocialPublishedLock(lockPath);
  try {
    const current: SocialPublished = existsSync(publishedPath)
      ? JSON.parse(readFileSync(publishedPath, "utf8"))
      : { posts: [] };

    for (const post of posts) {
      // Upsert: replace existing entry with same (platform, destaque, subtype),
      // or append. Subtype defaulta a "main" pra backward-compat com entries
      // antigas (pré-#595) que não tinham o field.
      // #10458: `page` entra na chave (Facebook em mais de uma página) —
      // entrada sem `page` é a página default (`diaria`), então upsert de uma
      // entrada nova `page: "diaria"` substitui a antiga sem o campo.
      const postSubtype = resolveSubtype(post);
      const postPage = resolvePostPage(post);
      const idx = current.posts.findIndex(
        (p) =>
          p.platform === post.platform &&
          p.destaque === post.destaque &&
          resolveSubtype(p) === postSubtype &&
          resolvePostPage(p) === postPage,
      );
      if (idx >= 0) {
        current.posts[idx] = post;
      } else {
        current.posts.push(post);
      }
    }

    const tmpPath = publishedPath + ".tmp";
    writeFileSync(tmpPath, JSON.stringify(current, null, 2) + "\n", "utf8");
    renameSync(tmpPath, publishedPath);
  } finally {
    releaseLock(lockPath);
  }
}

/**
 * #16582: regravação de um `send_unknown` sem `--carousel-format` mantém o
 * formato que o registro já tinha (o upsert troca a entry inteira).
 */
export function keepSentCarouselFormat(publishedPath: string, entry: PostEntry): PostEntry {
  if (entry.carousel_format || !existsSync(publishedPath)) return entry;
  const prior = readSocialPublished(publishedPath).posts.find(
    (p) => p.platform === entry.platform && p.destaque === entry.destaque && p.status === "send_unknown",
  );
  return prior?.carousel_format ? { ...entry, carousel_format: prior.carousel_format } : entry;
}

/**
 * #17796: post entregue ao editor para postar à mão (`--manual` nos `append-*`).
 * `list_posts` da Buffer não o enxerga, então a ausência lá não libera `failed`.
 * O texto do `reason` só vale para entrada gravada antes do campo; casa frouxo
 * porque o erro seguro aqui é perguntar ao editor.
 */
export function isHandedToEditor(entry: PostEntry): boolean {
  return entry.manual === true || /entregue\s+(ao|para\s+o)\s+editor/i.test(String(entry.reason ?? ""));
}

/**
 * #17796: regravar `send_unknown` sem `--manual` ("agendei") não pode apagar a
 * marca. Outro status encerra a entrega: `failed` libera um novo envio.
 */
export function keepManualFlag(publishedPath: string, entry: PostEntry): PostEntry {
  if (entry.status !== "send_unknown" || entry.manual || !existsSync(publishedPath)) return entry;
  const held = readSocialPublished(publishedPath).posts.some(
    (p) => p.platform === entry.platform && p.destaque === entry.destaque && p.status === "send_unknown" && isHandedToEditor(p),
  );
  return held ? { ...entry, manual: true } : entry;
}

/**
 * Reescreve a lista de posts sob o mesmo lock do append (#12375): `transform`
 * recebe os posts atuais e devolve a lista nova (remover/marcar entradas, o
 * que o upsert de `appendSocialPosts` não faz). Arquivo ausente = lista vazia.
 */
export function rewriteSocialPosts(publishedPath: string, transform: (posts: PostEntry[]) => PostEntry[]): void {
  const lockPath = publishedPath + ".lock";
  acquireSocialPublishedLock(lockPath);
  try {
    const current: SocialPublished = existsSync(publishedPath)
      ? JSON.parse(readFileSync(publishedPath, "utf8"))
      : { posts: [] };
    const next: SocialPublished = { ...current, posts: transform(current.posts ?? []) };
    const tmpPath = publishedPath + ".tmp";
    writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
    renameSync(tmpPath, publishedPath);
  } finally {
    releaseLock(lockPath);
  }
}

/**
 * #16431: grava o resultado de um reconciliador sem apagar o que outro
 * processo gravou enquanto ele consultava a rede. `before` é a lista que o
 * reconciliador leu, `after` a que ele devolveu (mesma ordem e tamanho).
 * O arquivo é relido DENTRO do lock e só as entradas que o reconciliador
 * mudou são trocadas, e só se ainda estiverem como ele as leu. Entrada que
 * mudou no meio fica como está no disco e volta em `skipped`: a próxima
 * reconciliação a reavalia. Arquivo que sumiu no meio NÃO é recriado: um
 * `posts: []` faria a retomada da Etapa 5 repostar o que já está agendado.
 */
export function applyReconciledPosts(
  publishedPath: string,
  before: readonly PostEntry[],
  after: readonly PostEntry[],
): { applied: number; skipped: PostEntry[] } {
  const pending = before.flatMap((old, i) => {
    const next = after[i];
    return JSON.stringify(old) === JSON.stringify(next) ? [] : [{ was: JSON.stringify(old), next }];
  });
  const skipped: PostEntry[] = [];
  let applied = 0;
  if (pending.length === 0) return { applied, skipped };
  const lockPath = publishedPath + ".lock";
  acquireSocialPublishedLock(lockPath);
  try {
    if (!existsSync(publishedPath)) {
      console.warn(
        `[social-published] AVISO: ${publishedPath} sumiu durante a reconciliação; NADA foi gravado. ` +
          "Recupere o arquivo antes de retomar a publicação, para não duplicar post já agendado.",
      );
      return { applied, skipped: pending.map((p) => p.next) };
    }
    const current: SocialPublished = JSON.parse(readFileSync(publishedPath, "utf8"));
    const posts = [...(current.posts ?? [])];
    const used = new Set<number>();
    for (const { was, next } of pending) {
      const i = posts.findIndex((p, at) => !used.has(at) && JSON.stringify(p) === was);
      if (i < 0) {
        skipped.push(next);
        continue;
      }
      used.add(i);
      posts[i] = next;
      applied++;
    }
    const tmpPath = publishedPath + ".tmp";
    writeFileSync(tmpPath, JSON.stringify({ ...current, posts }, null, 2) + "\n", "utf8");
    renameSync(tmpPath, publishedPath);
  } finally {
    releaseLock(lockPath);
  }
  return { applied, skipped };
}

/**
 * Reads the current state of 06-social-published.json under lock.
 * Use this instead of a plain readFileSync when you also intend to write.
 */
export function readSocialPublished(publishedPath: string): SocialPublished {
  if (!existsSync(publishedPath)) return { posts: [] };
  return JSON.parse(readFileSync(publishedPath, "utf8"));
}

/** #16582: IDs do Short do vídeo do destaque registrado na edição (`platform: "youtube"`). */
export function destaqueShortIds(editionDir: string): string[] {
  return readSocialPublished(join(editionDir, "_internal", "06-social-published.json")).posts.flatMap((p) =>
    p.platform === "youtube" && typeof p.youtube_video_id === "string" ? [p.youtube_video_id] : [],
  );
}

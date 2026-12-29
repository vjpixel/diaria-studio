import { loadDivulgacaoGrid, planDivulgacao } from "./divulgacao-slot-planner.ts";
/**
 * scripts/publish-retrospectiva-social.ts (#9500, #9508)
 *
 * Posts PÚBLICOS de chamada da Retrospectiva do Mês em
 * `/diaria-mensal-apoiadores`: desde o #9508, **3 posts por rede, um por
 * história** (DESTAQUE 1/2/3 do `draft.md`), no formato dos destaques
 * diários. Adaptador fino sobre os MESMOS clientes dos publicadores da Etapa 5
 * da diária — nenhum publicador foi alterado nem reimplementado:
 *
 *   | canal             | formato                                  | via |
 *   |-------------------|------------------------------------------|-----|
 *   | `linkedin_pagina` | documento PDF dos 5 slides + texto (#12584; fallback carrossel → capa 4:5) | `dispatchEntry` (`publish-linkedin.ts`), Worker, `allowImmediateFallback: false` e SEM URL do Make (o `make_now` falha em vez de publicar na hora) |
 *   | `facebook`        | imagem (capa 4:5) + texto                | `dispatchFacebookCarousel` (`publish-facebook.ts`, retry sem duplicar #14170), agendamento nativo da Graph API, 1 foto |
 *   | `instagram`       | carrossel de 5 (capa + 3 parágrafos + CTA) | `postToWorkerQueue` com `image_urls` e `idempotency_key` (#6005 Parte B, #14242) |
 *   | `threads`         | carrossel de 5                           | `postToWorkerQueue` com `image_urls` e `idempotency_key` (#6095, #14242) |
 *   | `x`               | até 4 imagens (capa + 3 parágrafos, sem o CTA — #8202) | **não despacha**: devolve o payload da mutation `createPost` do Buffer, que só o top-level alcança (MCP); o registro vem depois via `append-twitter-published.ts` + `mark-retrospectiva-channel.ts --channel x:dN` |
 *
 * Por que não rodar os CLIs da diária: eles exigem diretório de edição e
 * INJETAM a linha de canal com a URL da edição (`injectChannelLine`) — aqui
 * a URL da edição não existe, e o CTA é a linha da página da retrospectiva do
 * ciclo (#11802; até então, o apoia.se, #9474). Até o #9508 a página LinkedIn tinha 1 post
 * único, em script próprio — ver "Post ÚNICO legado" abaixo.
 *
 * ## Texto, imagens, agenda
 *
 * - Texto (`lib/mensal/retrospectiva-social.ts`): `divulgacao/d{N}.md` (3
 *   parágrafos — slides + corpo da legenda de LinkedIn/Facebook/Instagram, com
 *   a linha longa de CTA somada aqui) e `divulgacao/d{N}-curto.md` (Threads/X).
 *   Recusado ANTES de qualquer dispatch se algo falhar.
 * - Imagens (`lib/mensal/retrospectiva-cards.ts`): capa 4:5 + 4 slides
 *   gerados localmente em `divulgacao/` e subidos pro KV (só fora do
 *   `--dry-run`, só depois do pré-voo).
 * - Agenda (`resolveRetrospectivaPostScheduledAts`, decisão do editor): dia
 *   D+1 do envio do e-mail, nos horários da diária (`fallback_schedule` do
 *   config, #10305) em ordem crescente por história (#14080) — história 1 às
 *   12:00, 2 às 18:00, 3 às 21:00 BRT — com as 5 redes NO MESMO horário
 *   (preferência; o planner do #10819 move por rede e
 *   `planRetrospectivaPostSchedule` mantém a ordem 1 < 2 < 3). Por isso o dia
 *   não pode ter edição diária agendada: post vivo no store da diária desse
 *   dia (`editionDir(AAMMDD)/_internal/06-social-published.json`, ou seja `data/editions/{AAMM}/{AAMMDD}/`) barra o
 *   pré-voo; dia útil sem edição (ainda) vira aviso.
 *
 * ## Idempotência
 *
 * State por post (`divulgacao-published.json`, chave `{canal}:d{N}`): `done`
 * sem `--force` pula. 2º guard: store por história
 * `_internal/divulgacao-social-d{N}-published.json` (um por história porque o
 * store faz upsert por plataforma+destaque, e o Worker só aceita
 * `especial-{letras}` como destaque) — post vivo ali pula mesmo com o state
 * sem registro. `--force` sobre post vivo: LinkedIn/Instagram/Threads cancelam
 * a entry antiga na fila do Worker ANTES de reenviar; Facebook/X exigem que o
 * editor remova o anterior na rede e confirme com `--old-cancelled canal[:dN]`.
 *
 * ## Post do Worker que caiu na DLQ (#14860)
 *
 * Antes de decidir o que despachar, os posts de LinkedIn/Instagram/Threads com
 * entry `scheduled` no store são conferidos contra o `GET /dlq` do Worker
 * (só leitura). Entry na DLQ vira `failed` no store (com o `last_error` em
 * `failure_reason`) e no state, e o post sai de novo SEM `--force` e sem
 * DELETE da entry antiga (que já saiu da fila). `send_unknown:` na DLQ vira
 * `send_unknown` (o post pode ter saído: segue vivo, nada reenviado). Os
 * reconciliados saem em `dlq_reconciled`, em `warnings` e no run-log. No
 * `--dry-run` a reconciliação vale só em memória (nada gravado). Worker
 * inacessível ou sem credencial: aviso, e o comportamento de antes (nunca
 * supõe DLQ).
 *
 * ## Facebook em mais de uma página (#10458)
 *
 * O Facebook publica em CADA página habilitada de
 * `publishing.social.facebook.pages` (decisão do editor, 19/10/2026 — igual ao
 * weekly e ao "É IA?"). Tudo que era por post vira por (post × página): state
 * (`facebook:d{N}` pra `diaria`, compat; `facebook@{página}:d{N}` pras
 * outras), store (entrada com `page`; chave de upsert inclui a página),
 * `--skip`/`--force`/`--old-cancelled` (`facebook`/`facebook:dN` = todas as
 * páginas; `facebook@{página}[:dN]` = só ela). Página desligada é pulada sem
 * ruído; página não-default sem credencial falha só ela (a default sem
 * credencial segue barrando o pré-voo). O texto ganha a tag `utm_content` da
 * página (`applyFacebookPageUtm`).
 *
 * ## Post ÚNICO legado da página LinkedIn (#9474)
 *
 * O ciclo 2609-10 já tem o post único da página agendado no Worker
 * (`_internal/divulgacao-linkedin-published.json`). Enquanto ele estiver
 * vivo e algum post da página estiver pedido, o pré-voo INTEIRO é recusado
 * (tudo-ou-nada: sairiam 4 na página). `--replace-linkedin-single` cancela a entry no Worker (DELETE
 * /queue/:key) antes de despachar os 3 novos, marca o store legado como
 * `deleted` e o canal `linkedin_pagina` (sem sufixo) como `pending`. Se a
 * entry já saiu da fila (provavelmente publicada), os 3 seguem mesmo assim e
 * o resultado avisa (`legacy_linkedin.action = "already-gone"`). O post único
 * do #9500 nas outras redes (`_internal/divulgacao-social-published.json`)
 * não tem cancelamento por script: vivo, também recusa o pré-voo.
 *
 * Antecedência: o pré-voo exige ≥10 min e a checagem se repete post a post
 * logo antes do dispatch (a geração/upload das imagens e o envio em série
 * levam minutos) — horário vencido vira `failed`, nunca post imediato.
 *
 * Uso:
 *   npx tsx scripts/publish-retrospectiva-social.ts --cycle 2609-10 \
 *     [--skip linkedin,facebook,instagram:d2,...] [--force canal[:dN][,...]] [--old-cancelled facebook:d1,x] \
 *     [--replace-linkedin-single] [--base-date AAAA-MM-DD] [--at ISO] [--dry-run] \
 *     [--linkedin-format document|image]   # #12584: default documento PDF; `image` = capa única
 *
 * Exit: 0 = ok; 1 = post falhou, reconciliação não rodou, ou texto/agenda
 * recusados (nada despachado); 2 = uso.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { appendSocialPosts, readSocialPublished, isHandedToEditor, RESUME_SKIP_STATUSES, type PostEntry, type SocialPublished } from "./lib/social-published-store.ts";
import {
  deleteFromWorkerQueue,
  resolveSocialWorkerToken,
  resolveSocialWorkerUrl,
} from "./lib/worker-queue-client.ts";
import { dailyWorkerEnqueueFailure, enqueueDailyWorkerPost, type DailyWorkerEnqueueOptions } from "./lib/daily-worker-enqueue.ts"; // #14242, #14251
import { dispatchFacebookCarousel, facebookOutcomeEntry, validateScheduledTime } from "./publish-facebook.ts"; // #14170
import {
  DEFAULT_FACEBOOK_PAGE_SLUG,
  applyFacebookPageUtm,
  enabledFacebookPages,
  loadResolvedFacebookPages,
  resolvePostPage,
} from "./lib/facebook-pages.ts"; // #10458
import {
  alarmLinkedInDocumentFallbacks,
  defaultLinkedInPdfUploader,
  dispatchEntry,
  type DispatchContext,
  type DispatchInput,
  type LinkedInDocumentPlan,
  type LinkedInPdfUploaderConfig,
} from "./publish-linkedin.ts";
import {
  prepareLinkedInCarouselDocument,
  retrospectivaLinkedInIdempotencyKey,
  type LinkedInPdfUploader,
} from "./lib/linkedin-daily-document.ts"; // #12584 item 5 — documento PDF na página LinkedIn
import {
  verifyWorkerDispatch,
  formatVerifySummary,
  fetchWorkerDlq,
  buildDlqIndex,
  findDlqItem,
  reconcileWorkerEntry,
  type DlqIndex,
} from "./verify-social-worker-dispatch.ts";
import { WORKER_DESTAQUE_RE } from "./lib/shared/linkedin-worker-destaque.ts";
import { TWITTER_IMAGE_LIMIT } from "./prep-twitter-posts.ts";
import { decideChannelAction, buildDoneChannelState, buildFailedChannelState, withChannelState } from "./lib/artigo-especial-state.ts";
import { parseArgs, isMainModule, refuseDryRunValue, getStringArg } from "./lib/cli-args.ts";
import { assertBrandSerifAvailable } from "./lib/shared/assert-brand-font.ts";
import { monthlyDir, requireMonthlyCycleArg } from "./lib/mensal/monthly-paths.ts";
import { uploadMonthlyImage } from "./lib/mensal/monthly-image-upload.ts";
import { extractDestaqueTitle } from "./lib/mensal/monthly-apoiadores-kit-render.ts";
import { resolveMonthlySendSchedule, type MonthlySendScheduleConfig } from "./lib/mensal/monthly-send-schedule.ts";
import {
  orderRetrospectivaScheduleByHistoria,
  resolveRetrospectivaBaseDate,
  resolveRetrospectivaPostScheduledAts,
  resolveRetrospectivaScheduledAts,
  type RetrospectivaPostSchedule,
} from "./lib/mensal/retrospectiva-schedule.ts";
import {
  RETROSPECTIVA_HISTORIAS,
  RETROSPECTIVA_POST_CHANNELS,
  RETROSPECTIVA_POST_KEYS,
  contentMonthLabel,
  parseRetrospectivaSkip,
  retrospectivaPostKey,
  retrospectivaDivulgacaoStatePath,
  readRetrospectivaDivulgacaoState,
  retrospectivaFacebookPageSlug,
  retrospectivaFacebookPageTarget,
  retrospectivaFacebookStateKey,
  writeRetrospectivaDivulgacaoState,
  type RetrospectivaDivulgacaoState,
  type RetrospectivaFacebookPageKey,
  type RetrospectivaHistoria,
  type RetrospectivaPostChannel,
  type RetrospectivaPostKey,
  type RetrospectivaStateKey,
} from "./lib/mensal/retrospectiva-divulgacao.ts";
import {
  RETROSPECTIVA_SOCIAL_PLATFORM,
  isShortChannel,
  retrospectivaHistoriaBodyProblems,
  retrospectivaHistoriaFiles,
  retrospectivaPostText,
  retrospectivaPostTextFile,
  retrospectivaSocialPostProblems,
} from "./lib/mensal/retrospectiva-social.ts";
import {
  RETROSPECTIVA_CARD_SLOTS,
  renderRetrospectivaCards,
  retrospectivaCoverFontSize,
  retrospectivaCoverTitleFits,
  retrospectivaCardPaths,
  retrospectivaCarouselCoverPath,
  retrospectivaSwipeCarousel,
  type RetrospectivaCardSet,
} from "./lib/mensal/retrospectiva-cards.ts";
import {
  buildRetrospectivaSocialHtml,
  type RetrospectivaPreviewHistoria,
  type RetrospectivaPreviewInput,
} from "./render-social-html.ts"; // #11800: gate no artefato Social Preview
import { logEvent } from "./lib/run-log.ts";
import { editionDir } from "./lib/edition-paths.ts";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * `destaque` no store e no Worker — `especial-{sufixo}` é o único namespace do
 * Worker publicado sem semântica alheia (`d[123]`/`um` e `weekly-*` são da
 * diária e do semanal; `eia-*` saiu no #10766). Ampliar o regex exigiria deploy.
 */
export const RETROSPECTIVA_SOCIAL_DESTAQUE = "especial-retrospectiva";

/** Store do post ÚNICO da página LinkedIn (#9474) — legado, só lido/cancelado. */
export const LEGACY_LINKEDIN_PUBLISHED_FILENAME = "divulgacao-linkedin-published.json";

/** Store do post ÚNICO de Facebook/Instagram/Threads/X (#9500) — legado, só lido (post vivo ali barra o pré-voo). */
export const LEGACY_SOCIAL_PUBLISHED_FILENAME = "divulgacao-social-published.json";

/** Piso de antecedência: a Graph API do Facebook recusa agendamento a menos de 10 min. */
const MIN_LEAD_MS = 10 * 60 * 1000;

/** Redes que agendam pelo Worker (`/queue`) — cancelável por DELETE e reconciliável. */
const WORKER_CHANNELS = new Set<RetrospectivaPostChannel>(["linkedin_pagina", "instagram", "threads"]);

/** Store de dispatch de uma história. */
export function retrospectivaSocialPublishedPath(cycleDir: string, h: RetrospectivaHistoria): string {
  return resolve(cycleDir, "_internal", `divulgacao-social-${h}-published.json`);
}

export interface SocialDispatchInput {
  historia: RetrospectivaHistoria;
  text: string;
  /** Ordem do formato da rede (ver `imageUrlsFor`): 1 (capa), 5 (carrossel). */
  imageUrls: string[];
  /** #12584 item 5 — os 5 slides da história (capa → p1 → p2 → p3 → CTA), em
   *  toda rede: a página LinkedIn os encaderna no documento PDF. */
  carouselUrls: string[];
  scheduledAt: string;
}

export interface SocialDispatchers {
  /** Página LinkedIn — `dispatchEntry` grava o store sozinho; `publishedPath` = store da história. */
  linkedin: (i: SocialDispatchInput, publishedPath: string) => Promise<PostEntry>;
  /** #10458: uma chamada por página habilitada; `page` = slug (o caller escolhe a credencial). */
  facebook: (i: SocialDispatchInput, page: string) => Promise<PostEntry>;
  worker: (channel: "instagram" | "threads", i: SocialDispatchInput) => Promise<PostEntry>;
  /** Remove da fila do Worker um post anterior (`deleteFromWorkerQueue`). */
  cancelWorker: (key: string) => Promise<{ alreadyGone: boolean }>;
}

/** Payload da mutation `createPost` do Buffer pro top-level (o MCP não é alcançável de script). */
export interface XBufferPayload {
  historia: RetrospectivaHistoria;
  channelId: string;
  text: string;
  dueAt: string;
  /** Capa + 3 parágrafos (≤ `TWITTER_IMAGE_LIMIT`), nunca o slide de CTA. */
  images: Array<{ url: string; altText: string }>;
  /** `--dry-run`: as imagens existem localmente, mas as URLs só nascem no upload do envio. */
  imagePendingUpload: boolean;
  publishedPath: string;
  destaque: string;
}

/** Imagens de uma história: URLs públicas, ou paths locais no `--dry-run` (`pendingUpload`). */
export interface HistoriaImages {
  cards: RetrospectivaCardSet;
  pendingUpload: boolean;
}

/**
 * #10458: página Facebook em que a Retrospectiva publica. `missing` = motivo
 * de credencial ausente: o post DESSA página vira `failed` (isolado, nunca
 * barra o pré-voo das outras redes/páginas). A página default sem credencial
 * segue barrando o pré-voo inteiro via `missingCredentials.facebook`, como
 * antes do #10458.
 */
export interface RetrospectivaFacebookPage {
  slug: string;
  /** Tag `utm_content` da página (`facebook-pages.ts`); `null`/ausente = texto intacto. */
  utmContent?: string | null;
  missing?: string | null;
}

/** Default (sem `facebookPages`): só a página `diaria`, sem tag — o comportamento pré-#10458. */
const DEFAULT_RETROSPECTIVA_FB_PAGES: readonly RetrospectivaFacebookPage[] = [{ slug: DEFAULT_FACEBOOK_PAGE_SLUG, utmContent: null }];

/** `page` só nos resultados do Facebook (#10458). */
type Base = { key: RetrospectivaPostKey; channel: RetrospectivaPostChannel; historia: RetrospectivaHistoria; page?: string };
export type SocialPostResult =
  | (Base & { action: "skipped"; reason: string })
  | (Base & { action: "dry-run"; scheduledAt: string; images: string[]; text: string })
  | (Base & { action: "dispatched"; entry: PostEntry })
  | (Base & { action: "failed"; reason: string })
  | (Base & { channel: "x"; action: "x-payload"; payload: XBufferPayload });

export type LegacyLinkedinResult =
  | { action: "none" }
  | { action: "would-cancel" | "cancelled" | "already-gone"; key: string; scheduledAt: string | null }
  | { action: "failed"; key: string; reason: string };

export interface RunRetrospectivaSocialOptions {
  cycle: string;
  cycleDir: string;
  /** Posts pedidos (todos menos `--skip`). */
  posts: readonly RetrospectivaPostKey[];
  /** Textos de cada história (`d{N}.md` e `d{N}-curto.md`); ausente = recusado no pré-voo. */
  texts: Partial<Record<RetrospectivaHistoria, { corpo?: string; curto?: string }>>;
  /** Título da história (capa) — do `draft.md`. */
  titles: Partial<Record<RetrospectivaHistoria, string | null>>;
  /** Agenda — resolvida só se algum post tiver trabalho (com tudo `done`, uma `--base-date` antiga não deve abortar). */
  resolveScheduledAts: (active?: readonly RetrospectivaPostKey[]) => RetrospectivaPostSchedule | Promise<RetrospectivaPostSchedule>;
  /** Gera (e fora do dry-run sobe) as imagens das histórias pedidas. Chamado só depois do pré-voo. */
  prepareImages: (historias: RetrospectivaHistoria[]) => Promise<Partial<Record<RetrospectivaHistoria, HistoriaImages>>>;
  /** `facebook:d{N}` = todas as páginas; `facebook@{slug}:d{N}` = só aquela (#10458). */
  force: ReadonlySet<RetrospectivaPostKey | RetrospectivaFacebookPageKey>;
  /** `--old-cancelled`: o editor já removeu na rede o post anterior (Facebook/X) — destrava o `--force` sobre post vivo. Mesmos alvos do `force`. */
  oldCancelled?: ReadonlySet<RetrospectivaPostKey | RetrospectivaFacebookPageKey>;
  /** #10458: páginas Facebook habilitadas, em ordem. Ausente = só `diaria`; vazia = Facebook pulado. */
  facebookPages?: readonly RetrospectivaFacebookPage[];
  /** #10458: `--skip facebook@{slug}[:dN]` — alvos de página pulados (o post das outras páginas segue). */
  skipFacebookPages?: ReadonlySet<RetrospectivaFacebookPageKey>;
  /** `--replace-linkedin-single`: cancela o post único legado da página antes dos 3 novos. */
  replaceLinkedinSingle?: boolean;
  dryRun: boolean;
  dispatchers: SocialDispatchers;
  /** Rede desligada por config (`publishing.social.{canal}.enabled: false`) → motivo. */
  disabled: Partial<Record<RetrospectivaPostChannel, string>>;
  /** Buffer `channelId` do X (`publishing.social.twitter.buffer_channel_id`). */
  xChannelId: string | null;
  /** Credencial/Worker ausente por rede → motivo (checado só fora do dry-run). */
  missingCredentials: Partial<Record<RetrospectivaPostChannel, string>>;
  verifyWorker?: (published: SocialPublished) => Promise<{ updated: SocialPublished; changes: number; inQueue?: number }>;
  /**
   * #14860 — itens do `GET /dlq` do Worker (só leitura), pra reconciliar ANTES
   * do dispatch os posts do Worker que o store dá como `scheduled`. Ausente =
   * nenhuma reconciliação (testes antigos); lançar = Worker inacessível ou sem
   * credencial (aviso, comportamento de antes).
   */
  fetchWorkerDlq?: () => Promise<ReadonlyArray<{ key: string; last_error?: unknown }>>;
  /** #14860 — escrita da reconciliação pré-dispatch (store da história, state). Ausente = disco; injetável pra testar falha parcial. */
  dlqReconcileWriters?: {
    store: (path: string, published: SocialPublished) => void;
    state: (path: string, state: RetrospectivaDivulgacaoState) => void;
  };
  now?: number;
  /** Relógio da re-checagem de antecedência por post (default: `now` fixo, senão `Date.now`). */
  clock?: () => number;
  /**
   * Edição diária do dia alvo (`AAMMDD`): a pasta existe? quantos posts
   * sociais agendados/publicados no store dela? Post vivo barra o pré-voo
   * (mesmos slots). Ausente = nenhuma checagem (só testes).
   */
  dailyEditionCheck?: (aammdd: string) => { dirExists: boolean; livePosts: number };
  /**
   * Canais cujo horário saiu do planner #10819 (a grade inclui o store da
   * diária, então o espaçamento de 2 h já os separa dos posts diários): a
   * edição diária no dia não barra estes. Ausente = LinkedIn/Instagram/Threads
   * (o caller que não planeja Facebook/X mantém a recusa para eles).
   */
  plannedChannels?: ReadonlySet<RetrospectivaPostChannel>;
}

const DEFAULT_PLANNED_CHANNELS: ReadonlySet<RetrospectivaPostChannel> = new Set<RetrospectivaPostChannel>(["linkedin_pagina", "instagram", "threads"]);

/** #14860 — post do Worker que o store dava como agendado e o Worker tem na DLQ. */
export interface DlqReconciledPost {
  key: RetrospectivaPostKey;
  workerQueueKey: string;
  /** `failed` = retentável sem `--force`; `send_unknown` = o post pode ter saído (nada reenviado). */
  status: "failed" | "send_unknown";
  reason: string;
  /** Store e state gravados (`false` no `--dry-run`, ou se a escrita falhou). */
  persisted: boolean;
}

export interface RunRetrospectivaSocialResult {
  results: SocialPostResult[];
  /** #14860 — posts reconciliados contra a DLQ antes do dispatch. */
  dlqReconciled: DlqReconciledPost[];
  legacyLinkedin: LegacyLinkedinResult;
  /** Avisos que não barram (ex: dia útil sem edição diária ainda — #9508). */
  warnings: string[];
  /** A reconciliação com o Worker não rodou ou não confirmou — os posts estão na fila, sem confirmação (caller sai != 0). */
  verifyError: string | null;
  /** Post despachado cujo state não foi gravado (o store segura a reexecução; caller sai != 0). */
  stateWriteErrors: string[];
}

/** Pura: separa a chave `{canal}:d{N}`. */
export function splitPostKey(key: RetrospectivaPostKey): { channel: RetrospectivaPostChannel; historia: RetrospectivaHistoria } {
  const [channel, historia] = key.split(":") as [RetrospectivaPostChannel, RetrospectivaHistoria];
  return { channel, historia };
}

/**
 * Pura: post vivo (agendado/publicado) de uma rede no store da história — 2º
 * guard de idempotência, igual ao do LinkedIn do #9474. `page` (#10458, só
 * Facebook): restringe à página (entrada sem `page` = `diaria`); ausente =
 * qualquer página.
 */
export function findLiveSocialDispatch(published: SocialPublished, channel: RetrospectivaPostChannel, page?: string): PostEntry | null {
  const platform = RETROSPECTIVA_SOCIAL_PLATFORM[channel];
  return (
    published.posts.find(
      (p) =>
        p.platform === platform &&
        p.destaque === RETROSPECTIVA_SOCIAL_DESTAQUE &&
        // #13074: `send_unknown` (envio ambíguo ou ausente do feed) também é vivo.
        RESUME_SKIP_STATUSES.has(p.status) &&
        (page === undefined || channel !== "facebook" || resolvePostPage(p) === page),
    ) ?? null
  );
}

/**
 * Unidade de dispatch: um post lógico (`{rede}:d{N}`) numa página (#10458).
 * Fora do Facebook, `page` é `null` e `stateKey`/`label` = `key`. No
 * Facebook, `stateKey` é a chave de compat (`facebook:d{N}` pra `diaria`) e
 * `label` o alvo que o editor passa no CLI pra mirar a página.
 */
interface DispatchUnit {
  key: RetrospectivaPostKey;
  channel: RetrospectivaPostChannel;
  historia: RetrospectivaHistoria;
  page: RetrospectivaFacebookPage | null;
  /** `facebook@{slug}:d{N}` — `null` fora do Facebook. */
  target: RetrospectivaFacebookPageKey | null;
  stateKey: RetrospectivaStateKey;
  /** Rótulo em mensagens: a chave de sempre, ou o alvo da página não-default. */
  label: string;
}

/** Pura: unidades de um post lógico — uma por página habilitada no Facebook, uma só nas outras redes. */
export function dispatchUnitsFor(key: RetrospectivaPostKey, pages: readonly RetrospectivaFacebookPage[]): DispatchUnit[] {
  const { channel, historia } = splitPostKey(key);
  if (channel !== "facebook") return [{ key, channel, historia, page: null, target: null, stateKey: key, label: key }];
  return pages.map((page) => {
    const target = retrospectivaFacebookPageTarget(page.slug, historia);
    const stateKey = retrospectivaFacebookStateKey(page.slug, historia);
    return { key, channel, historia, page, target, stateKey, label: stateKey };
  });
}

/**
 * Pura (#9510): a entrada do store da DIÁRIA conta como post vivo (que ocupa o
 * slot)? Tudo que não é `failed`/`deleted`/`skipped` — o LinkedIn grava
 * `status: "draft"` em posts que de fato saem (fallback Make, `make_now`) —,
 * exceto dry-run (`reason` "dry-run…") e draft roteado a outro destino sem
 * `make_request_id` (não saiu).
 */
export function isLiveDailyPost(p: PostEntry): boolean {
  if (p.status === "failed" || p.status === "deleted" || p.status === "skipped") return false;
  if (typeof p.reason === "string" && p.reason.startsWith("dry-run")) return false;
  if (p.status === "draft") {
    const routedElsewhere = p.route !== undefined && p.route !== null && p.route !== "none";
    if (routedElsewhere && (p.make_request_id === undefined || p.make_request_id === null)) return false;
  }
  return true;
}

/** Pura: o post ÚNICO legado da página LinkedIn ainda agendado (cancelável) no store do #9474, ou `null`. */
export function findLegacyLinkedinSingle(published: SocialPublished): PostEntry | null {
  return (
    published.posts.find(
      (p) =>
        p.platform === "linkedin" &&
        p.destaque === RETROSPECTIVA_SOCIAL_DESTAQUE &&
        p.status === "scheduled" &&
        typeof p.worker_queue_key === "string",
    ) ?? null
  );
}

/**
 * #14242 — chave idempotente do post da Retrospectiva no Instagram/Threads
 * (uma por ciclo, história e rede): `{canal}-retrospectiva:{ciclo}:{história}:main`.
 * As 3 histórias usam o mesmo `destaque` (`especial-retrospectiva`), então a
 * história entra na chave (mesma regra de `retrospectivaLinkedInIdempotencyKey`).
 */
export function retrospectivaWorkerQueueIdempotencyKey(
  channel: "instagram" | "threads",
  cycle: string,
  historia: RetrospectivaHistoria,
): string {
  const key = `${channel}-retrospectiva:${cycle}:${historia}:main`;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) throw new Error(`idempotency_key inválida para o Worker: ${JSON.stringify(key)}`);
  return key;
}

/**
 * #14242 — post da Retrospectiva no Instagram/Threads pela fila do Worker.
 * Antes ia sem `idempotency_key`: o retry do `postToWorkerQueue` depois de uma
 * resposta 5xx com a entry já gravada criava outra entry (uuid novo) e saíam
 * dois posts públicos. Agora usa a chave fixa e o tratamento da diária
 * (`enqueueDailyWorkerPost`, #14010): 409 `already_fired`/`fire_in_progress` =
 * sucesso sem post novo; falha ambígua consulta a fila pela chave antes de
 * lançar. `deps` só existe pra teste.
 */
export async function dispatchRetrospectivaWorkerPost(
  channel: "instagram" | "threads",
  i: SocialDispatchInput,
  o: { cycle: string; workerUrl: string; workerToken: string },
  deps: Pick<DailyWorkerEnqueueOptions, "post" | "lookup" | "lookupOptions" | "log"> = {},
): Promise<PostEntry> {
  const res = await enqueueDailyWorkerPost(
    o.workerUrl,
    o.workerToken,
    {
      idempotency_key: retrospectivaWorkerQueueIdempotencyKey(channel, o.cycle, i.historia),
      text: i.text,
      // Instagram exige `image_url` mesmo no carrossel (mesmo payload de `publish-instagram.ts`); Threads vai só com `image_urls`.
      image_url: channel === "instagram" ? i.imageUrls[0] : null,
      image_urls: i.imageUrls,
      scheduled_at: i.scheduledAt,
      destaque: RETROSPECTIVA_SOCIAL_DESTAQUE,
      channel,
    },
    { logPrefix: "publish-retrospectiva-social", ...deps },
  );
  return {
    platform: channel,
    destaque: RETROSPECTIVA_SOCIAL_DESTAQUE,
    url: null,
    status: "scheduled",
    scheduled_at: i.scheduledAt,
    worker_queue_key: res.key,
  };
}

/**
 * #14170 — post da Retrospectiva numa página do Facebook, com o retry sem
 * duplicar do publicador diário (`dispatchFacebookCarousel`, #14131): falha
 * ambígua (5xx/timeout) consulta `/scheduled_posts` antes de repetir o POST;
 * achou, adota o id; leitura falhou, entry `send_unknown` (o
 * `findLiveSocialDispatch` a trata como viva e a reexecução não reenvia).
 * `failed` (nada criado, provado) lança, como antes. Valida o horário antes.
 */
export async function dispatchRetrospectivaFacebookPage(
  i: SocialDispatchInput,
  page: { slug: string; pageId: string; token: string },
  apiVersion: string,
  opts: { sleep?: (ms: number) => Promise<void>; lookupDelayMs?: number } = {},
): Promise<PostEntry> {
  validateScheduledTime(i.scheduledAt);
  const label = retrospectivaFacebookStateKey(page.slug, i.historia);
  const outcome = await dispatchFacebookCarousel({
    pageId: page.pageId,
    pageToken: page.token,
    apiVersion,
    caption: i.text,
    scheduledAt: i.scheduledAt,
    imageUrls: i.imageUrls,
    label,
    sleep: opts.sleep,
    lookupDelayMs: opts.lookupDelayMs,
  });
  if (outcome.kind === "failed") throw new Error(outcome.reason);
  if (outcome.kind === "send_unknown") {
    console.error(`SEND_UNKNOWN ${label}: ${outcome.reason}`);
    console.warn(
      `AVISO ${label}: envio não confirmado (send_unknown). Conferir os posts agendados da página; se o post não existe, ` +
        `trocar o status desta entry para failed no store da história e rodar de novo (a reexecução não reenvia send_unknown).`,
    );
  }
  return facebookOutcomeEntry(outcome, {
    pageId: page.pageId,
    pageSlug: page.slug,
    destaque: RETROSPECTIVA_SOCIAL_DESTAQUE,
    scheduledAt: i.scheduledAt,
  });
}

/**
 * Pura: imagens de cada rede, a partir das 5 da história (mesmo recorte da
 * diária). #14893: Instagram e Threads deslizam e abrem com a capa com o
 * indicador (`carouselCover`, quando existe); a grade do X e a imagem única
 * (Facebook, LinkedIn página) usam a capa sem seta.
 */
export function imageUrlsFor(channel: RetrospectivaPostChannel, cards: RetrospectivaCardSet): string[] {
  const carousel = RETROSPECTIVA_CARD_SLOTS.map((s) => cards[s]);
  if (channel === "instagram" || channel === "threads") return retrospectivaSwipeCarousel(cards);
  if (channel === "x") return carousel.slice(0, -1).slice(0, TWITTER_IMAGE_LIMIT); // #8202: sem o CTA
  return [cards.cover];
}

/**
 * #12584 item 5 — `DispatchInput` da página LinkedIn para uma história: o
 * documento PDF dos 5 slides é o formato padrão (o mesmo da diária), com
 * fallback documento → carrossel → capa única no `dispatchEntry`. Faltou
 * slide (ou slide sem URL https, ex. `--dry-run`) = capa única, motivo
 * `carousel_incomplete` no store; `--linkedin-format image` = `opt_out`.
 * Chave idempotente por história (`retrospectivaLinkedInIdempotencyKey`): as
 * 3 usam o mesmo `destaque`, e sem a história na chave cairiam numa entry só.
 * `allowImmediateFallback: false` como antes: nunca publica fora da agenda.
 */
export function retrospectivaLinkedInDispatchInput(
  i: SocialDispatchInput,
  o: {
    cycle: string;
    cycleDir: string;
    title: string | null | undefined;
    documentOptOut: boolean;
    upload: LinkedInPdfUploader;
    buildPdf?: (urls: readonly string[]) => Promise<Uint8Array>;
  },
): DispatchInput {
  const slides = i.carouselUrls;
  const complete = slides.length === RETROSPECTIVA_CARD_SLOTS.length && slides.every((u) => /^https:\/\//.test(u));
  const linkedInDocument: LinkedInDocumentPlan = o.documentOptOut
    ? { status: "skip", reason: "opt_out" }
    : !complete
      ? { status: "skip", reason: "carousel_incomplete" }
      : {
          status: "ready",
          carouselImageUrls: [...slides],
          prepareDocument: () =>
            prepareLinkedInCarouselDocument({
              pdfPath: resolve(o.cycleDir, "_internal", `divulgacao-linkedin-${i.historia}-carousel.pdf`),
              // `^img-[^:]+$` do Worker de imagens; md5 = URL nova a cada PDF regenerado.
              kvKeyFor: (md5) => `img-${o.cycle}-linkedin-${i.historia}-carousel-${md5.slice(0, 8)}.pdf`,
              carouselImageUrls: slides,
              title: o.title?.trim() || `Retrospectiva diar.ia.br ${o.cycle} — ${i.historia}`,
              upload: o.upload,
              buildPdf: o.buildPdf,
            }),
        };
  return {
    destaque: RETROSPECTIVA_SOCIAL_DESTAQUE,
    subtype: "main",
    text: i.text,
    imageUrl: i.imageUrls[0] ?? null,
    scheduledAt: i.scheduledAt,
    webhookTarget: "diaria",
    action: "post",
    allowImmediateFallback: false,
    linkedInDocument,
    idempotencyKey: retrospectivaLinkedInIdempotencyKey(o.cycle, i.historia),
  };
}

/**
 * Corpo testável. Decide post a post (state, config, store), valida TODOS os
 * posts ativos antes de despachar QUALQUER um (textos, título da capa,
 * agenda, credencial, post legado — lança e nada sai), gera/sobe as imagens,
 * cancela o post único legado da página se pedido, despacha
 * LinkedIn/Facebook/Instagram/Threads, devolve os payloads do X e reconcilia
 * os posts do Worker.
 */
export async function runRetrospectivaSocialDispatch(o: RunRetrospectivaSocialOptions): Promise<RunRetrospectivaSocialResult> {
  const statePath = retrospectivaDivulgacaoStatePath(o.cycleDir);
  let state = readRetrospectivaDivulgacaoState(statePath, o.cycle);
  const stores = new Map<RetrospectivaHistoria, SocialPublished>(
    RETROSPECTIVA_HISTORIAS.map((h) => [h, readSocialPublished(retrospectivaSocialPublishedPath(o.cycleDir, h))]),
  );
  const results: SocialPostResult[] = [];
  const warnings: string[] = [];
  const stateWriteErrors: string[] = [];
  const dlqReconciled: DlqReconciledPost[] = [];
  if (o.fetchWorkerDlq) {
    const r = await reconcileStoresWithWorkerDlq(o, stores, state, o.fetchWorkerDlq);
    state = r.state;
    dlqReconciled.push(...r.reconciled);
    warnings.push(...r.warnings);
    stateWriteErrors.push(...r.writeErrors);
  }
  const active: DispatchUnit[] = [];
  // Indexado pelo `stateKey` da unidade (único por página no Facebook).
  const liveOnForce = new Map<RetrospectivaStateKey, PostEntry>();
  const fbPages = o.facebookPages ?? DEFAULT_RETROSPECTIVA_FB_PAGES;
  const baseOf = (u: DispatchUnit) => ({ key: u.key, channel: u.channel, historia: u.historia, ...(u.page ? { page: u.page.slug } : {}) });
  // `facebook:d{N}` mira todas as páginas; `facebook@{slug}:d{N}` só aquela.
  const targets = (set: ReadonlySet<string> | undefined, u: DispatchUnit) => !!set && (set.has(u.key) || (u.target !== null && set.has(u.target)));

  // Ordem cronológica: história 1 (todas as redes), depois 2, depois 3.
  const ordered = RETROSPECTIVA_HISTORIAS.flatMap((h) => RETROSPECTIVA_POST_CHANNELS.map((ch) => retrospectivaPostKey(ch, h))).filter((k) =>
    o.posts.includes(k),
  );
  for (const key of ordered) {
    const { channel, historia } = splitPostKey(key);
    // Zero páginas = zero unidades: sem este `skipped` o Facebook sumiria do
    // resumo sem motivo. Vale também quando o `main()` já setou
    // `disabled.facebook` por falta de página habilitada (#10503 item 1).
    if (channel === "facebook" && fbPages.length === 0) {
      const reason = o.disabled.facebook
        ? `desligado no platform.config.json: ${o.disabled.facebook}`
        : "nenhuma página Facebook habilitada em publishing.social.facebook.pages (#10458)";
      results.push({ key, channel, historia, action: "skipped", reason });
      continue;
    }
    for (const u of dispatchUnitsFor(key, fbPages)) {
      if (u.target !== null && o.skipFacebookPages?.has(u.target)) continue; // pulado por --skip, igual a um post fora de `posts`
      const base = baseOf(u);
      const forced = targets(o.force, u);
      const decision = decideChannelAction(state, u.stateKey, forced);
      if (decision.action === "skip") {
        results.push({ ...base, action: "skipped", reason: decision.reason });
        continue;
      }
      if (o.disabled[channel]) {
        results.push({ ...base, action: "skipped", reason: `desligado no platform.config.json: ${o.disabled[channel]}` });
        continue;
      }
      const live = findLiveSocialDispatch(stores.get(historia)!, channel, u.page?.slug);
      if (live && !forced) {
        results.push({
          ...base,
          action: "skipped",
          reason:
            channel === "x" && live.status === "send_unknown" && isHandedToEditor(live)
              ? `send_unknown no store ${retrospectivaSocialPublishedPath(o.cycleDir, historia)}: post entregue ao editor, perguntar se postou ou agendou (sem list_posts, docs/x-send-unknown.md).`
              : channel === "x" && live.status === "send_unknown"
              ? // #16735: envio ambíguo no X não se refaz com --force; confere-se na Buffer.
                `send_unknown no store ${retrospectivaSocialPublishedPath(o.cycleDir, historia)}: conferir com list_posts da Buffer ` +
                `(canal ${o.xChannelId}, dueAt ${live.scheduled_at ?? "?"}) conforme docs/x-send-unknown.md e regravar scheduled ou failed.`
              : `o store ${retrospectivaSocialPublishedPath(o.cycleDir, historia)} já tem o post (status ${live.status}, ${live.scheduled_at ?? "?"}) — ` +
                `o state não registrou (escrita anterior falhou?). Confira na rede; --force ${u.label} despacha de novo.`,
        });
        continue;
      }
      if (live) liveOnForce.set(u.stateKey, live);
      active.push(u);
    }
  }

  const legacyPath = resolve(o.cycleDir, "_internal", LEGACY_LINKEDIN_PUBLISHED_FILENAME);
  const legacy = findLegacyLinkedinSingle(readSocialPublished(legacyPath));
  const linkedinActive = active.some((u) => u.channel === "linkedin_pagina");
  let legacyResult: LegacyLinkedinResult = { action: "none" };
  if (active.length === 0) return { results, dlqReconciled, legacyLinkedin: legacyResult, verifyError: null, stateWriteErrors, warnings };

  const schedule = await o.resolveScheduledAts(active.map((u) => u.key));
  const clock = o.clock ?? (() => o.now ?? Date.now());
  const now = clock();
  const errors: string[] = [];

  // Pré-voo de TODOS os posts ativos — qualquer problema aborta antes do 1º
  // dispatch e antes do upload das imagens.
  const historiasAtivas = RETROSPECTIVA_HISTORIAS.filter((h) => active.some((u) => u.historia === h));
  for (const h of historiasAtivas) {
    const files = retrospectivaHistoriaFiles(h);
    const t = o.texts[h] ?? {};
    if (t.corpo === undefined) {
      errors.push(`${h}: divulgacao/${files.corpo} ausente — o Passo 1 da skill precisa rodar antes`);
    } else {
      const problems = retrospectivaHistoriaBodyProblems(t.corpo, o.cycle);
      if (problems.length > 0) errors.push(`${h} (${files.corpo}): ${problems.join("; ")}`);
    }
    const title = o.titles[h];
    if (!title) errors.push(`${h}: título da história não encontrado no draft.md (DESTAQUE ${h.slice(1)})`);
    else if (!retrospectivaCoverTitleFits(title)) errors.push(`${h}: título "${title}" não cabe na capa a 62px — reescreva-o no draft (#8589)`);
  }
  // Texto e agenda são do post lógico (iguais em todas as páginas): checados uma vez por chave.
  const activeKeys = [...new Set(active.map((u) => u.key))];
  for (const key of activeKeys) {
    const { channel, historia } = splitPostKey(key);
    const t = o.texts[historia] ?? {};
    if (isShortChannel(channel)) {
      if (t.curto === undefined) errors.push(`${key}: divulgacao/${retrospectivaHistoriaFiles(historia).curto} ausente`);
      else {
        const problems = retrospectivaSocialPostProblems(channel, t.curto, o.cycle);
        if (problems.length > 0) errors.push(`${key}: ${problems.join("; ")}`);
      }
    } else if (t.corpo !== undefined) {
      const problems = retrospectivaSocialPostProblems(channel, retrospectivaPostText(channel, t, o.cycle)!, o.cycle);
      if (problems.length > 0) errors.push(`${key}: ${problems.join("; ")}`);
    }
    const at = schedule[historia][channel];
    if (!(Date.parse(at) > now + MIN_LEAD_MS)) errors.push(`${key}: ${at} não está a ≥10 min no futuro — o post sairia fora da agenda`);
    if (channel === "x" && !o.xChannelId) errors.push(`${key}: publishing.social.twitter.buffer_channel_id ausente no platform.config.json`);
  }
  for (const u of active) {
    const { channel } = u;
    // `missingCredentials.facebook` é a credencial da página DEFAULT (barra o
    // pré-voo, como antes do #10458); a das outras páginas falha isolada no
    // dispatch (`page.missing`).
    const credBlocks = channel !== "facebook" || u.page?.slug === DEFAULT_FACEBOOK_PAGE_SLUG;
    if (!o.dryRun && credBlocks && o.missingCredentials[channel]) errors.push(`${u.label}: ${o.missingCredentials[channel]}`);
    // --force sobre post vivo: as redes do Worker cancelam a entry antiga antes
    // de reenviar; Facebook/X não têm cancelamento por script — o editor
    // remove na rede e confirma com --old-cancelled (senão sairiam dois).
    // No Facebook, por página: cada uma tem o seu post (#10458).
    const live = liveOnForce.get(u.stateKey);
    if (live && !WORKER_CHANNELS.has(channel) && !targets(o.oldCancelled, u)) {
      errors.push(
        `${u.label}: --force sobre post vivo (${String(live.fb_post_id ?? live.buffer_post_id ?? live.url ?? "?")}, ${live.scheduled_at ?? "?"}) — ` +
          `remova-o na rede e rode de novo com --old-cancelled ${u.label}`,
      );
    }
    if (live && WORKER_CHANNELS.has(channel) && typeof live.worker_queue_key !== "string") {
      errors.push(`${u.label}: --force sobre post vivo sem worker_queue_key no store — não há como cancelá-lo na fila; confira no Worker`);
    }
  }
  if (linkedinActive && legacy && !o.replaceLinkedinSingle) {
    errors.push(
      `linkedin: o post ÚNICO da página (#9474) segue agendado no Worker (${String(legacy.worker_queue_key)}, ${legacy.scheduled_at ?? "?"}) — ` +
        "os 3 posts por história somariam 4 (o pré-voo é tudo-ou-nada: nada sai). Passe --replace-linkedin-single pra cancelá-lo e substituí-lo, ou --skip linkedin.",
    );
  }
  // Post ÚNICO do #9500 (Facebook/Instagram/Threads/X): sem cancelamento por
  // script — se algum estiver vivo, os 3 por história somariam 4 naquela rede.
  const legacySocial = readSocialPublished(resolve(o.cycleDir, "_internal", LEGACY_SOCIAL_PUBLISHED_FILENAME));
  for (const ch of RETROSPECTIVA_POST_CHANNELS) {
    if (ch === "linkedin_pagina" || !active.some((u) => u.channel === ch)) continue;
    const live = findLiveSocialDispatch(legacySocial, ch);
    if (live) {
      errors.push(
        `${ch}: o post ÚNICO do #9500 está vivo (${LEGACY_SOCIAL_PUBLISHED_FILENAME}, status ${live.status}, ${live.scheduled_at ?? "?"}) — ` +
          `remova-o na rede, marque-o "deleted" no store, ou --skip ${ch === "x" ? "x" : ch}`,
      );
    }
  }
  // Os posts saem nos MESMOS slots da diária (decisão do editor, #9508): o dia
  // não pode ter edição diária agendada — os dois disputariam o mesmo feed no
  // mesmo minuto. Sábado/domingo não têm edição. Canal planejado pela grade
  // #10819 (`plannedChannels`) já fica a 2 h dos posts diários e não é barrado.
  const day = schedule.d1.linkedin_pagina.slice(0, 10);
  const aammdd = `${day.slice(2, 4)}${day.slice(5, 7)}${day.slice(8, 10)}`;
  const weekend = [0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay());
  const slotsLabel = RETROSPECTIVA_HISTORIAS.map((h) => schedule[h].linkedin_pagina.slice(11, 16)).join("/");
  const daily = o.dailyEditionCheck?.(aammdd) ?? { dirExists: false, livePosts: 0 };
  const planned = o.plannedChannels ?? DEFAULT_PLANNED_CHANNELS;
  if (daily.livePosts > 0 && active.some((u) => !planned.has(u.channel))) {
    errors.push(
      `dia ${day}: a edição diária ${aammdd} tem ${daily.livePosts} post(s) social(is) agendado(s)/publicado(s) nos mesmos slots ` +
        `(${slotsLabel}) — escolha outro dia (--base-date ou --at; sábado/domingo não têm edição)`,
    );
  } else if (daily.dirExists) {
    warnings.push(`dia ${day}: ${editionDir(aammdd)} existe (edição em curso) — se a diária publicar, sai nos mesmos slots da Retrospectiva`);
  } else if (!weekend) {
    warnings.push(`dia ${day} é dia útil: uma edição diária ainda pode ser produzida pra ele e sairia nos mesmos slots`);
  }
  if (!WORKER_DESTAQUE_RE.test(RETROSPECTIVA_SOCIAL_DESTAQUE)) {
    errors.push(`destaque "${RETROSPECTIVA_SOCIAL_DESTAQUE}" incompatível com o Worker (${WORKER_DESTAQUE_RE})`);
  }
  if (errors.length > 0) {
    throw new Error(`posts da Retrospectiva recusados ANTES de qualquer dispatch:\n  - ${errors.join("\n  - ")}`);
  }

  let images: Partial<Record<RetrospectivaHistoria, HistoriaImages>>;
  try {
    images = await o.prepareImages(historiasAtivas);
  } catch (e) {
    throw new Error(`geração/upload das imagens falhou — nada despachado: ${(e as Error).message}`);
  }
  const missingImages = historiasAtivas.filter((h) => !images[h]);
  if (missingImages.length > 0) throw new Error(`imagens ausentes para ${missingImages.join(", ")} — nada despachado`);
  // Paths locais (dry-run) nunca podem chegar a um dispatcher real como URL.
  const notUploaded = historiasAtivas.filter((h) => images[h]!.pendingUpload);
  if (!o.dryRun && notUploaded.length > 0) {
    throw new Error(`imagens de ${notUploaded.join(", ")} não subiram pro KV (pendingUpload fora do dry-run) — nada despachado`);
  }

  const xPayload = (h: RetrospectivaHistoria): XBufferPayload => {
    const img = images[h]!;
    const label = `da história ${h.slice(1)} da Retrospectiva de ${contentMonthLabel(o.cycle)} da diar.ia.br`;
    return {
      historia: h,
      channelId: o.xChannelId!,
      text: retrospectivaPostText("x", o.texts[h]!, o.cycle)!, // o mesmo texto (CRLF normalizado) que o pré-voo mediu
      dueAt: schedule[h].x,
      images: img.pendingUpload
        ? []
        : imageUrlsFor("x", img.cards).map((url, i) => ({ url, altText: i === 0 ? `Capa ${label}` : `Slide ${i} ${label}` })),
      imagePendingUpload: img.pendingUpload,
      publishedPath: retrospectivaSocialPublishedPath(o.cycleDir, h),
      destaque: RETROSPECTIVA_SOCIAL_DESTAQUE,
    };
  };

  // Texto final do post: o do post lógico, com a tag `utm_content` da página
  // no Facebook (#10458 — compõe com uma tag já presente; `null` = intacto).
  const unitText = (u: DispatchUnit): string => {
    const text = retrospectivaPostText(u.channel, o.texts[u.historia]!, o.cycle)!;
    return u.page ? applyFacebookPageUtm(text, { utmContent: u.page.utmContent ?? null }) : text;
  };

  if (o.dryRun) {
    if (linkedinActive && legacy) {
      legacyResult = { action: "would-cancel", key: String(legacy.worker_queue_key), scheduledAt: legacy.scheduled_at };
    }
    for (const u of active) {
      const { channel, historia } = u;
      const base = baseOf(u);
      if (channel === "x") results.push({ ...base, channel: "x", action: "x-payload", payload: xPayload(historia) });
      // #10503 item 2: o dry-run devolve o mesmo `failed` que o envio real
      // daria pra página sem credencial — antes mostrava a página como ok.
      else if (u.page?.missing) results.push({ ...base, action: "failed", reason: `(dry-run) página Facebook ${u.page.slug}: ${u.page.missing}` });
      else
        results.push({
          ...base,
          action: "dry-run",
          scheduledAt: schedule[historia][channel],
          images: imageUrlsFor(channel, images[historia]!.cards),
          text: unitText(u),
        });
    }
    return { results, dlqReconciled, legacyLinkedin: legacyResult, verifyError: null, stateWriteErrors, warnings };
  }

  const record = (key: RetrospectivaStateKey, ok: boolean, reason: string | null, entry: PostEntry | null) => {
    const at = new Date().toISOString();
    try {
      state = withChannelState(state, key, ok ? buildDoneChannelState(at, entry?.url ?? null) : buildFailedChannelState(at, reason ?? "dispatch falhou"));
      writeRetrospectivaDivulgacaoState(statePath, state);
    } catch (e) {
      // O post pode JÁ estar agendado — o store (gravado antes) segura uma 2ª
      // execução; segue pros outros posts.
      const id = entry ? String(entry.fb_post_id ?? entry.worker_queue_key ?? "?") : "-";
      const msg = `${key}: state NÃO gravado (${(e as Error).message})${ok ? ` — o post JÁ ESTÁ agendado (${id}); NÃO rode de novo sem conferir` : ""}.`;
      console.error(msg);
      stateWriteErrors.push(msg);
    }
  };

  // Post único legado da página: cancelado ANTES dos 3 novos. Falha no
  // cancelamento = os 3 da página não saem (sairiam 4); "já saiu da fila" =
  // provavelmente publicado, os 3 seguem (pedido do editor) e o resultado avisa.
  let linkedinBlocked: string | null = null;
  if (linkedinActive && legacy && o.replaceLinkedinSingle) {
    const key = String(legacy.worker_queue_key);
    let alreadyGone: boolean | null = null;
    try {
      alreadyGone = (await o.dispatchers.cancelWorker(key)).alreadyGone;
    } catch (e) {
      linkedinBlocked = `cancelamento do post único legado da página (${key}) falhou: ${(e as Error).message} — os 3 da página não foram enviados (sairiam 4)`;
      legacyResult = { action: "failed", key, reason: linkedinBlocked };
    }
    if (alreadyGone !== null) {
      legacyResult = { action: alreadyGone ? "already-gone" : "cancelled", key, scheduledAt: legacy.scheduled_at };
      // O DELETE JÁ aconteceu: falha ao REGISTRAR não segura os 3 novos (o
      // store legado deixaria de bater com o Worker, mas o post sumiu de lá).
      const at = new Date().toISOString();
      try {
        appendSocialPosts(legacyPath, [
          alreadyGone
            ? { ...legacy, status: "published", reason: `#9508: saiu da fila antes do cancelamento (${at}) — provavelmente publicado` }
            : { ...legacy, status: "deleted", cancelled_at: at, reason: "#9508: substituído pelos 3 posts por história (--replace-linkedin-single)" },
        ]);
        if (!alreadyGone) {
          state = withChannelState(state, "linkedin_pagina", {
            status: "pending",
            attemptedAt: at,
            url: null,
            reason: `cancelado no Worker (${key}) — substituído pelos 3 posts por história (#9508)`,
          });
          writeRetrospectivaDivulgacaoState(statePath, state);
        }
      } catch (e) {
        const msg = `post único legado da página: registro NÃO gravado (${(e as Error).message}) — no Worker ele já está ${alreadyGone ? "fora da fila" : "cancelado"} (${key}).`;
        console.error(msg);
        stateWriteErrors.push(msg);
      }
    }
  }

  for (const h of historiasAtivas) mkdirSync(dirname(retrospectivaSocialPublishedPath(o.cycleDir, h)), { recursive: true });
  const workerDispatched = new Set<RetrospectivaHistoria>();
  for (const u of active) {
    const { channel, historia, stateKey } = u;
    const base = baseOf(u);
    const publishedPath = retrospectivaSocialPublishedPath(o.cycleDir, historia);
    if (channel === "linkedin_pagina" && linkedinBlocked) {
      record(stateKey, false, linkedinBlocked, null);
      results.push({ ...base, action: "failed", reason: linkedinBlocked });
      continue;
    }
    // O pré-voo mediu a antecedência ANTES de gerar/subir 15 imagens e de
    // despachar em série: re-checa por post. Um horário que passou no meio do
    // caminho viraria post IMEDIATO (o `dispatchEntry` roteia horário passado
    // pro `make_now`; a fila do Worker dispara entry vencida na hora). Vale
    // também pro X (#9517): o payload do Buffer com `dueAt` vencido seria
    // despachado pelo top-level fora de hora.
    if (!(Date.parse(schedule[historia][channel]) > clock() + MIN_LEAD_MS)) {
      const reason = `${schedule[historia][channel]} ficou a <10 min durante a execução — não despachado (sairia na hora); rode de novo com --at`;
      record(stateKey, false, reason, null);
      results.push({ ...base, action: "failed", reason });
      continue;
    }
    if (channel === "x") {
      results.push({ ...base, channel: "x", action: "x-payload", payload: xPayload(historia) });
      continue;
    }
    // #10458: página não-default sem credencial falha só ela — a mesma
    // história segue nas outras páginas e redes.
    if (u.page?.missing) {
      const reason = `página Facebook ${u.page.slug}: ${u.page.missing}`;
      record(stateKey, false, reason, null);
      results.push({ ...base, action: "failed", reason });
      continue;
    }
    const live = liveOnForce.get(stateKey);
    if (live && WORKER_CHANNELS.has(channel)) {
      // Cancela ANTES de reenviar: se o reenvio falhar, não sobra post antigo
      // vivo com o store dizendo `failed` (o que liberaria um 3º envio).
      let reason: string | null = null;
      try {
        const c = await o.dispatchers.cancelWorker(live.worker_queue_key as string);
        if (c.alreadyGone) reason = `post anterior (${String(live.worker_queue_key)}) já saiu da fila — provavelmente JÁ publicado; não reenviado`;
      } catch (e) {
        reason = `cancelamento do post anterior (${String(live.worker_queue_key)}) falhou: ${(e as Error).message} — não reenviado`;
      }
      if (reason) {
        results.push({ ...base, action: "failed", reason });
        continue;
      }
    }
    const input: SocialDispatchInput = {
      historia,
      text: unitText(u),
      imageUrls: imageUrlsFor(channel, images[historia]!.cards),
      // #14893: o documento do LinkedIn desliza — abre com a capa com o indicador, quando existe.
      carouselUrls: retrospectivaSwipeCarousel(images[historia]!.cards),
      scheduledAt: schedule[historia][channel],
    };
    let entry: PostEntry;
    try {
      entry =
        channel === "linkedin_pagina"
          ? await o.dispatchers.linkedin(input, publishedPath)
          : channel === "facebook"
            ? await o.dispatchers.facebook(input, u.page!.slug)
            : await o.dispatchers.worker(channel, input);
    } catch (e) {
      // #14251: o 409 `send_unknown` do Worker (disparo anterior ambíguo, o
      // post pode estar no ar) vira `send_unknown`, nunca `failed`.
      entry = {
        platform: RETROSPECTIVA_SOCIAL_PLATFORM[channel],
        destaque: RETROSPECTIVA_SOCIAL_DESTAQUE,
        url: null,
        scheduled_at: null,
        ...dailyWorkerEnqueueFailure(e),
      };
    }
    entry = { ...entry, historia, ...(u.page ? { page: u.page.slug } : {}) };
    try {
      appendSocialPosts(publishedPath, [entry]);
    } catch (e) {
      // O post pode JÁ estar aceito pela rede: abortar aqui perderia o
      // registro e liberaria um 2º envio na reexecução. Segue pro state (que
      // então segura a reexecução) e pros outros posts.
      const msg =
        `${u.label}: store NÃO gravado (${(e as Error).message})` +
        (entry.status !== "failed" ? ` — o post JÁ ESTÁ agendado (${String(entry.fb_post_id ?? entry.worker_queue_key ?? "?")}); NÃO rode de novo sem conferir` : "") +
        ".";
      console.error(msg);
      stateWriteErrors.push(msg);
    }
    if (entry.status === "failed") {
      const reason = entry.reason ?? "dispatch falhou";
      record(stateKey, false, reason, null);
      results.push({ ...base, action: "failed", reason });
      continue;
    }
    // #14170: envio ambíguo do Facebook (o post pode existir na página), ou
    // (#14251) o 409 `send_unknown` do Worker no Instagram/Threads. Sai
    // como falha no resumo (exit != 0, o editor confere a página), mas o
    // store guarda `send_unknown`, que `findLiveSocialDispatch` trata como
    // vivo: a reexecução não reenvia (senão duplicaria o post).
    if (entry.status === "send_unknown") {
      const reason = entry.reason ?? "send_unknown: envio não confirmado";
      record(stateKey, false, reason, null);
      results.push({ ...base, action: "failed", reason });
      continue;
    }
    record(stateKey, true, null, entry);
    results.push({ ...base, action: "dispatched", entry });
    if (WORKER_CHANNELS.has(channel) && entry.status === "scheduled") workerDispatched.add(historia);
  }

  const verifyErrors: string[] = [];
  if (o.verifyWorker) {
    for (const h of workerDispatched) {
      const publishedPath = retrospectivaSocialPublishedPath(o.cycleDir, h);
      try {
        const before = readSocialPublished(publishedPath);
        const r = await o.verifyWorker(before);
        console.log(`[verify] ${h}: reconciliação Worker: ${formatVerifySummary(r)}`);
        const workerPlatforms = new Set([...WORKER_CHANNELS].map((ch) => RETROSPECTIVA_SOCIAL_PLATFORM[ch]));
        // Post de amanhã que some da fila E do DLQ vira "published" na
        // reconciliação — leitura de lag do KV, não entrega (#573). Não grava.
        const precoce = r.updated.posts.filter(
          (p) =>
            workerPlatforms.has(p.platform) &&
            p.destaque === RETROSPECTIVA_SOCIAL_DESTAQUE &&
            p.status === "published" &&
            typeof p.scheduled_at === "string" &&
            Date.parse(p.scheduled_at) > clock(),
        );
        if (precoce.length > 0) {
          throw new Error(
            `reconciliação marcou como publicado post ainda no futuro (${precoce.map((p) => p.platform).join(", ")}) — ` +
              "provável lag do KV; store NÃO atualizado, confira a fila do Worker",
          );
        }
        // `inQueue` conta TODA entry agendada do store que o Worker lista —
        // inclusive as de execuções anteriores. Compara com todas as agendadas
        // do store (não só as desta execução), senão uma antiga confirmada
        // mascararia uma nova que não chegou à fila.
        const expected = before.posts.filter(
          (p) => workerPlatforms.has(p.platform) && p.destaque === RETROSPECTIVA_SOCIAL_DESTAQUE && p.status === "scheduled",
        ).length;
        if (typeof r.inQueue === "number" && r.inQueue < expected) {
          verifyErrors.push(`${h}: só ${r.inQueue} de ${expected} post(s) do Worker confirmados na fila — confira antes de considerar agendado`);
        }
        if (r.changes > 0) {
          writeFileSync(publishedPath, JSON.stringify(r.updated, null, 2) + "\n", "utf8");
          for (const ch of WORKER_CHANNELS) {
            const dead = r.updated.posts.find(
              (p) => p.platform === RETROSPECTIVA_SOCIAL_PLATFORM[ch] && p.destaque === RETROSPECTIVA_SOCIAL_DESTAQUE && p.status === "failed",
            );
            const key = retrospectivaPostKey(ch, h);
            const i = results.findIndex((x) => x.key === key && x.action === "dispatched");
            if (dead && i >= 0) {
              const reason = typeof dead.failure_reason === "string" ? dead.failure_reason : "reconciliação pós-dispatch: Worker reportou falha (DLQ).";
              record(key, false, reason, null);
              results[i] = { key, channel: ch, historia: h, action: "failed", reason };
            }
          }
        }
      } catch (e) {
        // Aceito e gravado; o que falhou foi CONFIRMAR na fila — não vira
        // `failed` (retentar duplicaria), mas o caller sai != 0.
        verifyErrors.push(`${h}: ${(e as Error).message}`);
        console.warn(`[verify] ${h} falhou — os posts estão na fila, mas não foram confirmados no Worker: ${(e as Error).message}`);
      }
    }
  }
  return {
    results,
    dlqReconciled,
    legacyLinkedin: legacyResult,
    verifyError: verifyErrors.length > 0 ? verifyErrors.join(" | ") : null,
    stateWriteErrors,
    warnings,
  };
}

/**
 * #14860 — reconcilia, ANTES do dispatch, os posts do Worker
 * (LinkedIn/Instagram/Threads) pedidos nesta execução cuja entry o store dá
 * como `scheduled`: entry que o Worker tem na DLQ vira `failed` no store (via
 * `reconcileWorkerEntry`, com o `last_error` em `failure_reason`) e no state
 * — retentável sem `--force`, e fora de `findLiveSocialDispatch`, então o
 * reenvio não tenta cancelar a entry antiga. `send_unknown:` na DLQ vira
 * `send_unknown` no store e o state fica como está (o post pode ter saído).
 *
 * Só a DLQ conta: ausência da fila NÃO vira `published` aqui (lag do KV,
 * #6016; prova fraca, #13008). DLQ ilegível/inacessível = aviso e nada
 * muda (nunca supõe DLQ). No dry-run a mudança fica só em memória.
 */
async function reconcileStoresWithWorkerDlq(
  o: RunRetrospectivaSocialOptions,
  stores: Map<RetrospectivaHistoria, SocialPublished>,
  stateIn: RetrospectivaDivulgacaoState,
  fetchDlq: () => Promise<ReadonlyArray<{ key: string; last_error?: unknown }>>,
): Promise<{ state: RetrospectivaDivulgacaoState; reconciled: DlqReconciledPost[]; warnings: string[]; writeErrors: string[] }> {
  let state = stateIn;
  const reconciled: DlqReconciledPost[] = [];
  const warnings: string[] = [];
  const writeErrors: string[] = [];
  const isCandidate = (p: PostEntry, ch: RetrospectivaPostChannel) =>
    p.platform === RETROSPECTIVA_SOCIAL_PLATFORM[ch] &&
    p.destaque === RETROSPECTIVA_SOCIAL_DESTAQUE &&
    p.status === "scheduled" &&
    typeof p.worker_queue_key === "string" &&
    p.worker_queue_key.length > 0;
  const candidates = o.posts.filter((k) => {
    const { channel, historia } = splitPostKey(k);
    return WORKER_CHANNELS.has(channel) && stores.get(historia)!.posts.some((p) => isCandidate(p, channel));
  });
  if (candidates.length === 0) return { state, reconciled, warnings, writeErrors };

  let dlq: DlqIndex;
  try {
    const items = await fetchDlq();
    if (!Array.isArray(items)) throw new Error("resposta do GET /dlq sem lista de itens");
    dlq = buildDlqIndex(items);
  } catch (e) {
    warnings.push(
      `reconciliação com a DLQ do Worker NÃO rodou (${(e as Error).message}) — ${candidates.join(", ")} seguem como o store registra ` +
        "(agendados); se algum caiu na DLQ, não dá pra saber daqui (#14860)",
    );
    return { state, reconciled, warnings, writeErrors };
  }

  const nowDate = new Date(o.now ?? Date.now());
  const at = nowDate.toISOString();
  for (const h of RETROSPECTIVA_HISTORIAS) {
    const keys = candidates.filter((k) => splitPostKey(k).historia === h);
    if (keys.length === 0) continue;
    const store = stores.get(h)!;
    const found: DlqReconciledPost[] = [];
    const posts = store.posts.map((p) => {
      const key = keys.find((k) => isCandidate(p, splitPostKey(k).channel));
      // Uuid E horário (#14860): o reenvio reaproveita o uuid da entry que caiu na DLQ.
      if (!key || !findDlqItem(dlq, p.worker_queue_key as string, p.scheduled_at)) return p;
      const { updated, changed } = reconcileWorkerEntry(p, new Set(), dlq, nowDate);
      if (!changed || (updated.status !== "failed" && updated.status !== "send_unknown")) return p;
      const reason = typeof updated.failure_reason === "string" ? updated.failure_reason : "worker_dlq";
      found.push({ key, workerQueueKey: p.worker_queue_key as string, status: updated.status, reason, persisted: false });
      return updated;
    });
    if (found.length === 0) continue;
    const updatedStore: SocialPublished = { ...store, posts };
    stores.set(h, updatedStore);
    for (const f of found) {
      const cur = state.channels[f.key];
      // `skipped` é decisão do editor; `failed` já é retentável.
      if (f.status === "failed" && cur?.status !== "skipped") {
        state = withChannelState(state, f.key, buildFailedChannelState(at, `reconciliação pré-dispatch (#14860): ${f.reason}`));
      }
    }
    let persisted = false;
    if (!o.dryRun) {
      // Cada arquivo é tentado e reportado por si: falha parcial (um gravado,
      // o outro não) não pode virar "nada gravado" na mensagem.
      const writers = o.dlqReconcileWriters ?? {
        store: (p: string, pub: SocialPublished) => writeFileSync(p, JSON.stringify(pub, null, 2) + "\n", "utf8"),
        state: (p: string, st: RetrospectivaDivulgacaoState) => writeRetrospectivaDivulgacaoState(p, st),
      };
      const storePath = retrospectivaSocialPublishedPath(o.cycleDir, h);
      const statePath = retrospectivaDivulgacaoStatePath(o.cycleDir);
      const attempt = (label: string, path: string, write: () => void, unchanged: string): { ok: boolean; line: string } => {
        try {
          write();
          return { ok: true, line: `${label} ${path}: gravado` };
        } catch (e) {
          return { ok: false, line: `${label} ${path}: NÃO gravado (${(e as Error).message}) — ${unchanged}` };
        }
      };
      const st = attempt("store", storePath, () => writers.store(storePath, updatedStore), 'segue dizendo "agendado"');
      const sa = attempt("state", statePath, () => writers.state(statePath, state), "segue como estava antes da reconciliação");
      persisted = st.ok && sa.ok;
      if (!persisted) {
        writeErrors.push(`${h}: reconciliação com a DLQ gravada ${st.ok || sa.ok ? "só em parte" : "em nenhum arquivo"} — ${st.line}; ${sa.line} (#14860).`);
      }
    }
    for (const f of found) {
      f.persisted = persisted;
      reconciled.push(f);
      warnings.push(
        f.status === "failed"
          ? `${f.key}: o post agendado (${f.workerQueueKey}) caiu na DLQ do Worker e NÃO saiu — ${f.reason}. ` +
              `Marcado failed${persisted ? "" : " (só nesta execução, nada gravado)"}: sai de novo nesta execução, sem --force (#14860)`
          : `${f.key}: o post agendado (${f.workerQueueKey}) está na DLQ como envio ambíguo — ${f.reason}. ` +
              "O post PODE ter saído: confira o perfil; nada reenviado (#14860)",
      );
    }
  }
  return { state, reconciled, warnings, writeErrors };
}

/**
 * Pura: `--force`/`--old-cancelled` → chaves de post (mesmos tokens do `--skip`; tokens de outros canais são ignorados aqui).
 * #10458: alvos de página (`facebook@{slug}:d{N}`) passam junto.
 */
export function parseSocialForce(forceArg: string | undefined, flag = "--force"): Set<RetrospectivaPostKey | RetrospectivaFacebookPageKey> {
  let all: Set<string>;
  try {
    all = parseRetrospectivaSkip(forceArg);
  } catch (e) {
    throw new Error((e as Error).message.replace(/^--skip/, flag));
  }
  const pageTargets = [...all].filter((k): k is RetrospectivaFacebookPageKey => retrospectivaFacebookPageSlug(k) !== null);
  return new Set<RetrospectivaPostKey | RetrospectivaFacebookPageKey>([...RETROSPECTIVA_POST_KEYS.filter((k) => all.has(k)), ...pageTargets]);
}

/**
 * Pura (#10458): slugs citados em alvos `facebook@{slug}:d{N}` que não existem
 * em `publishing.social.facebook.pages` — typo de página nunca vira "não pulou/
 * não forçou nada" em silêncio.
 */
export function unknownFacebookPageSlugs(keys: Iterable<string>, knownSlugs: readonly string[]): string[] {
  const unknown = new Set<string>();
  for (const k of keys) {
    const slug = retrospectivaFacebookPageSlug(k);
    if (slug !== null && !knownSlugs.includes(slug)) unknown.add(slug);
  }
  return [...unknown];
}

/**
 * Pura: lê `--skip`/`--force`/`--old-cancelled` com `getStringArg` (#9518) —
 * flag sem valor, valor vazio ou repetida LANÇA (nunca vira "não pula nada" em
 * silêncio), igual ao gate `check-retrospectiva-divulgacao.ts`.
 */
/** #11800: arquivo do preview do gate (Passo 2), gerado pelo `--dry-run`. */
export const RETROSPECTIVA_SOCIAL_PREVIEW_FILENAME = "social-preview.html";

const PREVIEW_CHANNEL_LABEL: Record<RetrospectivaPostChannel, string> = {
  linkedin_pagina: "💼 LinkedIn página",
  facebook: "📘 Facebook",
  instagram: "📷 Instagram",
  threads: "Threads",
  x: "𝕏 X (via Buffer)",
};

/** Pura: que imagem a rede leva — derivado de `imageUrlsFor`, a mesma regra do dispatch. */
export function previewImageDescription(channel: RetrospectivaPostChannel): string {
  const probe = Object.fromEntries(RETROSPECTIVA_CARD_SLOTS.map((s) => [s, s])) as RetrospectivaCardSet;
  const n = imageUrlsFor(channel, probe).length;
  if (n === 1) return "capa 4:5";
  if (n === RETROSPECTIVA_CARD_SLOTS.length) return `carrossel de ${n} (capa + ${n - 2} parágrafos + CTA)`;
  return `${n} imagens (capa + ${n - 1} slides, sem o CTA)`;
}

export interface RetrospectivaPreviewOptions {
  cycle: string;
  cycleDir: string;
  result: Pick<RunRetrospectivaSocialResult, "results" | "warnings" | "legacyLinkedin">;
  titles: Partial<Record<RetrospectivaHistoria, string | null>>;
  /** Texto do post manual do perfil (`divulgacao/linkedin-perfil.md`); ausente/`null` = sem bloco. */
  perfilText?: string | null;
  /** Horário do perfil resolvido pelo planner; `null` = não resolvido. */
  perfilAt?: string | null;
  /** Path local → URL embutível no artefato (data URI). Path ausente devolve `null`. */
  toImageUrl: (path: string) => string | null;
}

/**
 * Pura (#11800): entrada do preview do gate a partir do resultado do
 * `--dry-run` — texto final, horário efetivo e imagem de cada rede, por
 * história, mais o post manual do perfil. Pulados/falhos e avisos viram notas
 * no topo.
 */
export function buildRetrospectivaPreviewInput(o: RetrospectivaPreviewOptions): RetrospectivaPreviewInput {
  const notices: string[] = [];
  const byHistoria = new Map<RetrospectivaHistoria, RetrospectivaPreviewHistoria>();
  const historia = (h: RetrospectivaHistoria): RetrospectivaPreviewHistoria => {
    let entry = byHistoria.get(h);
    if (!entry) {
      const cards = retrospectivaCardPaths(o.cycleDir, h);
      const slides = RETROSPECTIVA_CARD_SLOTS.map((s, i) => ({
        label: `${i + 1}/${RETROSPECTIVA_CARD_SLOTS.length}${s === "cover" ? " · Capa" : s === "cta" ? " · CTA" : ""}`,
        // #14893: a galeria mostra o carrossel como ele desliza — com a capa
        // com o indicador quando ela foi gerada (o render apaga a cópia com o flag desligado).
        url: s === "cover" ? (o.toImageUrl(retrospectivaCarouselCoverPath(o.cycleDir, h)) ?? o.toImageUrl(cards.cover)) : o.toImageUrl(cards[s]),
      }));
      const missing = slides.filter((s) => !s.url).length;
      if (missing > 0) notices.push(`${h}: ${missing} imagem(ns) do carrossel não encontrada(s) em divulgacao/ — galeria omitida`);
      entry = {
        key: h,
        title: o.titles[h] ?? `(título do DESTAQUE ${h.slice(1)} não encontrado no draft.md)`,
        slides: missing > 0 ? [] : slides.map((s) => ({ label: s.label, url: s.url! })),
        posts: [],
      };
      byHistoria.set(h, entry);
    }
    return entry;
  };
  for (const r of o.result.results) {
    const pageSuffix = r.channel === "facebook" && r.page && r.page !== DEFAULT_FACEBOOK_PAGE_SLUG ? ` (${r.page})` : "";
    const label = `${PREVIEW_CHANNEL_LABEL[r.channel]}${pageSuffix}`;
    if (r.action === "dry-run") {
      historia(r.historia).posts.push({ channel: label, scheduledAt: r.scheduledAt, image: previewImageDescription(r.channel), text: r.text });
    } else if (r.action === "x-payload") {
      historia(r.historia).posts.push({ channel: label, scheduledAt: r.payload.dueAt, image: previewImageDescription("x"), text: r.payload.text });
    } else if (r.action === "skipped" || r.action === "failed") {
      notices.push(`${label} ${r.historia}: ${r.action === "skipped" ? "pulado" : "FALHA"} — ${r.reason}`);
    }
  }
  if (o.result.legacyLinkedin.action === "would-cancel") {
    notices.push(`Post único legado da página LinkedIn (${o.result.legacyLinkedin.key}) será cancelado e substituído (--replace-linkedin-single).`);
  }
  for (const w of o.result.warnings) notices.push(`Aviso: ${w}`);
  const historias = RETROSPECTIVA_HISTORIAS.filter((h) => byHistoria.has(h)).map((h) => byHistoria.get(h)!);
  return {
    heading: `Retrospectiva de ${contentMonthLabel(o.cycle)} — posts públicos`,
    notices,
    historias,
    linkedinPerfil: o.perfilText ? { text: o.perfilText, scheduledAt: o.perfilAt ?? null } : null,
  };
}

/** Lê um arquivo local como data URI (o artefato roda sob CSP que bloqueia imagem remota, #3214). */
export function localImageDataUri(path: string): string | null {
  if (!existsSync(path)) return null;
  const mime = /\.png$/i.test(path) ? "image/png" : "image/jpeg";
  return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
}

export function parseSocialListArgs(argv: string[]): {
  skip: Set<string>;
  force: Set<RetrospectivaPostKey | RetrospectivaFacebookPageKey>;
  oldCancelled: Set<RetrospectivaPostKey | RetrospectivaFacebookPageKey>;
} {
  const skip = parseRetrospectivaSkip(getStringArg(argv, "skip", { example: "instagram,x:d2" }));
  // `--force` sem lista NÃO é global (ver SKILL): exige os canais.
  if (parseArgs(argv).flags.has("force")) throw new Error("--force exige a lista de canais (ex: --force instagram ou instagram:d2) — nunca global.");
  const force = parseSocialForce(getStringArg(argv, "force", { example: "instagram:d2" }));
  const oldCancelled = parseSocialForce(getStringArg(argv, "old-cancelled", { example: "facebook:d1" }), "--old-cancelled");
  return { skip, force, oldCancelled };
}

/**
 * #10819 + #14080: passa os posts ativos pelo planner de colisão e devolve a
 * agenda final. As 5 redes vão ao planner; no Facebook a conta é a 1ª página
 * habilitada e as outras entram em `alsoAccounts` (o post lógico sai no mesmo
 * horário em todas, então o espaçamento vale contra a grade de cada). Depois
 * do planner, `orderRetrospectivaScheduleByHistoria` refaz a ordem por rede
 * (história 1 antes da 2, a 2 antes da 3) sem mudar o conjunto de horários
 * que ele escolheu. `preferred` não é alterado.
 */
export function planRetrospectivaPostSchedule(
  preferred: RetrospectivaPostSchedule,
  grid: Parameters<typeof planDivulgacao>[0],
  active: readonly RetrospectivaPostKey[],
  fbAccounts: readonly string[],
  log: (m: string) => void = () => {},
  now = Date.now(),
): RetrospectivaPostSchedule {
  const s = Object.fromEntries(RETROSPECTIVA_HISTORIAS.map((h) => [h, { ...preferred[h] }])) as RetrospectivaPostSchedule;
  const requests = active.flatMap((key) => {
    const { channel, historia } = splitPostKey(key);
    const preferredAt = s[historia][channel];
    if (channel === "facebook") {
      return fbAccounts.length ? [{ key, account: fbAccounts[0], alsoAccounts: fbAccounts.slice(1), preferredAt }] : [];
    }
    const account = channel === "linkedin_pagina" ? "linkedin:diaria" : channel === "x" ? "twitter:diaria" : `${channel}:diaria`;
    return [{ key, account, preferredAt }];
  });
  const decisions = planDivulgacao(grid, requests, now);
  for (const d of decisions) {
    const { channel, historia } = splitPostKey(d.key as RetrospectivaPostKey);
    s[historia][channel] = d.at;
  }
  const ordered = orderRetrospectivaScheduleByHistoria(s, decisions.map((d) => splitPostKey(d.key as RetrospectivaPostKey)));
  for (const d of decisions) {
    const { channel, historia } = splitPostKey(d.key as RetrospectivaPostKey);
    const final = ordered[historia][channel];
    log(`[planner #10819] ${d.key} ${final}: ${d.premise}${final !== d.at ? ` (horário trocado com outra história da rede para manter a ordem 1 < 2 < 3, #14080)` : ""}`);
  }
  return ordered;
}

async function main(): Promise<void> {
  if (refuseDryRunValue(process.argv.slice(2), "publish-retrospectiva-social")) { process.exitCode = 1; return; }
  loadProjectEnv(ROOT);
  const argv = process.argv.slice(2);
  const cycle = requireMonthlyCycleArg(argv);
  const { values, flags } = parseArgs(argv);
  const dryRun = flags.has("dry-run");
  // #12584 item 5 — documento PDF é o padrão da página LinkedIn; `image` é o opt-out (capa única).
  const linkedInFormatArg = values["linkedin-format"] ?? "document";
  if (linkedInFormatArg !== "document" && linkedInFormatArg !== "image") {
    throw new Error(`--linkedin-format deve ser "document" (default) ou "image" (recebido: "${linkedInFormatArg}").`);
  }
  const documentOptOut = linkedInFormatArg === "image";
  const cycleDir = monthlyDir(cycle);

  let skip: Set<string>;
  let force: Set<RetrospectivaPostKey | RetrospectivaFacebookPageKey>;
  let oldCancelled: Set<RetrospectivaPostKey | RetrospectivaFacebookPageKey>;
  try {
    ({ skip, force, oldCancelled } = parseSocialListArgs(argv));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  const posts = RETROSPECTIVA_POST_KEYS.filter((k) => !skip.has(k));
  const skipFacebookPages = new Set([...skip].filter((k): k is RetrospectivaFacebookPageKey => retrospectivaFacebookPageSlug(k) !== null));

  const texts: Partial<Record<RetrospectivaHistoria, { corpo?: string; curto?: string }>> = {};
  for (const h of RETROSPECTIVA_HISTORIAS) {
    const read = (f: string) => {
      const p = resolve(cycleDir, "divulgacao", f);
      return existsSync(p) ? readFileSync(p, "utf8") : undefined;
    };
    const f = retrospectivaHistoriaFiles(h);
    texts[h] = { corpo: read(f.corpo), curto: read(f.curto) };
  }
  const draftPath = resolve(cycleDir, "draft.md");
  const draft = existsSync(draftPath) ? readFileSync(draftPath, "utf8") : "";
  const titles = Object.fromEntries(RETROSPECTIVA_HISTORIAS.map((h, i) => [h, extractDestaqueTitle(draft, i + 1)])) as Record<
    RetrospectivaHistoria,
    string | null
  >;

  type SocialCfg = { enabled?: boolean; disabled_reason?: string; buffer_channel_id?: string; cloudflare_worker_url?: string };
  const config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as Parameters<
    typeof resolveRetrospectivaPostScheduledAts
  >[0] & {
    publishing?: { social?: Record<string, SocialCfg> };
    monthly_send_schedule?: MonthlySendScheduleConfig;
  };
  const social = (config.publishing?.social ?? {}) as Record<string, SocialCfg | undefined>;
  const disabled: Partial<Record<RetrospectivaPostChannel, string>> = {};
  for (const ch of RETROSPECTIVA_POST_CHANNELS) {
    const c = social[ch === "x" ? "twitter" : ch === "linkedin_pagina" ? "linkedin" : ch];
    if (c?.enabled === false) disabled[ch] = c.disabled_reason || "enabled=false"; // `||`: motivo "" não pode reabilitar a rede
  }

  const { baseDate, fromRule } = resolveRetrospectivaBaseDate(cycle, {
    baseDate: values["base-date"],
    at: values["at"],
    rule: resolveMonthlySendSchedule(config.monthly_send_schedule),
  });
  let schedule: RetrospectivaPostSchedule | null = null;
  let perfilAt: string | null = null; // #11800: horário do post manual do perfil, pro preview
  const resolveScheduledAts = async (active: readonly RetrospectivaPostKey[] = []): Promise<RetrospectivaPostSchedule> => {
    const preferred = resolveRetrospectivaPostScheduledAts(config, { at: values["at"], baseDate });
    const grid = await loadDivulgacaoGrid(config, [preferred.d1.linkedin_pagina.slice(0, 10)]);
    const fbAccounts = facebookPages.map((p) => `facebook:${p.slug}`);
    const s = planRetrospectivaPostSchedule(preferred, grid, active, fbAccounts, (m) => console.error(m));
    schedule = s;
    let perfil: string;
    try {
      perfil = resolveRetrospectivaScheduledAts(config, { at: values["at"], baseDate }).perfil;
      const personalGrid = await loadDivulgacaoGrid(config, [perfil.slice(0, 10)]);
      perfil = planDivulgacao(personalGrid, [{ key: "perfil", account: "linkedin:pessoal", preferredAt: perfil }])[0].at;
      perfilAt = perfil;
    } catch (e) {
      perfil = `(não resolvido: ${(e as Error).message})`;
    }
    console.log(
      `Agenda (#9508) — dia ${s.d1.linkedin_pagina.slice(0, 10)}, as 5 redes pelo planner #10819 (horário por rede)` +
        (values["at"]
          ? " — dia tirado do --at"
          : baseDate
            ? ` — D+1 do envio em ${baseDate}${fromRule ? " (regra do 1º sábado, #9473)" : ""}`
            : " — D+1 de HOJE (regra do 1º sábado indisponível p/ este ciclo; passe --base-date com a data do envio do e-mail)") +
        `:\n${RETROSPECTIVA_HISTORIAS.map((h) => `  ${h}: ${s[h].linkedin_pagina} (preferência; veja o scheduled_at por rede no JSON)`).join("\n")}` +
        `\n  linkedin_perfil (manual, 1 post só) = ${perfil}`,
    );
    return s;
  };

  const workerUrl = resolveSocialWorkerUrl({ publishing: { social } }, { preferSlot: "instagram" });
  const workerToken = resolveSocialWorkerToken();
  // #10458: credencial via helper único (env > ~/.config/diaria/.fb-credentials.json, este
  // só pra `diaria`). A Retrospectiva publica em CADA página habilitada de
  // publishing.social.facebook.pages (decisão do editor, 19/10/2026 — igual
  // weekly e "É IA?"), com state e store por página. Página desligada é
  // pulada sem ruído; nenhuma ligada = Facebook pulado.
  const fbResolved = loadResolvedFacebookPages(ROOT, config);
  const fbApiVersion = fbResolved.apiVersion;
  const fbEnabled = enabledFacebookPages(fbResolved.pages);
  const fbBySlug = new Map(fbEnabled.map((p) => [p.slug, p]));
  const unknownSlugs = unknownFacebookPageSlugs([...skip, ...force, ...oldCancelled], fbResolved.pages.map((p) => p.slug));
  if (unknownSlugs.length > 0) {
    console.error(
      `página(s) Facebook desconhecida(s) em --skip/--force/--old-cancelled: ${unknownSlugs.join(", ")} ` +
        `(publishing.social.facebook.pages tem: ${fbResolved.pages.map((p) => p.slug).join(", ")}).`,
    );
    process.exit(2);
  }
  const facebookPages: RetrospectivaFacebookPage[] = fbEnabled.map((p) => ({
    slug: p.slug,
    utmContent: p.utmContent,
    // A default sem credencial barra o pré-voo (missingCredentials, abaixo); as outras falham isoladas.
    missing: p.slug !== DEFAULT_FACEBOOK_PAGE_SLUG && p.missing.length > 0 ? `${p.missing.join("/")} ausentes` : null,
  }));
  if (fbEnabled.length === 0 && !disabled.facebook) {
    disabled.facebook = "nenhuma página habilitada em publishing.social.facebook.pages (#10458)";
  }

  const missingCredentials: Partial<Record<RetrospectivaPostChannel, string>> = {};
  const fbDefault = fbBySlug.get(DEFAULT_FACEBOOK_PAGE_SLUG);
  if (fbDefault && fbDefault.missing.length > 0) missingCredentials.facebook = `${fbDefault.missing.join("/")} ausentes`;
  if (!workerUrl || !workerToken) {
    // Sem o Worker não há agendamento (Instagram/Threads não agendam pela API;
    // a página LinkedIn cairia no `make_now` — publicaria AGORA).
    missingCredentials.linkedin_pagina = missingCredentials.instagram = missingCredentials.threads =
      "Worker não configurado (DIARIA_LINKEDIN_CRON_URL/_TOKEN)";
  }

  const prepareImages = async (historias: RetrospectivaHistoria[]): Promise<Partial<Record<RetrospectivaHistoria, HistoriaImages>>> => {
    // Sem Georgia a arte sai com fallback de fonte, fora da marca, em silêncio (#4090).
    await assertBrandSerifAvailable("publish-retrospectiva-social");
    const fontSize = retrospectivaCoverFontSize(RETROSPECTIVA_HISTORIAS.map((h) => titles[h] ?? ""));
    const kicker = `Retrospectiva de ${contentMonthLabel(cycle)}`;
    const out: Partial<Record<RetrospectivaHistoria, HistoriaImages>> = {};
    for (const h of historias) {
      const local = await renderRetrospectivaCards({ cycleDir, cycle, historia: h, title: titles[h]!, corpo: texts[h]!.corpo!, kicker, fontSize });
      if (dryRun) {
        out[h] = { cards: local, pendingUpload: true };
        continue;
      }
      const urls = await Promise.all(RETROSPECTIVA_CARD_SLOTS.map((s) => uploadMonthlyImage(local[s], cycle, ROOT)));
      const cards = Object.fromEntries(RETROSPECTIVA_CARD_SLOTS.map((s, i) => [s, urls[i]])) as RetrospectivaCardSet;
      // #14893: capa do carrossel com o indicador (só existe com o flag ligado).
      if (local.carouselCover) cards.carouselCover = await uploadMonthlyImage(local.carouselCover, cycle, ROOT);
      out[h] = { cards, pendingUpload: false };
    }
    return out;
  };

  const r = await runRetrospectivaSocialDispatch({
    cycle,
    cycleDir,
    posts,
    texts,
    titles,
    resolveScheduledAts,
    prepareImages,
    force,
    oldCancelled,
    facebookPages,
    skipFacebookPages,
    replaceLinkedinSingle: flags.has("replace-linkedin-single"),
    dryRun,
    disabled,
    xChannelId: social.twitter?.buffer_channel_id ?? null,
    missingCredentials,
    dispatchers: {
      linkedin: (i, publishedPath) => {
        const ctx: DispatchContext = {
          publishedPath,
          // Vazio DE PROPÓSITO: o `dispatchEntry` roteia horário vencido pro
          // `make_now` (post imediato) e `allowImmediateFallback: false` só
          // cobre falha do Worker. Sem URL do Make, esse caminho falha em vez
          // de publicar — post da Retrospectiva nunca sai fora da agenda.
          webhookUrl: "",
          apiKey: process.env.MAKE_WEBHOOK_API_KEY || undefined,
          workerUrl,
          workerToken,
          useWorkerForScheduled: true,
          editionDate: `retrospectiva-${cycle}`,
          rootDir: ROOT,
        };
        return dispatchEntry(
          retrospectivaLinkedInDispatchInput(i, {
            cycle,
            cycleDir,
            title: titles[i.historia],
            documentOptOut,
            upload: defaultLinkedInPdfUploader(config as LinkedInPdfUploaderConfig),
          }),
          ctx,
        );
      },
      facebook: async (i, slug) => {
        const pg = fbBySlug.get(slug);
        if (!pg || pg.missing.length > 0) throw new Error(`página Facebook ${slug} sem credencial (${pg?.missing.join("/") ?? "fora do config"})`);
        return dispatchRetrospectivaFacebookPage(i, pg, fbApiVersion); // #14170: retry sem duplicar
      },
      worker: (channel, i) => dispatchRetrospectivaWorkerPost(channel, i, { cycle, workerUrl, workerToken }), // #14242
      cancelWorker: (key) => deleteFromWorkerQueue(workerUrl, workerToken, key, "publish-retrospectiva-social"),
    },
    verifyWorker: (p) => verifyWorkerDispatch(p, workerUrl, workerToken),
    // #14860: só leitura (`GET /dlq`). Sem Worker configurado, lança: a
    // reconciliação vira aviso e o comportamento é o de antes.
    fetchWorkerDlq: async () => {
      if (!workerUrl || !workerToken) throw new Error("Worker não configurado (DIARIA_LINKEDIN_CRON_URL/_TOKEN)");
      return (await fetchWorkerDlq(workerUrl, workerToken)).items;
    },
    // #10819: `resolveScheduledAts` acima planeja as 5 redes contra a grade.
    plannedChannels: new Set(RETROSPECTIVA_POST_CHANNELS),
    dailyEditionCheck: (aammdd) => {
      const dir = resolve(ROOT, editionDir(aammdd));
      const store = resolve(dir, "_internal", "06-social-published.json");
      let livePosts = 0;
      if (existsSync(store)) {
        // Store ilegível conta como conflito: na dúvida, não agendar em cima da diária.
        try {
          livePosts = readSocialPublished(store).posts.filter(isLiveDailyPost).length;
        } catch {
          livePosts = 1;
        }
      }
      return { dirExists: existsSync(dir), livePosts };
    },
  });

  for (const w of r.warnings) {
    console.error(`AVISO: ${w}`);
    logEvent({ edition: cycle, stage: null, agent: "publish-retrospectiva-social", level: "warn", message: w }, ROOT);
  }
  // #14860: post que o store dava como agendado e o Worker tem na DLQ — um
  // evento por post, com a chave da fila e o motivo, pro /diaria-log achar.
  for (const d of r.dlqReconciled) {
    logEvent(
      {
        edition: cycle,
        stage: null,
        agent: "publish-retrospectiva-social",
        level: "warn",
        message: `${d.key} reconciliado como ${d.status} pela DLQ do Worker (#14860)`,
        details: { worker_queue_key: d.workerQueueKey, reason: d.reason, persisted: d.persisted, dry_run: dryRun },
      },
      ROOT,
    );
  }
  const sched = schedule as RetrospectivaPostSchedule | null;
  if (values["at"] && sched) {
    const slots = RETROSPECTIVA_HISTORIAS.map((h) => sched[h].linkedin_pagina);
    if (!slots.some((x) => Date.parse(x) === Date.parse(values["at"]!))) {
      const msg = `--at só escolhe o DIA (${sched.d1.linkedin_pagina.slice(0, 10)}); o horário "${values["at"]}" é descartado — os posts saem nos slots ${slots.join(", ")}`;
      console.error(`AVISO: ${msg}`);
      logEvent({ edition: cycle, stage: null, agent: "publish-retrospectiva-social", level: "warn", message: msg }, ROOT);
    }
  }
  for (const x of r.results) {
    if (x.action !== "dispatched" && x.action !== "failed") continue;
    logEvent(
      {
        edition: cycle,
        stage: null,
        agent: "publish-retrospectiva-social",
        level: x.action === "failed" || r.verifyError ? "warn" : "info",
        message: `${x.page && x.page !== DEFAULT_FACEBOOK_PAGE_SLUG ? `facebook@${x.page}:${x.historia}` : x.key} ${x.action} para ${(schedule as RetrospectivaPostSchedule | null)?.[x.historia][x.channel] ?? "?"}`,
        details: x.action === "failed" ? { reason: x.reason } : { url: x.entry.url, worker_queue_key: x.entry.worker_queue_key ?? null },
      },
      ROOT,
    );
  }
  // #12584 item 5 (#12372 item 2) — documento tentado e não saiu: alarme ao editor.
  if (!dryRun) {
    const linkedinEntries = r.results.flatMap((x) => (x.action === "dispatched" && x.channel === "linkedin_pagina" ? [{ ...x.entry, destaque: x.historia }] : []));
    await alarmLinkedInDocumentFallbacks(linkedinEntries, cycle, undefined, {
      label: "Retrospectiva",
      store: "_internal/divulgacao-social-d{N}-published.json",
    });
  }
  if (r.legacyLinkedin.action !== "none") {
    logEvent(
      {
        edition: cycle,
        stage: null,
        agent: "publish-retrospectiva-social",
        level: r.legacyLinkedin.action === "cancelled" || r.legacyLinkedin.action === "would-cancel" ? "info" : "warn",
        message: `post único legado da página LinkedIn: ${r.legacyLinkedin.action}`,
        details: r.legacyLinkedin,
      },
      ROOT,
    );
  }
  // #11800: o --dry-run grava o preview do gate (mesmo artefato Social Preview
  // da diária, imagens embutidas) — a skill publica com a Artifact tool.
  let previewHtml: string | null = null;
  let previewError: string | null = null;
  if (dryRun) {
    try {
      const perfilPath = resolve(cycleDir, "divulgacao", "linkedin-perfil.md");
      const perfilText = !skip.has("linkedin_perfil") && existsSync(perfilPath) ? readFileSync(perfilPath, "utf8").trim() : null;
      const input = buildRetrospectivaPreviewInput({ cycle, cycleDir, result: r, titles, perfilText, perfilAt, toImageUrl: localImageDataUri });
      previewHtml = resolve(cycleDir, "_internal", RETROSPECTIVA_SOCIAL_PREVIEW_FILENAME);
      mkdirSync(dirname(previewHtml), { recursive: true });
      writeFileSync(previewHtml, buildRetrospectivaSocialHtml(input), "utf8");
    } catch (e) {
      previewHtml = null;
      previewError = (e as Error).message;
      console.error(`AVISO: preview do gate (#11800) não gerado: ${previewError}`);
    }
  }
  console.log(
    JSON.stringify(
      {
        cycle,
        dry_run: dryRun,
        legacy_linkedin: r.legacyLinkedin,
        preview_html: previewHtml,
        preview_error: previewError,
        warnings: r.warnings,
        dlq_reconciled: r.dlqReconciled,
        results: r.results,
        verify_error: r.verifyError,
        state_write_errors: r.stateWriteErrors,
      },
      null,
      2,
    ),
  );
  if (r.legacyLinkedin.action === "already-gone") {
    console.error(
      "AVISO: o post único legado da página LinkedIn já tinha saído da fila (provavelmente publicado) — os 3 por história foram enviados mesmo assim.",
    );
  }
  if (r.results.some((x) => x.action === "failed") || r.verifyError || r.stateWriteErrors.length > 0) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`publish-retrospectiva-social: ${(e as Error).message}`);
    process.exit(1);
  });
}

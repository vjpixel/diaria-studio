/**
 * scripts/lib/diaria/short-corte.ts (#11795)
 *
 * Miolo PURO do vídeo vertical AVULSO (um "corte" fora de edição, ex.: um
 * trecho de mentoria em `Cortes para as redes`) publicado pelo
 * `publish-shorts.ts --corte SLUG`.
 *
 * Até o #11795 o `publish-shorts.ts` só funcionava a partir de uma edição, e o
 * agendamento de um corte (01/11/2026) saiu com workarounds: um `02-reviewed.md`
 * sintético com um DESTAQUE 1 falso, nome de arquivo e chave de R2 da edição
 * do dia (`diaria-comentada-261102-short.mp4`), `--edition-url` só pra
 * satisfazer o plano, e o horário caindo na rotação do teste do #10831.
 *
 * O modo corte resolve isso com:
 *   - título e gancho explícitos (`--title`, `--hook`), nunca um D1;
 *   - registro próprio em `data/cortes/{slug}/` (`corte.json` + o registro por
 *     destino de sempre, `_internal/06-shorts-published.json`), fora de
 *     `data/editions/` — não conta como amostra do teste de horário;
 *   - chaves de R2 próprias (`shorts/cortes/{slug}.mp4`), que não colidem com
 *     o vertical da edição do dia;
 *   - horário explícito (`--at HH:MM`), fora da rotação do #10831;
 *   - sem delegar aos timers do 300 (eles procuram a pasta da edição e não
 *     enxergam o corte): o que a API não agenda fica `pending_schedule`, com o
 *     comando de re-execução no `owners` do plano;
 *   - #11912: o que o timer do 300 (`Diaria-Shorts-Cortes`) publica depende do
 *     "pode publicar" do editor gravado no `corte.json` (destinos e sha256 do
 *     vídeo e da capa), nunca da simples existência do arquivo.
 */

import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  INSTAGRAM_CAPTION_MAX_CHARS,
  INSTAGRAM_MAX_COLLABORATORS,
  LINKEDIN_COMMENTARY_MAX_CHARS,
  TIKTOK_CAPTION_MAX_CHARS,
  instagramAuthorUsername,
  threadsTextLength,
  type ShortTime,
} from "./short-video.ts";
import { THREADS_TEXT_MAX_CHARS } from "../threads-api.ts";
import { TWITTER_CHAR_LIMIT, computeTwitterWeightedLength } from "../twitter-weight.ts";

/** Especificação do corte, gravada em `data/cortes/{slug}/corte.json`. */
export interface CorteSpec {
  /** #11944: aviso durável do escape --allow-unwatched-dir; nenhum timer vigia esta pasta. */
  unwatched_dir_warning?: string;
  slug: string;
  /** Dia da publicação, AAMMDD. */
  date: string;
  /** HH:MM BRT. */
  hhmm: string;
  title: string;
  /** Gancho: a 1ª frase vai no texto de cada rede (mesmo papel do corpo do D1). */
  hook: string;
  /** Caminho do vertical: relativo à pasta do corte quando está nela (`corteVideoRef`), senão absoluto. */
  video: string;
  /**
   * #15310: vídeo próprio por destino (id do destino → caminho, no formato de
   * `video`). A série "IA em 1 minuto" tem uma versão por rede, com finais
   * diferentes (YouTube "o link tá nos comentários", Instagram "Comenta AULA" (sem automação de DM desde a #17594),
   * TikTok sem CTA). Destino sem chave usa `video`. Gravado por
   * `--video-for DESTINO=ARQUIVO[,DESTINO=ARQUIVO]`. Mudar é queda `content`
   * do "pode publicar", e o sha256 de cada um entra na impressão digital
   * (`videos_sha256`).
   */
  videos?: Record<string, string>;
  /**
   * #15224: legenda própria por destino (id do destino, ex. `instagram`,
   * `facebook:diaria`, `linkedin_profile`, `threads_profile`, `x`, `x_profile`, `tiktok`,
   * `youtube_shorts` = descrição do Short). Substitui a legenda que o plano
   * monta com título + gancho; destino sem chave segue a legenda padrão.
   * Gravada por `--captions-file` (JSON `{ destino: texto }`). Mudar é queda
   * `plan` do "pode publicar".
   */
  captions?: Record<string, string>;
  /**
   * #15224: autora do Reels SÓ deste corte, no formato de
   * `publishing.shorts.instagram_author_page` (slug de página com Instagram
   * vinculado, ou `null` = a conta da diar.ia.br do env). Ausente = a config.
   * Gravada por `--instagram-author SLUG|null`.
   */
  instagram_author_page?: string | null;
  /**
   * #15224: collabs do Reels SÓ deste corte (usernames sem `@`, máx. 3; `[]` =
   * sem collab). Ausente = a config. Gravada por `--instagram-collab a,b|none`.
   */
  instagram_collaborators?: string[];
  /**
   * #11912: o "pode publicar" do editor. Só o `--publish --confirm-publish`
   * do corte grava (`withCortePublishAuthorization`); o dry-run nunca. O
   * `--update-scheduled --publish --confirm-publish` do corte devolve uma
   * autorização derrubada por mudança de PLANO (`planCorteAuthorizationRestore`),
   * nunca uma derrubada por conteúdo. Sem ele, o timer do 300
   * (`Diaria-Shorts-Cortes`) não publica nada.
   */
  publish_confirmed_at?: string;
  /**
   * #11912: destinos que o `--publish` confirmado autorizou: o `--only` usado,
   * ou, sem `--only`, a lista concreta dos destinos da config naquele momento
   * (destino ligado depois não entra).
   */
  publish_confirmed_destinations?: string[];
  /**
   * #11912: impressão digital (sha256) do vídeo e da capa aprovados,
   * obrigatória com a autorização. Trocar o arquivo depois do "pode publicar"
   * (re-export no mesmo `--video`, outro `--from-drive`, outra `--cover`) não
   * herda a autorização.
   */
  publish_confirmed_content?: CorteContentFingerprint;
  /**
   * #11912: quando a última autorização caiu (plano ou conteúdo mudou). Os
   * quatro `publish_revoked_*` andam juntos e convivem com uma autorização
   * parcial (destinos diferentes): o "pode publicar" de um `--only` menor tira
   * da lista só os destinos que concedeu; a lista vazia apaga o registro.
   */
  publish_revoked_at?: string;
  /** #11912: os destinos que estavam autorizados e caíram (o timer alarma `revoked` se ficarem pendentes). */
  publish_revoked_destinations?: string[];
  /**
   * #11912: por que caiu. `plan` (título, gancho, data, horário): o
   * `--update-scheduled --publish --confirm-publish` pode restaurar, desde que
   * o vídeo e a capa sejam os aprovados (`publish_revoked_content`). `content`
   * (vídeo ou capa, inclusive outro `--video`): só um `--publish
   * --confirm-publish` explícito, sem `--update-scheduled`, autoriza de novo.
   */
  publish_revoked_reason_kind?: CorteRevocationKind;
  /** #11912: a impressão digital aprovada antes da queda `plan` (o restore confere contra ela). */
  publish_revoked_content?: CorteContentFingerprint;
  /**
   * #13000: quando o `--cancel --confirm SLUG` rodou. O cancelamento tira o
   * "pode publicar" (o timer do 300 e o vigia de cortes sem dono não agem
   * sem ele) e nunca convive com `publish_confirmed_at`: um novo `--publish
   * --confirm-publish` do corte apaga estes dois campos.
   */
  cancelled_at?: string;
  /** #13000: destinos que o cancelamento de fato tirou do ar/da fila (pode ser parcial). */
  cancelled_destinations?: string[];
  /**
   * #15451: o Reel do Instagram deste corte foi AGENDADO À MÃO no instagram.com
   * (passo guiado, vídeo acima do teto da API, #15406), gravado por
   * `--corte SLUG --mark instagram=scheduled`. O registro do vertical só ganha
   * a entrada `instagram` depois do horário (#15411), então sem esta marca o
   * `--cancel`/`--reschedule` e a troca de vídeo não sabiam do post agendado
   * na plataforma. Sai com `--mark instagram=unscheduled`, depois de excluir o
   * post em instagram.com/scheduled_content/.
   */
  instagram_guided_scheduled?: CorteGuidedSchedule;
  /**
   * #15227: comentário do Short ("link nos comentários"), gravado por
   * `--youtube-comment-file`. Depois que o `youtube_shorts` do corte está no
   * registro, o timer do 300 posta o comentário quando o vídeo fica público
   * (`scripts/lib/diaria/corte-youtube-comment.ts`) e avisa o editor para
   * fixar. Não entra no "pode publicar" (não muda o upload); só sai depois
   * dele, porque o comentário espera o Short registrado.
   */
  youtube_comment?: string;
}

/** #15451: o Reel agendado à mão pelo passo guiado (ver `CorteSpec.instagram_guided_scheduled`). */
export interface CorteGuidedSchedule {
  /** Horário programado no instagram.com (ISO). */
  scheduled_at: string;
  /** Conta autora onde o post está agendado (`@usuario`, ou a descrição da página quando o usuário não é conhecido). */
  account: string;
  /** sha256 do vídeo que o Instagram do corte sobe (o enviado à mão); `null` = arquivo ausente ao marcar. */
  video_sha256: string | null;
  /** Quando a marca foi gravada (ISO). */
  marked_at: string;
}

/** #11912: motivo da queda do "pode publicar" (ver `publish_revoked_reason_kind`). */
export type CorteRevocationKind = "plan" | "content";

/** #11912: sha256 (hex) do vídeo e da capa do corte; `null` = arquivo ausente. */
export interface CorteContentFingerprint {
  video_sha256: string | null;
  cover_sha256: string | null;
  /**
   * #15245: sha256 do texto aprovado (`corteTextSha256`), gravado pela
   * autorização. Ausente nas autorizações anteriores (não são conferidas).
   */
  text_sha256?: string;
  /**
   * #15310: sha256 do vídeo próprio de cada destino (`CorteSpec.videos`);
   * `null` = arquivo ausente nesta máquina. Ausente = o corte não tem vídeo
   * por destino (todos usam `video_sha256`).
   */
  videos_sha256?: Record<string, string | null>;
  /**
   * #15491: duração (s) do vídeo que o Instagram do corte sobe (o próprio do
   * destino, senão o `video`), medida no `--publish` confirmado. Só a
   * autorização grava; ausente = não medida (autorização antiga ou duração
   * ilegível). O timer do 300 decide o passo guiado por ela quando o mp4 do
   * Instagram não está na máquina (`corteGuidedTimerDestinations`). Não entra
   * na comparação de conteúdo (`corteContentCheck`): é derivada dos bytes já
   * conferidos pelo sha256.
   */
  instagram_duration_seconds?: number;
}

export const CORTE_SPEC_FILE = "corte.json";

/**
 * #12998/#12999: a pasta é de um corte avulso (tem `corte.json`)? A pasta de
 * uma edição nunca tem. Os leitores do registro do vertical e das marcas de
 * envio usam isto para não comparar o `aammdd` do arquivo com a data atual do
 * corte, que muda num reagendamento.
 */
export function isCorteDir(dir: string): boolean {
  return existsSync(join(dir, CORTE_SPEC_FILE));
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const DATE_RE = /^\d{6}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** Slug do corte: minúsculas, dígitos e hífen (vira nome de pasta e chave de R2). */
export function validateCorteSlug(slug: string): string | null {
  return SLUG_RE.test(slug) ? null : `--corte espera um slug em minúsculas, dígitos e hífen (2 a 64 caracteres), recebeu ${JSON.stringify(slug)}`;
}

/** Pasta dos cortes, relativa à raiz do repo. */
export const CORTES_REL_DIR = "data/cortes";

/** Pasta do corte, relativa à raiz do repo. */
export function corteRelDir(slug: string): string {
  return `data/cortes/${slug}`;
}

/**
 * #11911: escape explícito do `publish-shorts.ts` para rodar de uma pasta que
 * nenhum timer nem vigia enxerga — no modo corte, fora de `data/cortes/{slug}/`;
 * no modo edição, fora de `data/editions/{AAMM}/{AAMMDD}/`.
 */
export const ALLOW_UNWATCHED_DIR_FLAG = "allow-unwatched-dir";

/**
 * #11911: caminho real de `p` mesmo que ele (ou o fim dele) ainda não exista —
 * resolve o maior ancestral existente e reanexa o resto. `data/` é symlink pro
 * Google Drive e a pasta do corte nasce na 1ª rodada, então `realpath` puro falharia
 * justamente no caso comum. Só sobe ao ancestral quando o caminho não existe
 * (`ENOENT`/`ENOTDIR`); qualquer outro erro (permissão, laço de symlink) é
 * relançado, nunca tratado como "pasta nova".
 */
export function realpathLenient(p: string, realpath: (p: string) => string = realpathSync): string {
  const abs = resolve(p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return join(realpath(cur), ...rest);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
      const parent = dirname(cur);
      if (parent === cur) return abs;
      rest.unshift(basename(cur));
      cur = parent;
    }
  }
}

/**
 * #11944 item 2: dois caminhos REAIS (`realpathLenient`) são a mesma pasta? No
 * Windows (`win32`) a comparação ignora maiúsculas: o NTFS não as distingue, e
 * um `--edition-dir` com outra caixa era recusado como "fora da pasta
 * canônica". Nas demais plataformas, comparação exata.
 */
export function samePathOnPlatform(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * #11944 item 4: aspas simples de shell POSIX para os comandos de re-execução
 * que o plano imprime. `JSON.stringify` usa aspas duplas, dentro das quais o
 * shell ainda expande `$` e crase.
 */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'"'"'`)}'`;
}

/** #11911: desfecho da conferência da pasta do corte (`checkCorteDir`). */
export type CorteDirCheck =
  | { ok: true; outside: false }
  | { ok: true; outside: true; dir: string; warning: string }
  | { ok: false; error: string };

/**
 * Puro (#11911): a pasta do corte (`--edition-dir`, ou a canônica) é
 * `data/cortes/{slug}/` do repo? Só ela é vista pelo timer do 300
 * (`Diaria-Shorts-Cortes`) e pelo vigia de cortes sem dono
 * (`corte-owner-watch.ts`). Em 02/11/2026 o vertical de um corte rodou no modo
 * EDIÇÃO com `--edition-dir ~/diaria-cortes/...`, e os timers de Instagram da
 * edição, que só procuram a pasta canônica, ficaram cegos (o timer e o vigia do
 * corte ainda não existiam ou não estavam armados). Esta conferência impede o
 * mesmo buraco no modo corte.
 * A comparação é pelo caminho REAL (symlink e `..` resolvidos), nunca pelo texto.
 * Fora dela: recusa, a menos do escape `--allow-unwatched-dir`, que devolve o
 * aviso de que nenhum alarme de destino faltante cobre o corte. O escape também
 * é recusado quando `data/cortes/{slug}/corte.json` já existe: o timer e o vigia
 * continuariam lendo o corte canônico (talvez já autorizado) e publicariam de novo.
 */
export function checkCorteDir(input: {
  slug: string;
  dir: string;
  /** `data/cortes` do repo. */
  cortesRoot: string;
  allowUnwatched: boolean;
  realpath?: (p: string) => string;
  exists?: (p: string) => boolean;
  /** #11944: plataforma da comparação (default `process.platform`). */
  platform?: NodeJS.Platform;
}): CorteDirCheck {
  const real = (p: string) => realpathLenient(p, input.realpath);
  const actual = real(input.dir);
  const canonical = real(join(input.cortesRoot, input.slug));
  if (samePathOnPlatform(actual, canonical, input.platform)) return { ok: true, outside: false };
  const dir = resolve(input.dir);
  const where = actual === dir ? dir : `${dir} (caminho real ${actual})`;
  if (!input.allowUnwatched) {
    return {
      ok: false,
      error:
        `a pasta do corte ${where} fica fora de ${corteRelDir(input.slug)}/: o timer do 300 (${CORTE_TIMER_TASK}) e o vigia de cortes sem dono só leem ${CORTES_REL_DIR}/, então nenhum destino que faltar deste corte gera alarme. ` +
        `Mova ou registre o corte em ${corteRelDir(input.slug)}/ (rode sem --edition-dir; o --video pode apontar para o arquivo onde ele estiver). ` +
        `Para rodar mesmo assim, sem alarme, passe --${ALLOW_UNWATCHED_DIR_FLAG} (#11911)`,
    };
  }
  const canonicalSpec = join(input.cortesRoot, input.slug, CORTE_SPEC_FILE);
  if ((input.exists ?? existsSync)(canonicalSpec)) {
    return {
      ok: false,
      error:
        `--${ALLOW_UNWATCHED_DIR_FLAG} recusado: ${canonicalSpec} já existe, e o timer ${CORTE_TIMER_TASK} e o vigia de cortes sem dono continuariam lendo esse corte canônico (e publicariam de novo o que ele tiver autorizado). ` +
        `Revogue a autorização do corte canônico (um --corte ${input.slug} sem --edition-dir que mude título, gancho, data ou horário derruba o "pode publicar", #11912) ou use outro slug para a pasta de fora (#11911)`,
    };
  }
  return {
    ok: true,
    outside: true,
    dir,
    warning:
      `corte "${input.slug}" fora de ${CORTES_REL_DIR}/ (${where}) por --${ALLOW_UNWATCHED_DIR_FLAG}: nenhum alarme de destino faltante cobre este corte ` +
      `(o timer ${CORTE_TIMER_TASK} e o vigia de cortes sem dono só leem ${CORTES_REL_DIR}/); confira cada destino à mão (#11911)`,
  };
}

/** Nome do vertical baixado na pasta do corte (`--from-drive` sem `--video`). */
export function corteVideoFileName(slug: string): string {
  return `corte-${slug}.mp4`;
}

/**
 * Como o `video` vai para o `corte.json`: RELATIVO à pasta do corte quando o
 * arquivo está dentro dela (caso `--from-drive`), senão o caminho absoluto.
 * `data/` sincroniza entre as máquinas; um absoluto de uma máquina não existe
 * na outra, então a re-execução dos `owners` cairia em "vídeo curto ausente".
 */
export function corteVideoRef(corteDir: string, absVideo: string): string {
  const rel = relative(corteDir, absVideo);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : absVideo;
}

/** Caminho do vertical a partir do `video` do `corte.json` (relativo = dentro da pasta do corte). */
export function resolveCorteVideo(corteDir: string, video: string): string {
  return isAbsolute(video) ? video : join(corteDir, video);
}

/**
 * Aviso quando o vídeo do corte está fora de `data/` (não sincroniza entre as
 * máquinas): a re-execução em outra máquina não vai achar o arquivo.
 */
export function corteVideoPortabilityWarning(video: string, dataDir: string): string | null {
  if (!isAbsolute(video)) return null;
  const rel = relative(dataDir, video);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return null;
  return `vídeo do corte fora de data/ (${video}): re-execução em outra máquina não acha o arquivo — use --from-drive ou copie o vídeo para a pasta do corte`;
}

/**
 * Chaves do corte no R2. Prefixo próprio (`shorts/cortes/`): nunca o
 * `shorts/diaria-comentada-{AAMMDD}-short.mp4` da edição do dia.
 */
export function corteR2Key(slug: string, kind: "video" | "cover"): string {
  return kind === "video" ? `shorts/cortes/${slug}.mp4` : `shorts/cortes/${slug}-cover.jpg`;
}

/**
 * #15310: chave do R2 do vídeo que `destination` sobe no corte. Com vídeo
 * próprio (`videos[destination]`), objeto próprio
 * (`shorts/cortes/{slug}--{destino}.mp4`, `:` vira `-`): a chave comum do
 * corte (`corteR2Key`) carrega o `video` e é reaproveitada pelos outros
 * destinos, então outros bytes na mesma chave trocariam o vídeo deles.
 */
export function corteDestinationVideoR2Key(spec: Pick<CorteSpec, "slug" | "videos">, destination: string): string {
  if (!spec.videos?.[destination]) return corteR2Key(spec.slug, "video");
  return `shorts/cortes/${spec.slug}--${destination.replace(/[^a-z0-9_-]/g, "-")}.mp4`;
}

/**
 * #15310: destinos que não sobem vídeo próprio (o repost da página reposta o
 * post do perfil); `videos` com chave deles é recusado.
 */
export const CORTE_VIDEO_FOR_FORBIDDEN_DESTINATIONS: readonly string[] = ["linkedin_page_repost"];

/**
 * Pure (#15310): `--video-for DESTINO=ARQUIVO[,DESTINO=ARQUIVO]` no formato do
 * `corte.json`. `resolveRef` transforma o caminho como o `--video`
 * (`corteVideoRef`). `DESTINO=default` remove o vídeo próprio do destino
 * (volta ao `video`), e vira `null` no mapa devolvido. Lança com o problema.
 */
export function parseCorteVideoForFlag(raw: string, resolveRef: (path: string) => string): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error("--video-for vazio: espera DESTINO=ARQUIVO[,DESTINO=ARQUIVO]");
  for (const part of parts) {
    const eq = part.indexOf("=");
    const dest = eq > 0 ? part.slice(0, eq).trim() : "";
    const file = eq > 0 ? part.slice(eq + 1).trim() : "";
    if (!dest || !file) throw new Error(`--video-for: ${JSON.stringify(part)} não é DESTINO=ARQUIVO`);
    if (!CAPTION_KEY_RE.test(dest)) throw new Error(`--video-for: ${JSON.stringify(dest)} não é um id de destino`);
    if (dest in out) throw new Error(`--video-for: destino ${dest} repetido`);
    out[dest] = file === "default" ? null : resolveRef(file);
  }
  return out;
}

/**
 * Pure (#15310): o mapa `videos` do corte depois do `--video-for` desta rodada
 * (a flag vence por destino; `null` remove). Mapa vazio vira `undefined` (o
 * campo some do `corte.json`).
 */
export function mergeCorteVideos(existing: Record<string, string> | undefined, flag: Record<string, string | null> | undefined): Record<string, string> | undefined {
  if (!flag) return existing;
  const next: Record<string, string> = { ...(existing ?? {}) };
  for (const [k, v] of Object.entries(flag)) {
    if (v === null) delete next[k];
    else next[k] = v;
  }
  return Object.keys(next).length ? next : undefined;
}

/** Pure (#15310): texto estável do mapa (chaves em ordem), para comparar specs e impressões digitais. */
export function stableMapValue(v: Record<string, unknown> | undefined): string | undefined {
  if (!v) return undefined;
  return JSON.stringify(Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

/**
 * Pure (#15310): destinos de `videos` que a config não conhece, ou que não
 * sobem vídeo. Lista vazia = ok. Quem chama recusa a rodada (como o `--only` e
 * as `captions` com destino desconhecido): nome errado faria o destino certo
 * sair com o vídeo padrão em silêncio.
 */
export function corteVideosProblems(videos: Readonly<Record<string, string>> | undefined, known: ReadonlySet<string>): string[] {
  if (!videos) return [];
  const problems: string[] = [];
  const unknown = Object.keys(videos).filter((k) => !known.has(k));
  if (unknown.length) problems.push(`corte.json videos com destino desconhecido: ${unknown.join(", ")} (válidos: ${[...known].join(", ")})`);
  const forbidden = Object.keys(videos).filter((k) => CORTE_VIDEO_FOR_FORBIDDEN_DESTINATIONS.includes(k));
  if (forbidden.length) problems.push(`corte.json videos: ${forbidden.join(", ")} não sobe vídeo (reposta o post do perfil)`);
  return problems;
}

/** Horário do corte: explícito, fora do teste de horário do vertical (#10831). */
export function corteShortTime(hhmm: string): ShortTime {
  return { hhmm, source: "explicit", reason: "corte avulso: horário explícito (--at), fora do teste de horário do vertical (#10831, #11795)" };
}

/**
 * Task do 300 que publica os destinos do corte que a API não agenda (#11795,
 * `scripts/shorts-corte-timer.ts`), com `publishing.shorts.corte_via_timer`.
 */
export const CORTE_TIMER_TASK = "Diaria-Shorts-Cortes";

/**
 * #11996: cadência da `CORTE_TIMER_TASK` (`schedule: { kind: "interval", hours: 1 }`
 * em `scripts/lib/scheduled-tasks.ts`; igualdade travada por teste). Delegar ao
 * timer quando falta menos que isso para o teto de 3 h (`MAX_FIRE_LATENESS_MS`)
 * deixa a próxima execução dele cair em `late` (só alarma, não publica).
 */
export const CORTE_TIMER_INTERVAL_MS = 60 * 60_000;

/**
 * Lock O_EXCL do timer do corte, na pasta do corte (`acquireTimerLock`). #12001:
 * mora aqui porque o `publish-shorts.ts` toma o MESMO lock quando a rodada manual
 * publica um destino do timer (a última hora antes do teto de 3 h, #11996): o
 * timer que roda junto na mesma máquina acha o lock de pé e sai sem publicar.
 */
export const CORTE_TIMER_LOCK_FILE = "_internal/.shorts-corte-timer.lock";

/** Destinos do corte que ficam `pending_schedule` antes do horário: a API deles não agenda. */
export const CORTE_TIMER_DESTINATIONS: readonly string[] = ["linkedin_profile", "threads_profile", "instagram"];

/**
 * #15227: o YouTube Shorts do corte, que o timer também publica quando
 * `publishing.shorts.corte_youtube_via_timer` está ligado (upload `public` no
 * horário, sem `publishAt`). Fora da lista fixa porque depende da config.
 */
export const CORTE_YOUTUBE_TIMER_DESTINATION = "youtube_shorts";

/**
 * Pure (#15227): os destinos que o timer do corte publica com esta config.
 * Os três da API que não agenda, mais o `youtube_shorts` quando o timer do
 * corte está ligado (`corte_via_timer`), o Short sai pela API
 * (`youtube_shorts_api`) e `corte_youtube_via_timer` não foi desligado. Toda
 * conferência de "destino do timer" (plano, lock da rodada manual, donos,
 * vigia, cancelamento) usa esta lista, nunca a constante sozinha.
 */
export function corteTimerDestinationsFor(cfg: { corteViaTimer: boolean; corteYoutubeViaTimer: boolean; youtubeShortsApi: boolean }): readonly string[] {
  return cfg.corteViaTimer && cfg.corteYoutubeViaTimer && cfg.youtubeShortsApi
    ? [...CORTE_TIMER_DESTINATIONS, CORTE_YOUTUBE_TIMER_DESTINATION]
    : CORTE_TIMER_DESTINATIONS;
}

/** #15227: teto do comentário do YouTube (`textOriginal`), o mesmo de `YT_COMMENT_MAX_CHARS`. */
export const CORTE_YOUTUBE_COMMENT_MAX_CHARS = 10_000;

/** Comando base das re-execuções (`owners` do plano): o resto vem do `corte.json`. */
export function corteBaseCommand(slug: string, outsideDir?: string): string {
  // #11911: corte fora de data/cortes/ (--allow-unwatched-dir): a re-execução volta à mesma pasta.
  const outside = outsideDir !== undefined ? ` --edition-dir ${shellQuote(outsideDir)} --${ALLOW_UNWATCHED_DIR_FLAG}` : "";
  return `npx tsx scripts/publish-shorts.ts --corte ${slug}${outside}`;
}

/** Título e gancho no formato que os montadores de texto do vertical leem (`{ title, body }`). */
export function corteTextInput(spec: Pick<CorteSpec, "title" | "hook">): { title: string; body: string } {
  return { title: spec.title, body: spec.hook };
}

/** Lê e valida o `corte.json`. Ilegível ou inválido lança (nunca vira "corte novo"). */
export function parseCorteSpec(raw: string, path: string): CorteSpec {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${path} ilegível: ${(e as Error).message}`);
  }
  const problems = corteSpecProblems(data);
  if (problems.length) throw new Error(`${path} inválido: ${problems.join("; ")}`);
  return data as CorteSpec;
}

function corteSpecProblems(data: unknown): string[] {
  if (!data || typeof data !== "object") return ["não é um objeto"];
  const d = data as Record<string, unknown>;
  const problems: string[] = [];
  const str = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : null);
  const slug = str("slug");
  if (slug === null || validateCorteSlug(slug)) problems.push("slug inválido");
  if (!DATE_RE.test(str("date") ?? "")) problems.push("date precisa ser AAMMDD (--date)");
  if (!HHMM_RE.test(str("hhmm") ?? "")) problems.push("hhmm precisa ser HH:MM (--at)");
  if (!(str("title") ?? "").trim()) problems.push("title vazio (--title)");
  if (!(str("hook") ?? "").trim()) problems.push("hook vazio (--hook)");
  if (!(str("video") ?? "").trim()) problems.push("video vazio (--video ou --from-drive)");
  problems.push(...corteVideosShapeProblems(d["videos"])); // #15310
  problems.push(...corteOverrideProblems(d)); // #15224
  const ytComment = corteYoutubeCommentProblem(d["youtube_comment"]); // #15227
  if (ytComment) problems.push(ytComment);
  // #11912: autorização malformada lança (nunca vira "autorizado", nem some em silêncio).
  const iso = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));
  const destList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim() !== "");
  const sha = (v: unknown) => typeof v === "string" && SHA256_RE.test(v);
  // #15310: o sha de cada vídeo por destino aprovado (nunca null: a autorização recusa vídeo ausente).
  const videoShas = (v: unknown) =>
    v === undefined || (!!v && typeof v === "object" && !Array.isArray(v) && Object.entries(v as Record<string, unknown>).every(([k, s]) => CAPTION_KEY_RE.test(k) && sha(s)));
  const fingerprint = (v: unknown) => {
    const c = v as Record<string, unknown> | null;
    return (
      !!c && typeof c === "object" && sha(c["video_sha256"]) && (c["cover_sha256"] === null || sha(c["cover_sha256"])) && videoShas(c["videos_sha256"]) &&
      corteDurationOk(c["instagram_duration_seconds"]) // #15491
    );
  };
  const at = d["publish_confirmed_at"];
  const dests = d["publish_confirmed_destinations"];
  const content = d["publish_confirmed_content"];
  if ((at === undefined) !== (dests === undefined)) problems.push("publish_confirmed_at e publish_confirmed_destinations andam juntos");
  if (at !== undefined && !iso(at)) problems.push("publish_confirmed_at precisa ser data ISO");
  if (dests !== undefined && !destList(dests)) problems.push("publish_confirmed_destinations precisa ser lista de destinos");
  if (content !== undefined && at === undefined) problems.push("publish_confirmed_content sem publish_confirmed_at");
  if (at !== undefined && !fingerprint(content)) {
    problems.push("publish_confirmed_content obrigatório com a autorização: video_sha256 (sha256 hex) e cover_sha256 (sha256 hex ou null)");
  }
  const revokedAt = d["publish_revoked_at"];
  const revokedDests = d["publish_revoked_destinations"];
  const revokedKind = d["publish_revoked_reason_kind"];
  const revokedContent = d["publish_revoked_content"];
  if ((revokedAt === undefined) !== (revokedDests === undefined) || (revokedAt === undefined) !== (revokedKind === undefined)) {
    problems.push("publish_revoked_at, publish_revoked_destinations e publish_revoked_reason_kind andam juntos");
  }
  if (revokedAt !== undefined && !iso(revokedAt)) problems.push("publish_revoked_at precisa ser data ISO");
  if (revokedDests !== undefined && !destList(revokedDests)) problems.push("publish_revoked_destinations precisa ser lista de destinos");
  if (revokedKind !== undefined && revokedKind !== "plan" && revokedKind !== "content") problems.push('publish_revoked_reason_kind precisa ser "plan" ou "content"');
  if (revokedKind === "plan" && !fingerprint(revokedContent)) problems.push('publish_revoked_content obrigatório com publish_revoked_reason_kind "plan"');
  if (revokedContent !== undefined && revokedKind !== "plan") problems.push('publish_revoked_content só com publish_revoked_reason_kind "plan"');
  // #13000: cancelamento.
  const cancelledAt = d["cancelled_at"];
  const cancelledDests = d["cancelled_destinations"];
  if (cancelledAt !== undefined && !iso(cancelledAt)) problems.push("cancelled_at precisa ser data ISO");
  if (cancelledDests !== undefined && !(Array.isArray(cancelledDests) && cancelledDests.every((x) => typeof x === "string" && x.trim() !== ""))) {
    problems.push("cancelled_destinations precisa ser lista de destinos");
  }
  if (cancelledDests !== undefined && cancelledAt === undefined) problems.push("cancelled_destinations sem cancelled_at");
  if (cancelledAt !== undefined && at !== undefined) problems.push("cancelled_at e publish_confirmed_at não convivem (o cancelamento tira o \"pode publicar\")");
  // #15451: o Reel agendado à mão pelo passo guiado.
  const guided = d["instagram_guided_scheduled"];
  if (guided !== undefined) {
    const g = guided as Record<string, unknown> | null;
    if (!g || typeof g !== "object" || Array.isArray(g)) problems.push("instagram_guided_scheduled precisa ser um objeto");
    else {
      if (!iso(g["scheduled_at"])) problems.push("instagram_guided_scheduled.scheduled_at precisa ser data ISO");
      if (typeof g["account"] !== "string" || !(g["account"] as string).trim()) problems.push("instagram_guided_scheduled.account vazio");
      if (g["video_sha256"] !== null && !sha(g["video_sha256"])) problems.push("instagram_guided_scheduled.video_sha256 precisa ser sha256 hex ou null");
      if (!iso(g["marked_at"])) problems.push("instagram_guided_scheduled.marked_at precisa ser data ISO");
    }
  }
  // Autorizado e derrubado convivem (destinos diferentes), nunca o mesmo destino nos dois.
  if (destList(dests) && destList(revokedDests)) {
    const both = dests.filter((x) => revokedDests.includes(x));
    if (both.length) problems.push(`destino autorizado e derrubado ao mesmo tempo: ${both.join(", ")}`);
  }
  return problems;
}

/** Pure (#15491): `instagram_duration_seconds` ausente ou número finito positivo. */
function corteDurationOk(v: unknown): boolean {
  return v === undefined || (typeof v === "number" && Number.isFinite(v) && v > 0);
}

/** Pure (#15227): o `youtube_comment` do corte é válido? `null` = ok (ausente também). */
export function corteYoutubeCommentProblem(v: unknown): string | null {
  if (v === undefined) return null;
  if (typeof v !== "string" || !v.trim()) return "youtube_comment precisa ser texto não vazio (sem comentário, apague o campo)";
  const n = Array.from(v).length;
  if (n > CORTE_YOUTUBE_COMMENT_MAX_CHARS) return `youtube_comment passou de ${CORTE_YOUTUBE_COMMENT_MAX_CHARS} caracteres (${n})`;
  return null;
}

/** #15224: chave de destino de `captions` (o id do destino do vertical, ex. `facebook:diaria`). */
const CAPTION_KEY_RE = /^[a-z_]+(:[a-z0-9-]+)?$/;
/** #15224: username do Instagram (sem `@`). */
const IG_USERNAME_RE = /^[A-Za-z0-9._]{1,30}$/;
/** #15224: teto da descrição de vídeo no YouTube (Data API, `snippet.description`). */
export const YOUTUBE_DESCRIPTION_MAX_CHARS = 5000;

/**
 * #15609/#15642 (regra #13709): link na legenda do TikTok = URL (`https://`),
 * `www.`, domínio seguido de caminho (`site.com/aula`) ou "link na bio".
 * Domínio solto SEM caminho passa: é nome de marca ou de produto
 * (`diar.ia.br`, `Claude.ai`), e a própria chamada oficial do TikTok,
 * `TIKTOK_NO_BIO_CTA_LINE`, cita o canal diar.ia.br (#13274).
 */
const TIKTOK_CAPTION_LINK_RE =
  /https?:\/\/|www\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|br|org|net|io|ai|app|dev|co)\/|link\s+(?:na|da|in)\s+bio/i;

/** Pure (#15642): a legenda do TikTok tem link (ver `TIKTOK_CAPTION_LINK_RE`)? */
export function tiktokCaptionHasLink(text: string): boolean {
  return TIKTOK_CAPTION_LINK_RE.test(text);
}

/**
 * Pure (#15224): o texto próprio de um destino cabe no teto da rede? `null` =
 * cabe. Mesmos tetos que a legenda padrão confere (`buildReelsCaption`,
 * `buildShortSocialText`, `buildTikTokPost`), para a legenda própria não falhar
 * só no envio. Destino sem teto conhecido aqui (Facebook) passa.
 */
export function corteCaptionProblem(destination: string, text: string): string | null {
  if (!text.trim()) return `captions.${destination} vazio`;
  const chars = Array.from(text).length;
  const over = (max: number, n = chars) => (n > max ? `captions.${destination} passou de ${max} caracteres (${n})` : null);
  if (destination === "instagram") return over(INSTAGRAM_CAPTION_MAX_CHARS);
  if (destination === "tiktok") {
    // #15609 (regra #13709): TikTok sem link na legenda; marca/produto sem caminho passa (#15642).
    if (tiktokCaptionHasLink(text)) {
      return `captions.${destination} não pode ter link (URL, domínio com caminho ou "link na bio"; #13709)`;
    }
    return over(TIKTOK_CAPTION_MAX_CHARS);
  }
  if (destination === "linkedin_profile") return over(LINKEDIN_COMMENTARY_MAX_CHARS);
  if (destination === "threads_profile") return over(THREADS_TEXT_MAX_CHARS, threadsTextLength(text));
  if (destination === "x" || destination === "x_profile") return over(TWITTER_CHAR_LIMIT, computeTwitterWeightedLength(text));
  if (destination === "youtube_shorts") {
    if (/[<>]/.test(text)) return `captions.${destination}: o YouTube recusa < e > na descrição`;
    return over(YOUTUBE_DESCRIPTION_MAX_CHARS);
  }
  return null;
}

/**
 * Pure (#15224): problemas dos campos de override do corte (`captions`,
 * `instagram_author_page`, `instagram_collaborators`). Campo ausente = sem
 * override (vale a config). Destino desconhecido para a config só se sabe no
 * plano (`applyCorteCaptions`).
 */
export function corteOverrideProblems(d: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const captions = d["captions"];
  if (captions !== undefined) {
    if (!captions || typeof captions !== "object" || Array.isArray(captions)) {
      problems.push("captions precisa ser um objeto { destino: texto }");
    } else {
      const entries = Object.entries(captions as Record<string, unknown>);
      if (!entries.length) problems.push("captions vazio (sem legenda própria, apague o campo)");
      for (const [k, v] of entries) {
        if (!CAPTION_KEY_RE.test(k)) problems.push(`captions: chave ${JSON.stringify(k)} não é um id de destino`);
        else if (typeof v !== "string") problems.push(`captions.${k} precisa ser texto`);
        else {
          const p = corteCaptionProblem(k, v);
          if (p) problems.push(p);
        }
      }
    }
  }
  const author = d["instagram_author_page"];
  if (author !== undefined && author !== null && (typeof author !== "string" || !SLUG_RE.test(author))) {
    problems.push("instagram_author_page precisa ser o slug de uma página ou null (a conta da diar.ia.br do env)");
  }
  const collabs = d["instagram_collaborators"];
  if (collabs !== undefined) {
    if (!Array.isArray(collabs) || !collabs.every((c) => typeof c === "string" && IG_USERNAME_RE.test(c))) {
      problems.push("instagram_collaborators precisa ser uma lista de usernames do Instagram, sem @");
    } else if (collabs.length > INSTAGRAM_MAX_COLLABORATORS) {
      problems.push(`instagram_collaborators aceita no máximo ${INSTAGRAM_MAX_COLLABORATORS} contas`);
    } else if (author === null || typeof author === "string") {
      // #15246: compara o USERNAME da autora (a chave é o slug da página; `null` = @diar.ia.br do env).
      const username = instagramAuthorUsername(author);
      const hit = username ? collabs.find((c) => c.toLowerCase() === username.toLowerCase()) : undefined;
      if (hit) problems.push(`instagram_collaborators inclui a própria autora (@${username}, página ${author ?? "null = conta do env"})`);
    }
  }
  return problems;
}

/**
 * Pure (#15310): forma do `videos` do `corte.json` (ausente = sem vídeo por
 * destino). Destino desconhecido para a config só se sabe na rodada
 * (`corteVideosProblems`).
 */
function corteVideosShapeProblems(videos: unknown): string[] {
  if (videos === undefined) return [];
  if (!videos || typeof videos !== "object" || Array.isArray(videos)) return ["videos precisa ser um objeto { destino: caminho }"];
  const entries = Object.entries(videos as Record<string, unknown>);
  if (!entries.length) return ["videos vazio (sem vídeo por destino, apague o campo)"];
  const problems: string[] = [];
  for (const [k, v] of entries) {
    if (!CAPTION_KEY_RE.test(k)) problems.push(`videos: chave ${JSON.stringify(k)} não é um id de destino`);
    else if (typeof v !== "string" || !v.trim()) problems.push(`videos.${k} precisa ser o caminho do vídeo`);
  }
  return problems;
}

/** #15224: campos de override do corte, na ordem em que entram no `changed`. */
export const CORTE_OVERRIDE_KEYS = ["captions", "instagram_author_page", "instagram_collaborators"] as const;
export type CorteOverrideKey = (typeof CORTE_OVERRIDE_KEYS)[number];

/** Pure (#15224): o override `k` como texto estável (ausente = `undefined`), para comparar specs. */
export function corteOverrideValue(spec: Partial<Pick<CorteSpec, CorteOverrideKey>>, k: CorteOverrideKey): string | undefined {
  const v = spec[k];
  if (v === undefined) return undefined;
  if (k === "captions" && v && typeof v === "object" && !Array.isArray(v)) {
    return JSON.stringify(Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
  }
  return JSON.stringify(v);
}

/**
 * Pure (#15224): a config do projeto com a autora e os collabs do Reels deste
 * corte no lugar dos de `publishing.shorts`. Sem override, devolve a mesma
 * config. Nunca muta a entrada.
 */
export function withCorteShortsOverrides<T>(config: T, spec: Partial<Pick<CorteSpec, CorteOverrideKey>> | null | undefined): T {
  if (!spec) return config;
  const hasAuthor = spec.instagram_author_page !== undefined;
  const hasCollabs = spec.instagram_collaborators !== undefined;
  if (!hasAuthor && !hasCollabs) return config;
  const c = (config ?? {}) as Record<string, unknown>;
  const publishing = (c["publishing"] ?? {}) as Record<string, unknown>;
  const shorts = { ...((publishing["shorts"] ?? {}) as Record<string, unknown>) };
  if (hasAuthor) shorts["instagram_author_page"] = spec.instagram_author_page;
  if (hasCollabs) shorts["instagram_collaborators"] = [...spec.instagram_collaborators!];
  return { ...c, publishing: { ...publishing, shorts } } as T;
}

/**
 * Pure (#15224): troca o texto de cada item cujo destino tem legenda própria
 * no corte. O texto do item é o campo que ele já carrega (`caption` no plano
 * do `--publish`, `description` no YouTube/Facebook do `--update-scheduled`/
 * `--update-published`, `text` na Buffer e no LinkedIn); item sem texto
 * (skip, delegado ao timer) fica como está, e o filho do timer monta o plano
 * de novo a partir do mesmo `corte.json`. Chave que não é destino conhecido
 * lança (nunca some em silêncio, como o `--only`).
 */
export function applyCorteCaptions<T extends { destination: string }>(
  items: readonly T[],
  captions: Readonly<Record<string, string>> | undefined,
  known?: ReadonlySet<string>,
): T[] {
  if (!captions) return [...items];
  if (known) {
    const unknown = Object.keys(captions).filter((k) => !known.has(k));
    if (unknown.length) throw new Error(`corte.json captions com destino desconhecido: ${unknown.join(", ")} (válidos: ${[...known].join(", ")})`);
  }
  return items.map((item) => {
    const text = captions[item.destination];
    if (text === undefined) return item;
    for (const field of ["caption", "description", "text"] as const) {
      if (typeof (item as unknown as Record<string, unknown>)[field] === "string") return { ...item, [field]: text };
    }
    return item;
  });
}

/** Pure (#15224): lê o `--captions-file` (JSON `{ destino: texto }`); lança com o problema. */
export function parseCorteCaptionsFile(raw: string, path: string): Record<string, string> {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`--captions-file ${path} ilegível: ${(e as Error).message}`);
  }
  const problems = corteOverrideProblems({ captions: data });
  if (problems.length) throw new Error(`--captions-file ${path}: ${problems.join("; ")}`);
  return data as Record<string, string>;
}

/**
 * Pure (#15224): `--instagram-author` (`null` = a conta do env) e
 * `--instagram-collab` (`none` = sem collab) no formato do `corte.json`.
 */
export function parseCorteInstagramFlags(values: { author?: string; collab?: string }): Pick<CorteFlags, "instagram_author_page" | "instagram_collaborators"> {
  const out: Pick<CorteFlags, "instagram_author_page" | "instagram_collaborators"> = {};
  if (values.author !== undefined) {
    const a = values.author.trim();
    out.instagram_author_page = a === "null" ? null : a;
  }
  if (values.collab !== undefined) {
    const c = values.collab.trim();
    out.instagram_collaborators = c === "none" ? [] : c.split(",").map((x) => x.trim().replace(/^@/, "")).filter(Boolean);
  }
  return out;
}

/**
 * #15224: flags da CLI que só valem com `--corte` e gravam no `corte.json`.
 * As três primeiras mudam o plano do corte; `youtube-comment-file` (#15227)
 * grava o `youtube_comment`, que não mexe no "pode publicar". O filho do timer
 * (`--require-corte-authorization`) recusa todas. #15310: `--video-for` (vídeo
 * próprio por destino) muda o conteúdo do corte.
 */
export const CORTE_OVERRIDE_FLAGS = ["captions-file", "instagram-author", "instagram-collab", "youtube-comment-file", "video-for"] as const;

/** Flags da CLI que alimentam o `corte.json`. */
export interface CorteFlags {
  date?: string;
  at?: string;
  title?: string;
  hook?: string;
  video?: string;
  /** #15224: `--captions-file` já lido. */
  captions?: Record<string, string>;
  /** #15224: `--instagram-author` (`null` = a conta do env). */
  instagram_author_page?: string | null;
  /** #15224: `--instagram-collab`. */
  instagram_collaborators?: string[];
  /** #15310: `--video-for` já lido (`parseCorteVideoForFlag`; `null` remove o destino). */
  videos?: Record<string, string | null>;
  /** #15227: `--youtube-comment-file` já lido (sem o branco do fim). */
  youtube_comment?: string;
}

/**
 * Pure: junta o `corte.json` existente com as flags desta rodada (a flag
 * vence). Devolve a spec válida, se ela mudou (pra gravar), ou os problemas.
 * Mudar título, gancho ou horário depois de algum destino registrado só vale
 * para os destinos ainda não publicados: quem chama avisa.
 *
 * #11912: a spec devolvida nunca carrega a autorização (`publish_confirmed_*`).
 * Quando o plano muda (`changed` não vazio) e quem chama grava, a autorização
 * anterior cai junto: o "pode publicar" foi dado sobre o plano antigo. Sem
 * mudança, nada é gravado e a autorização do arquivo continua valendo.
 */
export function mergeCorteSpec(
  slug: string,
  existing: CorteSpec | null,
  flags: CorteFlags,
): { ok: true; spec: CorteSpec; changed: (keyof CorteSpec)[]; commentChanged: boolean } | { ok: false; error: string } {
  const slugErr = validateCorteSlug(slug);
  if (slugErr) return { ok: false, error: slugErr };
  if (existing && existing.slug !== slug) return { ok: false, error: `corte.json é do corte "${existing.slug}", não de "${slug}"` };
  const pick = (v: string | undefined) => (v === undefined ? undefined : v.trim());
  const candidate: CorteSpec = {
    slug,
    date: pick(flags.date) ?? existing?.date ?? "",
    hhmm: pick(flags.at) ?? existing?.hhmm ?? "",
    title: pick(flags.title) ?? existing?.title ?? "",
    hook: pick(flags.hook) ?? existing?.hook ?? "",
    video: pick(flags.video) ?? existing?.video ?? "",
  };
  // #15310: vídeo por destino — a flag vence por destino, o resto herda do corte.json.
  const videos = mergeCorteVideos(existing?.videos, flags.videos);
  if (videos) candidate.videos = videos;
  // #15224: overrides do corte — a flag vence, senão o que o corte.json já tem.
  for (const k of CORTE_OVERRIDE_KEYS) {
    if (flags[k] !== undefined) (candidate as unknown as Record<string, unknown>)[k] = flags[k];
    else if (existing && existing[k] !== undefined) (candidate as unknown as Record<string, unknown>)[k] = existing[k];
  }
  // #15227: o comentário do Short — a flag vence, senão o do corte.json. Fora do `changed`: não derruba o "pode publicar".
  const youtubeComment = flags.youtube_comment ?? existing?.youtube_comment;
  if (youtubeComment !== undefined) candidate.youtube_comment = youtubeComment;
  const problems = corteSpecProblems(candidate);
  if (problems.length) {
    return { ok: false, error: `corte "${slug}" incompleto: ${problems.join("; ")}${existing ? "" : " (1ª rodada do corte: passe --date, --at, --title, --hook e --video ou --from-drive)"}` };
  }
  const keys: (keyof CorteSpec)[] = ["date", "hhmm", "title", "hook", "video"];
  const changed: (keyof CorteSpec)[] = existing ? keys.filter((k) => existing[k] !== candidate[k]) : [...keys];
  if (existing ? stableMapValue(existing.videos) !== stableMapValue(candidate.videos) : candidate.videos !== undefined) changed.push("videos"); // #15310
  for (const k of CORTE_OVERRIDE_KEYS) {
    const now = corteOverrideValue(candidate, k);
    if (existing ? corteOverrideValue(existing, k) !== now : now !== undefined) changed.push(k);
  }
  const commentChanged = (existing?.youtube_comment ?? undefined) !== candidate.youtube_comment;
  return { ok: true, spec: candidate, changed, commentChanged };
}

/**
 * #11912: destinos que o editor autorizou ("pode publicar") para o corte, ou
 * `null` quando o `corte.json` não tem autorização (só dry-run): aí o timer
 * do 300 não publica nada.
 */
export function corteAuthorizedDestinations(spec: CorteSpec): string[] | null {
  if (!spec.publish_confirmed_at || !spec.publish_confirmed_destinations?.length) return null;
  return spec.publish_confirmed_destinations;
}

/** #11912: destinos cujo "pode publicar" caiu e não voltou (`[]` = nenhum). */
export function corteRevokedDestinations(spec: CorteSpec): string[] {
  return spec.publish_revoked_at ? spec.publish_revoked_destinations ?? [] : [];
}

function withoutRevocation(spec: CorteSpec): CorteSpec {
  const { publish_revoked_at: _a, publish_revoked_destinations: _d, publish_revoked_reason_kind: _k, publish_revoked_content: _c, ...rest } = spec;
  return rest;
}

/** #13000: tira o registro de cancelamento (um novo "pode publicar" reativa o corte). */
function withoutCancellation(spec: CorteSpec): CorteSpec {
  const { cancelled_at: _a, cancelled_destinations: _d, ...rest } = spec;
  return rest;
}

/**
 * Pure (#13000): o corte cancelado pelo `--cancel --confirm SLUG`. Tira o
 * "pode publicar" e o registro de derrubada (sem eles o timer do 300 não
 * publica nem alarma `revoked`, e o vigia de cortes sem dono não alarma) e
 * grava quando e o que foi cancelado.
 */
export function withCorteCancellation(spec: CorteSpec, nowIso: string, destinations: readonly string[]): CorteSpec {
  const { publish_confirmed_at: _a, publish_confirmed_destinations: _d, publish_confirmed_content: _c, ...rest } = withoutRevocation(spec);
  return { ...rest, cancelled_at: nowIso, cancelled_destinations: [...destinations] };
}

/**
 * Pure (#11912): grava a autorização do `--publish --confirm-publish` do
 * corte. `only` é a lista CONCRETA de destinos da rodada (o `--only`, ou os
 * destinos da config quando não há `--only`), `content` é a impressão digital
 * do vídeo e da capa que esta rodada publica.
 *
 * Mesmo conteúdo já autorizado: soma destinos (o "pode publicar" anterior,
 * sobre o mesmo plano e o mesmo arquivo, segue valendo); `changed` só quando
 * algo muda. Conteúdo diferente: a autorização antiga não se estende ao
 * arquivo novo, então os destinos são só os desta rodada, e os antigos que
 * ficaram de fora vão para o registro de derrubada (`content`), para o timer
 * alarmar em vez de esquecê-los. Da derrubada anterior saem só os destinos
 * concedidos agora; o registro some quando a lista fica vazia.
 *
 * #15332: `content` pode trazer o vídeo próprio de um destino como `null`
 * (arquivo ausente nesta máquina, cópia do Google Drive atrasada). Destino fora
 * do `only` cujo vídeo falta: se já estava autorizado e o "pode publicar"
 * anterior tem o sha dele, o sha aprovado segue adiante (a ausência é alarme
 * `missing` do timer, nunca derrubada `content`) e o destino volta em
 * `carried`; senão a chave sai da impressão digital (nunca se grava `null`).
 * Quem chama já recusou o vídeo ausente dos destinos do `only`.
 */
export function withCortePublishAuthorization(
  spec: CorteSpec,
  only: readonly string[],
  rawContent: CorteContentFingerprint,
  nowIso: string,
): { spec: CorteSpec; changed: boolean; carried: string[] } {
  if (only.length === 0) return { spec, changed: false, carried: [] };
  const current = corteAuthorizedDestinations(spec);
  const { content, carried } = carryMissingApprovedVideos(rawContent, spec.publish_confirmed_content, current, only);
  // #15330: o vídeo próprio por destino só conta para os destinos JÁ autorizados (o que a
  // autorização antiga aprovou). Desde o #15322 a impressão digital aprovada pode não ter o
  // vídeo de um destino fora dela (ausente no "pode publicar" com --only): a chegada desse
  // vídeo no 2º "pode publicar" não é mudança do que foi aprovado. Vídeo comum, capa e texto
  // seguem conferidos inteiros, e trocar o vídeo de um destino autorizado continua `content`.
  const sameContent = current !== null && corteApprovalCheck(spec, content, current).kind === "ok";
  const base = sameContent ? current : [];
  const dropped = current && !sameContent ? current.filter((d) => !only.includes(d)) : [];
  const next = [...base, ...only.filter((d) => !base.includes(d))];
  const revokedBefore = corteRevokedDestinations(spec);
  const revokedLeft = [...revokedBefore.filter((d) => !next.includes(d)), ...dropped.filter((d) => !revokedBefore.includes(d))];
  const revokedSame = revokedLeft.length === revokedBefore.length && revokedLeft.every((d) => revokedBefore.includes(d));
  // #15245: autorização anterior sem text_sha256 é regravada na reconfirmação.
  // #15491: idem sem a duração do vídeo do Instagram, quando esta rodada a mediu.
  const durationSame = content.instagram_duration_seconds === undefined || spec.publish_confirmed_content?.instagram_duration_seconds === content.instagram_duration_seconds;
  if (sameContent && next.length === base.length && revokedSame && durationSame && spec.publish_confirmed_content?.text_sha256 !== undefined) return { spec, changed: false, carried };
  // #15491: a duração medida agora; sem ela (vídeo do Instagram fora desta rodada), a já aprovada
  // segue valendo só se o Instagram já estava autorizado com o mesmo conteúdo (o sha dele bateu).
  const igDuration =
    content.instagram_duration_seconds ??
    (sameContent && current?.includes("instagram") ? spec.publish_confirmed_content?.instagram_duration_seconds : undefined);
  let revocation: Partial<CorteSpec> = {};
  if (revokedLeft.length) {
    // Destino antigo derrubado aqui caiu por conteúdo; misturado com uma queda `plan`, vale o mais restrito.
    const kind: CorteRevocationKind = dropped.length || spec.publish_revoked_reason_kind === "content" ? "content" : "plan";
    revocation = {
      publish_revoked_at: dropped.length ? nowIso : spec.publish_revoked_at ?? nowIso,
      publish_revoked_destinations: revokedLeft,
      publish_revoked_reason_kind: kind,
      ...(kind === "plan" && spec.publish_revoked_content ? { publish_revoked_content: spec.publish_revoked_content } : {}),
    };
  }
  return {
    spec: {
      ...withoutCancellation(withoutRevocation(spec)),
      publish_confirmed_at: nowIso,
      publish_confirmed_destinations: next,
      publish_confirmed_content: {
        video_sha256: content.video_sha256,
        cover_sha256: content.cover_sha256,
        text_sha256: corteTextSha256(spec),
        ...(content.videos_sha256 && Object.keys(content.videos_sha256).length ? { videos_sha256: { ...content.videos_sha256 } } : {}), // #15310
        ...(igDuration !== undefined ? { instagram_duration_seconds: igDuration } : {}), // #15491
      },
      ...revocation,
    },
    changed: true,
    carried,
  };
}

/**
 * Pure (#15332): tira da impressão digital o vídeo próprio AUSENTE (`null`) de
 * cada destino. Destino já autorizado (`current`), fora do `only`, cujo
 * "pode publicar" anterior (`approved`) tem o sha dele recebe esse sha (o
 * arquivo que falta nesta máquina é o mesmo aprovado até prova em contrário:
 * o timer confere e alarma `missing`). Os demais ausentes saem.
 */
function carryMissingApprovedVideos(
  content: CorteContentFingerprint,
  approved: CorteContentFingerprint | undefined,
  current: readonly string[] | null,
  only: readonly string[],
): { content: CorteContentFingerprint; carried: string[] } {
  const { videos_sha256: videos, ...base } = content;
  if (!videos) return { content, carried: [] };
  const out: Record<string, string> = {};
  const carried: string[] = [];
  for (const [d, h] of Object.entries(videos)) {
    if (h !== null) {
      out[d] = h;
      continue;
    }
    const prev = approved?.videos_sha256?.[d];
    if (current?.includes(d) && !only.includes(d) && typeof prev === "string") {
      out[d] = prev;
      carried.push(d);
    }
  }
  return { content: Object.keys(out).length ? { ...base, videos_sha256: out } : base, carried: carried.sort() };
}

/**
 * Pure (#11912): derruba a autorização do corte (plano ou conteúdo mudou) e
 * soma os destinos que estavam autorizados ao registro de derrubada
 * (`publish_revoked_*`), para o timer alarmar em vez de pular em silêncio.
 * `publish_revoked_at` vira `nowIso` a cada queda (o alarme `revoked` usa a
 * data para avisar de novo). Queda `plan` guarda a impressão digital aprovada
 * (o restore do `--update-scheduled` confere contra ela); qualquer queda
 * `content`, agora ou antes, torna o registro inteiro `content`. Sem
 * autorização, devolve a spec como está (`revoked: null`).
 *
 * #15354: `scope` restringe a queda aos destinos listados (o `--video-for` de
 * um destino só derruba quem teve o vídeo próprio trocado); os demais seguem
 * autorizados com a mesma impressão digital. Nenhum autorizado no `scope` =
 * nada cai (`revoked: null`). Ausente = todos.
 */
export function withoutCortePublishAuthorization(
  spec: CorteSpec,
  nowIso: string,
  kind: CorteRevocationKind,
  scope?: readonly string[],
): { spec: CorteSpec; revoked: string[] | null } {
  const current = corteAuthorizedDestinations(spec);
  if (!current) return { spec, revoked: null };
  const hit = scope ? current.filter((d) => scope.includes(d)) : current;
  if (!hit.length) return { spec, revoked: null };
  const keep = current.filter((d) => !hit.includes(d));
  const { publish_confirmed_at: _a, publish_confirmed_destinations: _d, publish_confirmed_content: approved, ...rest } = spec;
  const prev = corteRevokedDestinations(spec);
  const prevContent = spec.publish_revoked_content;
  // #15330: o registro guarda só `approved`; ele substitui `prevContent` para os destinos que
  // já estavam derrubados (`prev`), então só o vídeo próprio deles precisa bater.
  const samePrevContent = !prev.length || (spec.publish_revoked_reason_kind === "plan" && !!prevContent && !!approved && corteContentCheck(prevContent, approved, prev).kind === "ok");
  const merged: CorteRevocationKind = kind === "plan" && samePrevContent ? "plan" : "content";
  return {
    spec: {
      ...withoutRevocation(rest),
      // #15354: quem ficou fora do `scope` segue autorizado (mesmo instante e mesma impressão digital).
      ...(keep.length ? { publish_confirmed_at: spec.publish_confirmed_at, publish_confirmed_destinations: keep, ...(approved ? { publish_confirmed_content: approved } : {}) } : {}),
      publish_revoked_at: nowIso,
      publish_revoked_destinations: [...prev, ...hit.filter((d) => !prev.includes(d))],
      publish_revoked_reason_kind: merged,
      ...(merged === "plan" && approved ? { publish_revoked_content: approved } : {}),
    },
    revoked: hit,
  };
}

/**
 * Pure (#15354): destinos cujo vídeo próprio mudou entre dois `videos` do
 * corte (outro arquivo, ganhou ou perdeu vídeo próprio). Ordenado.
 */
export function corteVideosChangedDestinations(
  before: Readonly<Record<string, string>> | undefined,
  after: Readonly<Record<string, string>> | undefined,
): string[] {
  const a = before ?? {};
  const b = after ?? {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((d) => a[d] !== b[d]).sort();
}

/**
 * Pure (#11912): o conteúdo atual bate com o aprovado? `ok`; `missing` quando
 * o vídeo, ou a capa que foi aprovada, não está nesta máquina (cópia do
 * Google Drive atrasada: alarme, nunca derrubada); `changed` quando o arquivo é
 * outro. `reason` em português, para o alarme e para a recusa do
 * `publish-shorts`. `destinations` (#15322) restringe o vídeo próprio por
 * destino aos que a execução publica; ausente/`null` confere todos. Quando
 * todos os `destinations` têm vídeo próprio (#15668), o vídeo comum não entra
 * na comparação: nenhum deles o publica.
 */
export type CorteContentCheck = { kind: "ok" } | { kind: "missing" | "changed"; reason: string };

export function corteContentCheck(
  approved: CorteContentFingerprint | undefined,
  current: CorteContentFingerprint,
  destinations?: readonly string[] | null,
): CorteContentCheck {
  if (!approved) return { kind: "changed", reason: 'a autorização não tem a impressão digital do vídeo e da capa: dê o "pode publicar" de novo' };
  if (current.video_sha256 === null) return { kind: "missing", reason: "vídeo do corte ausente nesta máquina" };
  if (approved.cover_sha256 !== null && current.cover_sha256 === null) return { kind: "missing", reason: "capa aprovada do corte ausente nesta máquina" };
  // #15310: vídeo próprio por destino. Ausente nesta máquina = alarme; outro arquivo, ou destino
  // que ganhou/perdeu vídeo próprio depois do "pode publicar" = mudou.
  // #15322: com `destinations`, só o vídeo próprio dos destinos desta execução conta: o arquivo de
  // outro destino (já publicado no Neo, que o Google Drive não trouxe) não segura os demais.
  const approvedVideos = scopeDestinationVideos(approved.videos_sha256, destinations);
  const currentVideos = scopeDestinationVideos(current.videos_sha256, destinations);
  const missingVideos = Object.keys(currentVideos).filter((k) => currentVideos[k] === null).sort();
  if (missingVideos.length) return { kind: "missing", reason: `vídeo do corte para ${missingVideos.join(", ")} ausente nesta máquina` };
  const changed: string[] = [];
  // #15668: destinos que TODOS têm vídeo próprio (no aprovado e agora) não publicam o vídeo comum:
  // trocá-lo (outro --video, --from-drive, cópia que chegou depois do rebase) não muda o que eles sobem.
  const allOwn = !!destinations?.length && destinations.every((d) => d in approvedVideos && d in currentVideos);
  if (!allOwn && approved.video_sha256 !== current.video_sha256) changed.push("o vídeo");
  const videoDests = [...new Set([...Object.keys(approvedVideos), ...Object.keys(currentVideos)])].sort();
  const changedDests = videoDests.filter((k) => approvedVideos[k] !== currentVideos[k]);
  if (changedDests.length) changed.push(`o vídeo de ${changedDests.join(", ")}`);
  if (approved.cover_sha256 !== current.cover_sha256) changed.push("a capa");
  return changed.length ? { kind: "changed", reason: `${changed.join(" e ")} do corte mudou depois do "pode publicar"` } : { kind: "ok" };
}

/** Pure (#15322): o mapa de vídeo por destino só com os `destinations` (ausente/`null` = todos). */
function scopeDestinationVideos(
  videos: Readonly<Record<string, string | null>> | undefined,
  destinations: readonly string[] | null | undefined,
): Record<string, string | null> {
  const all = videos ?? {};
  if (!destinations) return { ...all };
  return Object.fromEntries(Object.entries(all).filter(([d]) => destinations.includes(d)));
}

/**
 * Pure (#15245): sha256 do que o corte publica e o editor pode editar à mão no
 * `corte.json`: título, gancho, legendas próprias e autora/collabs do Reels.
 */
export function corteTextSha256(spec: CorteSpec): string {
  const parts = [spec.title, spec.hook, ...CORTE_OVERRIDE_KEYS.map((k) => corteOverrideValue(spec, k) ?? null)];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/**
 * Pure (#15245): o "pode publicar" vale para o vídeo, a capa E o texto atuais?
 * `corteContentCheck` confere os arquivos; aqui entra o texto do `corte.json`,
 * que pode ter sido editado à mão sem passar pelas flags.
 */
export function corteApprovalCheck(spec: CorteSpec, current: CorteContentFingerprint, destinations?: readonly string[] | null): CorteContentCheck {
  const files = corteContentCheck(spec.publish_confirmed_content, current, destinations);
  if (files.kind !== "ok") return files;
  const approved = spec.publish_confirmed_content?.text_sha256;
  return approved === undefined || approved === corteTextSha256(spec)
    ? files
    : { kind: "changed", reason: 'o texto (título, gancho, legendas ou autora/collabs) do corte mudou depois do "pode publicar"' };
}

/**
 * Pure (#11912): o `--update-scheduled --publish --confirm-publish` do corte
 * pode devolver o "pode publicar"? Só para queda `plan` (título, gancho, data,
 * horário corrigidos: a confirmação desta rodada é sobre o plano novo), só
 * para destinos que a config conhece e, com `--only`, só os dele. Queda
 * `content` exige `--publish --confirm-publish` explícito. O conteúdo atual é
 * conferido por quem chama (`publish_revoked_content`).
 */
export function planCorteAuthorizationRestore(
  spec: CorteSpec,
  only: readonly string[] | null,
  known: ReadonlySet<string>,
): { ok: true; destinations: string[] } | { ok: false; reason: string } {
  const revoked = corteRevokedDestinations(spec);
  if (!revoked.length) return { ok: false, reason: 'nenhum "pode publicar" derrubado a restaurar' };
  if (spec.publish_revoked_reason_kind !== "plan") {
    return { ok: false, reason: 'o "pode publicar" caiu porque o vídeo ou a capa mudou (ou o texto aprovado): o --update-scheduled não o devolve; dê o "pode publicar" explícito com --publish --confirm-publish (sem --update-scheduled)' };
  }
  const destinations = revoked.filter((d) => known.has(d) && (!only || only.includes(d)));
  if (!destinations.length) return { ok: false, reason: `nenhum destino derrubado (${revoked.join(", ")}) está na config atual${only ? " e no --only desta rodada" : ""}` };
  return { ok: true, destinations };
}

/**
 * video-montage-drive.ts (#11639, #11640, #11641) — a montagem do vídeo fora do
 * Neo: sem o Drive for desktop (`I:`, conta diaria.editor, #12578), a pasta da
 * edição (`diaria-studio-video/{AAMMDD}/`) é lida e escrita pela API do Drive.
 *
 * - #11639: o bruto (e o áudio separado do `--from-audio`, e o export do
 *   `review-final`) é baixado para um cache em DISCO (`~/.cache/...`, nunca o
 *   `/tmp`, que no 300 é tmpfs), com o teto do download proporcional ao
 *   tamanho (6,9 GB na 261030 não cabem nos 20 min do `drive-download.ts`).
 *   O cache se confere pelo id, `modifiedTime` e tamanho do Drive (sidecar
 *   `{arquivo}.drive.json`), nunca só pelo nome.
 * - #11640: os arquivos que o comando gravou no out dir sobem para a pasta da
 *   edição (nunca `Final/`), atualizando pelo id o arquivo de mesmo nome.
 * - #11641: o XML grava o caminho do bruto no NEO (`I:/Meu Drive/...`), não o
 *   do cache local, para o Premiere abrir com a mídia online.
 *
 * Funções puras (testadas) + IO com `driveFetch` injetável. Auth em produção:
 * `gFetchRetry`/`gFetch` (`scripts/google-auth.ts`: OAuth do projeto em
 * `~/.config/diaria/.credentials.json`, scope Drive).
 */

import { existsSync, mkdirSync, readFileSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DRIVE_API, DRIVE_UPLOAD } from "../drive-constants.ts";
import { escapeDriveQueryString } from "../drive-helpers.ts";
import { downloadDriveFile, type DriveDownloadDeps } from "../drive-download.ts";
import { isFinalFolderName } from "./drive-video-source.ts";
import { pickRawSource } from "./video-montage.ts";

export const FOLDER_MIME = "application/vnd.google-apps.folder";

/**
 * A pasta de vídeo da diária no Neo: `diaria-studio-video`, da conta
 * diaria.editor, que o Drive for desktop monta em `I:`. Até a virada da
 * #12578 era `G:/Meu Drive/Work/Mentoria Fluxo VTSD/YouTube`, da vjpixel. Fonte única,
 * reexportada pelo `video-montagem.ts`. A letra vem da ordem em que as contas
 * entraram no Drive for desktop: se mudar, trocar aqui e em
 * `publishing.video.vinheta_logo.path`.
 */
export const DEFAULT_DRIVE_ROOT = "I:/Meu Drive/diaria-studio-video";

export interface MontageDriveDeps {
  /** Chamada autenticada COM retry de transientes (`gFetchRetry`): listagem, metadado, download, sessão de upload. */
  driveFetch(url: string, init?: RequestInit): Promise<Response>;
  /**
   * Chamada autenticada SEM retry (`gFetch`), para o PUT do conteúdo do upload
   * resumable: reenviar o corpo inteiro na mesma sessão depois de um 5xx não é o
   * protocolo; arquivos grandes consultam o Range antes de retomar. Ausente =
   * `driveFetch` (testes).
   */
  uploadFetch?(url: string, init?: RequestInit): Promise<Response>;
  /**
   * Chamada autenticada como a conta DONA da pasta de vídeo (diaria.editor,
   * #13619; `drive-owner-account.ts`): cria a `arquivo/` e põe na lixeira a
   * `_superadas/` vazia que o OAuth do projeto (vjpixel, editora) não pode.
   * Ausente = o OAuth do projeto cria (e fica dono). Falha = aviso e fallback
   * para o `driveFetch`.
   */
  ownerFetch?(url: string, init?: RequestInit): Promise<Response>;
}

/** Um arquivo/pasta como a listagem do Drive devolve (`size` é string int64 na API). */
export interface DriveEntry {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  /** Pedido na listagem desde o #13617: ordena as `arquivo/` repetidas pela criação, não pela última mudança. */
  createdTime?: string;
  webViewLink?: string;
}

/** O mínimo para baixar e conferir o cache. */
export type DriveFileRef = Pick<DriveEntry, "id" | "name" | "size" | "modifiedTime">;

/** Registro do bruto baixado (`bruto.drive.json` no state dir). */
export interface BrutoDriveInfo {
  edition: string;
  id: string;
  name: string;
  size: number | null;
  modifiedTime: string | null;
  folderId: string;
  /** Caminho do cache, com `/` (comparado a `source.path` por `toPosix`). */
  localPath: string;
}

/** Sidecar do cache (`{arquivo}.drive.json`): de qual arquivo do Drive é a cópia local. */
export interface CacheSidecar {
  id: string;
  size: number | null;
  modifiedTime: string | null;
}

const LIST_FIELDS = "nextPageToken,files(id,name,mimeType,size,modifiedTime,createdTime,webViewLink)";

// ── puro ─────────────────────────────────────────────────────────────────

/** `/` sempre: a mesma forma do caminho em `source.json`, `bruto.drive.json` e nas comparações. */
export const toPosix = (p: string) => p.replace(/\\/g, "/");

/** `size` da API (string int64) → bytes; ausente ou ilegível = null (nunca NaN). */
export function parseDriveSize(size: string | undefined): number | null {
  if (size === undefined || size.trim() === "") return null;
  const n = Number(size);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Teto do download proporcional ao tamanho (#11639): nunca menos que 20 min
 * (o default do `drive-download.ts`), e o tempo do arquivo a 2 MB/s. O
 * watchdog de ociosidade (60 s sem bytes) continua pegando conexão travada.
 */
export function downloadBudgetMs(sizeBytes: number | null, opts: { minMs?: number; floorBytesPerS?: number } = {}): number {
  const minMs = opts.minMs ?? 20 * 60_000;
  const floor = opts.floorBytesPerS ?? 2_000_000;
  if (sizeBytes === null || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return minMs;
  return Math.max(minMs, Math.ceil((sizeBytes / floor) * 1000));
}

/**
 * O bruto da pasta da edição pela mesma regra do disco (`pickRawSource`): só
 * arquivos soltos, nunca subpastas. `duplicateNames`: nomes repetidos entre os
 * candidatos (o Drive aceita dois arquivos com o mesmo nome; o id escolhido é o
 * do maior, mas o editor precisa saber).
 */
export function pickDriveBruto(children: DriveEntry[]): { pick: DriveEntry; candidates: DriveEntry[]; audioOnly?: true; duplicateNames: string[] } | null {
  const files = children.filter((c) => c.mimeType !== FOLDER_MIME).map((entry) => ({ name: entry.name, size: parseDriveSize(entry.size) ?? 0, entry }));
  const raw = pickRawSource(files);
  if (!raw) return null;
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const c of raw.candidates) (seen.has(c.name) ? dup : seen).add(c.name);
  return {
    pick: raw.pick.entry,
    candidates: raw.candidates.map((c) => c.entry),
    ...(raw.audioOnly ? { audioOnly: true as const } : {}),
    duplicateNames: [...dup],
  };
}

/**
 * O cache local ainda é a cópia de `file`? (#11639) Sem arquivo local:
 * `missing`. Com o sidecar: o id, o `modifiedTime` e o tamanho têm de bater
 * (bruto trocado no Drive com o mesmo nome e tamanho é `stale`). Sem sidecar
 * (cache de antes dele): só o tamanho, quando o Drive o informa.
 */
export function cacheState(localSize: number | null, sidecar: CacheSidecar | null, file: DriveFileRef): "fresh" | "stale" | "missing" {
  if (localSize === null || localSize <= 0) return "missing";
  const driveSize = parseDriveSize(file.size);
  if (driveSize !== null && driveSize !== localSize) return "stale";
  if (sidecar) {
    if (sidecar.id !== file.id) return "stale";
    if (file.modifiedTime && sidecar.modifiedTime && sidecar.modifiedTime !== file.modifiedTime) return "stale";
  }
  return "fresh";
}

/**
 * Quanto espaço o download pede além do que já está livre: o tamanho + 10%.
 * Sem desconto do arquivo velho: o download escreve num `.part` e só renomeia
 * no fim, então os dois coexistem no pico.
 */
export function spaceShortfall(free: number | null, size: number | null): number | null {
  if (free === null || size === null || size <= 0) return null;
  const need = size * 1.1;
  return free >= need ? 0 : need - free;
}

/**
 * #11641: o caminho do bruto que vai no `pathurl` do XML, aberto no Neo.
 * - bruto do cache do modo API → `{raiz}/{AAMMDD}/{nome no Drive}` (`cache`);
 * - `xmlMediaRoot` explícito (`--xml-media-root`) → `{raiz}/{AAMMDD}/{nome do arquivo}` (`root`);
 * - modo API com um bruto local fora do cache (`--source`) → a raiz do Neo com o
 *   nome do arquivo, como premissa (`api-guess`): o caminho de leitura é desta máquina;
 * - senão (o Neo lendo de `I:`) → o próprio caminho de leitura (`source`).
 *
 * A raiz é `xmlMediaRoot`, senão `driveRoot` (#11653: a raiz do Drive no Neo
 * passada por `--drive-root`/`DIARIA_VIDEO_DRIVE_ROOT` no modo local), senão
 * `DEFAULT_DRIVE_ROOT`.
 */
export function xmlMediaPath(
  sourcePath: string,
  opts: { edition: string; drive?: Pick<BrutoDriveInfo, "name" | "localPath"> | null; xmlMediaRoot?: string; driveRoot?: string; apiMode?: boolean },
): { path: string; how: "cache" | "root" | "api-guess" | "source" } {
  const fromCache = Boolean(opts.drive) && toPosix(sourcePath) === toPosix(opts.drive!.localPath);
  const how = fromCache ? "cache" : opts.xmlMediaRoot !== undefined ? "root" : opts.apiMode ? "api-guess" : "source";
  if (how === "source") return { path: sourcePath, how };
  const root = toPosix(opts.xmlMediaRoot ?? opts.driveRoot ?? DEFAULT_DRIVE_ROOT).replace(/\/+$/, "");
  const name = fromCache ? opts.drive!.name : basename(toPosix(sourcePath));
  return { path: `${root}/${opts.edition}/${name}`, how };
}

/** Tipo MIME do upload por extensão. */
export function uploadMimeFor(name: string): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  switch (ext) {
    case "mp4":
      return "video/mp4";
    case "xml":
      return "application/xml";
    case "srt":
      return "application/x-subrip";
    case "md":
      return "text/markdown";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "json":
      return "application/json";
    default:
      return "application/octet-stream";
  }
}

/** content-type aceitável no download de mídia (vídeo ou áudio do bruto, export). */
export function isAcceptableMediaContentType(contentType: string, fileName: string): boolean {
  const t = contentType.split(";")[0].trim().toLowerCase();
  if (t.startsWith("video/") || t.startsWith("audio/")) return true;
  return t === "application/octet-stream" && /\.(mp4|mov|m4a|mp3|wav|aac|ogg|opus|flac)$/i.test(fileName);
}

/**
 * Arquivos do out dir que esta execução gravou: os que não existiam antes ou
 * mudaram de mtime/tamanho. Só esses sobem (#11640).
 */
export function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after.entries()].filter(([name, sig]) => before.get(name) !== sig).map(([name]) => name).sort();
}

/**
 * Assinatura `mtime:size` dos arquivos soltos de `dir` (vazio se a pasta não
 * existe). Só um arquivo que sumiu entre o readdir e o stat (ENOENT) fica de
 * fora; outro erro de stat sobe, para um arquivo gravado nunca deixar de subir
 * em silêncio.
 */
export function snapshotDir(dir: string, list: (d: string) => string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const name of list(dir)) {
    if (name.endsWith(".part")) continue;
    let st;
    try {
      st = statSync(join(dir, name));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    if (st.isFile()) out.set(name, `${st.mtimeMs}:${st.size}`);
  }
  return out;
}

/** `snapshotDir` mais as subpastas pedidas (#13334: `trechos/`), com o nome `{subpasta}/{arquivo}`. */
export function snapshotDirWithSubdirs(dir: string, subdirs: readonly string[], list: (d: string) => string[]): Map<string, string> {
  const out = snapshotDir(dir, list);
  for (const sub of subdirs) for (const [name, sig] of snapshotDir(join(dir, sub), list)) out.set(`${sub}/${name}`, sig);
  return out;
}

/** Espaço livre (bytes) no sistema de arquivos de `dir` (ou do ancestral mais próximo que existe); null quando não dá para medir. */
export function freeBytes(dir: string): number | null {
  let d = dir;
  while (!existsSync(d)) {
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  try {
    const s = statfsSync(d);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/**
 * Como esta execução chega na pasta da edição (#11639): `local` (Drive for
 * desktop, o Neo) ou `api` (o 300). `--from-drive` força a API; `--no-drive-api`
 * a desliga. Sem flag, decide a RAIZ (a pasta de vídeo), nunca a pasta da
 * edição: no Neo com `I:` montado e `{AAMMDD}/` ainda não sincronizada o modo
 * continua local (o `transcribe` para dizendo isso), em vez de baixar 7 GB pela
 * API em silêncio. `--drive-root`/`DIARIA_VIDEO_DRIVE_ROOT` explícito também é
 * local (a raiz foi pedida). Só a raiz padrão ausente (esta máquina não tem `I:`)
 * vira api.
 */
export function driveModeFor(o: { driveRootExists: boolean; fromDrive: boolean; noDriveApi: boolean; explicitRoot: boolean }): "local" | "api" {
  if (o.fromDrive && o.noDriveApi) throw new Error("--from-drive e --no-drive-api juntos: escolha um");
  if (o.fromDrive) return "api";
  if (o.noDriveApi || o.driveRootExists || o.explicitRoot) return "local";
  return "api";
}

const sameRoot = (a: string, b: string) => toPosix(a).replace(/\/+$/, "").toLowerCase() === toPosix(b).replace(/\/+$/, "").toLowerCase();

/**
 * #13334: o modo local com raiz explícita (`--drive-root`/`DIARIA_VIDEO_DRIVE_ROOT`)
 * fora do Drive for desktop, como o cache do 300 (`/mnt/hd-sata/.../local-root`),
 * grava as saídas num disco que não sincroniza: `build`, `srt` e `preview` sobem o
 * que gravaram pela API, como no modo API. Liga só com as credenciais OAuth do
 * projeto presentes; `--no-drive-api` desliga; a raiz padrão do Neo (`I:`, o
 * próprio Drive for desktop) nunca sobe pela API (o Drive já sincroniza).
 */
export function localDriveUploadFor(o: { mode: "local" | "api"; explicitRoot: string | undefined; noDriveApi: boolean; credentials: boolean; desktopRoot?: string }): { enabled: boolean; reason: string } {
  if (o.mode !== "local" || o.explicitRoot === undefined) return { enabled: false, reason: "sem raiz explícita no modo local" };
  if (o.noDriveApi) return { enabled: false, reason: "--no-drive-api" };
  // #13628: `desktopRoot` só no teste do `main` (a raiz temporária faz o papel do I: do Neo).
  const desktop = o.desktopRoot ?? DEFAULT_DRIVE_ROOT;
  if (sameRoot(o.explicitRoot, desktop)) return { enabled: false, reason: `raiz ${desktop} é a do Drive for desktop` };
  if (!o.credentials) return { enabled: false, reason: "sem ~/.config/diaria/.credentials.json (OAuth do projeto)" };
  return { enabled: true, reason: `raiz explícita ${o.explicitRoot} fora do Drive for desktop` };
}

/**
 * O caminho relativo à raiz da pasta de vídeo (`{AAMMDD}/x.xml`, `_marca/logo.mov`),
 * ou `null` fora dela. Separadores e caixa da letra do drive do Windows não contam.
 */
export function driveRelativePath(path: string, root: string): string | null {
  const r = toPosix(root).replace(/\/+$/, "");
  const p = toPosix(path);
  if (p.length <= r.length + 1 || p.slice(0, r.length).toLowerCase() !== r.toLowerCase() || p[r.length] !== "/") return null;
  const rel = p.slice(r.length + 1);
  const segs = rel.split("/");
  return segs.some((s) => s === "" || s === "." || s === "..") ? null : rel;
}

/** A subpasta `name` de `parentId`, criada se faltar (#13334: `trechos/` da edição). Duas com o mesmo nome é erro. */
export async function ensureChildFolder(deps: MontageDriveDeps, parentId: string, name: string): Promise<DriveEntry> {
  const found = await listChildren(deps, parentId, { name, foldersOnly: true });
  if (found.length === 1) return found[0];
  if (found.length > 1) throw new Error(`${found.length} pastas ${name}/ no Drive (${found.map((f) => f.id).join(", ")}): junte ou renomeie`);
  const params = new URLSearchParams({ supportsAllDrives: "true", fields: "id,name,mimeType" });
  return okJson<DriveEntry>(
    await deps.driveFetch(`${DRIVE_API}/files?${params}`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
      signal: AbortSignal.timeout(30_000),
    }),
    `criação da pasta ${name}/ no Drive`,
  );
}

/**
 * #13334: dos caminhos relativos à pasta de vídeo, os que não existem no Drive
 * (o XML abriria com mídia offline). Uma listagem por pasta, memorizada.
 */
export async function missingInDrive(deps: MontageDriveDeps, rootFolderId: string, rels: readonly string[]): Promise<string[]> {
  const listings = new Map<string, Promise<DriveEntry[]>>();
  const childrenOf = (id: string) => {
    let p = listings.get(id);
    if (!p) listings.set(id, (p = listChildren(deps, id)));
    return p;
  };
  const missing: string[] = [];
  for (const rel of [...new Set(rels)]) {
    const segs = rel.split("/");
    let folderId: string | null = rootFolderId;
    for (const seg of segs.slice(0, -1)) {
      const dirs: DriveEntry[] = (await childrenOf(folderId)).filter((c) => c.mimeType === FOLDER_MIME && c.name === seg);
      folderId = dirs.length === 1 ? dirs[0].id : null;
      if (!folderId) break;
    }
    const name = segs[segs.length - 1];
    if (!folderId || !(await childrenOf(folderId)).some((c) => c.mimeType !== FOLDER_MIME && c.name === name)) missing.push(rel);
  }
  return missing;
}

/** Por que a raiz de `DIARIA_VIDEO_CACHE_DIR` foi recusada (#12365). */
export type CacheRootCheck = "ok" | "missing" | "same-device-as-home";

/**
 * `DIARIA_VIDEO_CACHE_DIR` aponta para um diretório que não existe, ou que
 * está no mesmo disco do home (HD desmontado, #12365).
 */
export class VideoCacheRootMissingError extends Error {
  constructor(
    message: string,
    readonly path: string,
    readonly reason: Exclude<CacheRootCheck, "ok">,
  ) {
    super(message);
    this.name = "VideoCacheRootMissingError";
  }
}

/**
 * Checagem padrão da raiz da variável: tem de existir e estar em outro
 * device que o home. Com o HD desmontado, o próprio ponto de montagem (ou um
 * diretório criado por engano embaixo dele) existe no disco raiz, o mesmo do
 * home; só o `dev` diferente prova que o HD está lá.
 */
export function checkCacheRootDevice(p: string, home: string): CacheRootCheck {
  if (!existsSync(p)) return "missing";
  try {
    return statSync(p).dev === statSync(home).dev ? "same-device-as-home" : "ok";
  } catch {
    return "missing";
  }
}

/**
 * Raiz do cache em DISCO do modo API (o `/tmp` do 300 é tmpfs): `--cache-dir`,
 * `DIARIA_VIDEO_CACHE_DIR` ou `~/.cache/diaria-video-montagem`.
 *
 * Guard da variável (#12365): ela aponta para outro disco (o HD do 300,
 * #12352), num SUBDIRETÓRIO dentro do ponto de montagem, nunca o ponto em si.
 * Se o diretório não existe, ou existe no mesmo disco do home, o HD
 * provavelmente está desmontado: o `mkdir -p` do download criaria o cache no
 * disco raiz e o encheria em silêncio. Por isso falha alto aqui. `--cache-dir`
 * explícito e o default em `~/.cache` seguem criando o diretório sozinhos.
 * Também é a raiz que `prune-video-montage-cache.ts` varre.
 */
export function videoCacheRoot(
  flag: string | undefined,
  env: string | undefined,
  home: string,
  check: (p: string) => CacheRootCheck = (p) => checkCacheRootDevice(p, home),
): string {
  if (flag) return resolve(flag);
  const fromEnv = env?.trim();
  if (fromEnv) {
    const status = check(fromEnv);
    if (status !== "ok") {
      const what = status === "missing" ? "que não existe" : "que está no mesmo disco do home";
      throw new VideoCacheRootMissingError(
        `DIARIA_VIDEO_CACHE_DIR aponta para ${fromEnv}, ${what} — HD desmontado? ` +
          `Monte o disco (ou crie o diretório COM O HD MONTADO, num subdiretório dentro do ponto de montagem) antes de rodar; ` +
          `sem a variável o cache volta para ~/.cache/diaria-video-montagem. ` +
          `Nada foi criado, para não gravar o cache no disco raiz embaixo do ponto de montagem vazio (#12365).`,
        fromEnv,
        status,
      );
    }
    return resolve(fromEnv);
  }
  return defaultVideoCacheRoot(home);
}

/** Raiz padrão do cache, sem a variável nem `--cache-dir`. */
export function defaultVideoCacheRoot(home: string): string {
  return resolve(join(home, ".cache", "diaria-video-montagem"));
}

/** Cache da edição: `{videoCacheRoot}/{AAMMDD}` (`bruto/`, `work/`, `out/`, `final/`). Lança como `videoCacheRoot`. */
export function driveCacheDir(
  edition: string,
  flag: string | undefined,
  env: string | undefined,
  home: string,
  check?: (p: string) => CacheRootCheck,
): string {
  return resolve(join(videoCacheRoot(flag, env, home, check), edition));
}

/** Work dir (áudio 16 kHz, clipes da prévia): no modo API também em disco, no cache; no Neo o `tmp` de sempre. */
export function workDirDefault(mode: "local" | "api", cacheDir: string, tmp: string, edition: string): string {
  return mode === "api" ? join(cacheDir, "work") : join(tmp, "diaria-video-montagem", edition);
}

// ── Drive ────────────────────────────────────────────────────────────────

async function okJson<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) throw new Error(`${what} falhou (${res.status}): ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T;
}

/** Filtro da listagem (escapado aqui dentro, nunca texto de query cru vindo de fora). */
export interface ChildrenFilter {
  name?: string;
  foldersOnly?: boolean;
}

/** Lista filhos diretos (não lixeira), paginando. */
export async function listChildren(deps: MontageDriveDeps, folderId: string, filter: ChildrenFilter = {}): Promise<DriveEntry[]> {
  const out: DriveEntry[] = [];
  let pageToken: string | undefined;
  let q = `'${escapeDriveQueryString(folderId)}' in parents and trashed = false`;
  if (filter.name !== undefined) q += ` and name = '${escapeDriveQueryString(filter.name)}'`;
  if (filter.foldersOnly) q += ` and mimeType = '${FOLDER_MIME}'`;
  do {
    const params = new URLSearchParams({ q, fields: LIST_FIELDS, pageSize: "200", supportsAllDrives: "true", includeItemsFromAllDrives: "true" });
    if (pageToken) params.set("pageToken", pageToken);
    const data = await okJson<{ files?: DriveEntry[]; nextPageToken?: string }>(
      await deps.driveFetch(`${DRIVE_API}/files?${params}`, { signal: AbortSignal.timeout(30_000) }),
      "listagem do Drive",
    );
    out.push(...(data.files ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return out;
}

/** Pasta da edição ausente ou duplicada no Drive: erro de conteúdo, não de credencial. */
export class EditionFolderError extends Error {}

/** A pasta `{AAMMDD}/` dentro da pasta de vídeo. Nenhuma ou mais de uma é erro (nunca escolhe sozinho). */
export async function findEditionFolder(deps: MontageDriveDeps, rootFolderId: string, edition: string): Promise<DriveEntry> {
  const found = await listChildren(deps, rootFolderId, { name: edition, foldersOnly: true });
  if (found.length === 0) {
    throw new EditionFolderError(`pasta ${edition}/ não encontrada no Drive (pasta de vídeo ${rootFolderId}): o bruto foi enviado? Desde a #12578 é a diaria-studio-video da diaria.editor, não a pasta antiga da vjpixel (#11639)`);
  }
  if (found.length > 1) throw new EditionFolderError(`${found.length} pastas ${edition}/ no Drive (${found.map((f) => f.id).join(", ")}): junte ou renomeie`);
  return found[0];
}

/** Metadado atual de um arquivo pelo id (para conferir se o bruto mudou no Drive). */
export async function fetchFileMeta(deps: MontageDriveDeps, id: string): Promise<DriveEntry> {
  const params = new URLSearchParams({ fields: "id,name,mimeType,size,modifiedTime,trashed", supportsAllDrives: "true" });
  const meta = await okJson<DriveEntry & { trashed?: boolean }>(
    await deps.driveFetch(`${DRIVE_API}/files/${encodeURIComponent(id)}?${params}`, { signal: AbortSignal.timeout(30_000) }),
    `metadado do arquivo ${id} no Drive`,
  );
  if (meta.trashed) throw new Error(`o arquivo ${meta.name} (${id}) está na lixeira do Drive`);
  return meta;
}

const sidecarPath = (localPath: string) => `${localPath}.drive.json`;

function writeSidecar(localPath: string, sidecar: CacheSidecar): void {
  writeFileSync(sidecarPath(localPath), JSON.stringify(sidecar, null, 2) + "\n");
}

export function readSidecar(localPath: string): CacheSidecar | null {
  const p = sidecarPath(localPath);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as CacheSidecar;
  } catch {
    return null; // sidecar ilegível = cache sem procedência: confere só pelo tamanho
  }
}

/**
 * #16431: caminho local de um arquivo a partir do nome que veio do Drive. O
 * Drive aceita qualquer texto como nome; só vale um nome de arquivo simples
 * (acento e espaço incluídos), sem separador de pasta (`/`, nem `\`, que o
 * Windows lê como separador), nem vazio, `.` ou `..`.
 */
export function driveLocalPath(dir: string, name: string): string {
  const base = basename(name);
  if (base !== name || name.includes("\\") || name.includes("\0") || !name.trim() || name === "." || name === "..") {
    throw new Error(`nome de arquivo do Drive recusado: ${JSON.stringify(name)} (renomeie no Drive, sem "/" nem "\\")`);
  }
  return join(dir, base);
}

/**
 * Baixa `file` para `{cacheDir}/{nome}` se o cache não for a cópia dele
 * (`cacheState`, #11639). Confere o espaço livre antes (tamanho + 10%, sem
 * descontar o arquivo velho: o `.part` coexiste com ele até o rename, ver
 * `spaceShortfall`) e escala o teto do
 * download. Grava o sidecar com a procedência ao terminar.
 */
export async function ensureCachedFile(
  deps: MontageDriveDeps,
  file: DriveFileRef,
  cacheDir: string,
  log: (line: string) => void,
  opts: { freeBytes?: (dir: string) => number | null } = {},
): Promise<{ localPath: string; downloaded: boolean; bytes: number }> {
  const localPath = driveLocalPath(cacheDir, file.name);
  const localSize = existsSync(localPath) ? statSync(localPath).size : null;
  const state = cacheState(localSize, readSidecar(localPath), file);
  if (state === "fresh") {
    // Cache de antes do sidecar, conferido pelo tamanho: passa a ter procedência.
    if (!existsSync(sidecarPath(localPath))) writeSidecar(localPath, { id: file.id, size: localSize, modifiedTime: file.modifiedTime ?? null });
    log(`[drive] ${file.name} já no cache (${localPath})`);
    return { localPath, downloaded: false, bytes: localSize ?? 0 };
  }
  if (state === "stale") log(`[drive] ${file.name} no cache não é a versão do Drive (id/modifiedTime/tamanho): baixando de novo`);
  const size = parseDriveSize(file.size);
  mkdirSync(cacheDir, { recursive: true });
  const free = (opts.freeBytes ?? freeBytes)(cacheDir);
  if (free === null) log(`[aviso] espaço livre não medido em ${cacheDir}: baixando sem conferir`);
  if (size === null) log(`[aviso] o Drive não informou o tamanho de ${file.name}: baixando sem conferir o espaço nem o tamanho final`);
  const short = spaceShortfall(free, size);
  if (short) {
    throw new Error(`sem espaço para baixar ${file.name} (${((size ?? 0) / 1e9).toFixed(2)} GB) em ${cacheDir}: ${((free ?? 0) / 1e9).toFixed(2)} GB livres, faltam ${(short / 1e9).toFixed(2)} GB`);
  }
  const budget = downloadBudgetMs(size);
  log(`[drive] baixando ${file.name} (${((size ?? 0) / 1e9).toFixed(2)} GB) para ${localPath} (teto ${Math.round(budget / 60_000)} min)…`);
  const t0 = Date.now();
  const dl: DriveDownloadDeps = { driveFetch: (url, init) => deps.driveFetch(url, init) };
  const bytes = await downloadDriveFile(dl, file, localPath, { downloadMs: budget, idleMs: 60_000 }, log, isAcceptableMediaContentType);
  writeSidecar(localPath, { id: file.id, size: size ?? bytes, modifiedTime: file.modifiedTime ?? null });
  const s = (Date.now() - t0) / 1000;
  log(`[drive] ${file.name}: ${(bytes / 1e9).toFixed(2)} GB em ${s.toFixed(0)} s (${(bytes / 1e6 / Math.max(s, 1)).toFixed(1)} MB/s)`);
  return { localPath, downloaded: true, bytes };
}

/** Um arquivo pelo nome numa pasta (o mais recente quando há vários). */
export async function findByName(
  deps: MontageDriveDeps,
  folderId: string,
  name: string,
): Promise<{ file: null; duplicates: 0 } | { file: DriveEntry; duplicates: number }> {
  const found = (await listChildren(deps, folderId, { name })).filter((f) => f.mimeType !== FOLDER_MIME);
  found.sort((a, b) => (b.modifiedTime ?? "").localeCompare(a.modifiedTime ?? ""));
  return found.length === 0 ? { file: null, duplicates: 0 } : { file: found[0], duplicates: found.length - 1 };
}

/** Tentativas do upload (#13739: a sessão resumable é reaproveitada entre elas; sessão nova só se o Drive a expirou). */
export const UPLOAD_ATTEMPTS = 3;

/**
 * Tamanho do bloco do upload retomável (múltiplo de 256 KiB) e também o limiar:
 * acima de um bloco o upload vai em blocos retomáveis (#13739). O limiar era
 * 256 MiB (#12269): os 27 trechos do XML leve (~107 MB cada) e as prévias
 * subiam num PUT único, com o teto a 2 MB/s, e a 0,3 MB/s (Wi-Fi ruim do Neo,
 * 261119) estouravam o tempo e recomeçavam do zero. Até um bloco, o PUT único
 * não tem o que retomar. Um só export (sem alias de limiar): knip acusa export
 * duplicado.
 */
export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
/** Falhas seguidas de um bloco, sem progresso confirmado, antes de desistir da tentativa (#13739). */
export const UPLOAD_CHUNK_RETRIES = 5;

/**
 * Teto de um bloco (#13739): o de sempre (2 MB/s, piso de 2 min) ou, com a banda
 * já medida nos blocos anteriores, o dobro do tempo que o bloco levaria nela,
 * o que for maior. Rede de 0,05 MB/s manda 8 MiB em ~168 s: o teto sobe para
 * ~336 s em vez de abortar aos 120 s e repetir o mesmo bloco até desistir.
 */
export function chunkTimeoutMs(length: number, measuredBytesPerS: number | null): number {
  const base = downloadBudgetMs(length, { minMs: 120_000 });
  if (measuredBytesPerS === null || !Number.isFinite(measuredBytesPerS) || measuredBytesPerS <= 0) return base;
  return Math.max(base, Math.ceil(((2 * length) / measuredBytesPerS) * 1000));
}

/** Espera antes de reenviar um bloco que falhou: 1 s, 2 s, 4 s… até 30 s (#13739). */
export function chunkRetryDelayMs(failures: number, baseMs = 1000): number {
  return Math.min(30_000, baseMs * 2 ** Math.max(0, failures - 1));
}

/** Sessão resumable que o Drive já não reconhece: só uma sessão nova resolve (#13739). */
const sessionExpired = (status: number) => status === 404 || status === 410;

interface ChunkOpts {
  /** Retomada de uma sessão já aberta: consulta o Range confirmado antes de enviar (#13739). */
  resume: boolean;
  log: (line: string) => void;
  name: string;
  backoffMs: number;
  sleep: (ms: number) => Promise<void>;
}

/** Um único bloco em memória; após falha, consulta o offset confirmado na mesma sessão. */
async function uploadChunks(
  put: NonNullable<MontageDriveDeps["uploadFetch"]>,
  location: string, localPath: string, size: number, mime: string,
  opts: ChunkOpts,
): Promise<Response> {
  const file = await open(localPath, "r");
  try {
    const buffer = Buffer.alloc(Math.min(UPLOAD_CHUNK_BYTES, size));
    let offset = 0;
    let failures = 0;
    let probing = opts.resume;
    // #13790: só a 1ª consulta da retomada é "de graça"; as seguintes contam como falha sem progresso.
    let resumeProbePending = opts.resume;
    // #13739: banda medida nos blocos que deram certo, para o teto e o progresso.
    let sentBytes = 0;
    let sentMs = 0;
    let nextLogAt = 0.25;
    const measured = () => (sentMs > 0 ? (sentBytes * 1000) / sentMs : null);
    const retry = async () => {
      await opts.sleep(chunkRetryDelayMs(failures, opts.backoffMs));
      probing = true;
    };
    while (true) {
      let length = 0;
      if (!probing) {
        const wanted = Math.min(buffer.length, size - offset);
        while (length < wanted) {
          const { bytesRead } = await file.read(buffer, length, wanted - length, offset + length);
          if (!bytesRead) throw new Error("arquivo terminou antes do tamanho informado");
          length += bytesRead;
        }
      }
      let res: Response;
      const t0 = Date.now();
      const wasProbing = probing;
      try {
        res = await put(location, {
          method: "PUT",
          headers: {
            "Content-Type": mime,
            "Content-Length": String(length),
            "Content-Range": probing ? `bytes */${size}` : `bytes ${offset}-${offset + length - 1}/${size}`,
          },
          body: probing ? undefined : buffer.subarray(0, length),
          signal: AbortSignal.timeout(chunkTimeoutMs(length, measured())),
        });
      } catch (error) {
        if (++failures >= UPLOAD_CHUNK_RETRIES) throw error;
        opts.log(`[aviso] upload de ${opts.name}: bloco em ${offset} falhou na rede (${(error as Error).message}); ${failures}/${UPLOAD_CHUNK_RETRIES}, retomando do que o Drive confirmou`);
        await retry();
        continue;
      }
      if (res.status >= 500 || res.status === 429) {
        if (++failures >= UPLOAD_CHUNK_RETRIES) return res;
        opts.log(`[aviso] upload de ${opts.name}: bloco em ${offset} recebeu ${res.status}; ${failures}/${UPLOAD_CHUNK_RETRIES}, retomando do que o Drive confirmou`);
        await retry();
        continue;
      }
      if (res.status !== 308) return res;
      const range = res.headers.get("range");
      const match = range?.match(/^bytes=0-(\d+)$/);
      const next = range === null ? 0 : match ? Number(match[1]) + 1 : NaN;
      // A 1ª consulta de uma retomada (#13739) parte do 0: o Drive pode estar em qualquer ponto, e ela não conta como falha.
      // Vale UMA vez só (#13790): antes valia para toda consulta enquanto nenhum bloco desse certo, então cada
      // falha do bloco 0 zerava `failures` e o upload ficava em loop sem fim (308 sem Range + PUT que sempre cai).
      const resumeProbe = wasProbing && resumeProbePending;
      if (resumeProbe) resumeProbePending = false;
      if (!Number.isSafeInteger(next) || next < offset || (next > offset + length && !wasProbing) || next >= size) {
        throw new Error(`Range inválido no upload: ${range}`);
      }
      if (!wasProbing && next > offset) {
        sentBytes += next - offset;
        sentMs += Math.max(1, Date.now() - t0);
      }
      if (next > offset || resumeProbe) failures = 0;
      else if (++failures >= UPLOAD_CHUNK_RETRIES) throw new Error("upload sem progresso");
      if (resumeProbe && next > 0) opts.log(`[drive] ${opts.name}: o Drive já tem ${(next / 1e6).toFixed(0)} de ${(size / 1e6).toFixed(0)} MB, continuando dali`);
      offset = next;
      probing = false;
      if (offset / size >= nextLogAt) {
        const bw = measured();
        opts.log(`[drive] ${opts.name}: ${Math.floor((offset / size) * 100)}% (${(offset / 1e6).toFixed(0)} de ${(size / 1e6).toFixed(0)} MB${bw ? `, ${(bw / 1e6).toFixed(2)} MB/s` : ""})`);
        while (nextLogAt <= offset / size) nextLogAt += 0.25;
      }
    }
  } finally {
    await file.close();
  }
}

/**
 * Cria ou atualiza pelo nome. Até um bloco (8 MiB) é um PUT único; acima disso,
 * lê blocos do disco e retoma pelo Range do Drive, com teto por bloco
 * proporcional à banda medida (#13739). Falha de rede ou 5xx/429 que esgota as
 * repetições do bloco reabre a MESMA sessão na tentativa seguinte (consulta o
 * Range e continua de onde parou, #13739); sessão nova só se o Drive a expirou
 * (404/410) ou no PUT único, até UPLOAD_ATTEMPTS vezes, sem duplicar nomes.
 */
export async function uploadToFolder(
  deps: MontageDriveDeps,
  folderId: string,
  localPath: string,
  log: (line: string) => void = () => {},
  opts: { excludeIds?: ReadonlySet<string>; backoffMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ id: string; name: string; webViewLink: string | null; updated: boolean }> {
  const name = basename(localPath);
  // #13610: ids que não podem ser atualizados no lugar (a prévia anterior, que vai para arquivo/ depois de a nova subir).
  const exclude = opts.excludeIds ?? new Set<string>();
  const findUsable = async () => {
    if (!exclude.size) return findByName(deps, folderId, name);
    const found = (await listChildren(deps, folderId, { name })).filter((f) => f.mimeType !== FOLDER_MIME && !exclude.has(f.id));
    found.sort((a, b) => (b.modifiedTime ?? "").localeCompare(a.modifiedTime ?? ""));
    return found.length === 0 ? { file: null, duplicates: 0 as const } : { file: found[0], duplicates: found.length - 1 };
  };
  const size = statSync(localPath).size;
  const chunked = size > UPLOAD_CHUNK_BYTES;
  const content = chunked ? undefined : readFileSync(localPath);
  const mime = uploadMimeFor(name);
  const found = await findUsable();
  if (found.file && found.duplicates) log(`[aviso] ${found.duplicates + 1} arquivos "${name}" na pasta do Drive: atualizando o mais recente (${found.file.id})`);
  let existing = found.file;
  const fields = "id,name,webViewLink";
  const put = deps.uploadFetch ?? deps.driveFetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const chunkBase = { log, name, backoffMs: opts.backoffMs ?? 1000, sleep };
  let lastError = "";
  // #13739: sessão aberta que sobrevive à tentativa que falhou (só no upload em blocos).
  let resumeLocation: string | null = null;
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
    let location: string;
    if (resumeLocation) {
      location = resumeLocation;
      log(`[drive] upload de ${name}: tentativa ${attempt}/${UPLOAD_ATTEMPTS} retoma a mesma sessão de onde o Drive confirmou`);
    } else {
      // Um PUT que o Drive gravou mas cuja resposta se perdeu já criou o arquivo: a nova tentativa atualiza, não duplica.
      if (attempt > 1 && !existing) existing = (await findUsable()).file;
      const sessionUrl = existing
        ? `${DRIVE_UPLOAD}/files/${encodeURIComponent(existing.id)}?uploadType=resumable&supportsAllDrives=true&fields=${fields}`
        : `${DRIVE_UPLOAD}/files?uploadType=resumable&supportsAllDrives=true&fields=${fields}`;
      const session = await deps.driveFetch(sessionUrl, {
        method: existing ? "PATCH" : "POST",
        headers: {
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": mime,
          "X-Upload-Content-Length": String(size),
        },
        body: JSON.stringify(existing ? {} : { name, parents: [folderId] }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!session.ok) throw new Error(`upload de ${name} para o Drive: sessão recusada (${session.status}): ${(await session.text()).slice(0, 300)}`);
      const loc = session.headers.get("location");
      if (!loc) throw new Error(`upload de ${name} para o Drive: sessão sem Location`);
      location = loc;
    }
    const resuming = resumeLocation !== null;
    resumeLocation = null;
    let res: Response;
    try {
      res = chunked ? await uploadChunks(put, location, localPath, size, mime, { ...chunkBase, resume: resuming }) : await put(location, {
        method: "PUT",
        headers: { "Content-Type": mime },
        body: content,
        signal: AbortSignal.timeout(downloadBudgetMs(size, { minMs: 120_000 })),
      });
    } catch (e) {
      lastError = (e as Error).message;
      if (chunked) resumeLocation = location;
      log(`[aviso] upload de ${name}: tentativa ${attempt}/${UPLOAD_ATTEMPTS} falhou na rede (${lastError})${chunked ? "; a próxima retoma a sessão" : ""}`);
      continue;
    }
    if (res.status >= 500 || res.status === 429 || (chunked && sessionExpired(res.status))) {
      lastError = `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
      const keep = chunked && !sessionExpired(res.status);
      if (keep) resumeLocation = location;
      log(`[aviso] upload de ${name}: tentativa ${attempt}/${UPLOAD_ATTEMPTS} recebeu ${res.status}; ${keep ? "a próxima retoma a sessão" : "sessão nova"}`);
      continue;
    }
    const meta = await okJson<{ id?: string; name?: string; webViewLink?: string }>(res, `upload de ${name} para o Drive`);
    if (!meta.id) throw new Error(`upload de ${name} para o Drive: resposta sem id`);
    return { id: meta.id, name: meta.name ?? name, webViewLink: meta.webViewLink ?? null, updated: Boolean(existing) };
  }
  throw new Error(`upload de ${name} para o Drive falhou ${UPLOAD_ATTEMPTS} vezes (${lastError})`);
}

/** Subpastas `Final/` (e variações) da edição: onde fica o export que o `review-final` lê. */
export function finalFolders(children: DriveEntry[]): DriveEntry[] {
  return children.filter((c) => c.mimeType === FOLDER_MIME && isFinalFolderName(c.name));
}

/** `publishing.youtube.drive_folder_id` do `platform.config.json` (a pasta de vídeo). */
export function youtubeFolderIdFrom(config: unknown): string | null {
  const id = (config as { publishing?: { youtube?: { drive_folder_id?: unknown } } })?.publishing?.youtube?.drive_folder_id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

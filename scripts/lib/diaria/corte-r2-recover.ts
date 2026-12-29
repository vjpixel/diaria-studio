/**
 * scripts/lib/diaria/corte-r2-recover.ts (#12473)
 *
 * O timer do corte avulso (`scripts/shorts-corte-timer.ts`, no 300) exige o
 * vídeo e a capa do corte na pasta `data/cortes/{slug}/` para conferir o
 * sha256 contra o "pode publicar" (#11912). Os arquivos chegam ao 300 pelo
 * sync de `data/` (Google Drive; na época, OneDrive), e em 08/11/2026 o mp4 de 93 MB do corte `modelos-chatgpt-261108`
 * não chegou: o `corte.json`, a capa e o registro sincronizaram, o vídeo não,
 * e Instagram, LinkedIn e Threads pessoais ficaram ~1h50 atrasados (alarmes
 * `missing-video`, contorno manual por scp).
 *
 * O vídeo já estava no R2: os destinos da API (YouTube/Facebook/X/TikTok)
 * publicados no Neo sobem o vertical em `shorts/cortes/{slug}.mp4`
 * (`corteR2Key`). Quando o arquivo local falta, o timer baixa o objeto do R2
 * pela API S3 assinada (nunca pela URL pública, que pode servir cache velho),
 * confere o sha256 dos bytes contra o aprovado e só então grava o arquivo na
 * pasta do corte (escrita atômica). Hash diferente, objeto ausente ou erro de
 * leitura não gravam nada: o timer segue para o alarme `missing-video` de
 * sempre, com o motivo do R2 no texto.
 *
 * A gravação na pasta do corte é o mesmo contorno manual da issue (scp para a
 * pasta), e o arquivo gravado é byte a byte o aprovado: quando a cópia do
 * Google Drive chegar, o conteúdo é o mesmo.
 *
 * #15322: o vídeo próprio por destino (`corte.json` → `videos`, #15310) sobe
 * na chave do destino (`corteDestinationVideoR2Key`) e entra como alvo com o
 * sha256 aprovado em `videos_sha256`. Com `destinations`, só os destinos da
 * execução: o arquivo de um destino que não é do timer não é baixado (nem
 * vira nota de falha). Destino que sobe o vídeo direto na plataforma (sem
 * R2) não tem objeto: o desfecho é `failed` com "objeto não está no R2".
 */

import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";
import { signedR2Request, type R2BucketAccess, type R2UploadDeps } from "../r2-object-upload.ts";
import { sha256Bytes } from "./corte-content.ts";
import { corteDestinationVideoR2Key, corteR2Key, resolveCorteVideo, type CorteSpec } from "./short-corte.ts";
import { SHORT_COVER_FILE } from "./short-cover.ts";

export type CorteRecoverFile = "video" | "cover";

/** `destination` (#15322): o vídeo próprio desse destino (ausente = o `video` comum ou a capa). */
export type CorteR2RecoverOutcome =
  | { file: CorteRecoverFile; destination?: string; kind: "recovered"; key: string; path: string; bytes: number }
  | { file: CorteRecoverFile; destination?: string; kind: "failed"; key: string; reason: string };

export interface CorteR2RecoverDeps extends R2UploadDeps {
  config: R2BucketAccess;
}

/**
 * Teto TOTAL da recuperação (vídeo + capa somados), não por arquivo (#12483).
 * A recuperação roda dentro do lock do timer, antes do filho
 * (`CORTE_TIMER_CHILD_TIMEOUT_MS`, 75 min): com o teto de PUT do R2 (15 min)
 * o pior caso chegava aos 90 min de lock velho (`SHORTS_TIMER_LOCK_STALE_MS`)
 * e a execução seguinte podia tomar o lock com o filho ainda publicando. O mp4
 * de ~93 MB baixa em segundos; 5 min deixam o pior caso em 80 min.
 */
export const CORTE_R2_RECOVER_TIMEOUT_MS = 5 * 60_000;

/** O arquivo local está presente? Capa vazia conta como ausente (como em `corteContentFingerprint`). */
function presentLocally(path: string, file: CorteRecoverFile): boolean {
  if (!existsSync(path)) return false;
  return file === "video" || statSync(path).size > 0;
}

/** Caminho dentro da pasta do corte? (vídeo fora de `data/` nunca é escrito pelo timer). */
function insideDir(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
}

interface RecoverTarget {
  file: CorteRecoverFile;
  destination?: string;
  path: string;
  key: string;
  sha: string | null;
}

/**
 * Os arquivos aprovados que o timer pode recuperar. `destinations` (#15322)
 * filtra o vídeo próprio por destino; ausente/`null` = todos os de `videos`.
 */
function recoverTargets(dir: string, spec: CorteSpec, destinations?: readonly string[] | null): RecoverTarget[] {
  const approved = spec.publish_confirmed_content;
  if (!approved) return [];
  const targets: RecoverTarget[] = [
    { file: "video", path: resolveCorteVideo(dir, spec.video), key: corteR2Key(spec.slug, "video"), sha: approved.video_sha256 },
    { file: "cover", path: join(dir, SHORT_COVER_FILE), key: corteR2Key(spec.slug, "cover"), sha: approved.cover_sha256 },
  ];
  for (const [destination, ref] of Object.entries(spec.videos ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (destinations && !destinations.includes(destination)) continue;
    const sha = approved.videos_sha256?.[destination] ?? null;
    targets.push({ file: "video", destination, path: resolveCorteVideo(dir, ref), key: corteDestinationVideoR2Key(spec, destination), sha });
  }
  return targets;
}

/**
 * Falta nesta máquina algum arquivo aprovado (sha256 no "pode publicar")?
 * Só existência/tamanho, sem ler o conteúdo: o pré-teste do timer não precisa
 * do sha256 do vídeo inteiro (#12483), a conferência de conteúdo logo depois
 * já o calcula.
 */
export function corteHasMissingApprovedFiles(dir: string, spec: CorteSpec, destinations?: readonly string[] | null): boolean {
  return recoverTargets(dir, spec, destinations).some((t) => !!t.sha && !presentLocally(t.path, t.file));
}

/**
 * Baixa do R2 o vídeo e/ou a capa APROVADOS do corte que faltam nesta
 * máquina. Só age em arquivo ausente com sha256 aprovado
 * (`publish_confirmed_content`); arquivo presente (igual ou diferente do
 * aprovado) nunca é tocado: a conferência de conteúdo do timer decide. Devolve
 * um desfecho por arquivo tentado (lista vazia = nada a recuperar).
 */
export async function recoverCorteFilesFromR2(
  dir: string,
  spec: CorteSpec,
  deps: CorteR2RecoverDeps,
  destinations?: readonly string[] | null,
): Promise<CorteR2RecoverOutcome[]> {
  const out: CorteR2RecoverOutcome[] = [];
  const deadline = deps.now().getTime() + CORTE_R2_RECOVER_TIMEOUT_MS;
  for (const t of recoverTargets(dir, spec, destinations)) {
    if (!t.sha || presentLocally(t.path, t.file)) continue;
    const key = t.key;
    if (!insideDir(dir, t.path)) {
      out.push({ file: t.file, ...(t.destination ? { destination: t.destination } : {}), kind: "failed", key, reason: `${t.path} fica fora da pasta do corte: o timer não grava ali` });
      continue;
    }
    const remainingMs = deadline - deps.now().getTime();
    if (remainingMs <= 0) {
      out.push({ file: t.file, ...(t.destination ? { destination: t.destination } : {}), kind: "failed", key, reason: `teto de ${CORTE_R2_RECOVER_TIMEOUT_MS / 60_000} min da recuperação esgotado: nada baixado` });
      continue;
    }
    let res: Response;
    try {
      res = await signedR2Request(deps, deps.config, "GET", key, { timeoutMs: remainingMs });
    } catch (e) {
      out.push({ file: t.file, ...(t.destination ? { destination: t.destination } : {}), kind: "failed", key, reason: `leitura do R2 falhou: ${e instanceof Error ? e.message : String(e)}` });
      continue;
    }
    if (!res.ok) {
      out.push({ file: t.file, ...(t.destination ? { destination: t.destination } : {}), kind: "failed", key, reason: res.status === 404 ? "objeto não está no R2" : `R2 respondeu HTTP ${res.status}` });
      continue;
    }
    let body: Buffer;
    try {
      body = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      out.push({ file: t.file, ...(t.destination ? { destination: t.destination } : {}), kind: "failed", key, reason: `download do R2 interrompido: ${e instanceof Error ? e.message : String(e)}` });
      continue;
    }
    const got = sha256Bytes(body);
    if (got !== t.sha) {
      out.push({ file: t.file, ...(t.destination ? { destination: t.destination } : {}), kind: "failed", key, reason: `o objeto do R2 não é o arquivo aprovado (sha256 ${got?.slice(0, 12)} ≠ ${t.sha.slice(0, 12)}): nada gravado` });
      continue;
    }
    writeFileAtomic(t.path, body);
    out.push({ file: t.file, ...(t.destination ? { destination: t.destination } : {}), kind: "recovered", key, path: t.path, bytes: body.length });
  }
  return out;
}

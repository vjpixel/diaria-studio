/**
 * video-montage-env.ts (#11642) — o que uma máquina precisa para rodar o
 * `/diaria-video-montagem`, e de onde vem o Python. Puro: as sondas (spawn,
 * statfs, Drive) vivem em `scripts/check-video-env.ts --montagem`.
 *
 * Contexto: a skill nasceu só no Neo (bruto em `G:`, faster-whisper no Python
 * do usuário). No 300 (29/10/2026) `python` resolvia para o venv do Hermes, que
 * tinha faster-whisper por acaso, e o cache do Hugging Face não tinha o
 * `large-v3-turbo` (o script roda com `HF_HUB_OFFLINE=1`, então a transcrição
 * falharia). Daqui o venv próprio `~/.venv-video-montagem` e o check.
 */

export type MontageEnvItemId = "ffmpeg" | "python" | "model" | "gpu" | "opencv" | "drive" | "disk" | "deepfilter";

export interface MontageProbe {
  ok: boolean;
  detail?: string;
  /** Correção específica deste resultado (ex.: pasta da edição ausente ≠ OAuth); ausente = a do item. */
  fix?: string;
}

/**
 * `deepfilter` (#13234) é opcional: sonda ausente = item fora do relatório
 * (chamadas anteriores ao DeepFilterNet seguem valendo).
 */
export type MontageEnvProbes = Record<Exclude<MontageEnvItemId, "deepfilter" | "gpu">, MontageProbe> & { deepfilter?: MontageProbe; gpu?: MontageProbe };

/** Itens que só avisam: a montagem roda sem eles (há fallback). */
const WARNING_ONLY: readonly MontageEnvItemId[] = ["opencv", "deepfilter"];

/**
 * Itens só informativos (#13535): nunca reprovam nem viram aviso. `gpu` diz se
 * a transcrição roda na GPU ou cai na CPU (caminho válido, só mais lento).
 */
const INFO_ONLY: readonly MontageEnvItemId[] = ["gpu"];

/** Comando que instala as DLLs da GPU no Python da montagem (docs/setup.md, #13477). */
export function gpuSetupCommand(python: string): string {
  return `${python} -m pip install --user nvidia-cublas-cu12 "nvidia-cudnn-cu12>=9,<10" (docs/setup.md, "GPU na transcrição"; só Windows, no Linux a CUDA vem do driver)`;
}

/**
 * #13535: lê a saída de `transcribe_words.py --gpu-verdict` (JSON numa linha:
 * `{device, why, cached}`). Sonda que não roda ou saída ilegível = CPU, com o
 * motivo: o item é só informativo e nunca reprova o check.
 */
export function parseGpuVerdict(out: { status: number | null; stdout: string; stderr: string; error?: string }): MontageProbe {
  if (out.error) return { ok: false, detail: `transcrição na CPU (veredito da GPU não lido: ${out.error})` };
  const line = out.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
  const v = ((): { device?: unknown; why?: unknown; cached?: unknown } | null => {
    try {
      const j: unknown = JSON.parse(line);
      return j && typeof j === "object" ? (j as { device?: unknown; why?: unknown; cached?: unknown }) : null;
    } catch {
      return null;
    }
  })();
  if (out.status !== 0 || !v || (v.device !== "cuda" && v.device !== "cpu")) {
    const tail = out.stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? `exit ${out.status}`;
    return { ok: false, detail: `transcrição na CPU (veredito da GPU não lido: ${tail.slice(0, 160)})` };
  }
  const src = v.cached === true ? "veredito em cache, #13504" : "sonda agora";
  if (v.device === "cuda") return { ok: true, detail: `transcrição na GPU (cuda; ${src})` };
  const why = typeof v.why === "string" && v.why.trim() ? v.why.trim().slice(0, 200) : "sonda da GPU falhou";
  return { ok: false, detail: `transcrição na CPU: ${why} (${src})` };
}

export interface MontageEnvItem {
  id: MontageEnvItemId;
  ok: boolean;
  fix: string | null;
  detail: string | null;
}

export interface MontageEnvReport {
  platform: string;
  /** O Python usado e de onde veio (`resolveVideoPython`). */
  python: { python: string; from: string };
  items: MontageEnvItem[];
  ready: boolean;
  missing: MontageEnvItemId[];
  warnings: MontageEnvItemId[];
}

/** O modelo da transcrição (o mesmo default de `scripts/video/transcribe_words.py`). */
export const WHISPER_MODEL = "large-v3-turbo";

/** Python do venv próprio da montagem, por plataforma. */
export function montageVenvPython(platform: NodeJS.Platform | string, home: string): string {
  const base = home.replace(/[\\/]+$/, "");
  return platform === "win32" ? `${base}/.venv-video-montagem/Scripts/python.exe` : `${base}/.venv-video-montagem/bin/python`;
}

/**
 * De onde vem o Python (#11642), na ordem: `--python`, `DIARIA_VIDEO_PYTHON`,
 * o venv `~/.venv-video-montagem` quando existe, e por fim `python` do PATH (o
 * Neo, que usa o Python do usuário).
 */
export function resolveVideoPython(opts: {
  flag?: string;
  env?: string;
  platform: NodeJS.Platform | string;
  home: string;
  exists: (p: string) => boolean;
}): { python: string; from: "flag" | "env" | "venv" | "path" } {
  if (opts.flag) return { python: opts.flag, from: "flag" };
  if (opts.env) return { python: opts.env, from: "env" };
  const venv = montageVenvPython(opts.platform, opts.home);
  if (opts.home && opts.exists(venv)) return { python: venv, from: "venv" };
  return { python: "python", from: "path" };
}

/**
 * Espaço livre exigido no disco do cache do modo API (bruto, e o work dir com o
 * áudio e os clipes da prévia, que no modo API também fica no cache): 3x o
 * bruto, piso de 25 GB sem tamanho conhecido. No modo local (o Neo) o cache não
 * é usado e o item não se aplica.
 */
export function requiredFreeBytes(brutoBytes: number | null): number {
  return brutoBytes && brutoBytes > 0 ? 3 * brutoBytes : 25e9;
}

/**
 * Comando de setup do venv (o mesmo de `docs/setup.md`, seção do vídeo). No
 * Windows é PowerShell e sem `uv` (#17349: o Zen não o tem).
 */
export function montageSetupCommand(platform: NodeJS.Platform | string): string {
  return platform === "win32"
    ? 'python -m venv "$env:USERPROFILE\\.venv-video-montagem"; & "$env:USERPROFILE\\.venv-video-montagem\\Scripts\\python.exe" -m pip install -r scripts/video/montagem-requirements.txt'
    : "uv venv --python 3.12 ~/.venv-video-montagem && VIRTUAL_ENV=~/.venv-video-montagem uv pip install -r scripts/video/montagem-requirements.txt";
}

const ORDER = ["ffmpeg", "python", "model", "gpu", "opencv", "deepfilter", "drive", "disk"] as const satisfies readonly MontageEnvItemId[];

function fixFor(id: MontageEnvItemId, platform: string, python: string): string {
  switch (id) {
    case "ffmpeg":
      return platform === "win32" ? "winget install --id Gyan.FFmpeg -e (abrir um terminal novo depois)" : "sudo apt install ffmpeg";
    case "python":
      return `${montageSetupCommand(platform)} (docs/setup.md, seção "Vídeo: montagem")`;
    case "model":
      return `baixar o modelo uma vez, com rede: ${python} -c "from faster_whisper import WhisperModel; WhisperModel('${WHISPER_MODEL}', device='cpu', compute_type='int8')"`;
    case "opencv":
      return `${platform === "win32" ? `& "${python}" -m pip install` : `uv pip install --python "${python}"`} -r scripts/video/montagem-requirements.txt (face/gaze indisponíveis; usar enquadramento manual)`;
    case "drive":
      return "Drive for desktop com a diaria.editor montada (I:/Meu Drive/diaria-studio-video) ou OAuth do projeto válido (~/.config/diaria/.credentials.json; renovar com scripts/oauth-setup.ts)";
    case "disk":
      return MONTAGE_DISK_FIX;
    case "deepfilter":
      return DEEP_FILTER_FIX;
    case "gpu":
      return gpuSetupCommand(python);
  }
}

/**
 * O que liberar quando falta disco para a montagem (#12931), na ordem do que
 * se recupera sem perda. No 300 de 12/11/2026 o disco do home tinha 15 GB
 * livres: 18 GB em worktrees, 8 GB no cache do npm, o próprio cache da
 * montagem. Cada comando sem `--apply`/`--dry-run` explícito mostra antes o
 * que sairia; nenhum apaga dado de edição ainda em uso.
 */
export const MONTAGE_DISK_FIX =
  "liberar espaço no disco do cache, nesta ordem (#12931): " +
  "(1) worktrees com PR mergeada: npx tsx scripts/cleanup-merged-worktrees.ts --dry-run, depois sem --dry-run; " +
  "(2) cache de edições antigas da montagem: npx tsx scripts/prune-video-montage-cache.ts (dry-run), depois com --apply; " +
  "(3) cache do npm: npm cache clean --force; " +
  "ou apontar DIARIA_VIDEO_CACHE_DIR para um subdiretório do HD (#12352)";

/**
 * #13234: o DeepFilterNet é opcional (sem ele a faixa tratada sai no ffmpeg),
 * então o item só avisa. Instalação: `docs/setup.md`, seção "Vídeo: montagem".
 */
export const DEEP_FILTER_FIX =
  "instalar o binário deep-filter do DeepFilterNet 3 (docs/setup.md, seção \"Vídeo: montagem\") no PATH ou em DIARIA_DEEP_FILTER; sem ele a faixa tratada sai no ffmpeg (afftdn + agate) (#13234)";

/** Puro: relatório a partir das sondas. */
export function assessMontageEnv(probes: MontageEnvProbes, platform: NodeJS.Platform | string, python: { python: string; from: string }): MontageEnvReport {
  const items = ORDER.flatMap((id): MontageEnvItem[] => {
    const probe = probes[id];
    if (!probe) return [];
    return [{ id, ok: probe.ok, fix: probe.ok ? null : (probe.fix ?? fixFor(id, platform, python.python)), detail: probe.detail ?? null }];
  });
  // OpenCV só atende face/gaze (enquadramento manual, P3); sem DeepFilterNet o áudio sai no ffmpeg (#13234).
  const missing = items.filter((i) => !i.ok && !WARNING_ONLY.includes(i.id) && !INFO_ONLY.includes(i.id)).map((i) => i.id);
  const warnings = items.filter((i) => !i.ok && WARNING_ONLY.includes(i.id)).map((i) => i.id);
  return { platform, python, items, ready: missing.length === 0, missing, warnings };
}

export function formatMontageEnvReport(r: MontageEnvReport): string {
  const lines = [`Ambiente da montagem do vídeo (${r.platform}, python: ${r.python.python} (${r.python.from})):`];
  for (const i of r.items) {
    const d = i.detail ? ` (${i.detail})` : "";
    if (!i.ok && INFO_ONLY.includes(i.id)) {
      lines.push(`  [info] ${i.id}${d}. Para usar a GPU: ${i.fix}`);
      continue;
    }
    lines.push(i.ok ? `  [ok] ${i.id}${d}` : `  [${WARNING_ONLY.includes(i.id) ? "aviso" : "falta"}] ${i.id}${d}. Resolver: ${i.fix}`);
  }
  lines.push(r.ready ? "A montagem roda nesta máquina." : `A montagem NÃO roda nesta máquina (falta: ${r.missing.join(", ")}).`);
  return lines.join("\n");
}

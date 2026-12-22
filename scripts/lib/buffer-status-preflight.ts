/**
 * buffer-status-preflight.ts (#16073)
 *
 * Preflight FAIL-SOFT e SÓ AVISO da Etapa 5 (§5c-3e) antes de agendar o
 * carrossel do TikTok pela Buffer: consulta a página de status pública
 * (status.buffer.com, Statuspage v2 `api/v2/summary.json`) e detecta incidente
 * ativo envolvendo TikTok. Caso real (18 a 21/12/2026): "TikTok photo posts
 * failing to publish" derrubou 6 carrosséis sem que a Etapa 5 soubesse.
 *
 * Contrato: nunca lança, nunca bloqueia, nunca muda o que é agendado. Falha da
 * consulta (rede, timeout, HTTP != 2xx, JSON fora do formato) devolve
 * `{ checked: false, reason }` e a CLI só loga em stderr.
 */

export const BUFFER_STATUS_SUMMARY_URL = "https://status.buffer.com/api/v2/summary.json";
export const BUFFER_STATUS_TIMEOUT_MS = 5000;

export interface BufferStatusPreflight {
  /** `false` = consulta falhou (silêncio com log); `reason` diz por quê. */
  checked: boolean;
  reason?: string;
  /** Há incidente/componente do TikTok fora do ar. */
  tiktok_incident: boolean;
  /** O incidente cita foto/carrossel (o que o prep agenda). */
  affects_photo_posts: boolean;
  incidents: Array<{ name: string; status: string; impact?: string; url: string }>;
  /** Frase pronta para o resumo da Etapa 5 (só quando `tiktok_incident`). */
  warning?: string;
}

type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

const PHOTO_RE = /\b(photo|photos|carousel|carousels|carrossel|carross[eé]is|image|images)\b/i;

interface RawIncident {
  name?: unknown;
  status?: unknown;
  impact?: unknown;
  incident_updates?: unknown;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Puro: extrai o veredito de um `summary.json` já parseado. Lança só em formato inválido. */
export function evaluateBufferSummary(summary: unknown): BufferStatusPreflight {
  const s = summary as { incidents?: unknown; components?: unknown; page?: { url?: unknown } } | null;
  if (!s || typeof s !== "object" || !Array.isArray(s.incidents)) {
    throw new Error("summary.json sem array 'incidents'");
  }
  const pageUrl = str(s.page?.url) || "https://status.buffer.com/";
  const hits: BufferStatusPreflight["incidents"] = [];
  let photo = false;
  for (const raw of s.incidents as RawIncident[]) {
    const status = str(raw?.status);
    if (status === "resolved" || status === "postmortem") continue; // o summary já filtra; defesa extra
    const updates = Array.isArray(raw?.incident_updates) ? (raw.incident_updates as Array<{ body?: unknown }>) : [];
    const text = [str(raw?.name), ...updates.map((u) => str(u?.body))].join("\n");
    if (!/tiktok/i.test(text)) continue;
    hits.push({ name: str(raw?.name) || "(sem nome)", status, impact: str(raw?.impact) || undefined, url: pageUrl });
    if (PHOTO_RE.test(text)) photo = true;
  }
  const components = Array.isArray(s.components) ? (s.components as Array<{ name?: unknown; status?: unknown }>) : [];
  const tiktokDown = components.some((c) => /tiktok/i.test(str(c?.name)) && str(c?.status) !== "operational");
  const incident = hits.length > 0 || tiktokDown;
  const out: BufferStatusPreflight = { checked: true, tiktok_incident: incident, affects_photo_posts: photo, incidents: hits };
  if (incident) {
    const names = hits.length ? hits.map((h) => `"${h.name}" (${h.status})`).join("; ") : "componente TikTok fora de operação";
    out.warning =
      `WARN status.buffer.com: incidente ativo no TikTok: ${names}. ` +
      (photo ? "Afeta posts de foto/carrossel, que é o que a Etapa 5 agenda: o agendamento tende a falhar na Buffer. " : "") +
      `O agendamento segue (este aviso não bloqueia); conferir ${pageUrl} e o resultado em 0k (verify-tiktok-posts).`;
  }
  return out;
}

/** Consulta a página de status. Nunca lança; fetch injetável para teste. */
export async function checkBufferStatus(
  opts: { fetchImpl?: FetchLike; timeoutMs?: number; url?: string } = {},
): Promise<BufferStatusPreflight> {
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const failed = (reason: string): BufferStatusPreflight => ({ checked: false, reason, tiktok_incident: false, affects_photo_posts: false, incidents: [] });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? BUFFER_STATUS_TIMEOUT_MS);
  try {
    const res = await fetchImpl(opts.url ?? BUFFER_STATUS_SUMMARY_URL, { signal: ctrl.signal, headers: { "user-agent": "diaria-studio-preflight", accept: "application/json" } });
    if (!res.ok) return failed(`HTTP ${res.status}`);
    return evaluateBufferSummary(await res.json());
  } catch (e) {
    return failed((e as Error).name === "AbortError" ? `timeout (${opts.timeoutMs ?? BUFFER_STATUS_TIMEOUT_MS} ms)` : (e as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

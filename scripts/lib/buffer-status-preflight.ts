/**
 * buffer-status-preflight.ts (#16073)
 *
 * Preflight FAIL-SOFT e SÓ AVISO da Etapa 5 (§5c-3e) antes de agendar o
 * carrossel do TikTok pela Buffer: consulta a página de status pública
 * (status.buffer.com, formato Statuspage v2) e detecta incidente
 * ativo envolvendo TikTok. Caso real (18 a 21/12/2026): "TikTok photo posts
 * failing to publish" derrubou 6 carrosséis sem que a Etapa 5 soubesse.
 *
 * Duas consultas, porque o `summary.json` desta página vem SEM `incidents`
 * (#17367): os componentes saem de `api/v2/summary.json` e os incidentes de
 * `api/v2/incidents.json`, que traz o histórico (filtrar os resolvidos).
 * `api/v2/incidents/unresolved.json` devolve HTML aqui.
 *
 * Contrato: nunca lança, nunca bloqueia, nunca muda o que é agendado. Falha
 * (rede, timeout, HTTP != 2xx, JSON fora do formato) de UMA consulta usa a
 * outra e o `warning` diz o que não foi conferido; das duas, devolve
 * `{ checked: false, reason }` e a CLI só loga em stderr.
 */

export const BUFFER_STATUS_SUMMARY_URL = "https://status.buffer.com/api/v2/summary.json";
export const BUFFER_STATUS_INCIDENTS_URL = "https://status.buffer.com/api/v2/incidents.json";
export const BUFFER_STATUS_TIMEOUT_MS = 5000;

export interface BufferStatusPreflight {
  /** `false` = as duas consultas falharam (silêncio com log); `reason` diz por quê. */
  checked: boolean;
  reason?: string;
  /** Há incidente/componente do TikTok fora do ar. */
  tiktok_incident: boolean;
  /** O incidente cita foto/carrossel (o que o prep agenda). */
  affects_photo_posts: boolean;
  incidents: Array<{ name: string; status: string; impact?: string; url: string }>;
  /** Parte que ficou sem conferência (uma das consultas falhou). */
  unchecked?: string[];
  /** Frase pronta para o resumo da Etapa 5 (incidente no TikTok ou conferência parcial). */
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
  id?: unknown;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

interface RawSummary {
  incidents?: unknown;
  components?: unknown;
  page?: { url?: unknown };
}

function incidentsOf(doc: unknown): RawIncident[] | undefined {
  const list = (doc as { incidents?: unknown } | null | undefined)?.incidents;
  return Array.isArray(list) ? (list as RawIncident[]) : undefined;
}

/**
 * Puro: veredito a partir do `summary.json` e/ou do `incidents.json` já
 * parseados (`undefined` = consulta que falhou, descrita em `failures`).
 * Lança só quando nenhum dos dois tem formato aproveitável.
 */
export function evaluateBufferStatus(
  input: { summary?: unknown; incidents?: unknown; failures?: { summary?: string; incidents?: string } },
): BufferStatusPreflight {
  const s = input.summary as RawSummary | null | undefined;
  const components = Array.isArray(s?.components) ? (s.components as Array<{ name?: unknown; status?: unknown }>) : undefined;
  const fromSummary = incidentsOf(s);
  const fromIncidents = incidentsOf(input.incidents);
  const unchecked: string[] = [];
  if (!components) {
    unchecked.push(`componentes (summary.json: ${input.failures?.summary ?? "sem array 'components'"})`);
  }
  if (!fromIncidents && !fromSummary) {
    unchecked.push(`incidentes (incidents.json: ${input.failures?.incidents ?? "sem array 'incidents'"})`);
  }
  if (unchecked.length === 2) throw new Error(`nada conferido: ${unchecked.join("; ")}`);

  const pageUrl = str(s?.page?.url) || str((input.incidents as RawSummary | null | undefined)?.page?.url) || "https://status.buffer.com/";
  const hits: BufferStatusPreflight["incidents"] = [];
  const seen = new Set<string>();
  let photo = false;
  for (const raw of [...(fromIncidents ?? []), ...(fromSummary ?? [])]) {
    const status = str(raw?.status);
    if (status === "resolved" || status === "postmortem") continue; // o incidents.json traz o histórico
    const key = str(raw?.id) || str(raw?.name);
    if (key && seen.has(key)) continue;
    seen.add(key);
    const updates = Array.isArray(raw?.incident_updates) ? (raw.incident_updates as Array<{ body?: unknown }>) : [];
    const text = [str(raw?.name), ...updates.map((u) => str(u?.body))].join("\n");
    if (!/tiktok/i.test(text)) continue;
    hits.push({ name: str(raw?.name) || "(sem nome)", status, impact: str(raw?.impact) || undefined, url: pageUrl });
    if (PHOTO_RE.test(text)) photo = true;
  }
  const tiktokDown = (components ?? []).some((c) => /tiktok/i.test(str(c?.name)) && str(c?.status) !== "operational");
  const incident = hits.length > 0 || tiktokDown;
  const out: BufferStatusPreflight = { checked: true, tiktok_incident: incident, affects_photo_posts: photo, incidents: hits };
  if (unchecked.length) out.unchecked = unchecked;
  const gap = unchecked.length ? `Não conferido: ${unchecked.join("; ")}. ` : "";
  if (incident) {
    const names = hits.length ? hits.map((h) => `"${h.name}" (${h.status})`).join("; ") : "componente TikTok fora de operação";
    out.warning =
      `WARN status.buffer.com: incidente ativo no TikTok: ${names}. ` +
      (photo ? "Afeta posts de foto/carrossel, que é o que a Etapa 5 agenda: o agendamento tende a falhar na Buffer. " : "") +
      gap +
      `O agendamento segue (este aviso não bloqueia); conferir ${pageUrl} e o resultado em 0k (verify-tiktok-posts).`;
  } else if (unchecked.length) {
    out.warning = `WARN status.buffer.com: conferência parcial. ${gap}O agendamento segue (este aviso não bloqueia); conferir ${pageUrl}.`;
  }
  return out;
}

/** Consulta a página de status. Nunca lança; fetch injetável para teste. */
export async function checkBufferStatus(
  opts: { fetchImpl?: FetchLike; timeoutMs?: number; summaryUrl?: string; incidentsUrl?: string } = {},
): Promise<BufferStatusPreflight> {
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const timeoutMs = opts.timeoutMs ?? BUFFER_STATUS_TIMEOUT_MS;
  const failed = (reason: string): BufferStatusPreflight => ({ checked: false, reason, tiktok_incident: false, affects_photo_posts: false, incidents: [] });
  const get = async (url: string): Promise<{ body?: unknown; error?: string }> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { signal: ctrl.signal, headers: { "user-agent": "diaria-studio-preflight", accept: "application/json" } });
      if (!res.ok) return { error: `HTTP ${res.status}` };
      return { body: await res.json() };
    } catch (e) {
      return { error: (e as Error).name === "AbortError" ? `timeout (${timeoutMs} ms)` : (e as Error).message };
    } finally {
      clearTimeout(timer);
    }
  };
  const [summary, incidents] = await Promise.all([
    get(opts.summaryUrl ?? BUFFER_STATUS_SUMMARY_URL),
    get(opts.incidentsUrl ?? BUFFER_STATUS_INCIDENTS_URL),
  ]);
  try {
    return evaluateBufferStatus({
      summary: summary.body,
      incidents: incidents.body,
      failures: { summary: summary.error, incidents: incidents.error },
    });
  } catch (e) {
    return failed((e as Error).message);
  }
}

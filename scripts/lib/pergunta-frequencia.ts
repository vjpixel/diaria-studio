/**
 * Pergunta de frequência na edição (#16510): "todo dia, uma vez por semana ou
 * os dois?". Sem token e sem voto gravado em Worker — três links fixos, sem
 * dado pessoal na URL; o Kit registra em qual cada assinante clicou e
 * `scripts/pergunta-frequencia-resultado.ts` lê depois. O `?ed=AAMMDD` existe
 * para cada edição ter URL própria: o filtro por link do Kit casa a URL em
 * qualquer broadcast, e sem ele o voto de uma edição vazaria para outra.
 *
 * Só o HTML `esp: "kit"` da diária leva o bloco. A semanal da tag `frio` copia
 * a diária e o remove (clicar em qualquer link a devolveria ao envio diário),
 * e o acervo do site, que pode ser gerado a partir do conteúdo do Kit, também:
 * por isso o bloco vai entre marcadores (`stripPerguntaFrequencia`).
 * Puro, sem I/O.
 */
import { escHtml } from "./html-escape.ts";
import { WORDMARK_DISPLAY_SEGMENTS } from "./shared/brand-wordmark.ts";
import { renderVoltarLink } from "./shared/frequencia-voltar.ts";

export interface PerguntaFrequenciaConfig {
  enabled: boolean;
  /** AAMMDD da primeira edição com o bloco. */
  first_edition: string;
  /** Quantas edições (dias úteis) levam o bloco. */
  editions: number;
}

export const FREQUENCIA_OPCOES = [
  { slug: "todo-dia", label: "Todo dia" },
  { slug: "uma-vez-por-semana", label: "Uma vez por semana" },
  { slug: "os-dois", label: "Os dois" },
] as const;

export type FrequenciaSlug = (typeof FREQUENCIA_OPCOES)[number]["slug"];

export const FREQUENCIA_TITULO = "Como você prefere receber a diar.ia.br?";
export const FREQUENCIA_INTRO =
  "Estamos pensando em criar um resumo semanal, com os principais destaques num e-mail só.";
export const FREQUENCIA_RODAPE =
  "Se você já votou, não precisa votar de novo. Seu voto não muda o que você recebe hoje.";

export const FREQUENCIA_BASE_URL = "https://diar.ia.br/frequencia";
export const FREQUENCIA_MARKER_START = "<!-- pergunta-frequencia:inicio -->";
export const FREQUENCIA_MARKER_END = "<!-- pergunta-frequencia:fim -->";

export function frequenciaUrl(slug: FrequenciaSlug, edition: string): string {
  return `${FREQUENCIA_BASE_URL}/${slug}?ed=${edition}`;
}

/** Opção e edição de um link clicado; `null` se não for link da pergunta. */
export function parseFrequenciaUrl(url: string): { slug: FrequenciaSlug; edition: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== "diar.ia.br") return null;
  const m = parsed.pathname.match(/^\/frequencia\/([a-z-]+)\/?$/);
  const slug = FREQUENCIA_OPCOES.find((o) => o.slug === m?.[1])?.slug;
  const edition = parsed.searchParams.get("ed") ?? "";
  return slug && /^\d{6}$/.test(edition) ? { slug, edition } : null;
}

function parseAammdd(value: string): number | null {
  const m = /^(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (!m) return null;
  const [y, mo, d] = [2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const ms = Date.UTC(y, mo, d);
  const back = new Date(ms);
  return back.getUTCMonth() === mo && back.getUTCDate() === d ? ms : null;
}

const isWeekday = (ms: number) => ![0, 6].includes(new Date(ms).getUTCDay());

/**
 * A edição leva o bloco? Conta dias úteis (segunda a sexta) pela data da
 * edição, de `first_edition` até ela. Feriado conta como edição: a janela não
 * lê `data/`. Config ausente/desligada/inválida = não.
 */
export function perguntaFrequenciaAtiva(
  edition: string,
  config: PerguntaFrequenciaConfig | null | undefined,
): boolean {
  if (config?.enabled !== true || !Number.isInteger(config.editions) || config.editions < 1) return false;
  const first = parseAammdd(config.first_edition);
  const current = parseAammdd(edition);
  if (first === null || current === null || current < first || !isWeekday(current)) return false;
  let count = 0;
  for (let ms = first; ms <= current; ms += 86_400_000) {
    if (isWeekday(ms) && ++count > config.editions) return false;
  }
  return true;
}

/** As edições (AAMMDD) da janela, em ordem; ignora `enabled` (a apuração roda depois). */
export function edicoesDaJanela(config: Pick<PerguntaFrequenciaConfig, "first_edition" | "editions">): string[] {
  const first = parseAammdd(config.first_edition);
  if (first === null || !Number.isInteger(config.editions)) return [];
  const out: string[] = [];
  for (let ms = first; out.length < config.editions; ms += 86_400_000) {
    if (isWeekday(ms)) out.push(new Date(ms).toISOString().slice(2, 10).replaceAll("-", ""));
  }
  return out;
}

export function stripPerguntaFrequencia(html: string): string {
  const block = new RegExp(`${FREQUENCIA_MARKER_START}[\\s\\S]*?${FREQUENCIA_MARKER_END}\\n?`, "g");
  return html.replace(block, "");
}

export function frequenciaPagePath(slug: FrequenciaSlug): string {
  return `frequencia/${slug}/index.html`;
}

/** Página estática de resposta (GET sem efeito: quem registra o voto é o Kit). */
export function buildFrequenciaPageHtml(slug: FrequenciaSlug): string {
  const opcao = FREQUENCIA_OPCOES.find((o) => o.slug === slug)!;
  const wordmark = WORDMARK_DISPLAY_SEGMENTS.map(
    (seg) =>
      `<span${seg.teal ? ' class="dot"' : ""}${seg.decorative ? ' aria-hidden="true"' : ""}>${escHtml(seg.text)}</span>`,
  ).join("");
  return `<!-- Gerado por scripts/gen-frequencia-pages.ts (#16510). Não editar à mão. -->
<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Voto registrado — diar.ia.br</title>
<meta name="robots" content="noindex">
<style>
body { font-family: 'Geist', -apple-system, BlinkMacSystemFont, system-ui, sans-serif; margin: 0; background: #FBFAF6; color: #171411; line-height: 1.55; }
.wrap { max-width: 480px; margin: 0 auto; padding: 64px 24px; }
.brand { font-family: Georgia, 'Times New Roman', serif; font-size: 28px; text-decoration: none; color: #171411; }
.dot { color: #00A0A0; }
h1 { font-family: Georgia, 'Times New Roman', serif; font-size: 28px; font-weight: normal; line-height: 1.25; margin: 40px 0 16px; }
a { color: #007a7a; }
</style>
</head>
<body>
<main class="wrap">
<a class="brand" href="https://diar.ia.br/">${wordmark}</a>
<h1>Voto registrado: ${escHtml(opcao.label)}.</h1>
<p>Você continua recebendo a diar.ia.br como hoje. Quando decidirmos, avisamos na edição.</p>
<p>Mudou de ideia? Se a pergunta aparecer em outra edição, vote de novo: vale o voto mais recente.</p>
<p>${renderVoltarLink(null)}</p>
</main>
</body>
</html>
`;
}

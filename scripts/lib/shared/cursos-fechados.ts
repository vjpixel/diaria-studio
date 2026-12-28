/**
 * cursos-fechados.ts (#16884): curso NOVO fechado vem do KV, nunca do repo.
 *
 * O repo é público (#16394), então o seed só recebe curso aberto. O fechado é
 * gravado no KV por `scripts/sync-cursos-fechados-kv.ts` e o Worker o insere na
 * página completa, depois do gate. O teaser público não o enxerga, e as
 * contagens da prosa e do banner seguem só o seed.
 *
 * Os pontos de inserção dependem do HTML de `build-cursos-page.ts`
 * (travado por `test/cursos-fechados-16884.test.ts`).
 */
import { slugify } from "../slug.ts";
import { escHtml } from "../html-escape.ts";
import { isSafeUrl } from "./safe-url.ts";
import {
  renderCard,
  durationBin,
  LANG_LABEL,
  LEVEL_LABEL,
  COST_LABEL,
  FORMAT_LABEL,
  DURATION_LABEL,
  type Course,
} from "./cursos-card.ts";

/** Chave no namespace `CURSOS_SUBSCRIBERS`. Fora do prefixo `subscriber:`,
 * que o sync de assinantes apaga. */
export const CURSOS_FECHADOS_KV_KEY = "cursos:fechados";

const CARDS_ANCHOR = '        <p class="empty" id="empty"';
const THEME_LABELS_RE = /var THEME_LABELS = (\{.*\});\n/;

function isCourse(v: unknown): v is Course {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  const has = (labels: object, key: unknown) => typeof key === "string" && Object.hasOwn(labels, key);
  return (
    ["id", "title", "platform", "summary"].every((k) => typeof c[k] === "string" && c[k] !== "") &&
    typeof c.url === "string" &&
    isSafeUrl(c.url) &&
    has(LANG_LABEL, c.language) &&
    has(LEVEL_LABEL, c.level) &&
    has(COST_LABEL, c.cost) &&
    has(FORMAT_LABEL, c.format) &&
    typeof c.certificate === "boolean" &&
    typeof c.duration_hours === "number" &&
    Array.isArray(c.themes) &&
    c.themes.every((t) => typeof t === "string")
  );
}

/** Lê o valor do KV (`{ "courses": [...] }`). Lança se o JSON ou o envelope
 * forem inválidos; entrada inválida é contada em `invalid` e fica de fora. */
export function parseClosedCourses(raw: string): { courses: Course[]; invalid: number } {
  const list = (JSON.parse(raw) as { courses?: unknown } | null)?.courses;
  if (!Array.isArray(list)) throw new Error("valor sem o array `courses`");
  const courses = list.filter(isCourse).map((c) => ({ ...c, featured: false }));
  return { courses, invalid: list.length - courses.length };
}

/** Acrescenta a `<option>` ao filtro se o valor ainda não existe nele. Filtro
 * não renderizado (menos de 2 valores no seed) fica como está. */
function addOption(html: string, selectId: string, value: string, label: string): string {
  const re = new RegExp(`(<select id="${selectId}">)(.*?)(</select>)`);
  return html.replace(re, (all, open: string, options: string, close: string) =>
    options.includes(`value="${escHtml(value)}"`)
      ? all
      : `${open}${options}<option value="${escHtml(value)}">${escHtml(label)}</option>${close}`,
  );
}

/** Insere os cards e as opções de filtro na página completa. Pure. Lança se o
 * ponto de inserção dos cards sumiu do HTML. */
export function injectClosedCourses(html: string, courses: Course[]): string {
  if (courses.length === 0) return html;
  if (!html.includes(CARDS_ANCHOR)) throw new Error("ponto de inserção dos cards não encontrado");
  const cards = courses.map(renderCard).join("\n");
  let out = html.replace(CARDS_ANCHOR, () => `${cards}\n${CARDS_ANCHOR}`);
  const themes: Record<string, string> = {};
  for (const c of courses) {
    const bin = durationBin(c.duration_hours);
    out = addOption(out, "f-lang", c.language, LANG_LABEL[c.language]);
    out = addOption(out, "f-level", c.level, LEVEL_LABEL[c.level]);
    out = addOption(out, "f-cost", c.cost, COST_LABEL[c.cost]);
    out = addOption(out, "f-format", c.format, FORMAT_LABEL[c.format]);
    out = addOption(out, "f-duration", bin, DURATION_LABEL[bin]);
    out = addOption(out, "f-platform", slugify(c.platform), c.platform);
    out = addOption(out, "f-cert", c.certificate ? "sim" : "nao", c.certificate ? "Com certificado" : "Sem certificado");
    for (const t of c.themes) {
      themes[slugify(t)] = t;
      out = addOption(out, "f-theme", slugify(t), t);
    }
  }
  // O script da página reconstrói o filtro de Tema a partir deste mapa.
  return out.replace(THEME_LABELS_RE, (_all, json: string) => {
    const merged = { ...themes, ...(JSON.parse(json) as Record<string, string>) };
    return `var THEME_LABELS = ${JSON.stringify(merged).replaceAll("<", "\\u003c")};\n`;
  });
}

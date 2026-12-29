/**
 * scripts/update-recompensa-box.ts (#16279)
 *
 * Grava os boxes de divulgação das recompensas do mês de `/diaria-manual-bolso`
 * (Manual de Bolso e Hora Prática) em `data/snippets/`, no modelo de
 * `update-retrospectiva-box.ts`. Regra e formato: context/snippets/README.md
 * §"Boxes de recompensa de apoio".
 *
 * - Um arquivo por recompensa e por destino (`audiencia:` + UTM do canal):
 *   `manual-de-bolso-apoiadores.md` / `-clarice.md` e
 *   `hora-pratica-apoiadores.md` / `-clarice.md`. Reescritos a cada mês.
 * - `expires:` obrigatório: Manual de Bolso no último dia do mês de entrega;
 *   Hora Prática na data do evento. Vencido não entra na edição (#10174).
 * - O CTA vai pro apoia.se (quem vende o apoio), nunca pro guia nem pra sala.
 * - Na diária, `scheduled_pins` no slot 1 (#14334), em dia útil sim, dia útil
 *   não (a mesma caixa não sai em duas edições seguidas), do dia 16 (o slot 1
 *   é da Retrospectiva até o dia 15) até o vencimento. Caixa nova não tem
 *   histórico de cliques, então sem pin a seleção automática não a escolhe.
 *   Data em que o slot 1 já é de outra caixa (agendada, ou fixada e não
 *   vencida) fica sem pin e sai listada com o motivo.
 * - Na Clarice News nada é apontado: `monthly_produto_box` segue com o produto
 *   configurado; a troca é decisão do editor no gate.
 *
 * Uso:
 *   npx tsx scripts/update-recompensa-box.ts --aamm 2701 --tema "{tema}" \
 *     --leva "{o que a pessoa leva}" \
 *     [--hora-data 2027-01-28 --hora 19h --hora-leva "{o que a pessoa leva}"] \
 *     [--destino-manual diaria|clarice|ambos] [--destino-hora diaria|clarice|ambos] \
 *     [--pin-de AAAA-MM-DD] [--no-pin] [--force] [--dry-run]
 *   npx tsx scripts/update-recompensa-box.ts --check --aamm 2701
 *   [--snippets-dir path] [--config path]
 *
 * `--check` roda no fim da skill: recompensa do mês sem box, ou pin da
 * recompensa por cima de caixa fixada no slot 1, sai como AVISO e exit 1.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { parseArgs, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { apoiaSeUrlForCampaign, APOIO_UTM_SURFACE_NEWSLETTER, type ApoioUtmSurface } from "./lib/canonical-urls.ts";
import { replaceScheduledPins, type DatedPin } from "./lib/box-scheduled-pins-write.ts";
import { parseManualDeBolsoAamm } from "./lib/shared/manual-de-bolso.ts";
import { MESES } from "./lib/shared/retrospectiva-index.ts";
import { parseBoxHeaderField, stripHeaderBlock } from "./lib/shared/snippet-header.ts";
import { hasArrowForm } from "./lib/shared/arrow-glyph.ts";

export type Recompensa = "manual" | "hora";
export type Canal = "diaria" | "clarice";
export type Destino = Canal | "ambos";

export const RECOMPENSA_LABEL: Readonly<Record<Recompensa, string>> = {
  manual: "Manual de Bolso",
  hora: "Hora Prática",
};

export const RECOMPENSA_BOX_FILES: Readonly<Record<Recompensa, Record<Canal, string>>> = {
  manual: { diaria: "manual-de-bolso-apoiadores.md", clarice: "manual-de-bolso-clarice.md" },
  hora: { diaria: "hora-pratica-apoiadores.md", clarice: "hora-pratica-clarice.md" },
};

const UTM: Readonly<Record<Canal, ApoioUtmSurface>> = {
  diaria: APOIO_UTM_SURFACE_NEWSLETTER,
  clarice: { source: "clarice", medium: "email" },
};

/** Último dia do mês em que o slot 1 é da Retrospectiva (#16106). */
const RETROSPECTIVA_ATE_DIA = 15;
const PIN_SLOT = 1;
export const TEMA_MAX_CHARS = 120;
export const LEVA_MAX_CHARS = 240;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isIsoDate(s: string): boolean {
  if (!ISO_DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(iso: string, n: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

function month(aamm: string): { ano: number; mes: number; nome: string; prefix: string; last: string } {
  const p = parseManualDeBolsoAamm(aamm);
  if (!p) throw new Error(`--aamm inválido: "${aamm}" (esperado ex. 2701)`);
  const prefix = `${p.ano}-${String(p.mes).padStart(2, "0")}`;
  const nome = MESES[p.mes - 1].replace(/^./, (c) => c.toUpperCase());
  return { ano: p.ano, mes: p.mes, nome, prefix, last: new Date(Date.UTC(p.ano, p.mes, 0)).toISOString().slice(0, 10) };
}

/** Texto editorial de uma linha. Link é recusado: o box nunca expõe o conteúdo fechado. */
function cleanText(flag: string, raw: string | undefined, max: number): string {
  const t = (raw ?? "").trim();
  if (!t) throw new Error(`--${flag} é obrigatório e não pode ser vazio`);
  if (/[\r\n]/.test(t)) throw new Error(`--${flag} precisa caber em uma linha`);
  if (/https?:|www\.|\]\(|\*\*|<!--|-->/i.test(t) || /\.diar\.ia\.br/i.test(t)) {
    throw new Error(`--${flag}: sem link nem marcação no texto do box (o único link é o do apoio)`);
  }
  if (hasArrowForm(t)) throw new Error(`--${flag}: sem seta no texto ao leitor (#9721)`);
  if (t.length > max) throw new Error(`--${flag} com ${t.length} caracteres (máx. ${max})`);
  return t;
}

export interface RecompensaBoxInput {
  recompensa: Recompensa;
  canal: Canal;
  aamm: string;
  tema: string;
  leva: string;
  /** Hora Prática: data (`AAAA-MM-DD`) e horário do evento. */
  data?: string;
  hora?: string;
}

/** Pura: validade do box. */
export function recompensaExpires(recompensa: Recompensa, aamm: string, data?: string): string {
  if (recompensa === "manual") return month(aamm).last;
  if (!data || !isIsoDate(data)) throw new Error(`--hora-data precisa ser AAAA-MM-DD (recebi "${data ?? ""}")`);
  return data;
}

export function buildRecompensaBox(i: RecompensaBoxInput): string {
  const m = month(i.aamm);
  const tema = cleanText("tema", i.tema, TEMA_MAX_CHARS).replace(/\.+$/, "");
  const levaRaw = cleanText(i.recompensa === "manual" ? "leva" : "hora-leva", i.leva, LEVA_MAX_CHARS);
  const leva = /[.!?]$/.test(levaRaw) ? levaRaw : `${levaRaw}.`;
  const expires = recompensaExpires(i.recompensa, i.aamm, i.data);
  const label = RECOMPENSA_LABEL[i.recompensa];
  const file = RECOMPENSA_BOX_FILES[i.recompensa][i.canal];
  const url = apoiaSeUrlForCampaign(file.replace(/\.md$/, ""), UTM[i.canal]);

  let texto: string[];
  if (i.recompensa === "manual") {
    texto = [
      `Tema do mês: **${tema}**. ${leva}`,
      "Recompensa de quem apoia a diar.ia.br a partir do Conselho.",
      `[Apoie e receba o Manual de Bolso](${url})`,
    ];
  } else {
    const hora = cleanText("hora", i.hora, 20);
    const [, mm, dd] = expires.split("-");
    texto = [
      `Em ${dd}/${mm}, às ${hora}, uma hora ao vivo sobre **${tema}**. ${leva}`,
      "Recompensa de quem apoia a diar.ia.br no Núcleo.",
      `[Apoie e participe da Hora Prática](${url})`,
    ];
  }
  const header = [
    "<!--",
    `nome: ${label} do mês${i.canal === "clarice" ? " (Clarice News)" : ""}`,
    "categoria: Apoio",
    `ciclo: ${i.aamm}`,
    `audiencia: ${i.canal}`,
    `expires: ${expires}`,
    "Reescrito por scripts/update-recompensa-box.ts (/diaria-manual-bolso, #16279).",
    "Formato: context/snippets/README.md.",
    "-->",
  ];
  const corpo = [`**${label} de ${m.nome}**`, ...texto];
  // A Clarice News põe o box entre D2 e D3 sob o label de divulgação (#14703).
  if (i.canal === "clarice") corpo.unshift("**DIVULGAÇÃO**");
  return `${header.join("\n")}\n\n${corpo.join("\n\n")}\n`;
}

/**
 * Pura: dias do pin no slot 1. Dia útil sim, dia útil não; com as duas caixas,
 * alterna Hora Prática e Manual até o evento e depois segue só o Manual. Dia
 * em que outra caixa já ocupa o slot (`occupied`) é pulado.
 */
export function planRecompensaPins(o: {
  aamm: string;
  from: string;
  manual: boolean;
  horaData: string | null;
  occupied: ReadonlySet<string>;
}): DatedPin[] {
  const m = month(o.aamm);
  const horaEnd = o.horaData ?? "";
  const end = o.manual ? (horaEnd > m.last ? horaEnd : m.last) : horaEnd;
  const pins: DatedPin[] = [];
  let lastWeekdayPinned = false;
  let horaTurn = true;
  for (let d = o.from; d <= end; d = addDays(d, 1)) {
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    if (lastWeekdayPinned || o.occupied.has(d)) {
      lastWeekdayPinned = false;
      continue;
    }
    const hora = o.horaData !== null && d <= o.horaData;
    const manual = o.manual && d <= m.last;
    if (!hora && !manual) continue;
    const useHora: boolean = hora && (!manual || horaTurn);
    if (hora) horaTurn = !useHora;
    const file = RECOMPENSA_BOX_FILES[useHora ? "hora" : "manual"].diaria;
    pins.push({ slot: PIN_SLOT, file, from: d, until: d });
    lastWeekdayPinned = true;
  }
  return pins;
}

const OWN_PIN_FILES: ReadonlySet<string> = new Set([RECOMPENSA_BOX_FILES.manual.diaria, RECOMPENSA_BOX_FILES.hora.diaria]);

interface SlotConfig {
  boxes_divulgacao?: { slot1?: string | null };
  boxes_divulgacao_auto?: {
    enabled?: boolean;
    pinned_slots?: number[];
    scheduled_pins?: Array<{ slot?: number; file?: string; from?: string; until?: string }>;
  };
}

/** Caixa fixada no slot 1 sem janela. `expires: null` = sem validade, cobre qualquer data. */
export interface CaixaFixada {
  file: string;
  expires: string | null;
}

/** Caixa de outro dono fixada no slot 1 (`pinned_slots`, ou seleção automática desligada). */
function fixedSlot1(cfg: SlotConfig, snippetsDir: string): CaixaFixada | null {
  const auto = cfg.boxes_divulgacao_auto;
  const file = cfg.boxes_divulgacao?.slot1;
  if (!file || OWN_PIN_FILES.has(file)) return null;
  if (!auto?.pinned_slots?.includes(PIN_SLOT) && auto?.enabled !== false) return null;
  const path = resolve(snippetsDir, file);
  const raw = existsSync(path) ? parseBoxHeaderField(readFileSync(path, "utf8"), "expires") : null;
  return { file, expires: raw && isIsoDate(raw) ? raw : null };
}

/** Por que o slot 1 já é de outra caixa na data `d` (`null` = livre). */
function slotOccupant(cfg: SlotConfig, fixed: CaixaFixada | null, d: string): string | null {
  const agendado = (cfg.boxes_divulgacao_auto?.scheduled_pins ?? []).find(
    (p) => p.slot === PIN_SLOT && !OWN_PIN_FILES.has(p.file ?? "") && p.from && p.until && p.from <= d && d <= p.until,
  );
  if (agendado) return `caixa agendada ${agendado.file ?? "(rodízio)"}`;
  if (fixed && (fixed.expires === null || d <= fixed.expires)) return `caixa fixada ${fixed.file}`;
  return null;
}

export interface DataPulada {
  date: string;
  motivo: string;
}

/**
 * Pins da recompensa que ainda vão sair e que cobrem uma caixa fixada no slot 1
 * DEPOIS de gravados (ex.: a votação do tema): o pin com janela vence o comum,
 * e sem este aviso a caixa fixada some nesses dias.
 */
export function avisosPinsSobreFixada(configText: string, fixed: CaixaFixada | null, today: string): string[] {
  if (!fixed || OWN_PIN_FILES.has(fixed.file)) return [];
  const cfg = JSON.parse(configText) as SlotConfig;
  const dias: string[] = [];
  for (const p of cfg.boxes_divulgacao_auto?.scheduled_pins ?? []) {
    if (p.slot !== PIN_SLOT || !OWN_PIN_FILES.has(p.file ?? "") || !p.from || !p.until) continue;
    for (let d = p.from; d <= p.until; d = addDays(d, 1)) {
      if (d > today && (fixed.expires === null || d <= fixed.expires)) dias.push(d);
    }
  }
  if (dias.length === 0) return [];
  return [
    `AVISO: ${fixed.file} está fixada no slot 1, mas o pin de recompensa vence nela em ${dias.sort().join(", ")}. ` +
      "Re-rodar o Passo 8b de /diaria-manual-bolso (update-recompensa-box.ts) devolve esses dias à caixa fixada.",
  ];
}

/** Hoje em BRT (UTC-3 fixo); a próxima edição é D+1. */
export function todayBrt(now: Date = new Date()): string {
  return new Date(now.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
}

/** `--check`: o mesmo aviso, lendo a caixa fixada do config. */
export function checkPinsSobreFixada(configPath: string, snippetsDir: string, today: string): string[] {
  const text = readFileSync(configPath, "utf8");
  return avisosPinsSobreFixada(text, fixedSlot1(JSON.parse(text) as SlotConfig, snippetsDir), today);
}

/** Box do mês já gravado num dos destinos, com `expires:` legível. */
function monthBox(snippetsDir: string, recompensa: Recompensa, aamm: string, canal: Canal): { expires: string } | null {
  const path = resolve(snippetsDir, RECOMPENSA_BOX_FILES[recompensa][canal]);
  if (!existsSync(path)) return null;
  const content = readFileSync(path, "utf8");
  const expires = parseBoxHeaderField(content, "expires");
  if (parseBoxHeaderField(content, "ciclo") !== aamm || !expires || !isIsoDate(expires)) return null;
  return { expires };
}

/** Pura sobre o disco: um aviso por recompensa do mês sem box (vazio = ok). */
export function checkRecompensaBoxes(snippetsDir: string, aamm: string): string[] {
  month(aamm);
  return (Object.keys(RECOMPENSA_LABEL) as Recompensa[])
    .filter((r) => !monthBox(snippetsDir, r, aamm, "diaria") && !monthBox(snippetsDir, r, aamm, "clarice"))
    .map(
      (r) =>
        `AVISO: a recompensa ${RECOMPENSA_LABEL[r]} de ${aamm} terminou sem box de divulgação ` +
        `(${Object.values(RECOMPENSA_BOX_FILES[r]).join(" / ")} com ciclo: ${aamm} e expires:). ` +
        "Gerar com scripts/update-recompensa-box.ts (#16279).",
    );
}

export interface RunRecompensaBoxOptions {
  aamm: string;
  tema: string;
  /** Presente = gera o box do Manual de Bolso. */
  manual?: { leva: string; destino: Destino };
  /** Presente = gera o box da Hora Prática. */
  hora?: { data: string; hora: string; leva: string; destino: Destino };
  pin: boolean;
  pinDe?: string;
  force: boolean;
  dryRun: boolean;
  snippetsDir: string;
  configPath: string;
  now?: Date;
}

export interface RunRecompensaBoxResult {
  files: { file: string; content: string }[];
  pins: DatedPin[];
  /** Dias da janela em que o slot 1 já é de outra caixa: sem pin da recompensa. */
  skipped: DataPulada[];
  warnings: string[];
}

const canais = (d: Destino): Canal[] => (d === "ambos" ? ["diaria", "clarice"] : [d]);

/** Valida e monta tudo antes de gravar: erro num box não deixa o outro pela metade. */
export function runUpdateRecompensaBox(o: RunRecompensaBoxOptions): RunRecompensaBoxResult {
  if (!o.manual && !o.hora) {
    throw new Error("nada a gerar: passe --leva (Manual de Bolso) e/ou --hora-data, --hora e --hora-leva (Hora Prática)");
  }
  const m = month(o.aamm);
  if (o.pinDe !== undefined && !isIsoDate(o.pinDe)) throw new Error(`--pin-de "${o.pinDe}" não é AAAA-MM-DD`);
  const today = todayBrt(o.now);
  const warnings: string[] = [];
  const specs: RecompensaBoxInput[] = [];
  if (o.manual) {
    for (const canal of canais(o.manual.destino)) {
      specs.push({ recompensa: "manual", canal, aamm: o.aamm, tema: o.tema, leva: o.manual.leva });
    }
  }
  if (o.hora) {
    const { data, hora, leva, destino } = o.hora;
    for (const canal of canais(destino)) specs.push({ recompensa: "hora", canal, aamm: o.aamm, tema: o.tema, leva, data, hora });
    if (!data.startsWith(m.prefix)) warnings.push(`AVISO: a Hora Prática (${data}) cai fora do mês ${o.aamm}; conferir a data.`);
  }

  const files = specs.map((s) => {
    const file = RECOMPENSA_BOX_FILES[s.recompensa][s.canal];
    const content = buildRecompensaBox(s);
    const expires = recompensaExpires(s.recompensa, s.aamm, s.data);
    if (expires < today) {
      warnings.push(`AVISO: ${file} nasce vencido (expires: ${expires}, hoje ${today}); a seleção o pula.`);
    }
    const path = resolve(o.snippetsDir, file);
    if (!o.force && existsSync(path)) {
      const atual = readFileSync(path, "utf8");
      const mesmoMes = parseBoxHeaderField(atual, "ciclo") === o.aamm;
      if (mesmoMes && stripHeaderBlock(atual).replace(/\r\n/g, "\n").trim() !== stripHeaderBlock(content).trim()) {
        throw new Error(`${file} já tem um texto de ${o.aamm} diferente (edição à mão?); use --force para sobrescrever`);
      }
    }
    return { file, content };
  });

  let pins: DatedPin[] = [];
  let nextConfig: string | null = null;
  const diaria = (r: Recompensa): { expires: string } | null => {
    const spec = specs.find((s) => s.recompensa === r && s.canal === "diaria");
    if (spec) return { expires: recompensaExpires(r, o.aamm, spec.data) };
    // Box já gravado numa execução anterior do mês: o pin dele é refeito junto.
    return specs.some((s) => s.recompensa === r) ? null : monthBox(o.snippetsDir, r, o.aamm, "diaria");
  };
  const manual = diaria("manual");
  const hora = diaria("hora");
  const skipped: DataPulada[] = [];

  // Recompensa que nesta execução só vai pra Clarice News: os pins antigos DELA
  // na diária saem. O arquivo em data/ fica (nunca apagar), com aviso.
  const movidas = (Object.keys(RECOMPENSA_LABEL) as Recompensa[]).filter(
    (r) => specs.some((s) => s.recompensa === r) && !specs.some((s) => s.recompensa === r && s.canal === "diaria"),
  );
  const movidasFiles = new Set<string>(movidas.map((r) => RECOMPENSA_BOX_FILES[r].diaria));
  for (const r of movidas) {
    if (monthBox(o.snippetsDir, r, o.aamm, "diaria")) {
      warnings.push(
        `AVISO: ${RECOMPENSA_LABEL[r]} agora só na Clarice News, mas ${RECOMPENSA_BOX_FILES[r].diaria} ficou para trás ` +
          "em data/snippets/: ainda pode sair na diária ou ser re-pinado numa próxima execução. Mover para _arquivo/.",
      );
    }
  }

  const repin = o.pin && (manual !== null || hora !== null);
  if (repin || movidas.length > 0) {
    const configText = readFileSync(o.configPath, "utf8");
    const cfg = JSON.parse(configText) as SlotConfig;
    const antigos = (cfg.boxes_divulgacao_auto?.scheduled_pins ?? []).filter((p) => movidasFiles.has(p.file ?? ""));
    if (repin) {
      const tomorrow = addDays(today, 1);
      const padrao = `${m.prefix}-${String(RETROSPECTIVA_ATE_DIA + 1).padStart(2, "0")}`;
      const from = o.pinDe ?? (padrao > tomorrow ? padrao : tomorrow);
      const fixed = fixedSlot1(cfg, o.snippetsDir);
      const occupied = new Set<string>();
      const horaEnd = hora?.expires ?? "";
      const end = manual !== null && m.last > horaEnd ? m.last : horaEnd;
      for (let d = from; d <= end; d = addDays(d, 1)) {
        const motivo = slotOccupant(cfg, fixed, d);
        if (!motivo) continue;
        occupied.add(d);
        const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
        if (dow !== 0 && dow !== 6) skipped.push({ date: d, motivo });
      }
      pins = planRecompensaPins({ aamm: o.aamm, from, manual: manual !== null, horaData: hora?.expires ?? null, occupied });
      for (const [r, box] of [["manual", manual], ["hora", hora]] as const) {
        if (box && !pins.some((p) => p.file === RECOMPENSA_BOX_FILES[r].diaria)) {
          warnings.push(
            `AVISO: ${RECOMPENSA_LABEL[r]} ficou sem dia na diária (janela de ${from} a ${box.expires}; ` +
              `o slot 1 é da Retrospectiva até o dia ${RETROSPECTIVA_ATE_DIA}). --pin-de AAAA-MM-DD antecipa.`,
          );
        }
      }
      for (const motivo of new Set(skipped.map((x) => x.motivo))) {
        const dias = skipped.filter((x) => x.motivo === motivo).map((x) => x.date);
        warnings.push(`AVISO: sem pin da recompensa em ${dias.join(", ")}: slot 1 com ${motivo}.`);
      }
      nextConfig = replaceScheduledPins(configText, OWN_PIN_FILES, pins);
    } else if (antigos.length > 0) {
      nextConfig = replaceScheduledPins(configText, movidasFiles, []);
    }
    if (antigos.length > 0) {
      warnings.push(`AVISO: ${antigos.length} pin(s) antigo(s) da diária removido(s): ${[...new Set(antigos.map((p) => p.file))].join(", ")}.`);
    }
    if (nextConfig === configText) nextConfig = null;
  }

  if (!o.dryRun) {
    mkdirSync(o.snippetsDir, { recursive: true });
    for (const f of files) writeFileAtomic(resolve(o.snippetsDir, f.file), f.content);
    if (nextConfig !== null) writeFileAtomic(o.configPath, nextConfig);
    warnings.push(...checkRecompensaBoxes(o.snippetsDir, o.aamm));
  }
  return { files, pins, skipped, warnings };
}

// ── CLI ───────────────────────────────────────────────────────────────

const ROOT = resolve(import.meta.dirname, "..");

function parseDestino(flag: string, raw: string | undefined): Destino {
  if (raw === undefined) return "diaria";
  if (raw === "diaria" || raw === "clarice" || raw === "ambos") return raw;
  throw new Error(`--${flag}: "${raw}" (esperado diaria, clarice ou ambos)`);
}

function main(): void {
  if (refuseDryRunValue(process.argv.slice(2), "update-recompensa-box")) { process.exitCode = 2; return; } // #17711
  const { values, flags } = parseArgs(process.argv.slice(2));
  const aamm = values["aamm"] ?? "";
  const snippetsDir = resolve(ROOT, values["snippets-dir"] ?? "data/snippets");
  if (flags.has("check")) {
    const configPath = resolve(ROOT, values["config"] ?? "platform.config.json");
    const avisos = [
      ...checkRecompensaBoxes(snippetsDir, aamm),
      ...checkPinsSobreFixada(configPath, snippetsDir, todayBrt()),
    ];
    if (avisos.length === 0) console.log(`OK — recompensas de ${aamm} têm box.`);
    else {
      for (const a of avisos) console.warn(a);
      process.exitCode = 1;
    }
    return;
  }
  const temHora = ["hora-data", "hora", "hora-leva"].some((k) => values[k] !== undefined);
  const result = runUpdateRecompensaBox({
    aamm,
    tema: values["tema"] ?? "",
    manual:
      values["leva"] !== undefined
        ? { leva: values["leva"], destino: parseDestino("destino-manual", values["destino-manual"]) }
        : undefined,
    hora: temHora
      ? {
          data: values["hora-data"] ?? "",
          hora: values["hora"] ?? "",
          leva: values["hora-leva"] ?? "",
          destino: parseDestino("destino-hora", values["destino-hora"]),
        }
      : undefined,
    pin: !flags.has("no-pin"),
    pinDe: values["pin-de"],
    force: flags.has("force"),
    dryRun: flags.has("dry-run"),
    snippetsDir,
    configPath: resolve(ROOT, values["config"] ?? "platform.config.json"),
  });
  const dry = flags.has("dry-run");
  for (const f of result.files) console.log(`${dry ? "[dry-run] escreveria" : "OK —"} ${f.file}\n---\n${f.content}---`);
  console.log(
    result.pins.length > 0
      ? `Diária, slot 1 (scheduled_pins): ${result.pins.map((p) => `${p.from} ${p.file}`).join(", ")}`
      : "Diária: nenhum pin novo.",
  );
  for (const w of result.warnings) console.warn(w);
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(`Erro: ${(e as Error).message}`);
    process.exit(1);
  }
}

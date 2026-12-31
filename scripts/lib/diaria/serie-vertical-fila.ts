/**
 * scripts/lib/diaria/serie-vertical-fila.ts (#15401)
 *
 * Fila automática da `/diaria-serie-vertical`: sem `--serie`/`--episodio`/
 * `--avulso`, a skill descobre sozinha os verticais prontos e ainda não
 * publicados ("publica o de hoje e agenda o de amanhã", sem o editor lembrar
 * de nome de série, episódio ou pasta). Miolo puro: o CLI
 * (`scripts/serie-vertical.ts`) lista as pastas, lê `data/cortes/` e passa o
 * hasher; aqui só a decisão.
 *
 * 1. Trios `{rótulo}_{Youtube|Instagram|Tiktok}_V{n}.mp4` na pasta dos exports
 *    de cada série de `publishing.series` e na raiz dos avulsos
 *    (`vertical_por_rede.avulsos_dir`) e nas subpastas dela que não são de
 *    série.
 * 2. Na pasta da série, o trio casa com o episódio N pelo rótulo
 *    (`episodios.{N}.export`, senão o tema do índice, com o `export_prefix`);
 *    trio da pasta da série que não casa com episódio nenhum entra como
 *    avulso, com aviso (não some).
 * 3. Sai da fila o que já tem corte autorizado em `data/cortes/`: o slug do
 *    episódio (`{serie}-{N}` ou `-v{M}`) autorizado, ou qualquer export do trio com o
 *    mesmo sha256 de um vídeo aprovado (`publish_confirmed_content`).
 * 4. Ordem: dentro de cada série, pelo número do episódio; avulsos, pela data
 *    de modificação do export. Entre as séries e os avulsos, a fila intercala
 *    pela data do export da cabeça de cada uma (o mais antigo primeiro), sem
 *    nunca inverter a ordem dos episódios de uma série.
 * 5. Um vídeo por horário da grade (`horarios` do preset; #15649, antes era
 *    um por dia) a partir do primeiro livre depois do último vertical já
 *    autorizado. Hoje: o primeiro horário que ainda não passou; se todos os de
 *    hoje já passaram, sai na hora (o editor pediu "publica o de hoje"), com
 *    aviso; não pula para amanhã. #18118: sem `--date`, a escolha pula horário
 *    ocupado e data prometida; episódio com `data` no preset fica na data dele
 *    (enquanto não venceu) e nunca move o cursor dos demais. Vencido (#18170),
 *    vai para o primeiro horário livre a partir de agora (`lateEpisodeSlots`);
 *    só o vencido com trio pronto segura horário (`readyEpisodeSlugs`, #18182).
 *
 * Trio incompleto (falta uma rede) ou ambíguo (dois no mesmo V) fica fora da
 * fila, em `fora`, com o motivo, para o gate mostrar. Export sem versão
 * (`{rótulo}_{Rede}.mp4`) vale como V1, com aviso; `.mp4` da pasta da série que
 * começa pelo `export_prefix` e não casa com o padrão (rede digitada errado)
 * também vai para `fora`, um por arquivo, com o motivo (#15554), exceto quando
 * o rótulo casa com um episódio já publicado (slug autorizado ou sha256 do trio):
 * aí é sobra do reexport e não pede ação (#15579).
 */

import { validateCorteSlug } from "./short-corte.ts";
import {
  avulsoCorteSlug,
  nextQueueSlot,
  slotOccupants,
  type GradeSlot,
  brtNow,
  episodeAuthorizedSlug,
  episodeCorteSlug,
  episodeDate,
  generalGrade,
  lateEpisodeAviso,
  lateEpisodeSlots,
  normalizeTema,
  parseEpisodeIndex,
  pickSerieExports,
  SERIE_EXPORT_SUFFIX_RE,
  driveCopyAviso,
  unrecognizedSerieExports,
  unversionedAviso,
  SERIE_REDES,
  type SeriePreset,
  type SerieRede,
  type VerticalPublishCfg,
} from "./serie-vertical.ts";

/** Uma pasta listada pelo CLI: nomes de arquivo e mtime (ms) de cada um. */
export interface FilaDirListing {
  /** Caminho absoluto (com `/`). */
  dir: string;
  names: readonly string[];
  mtimes: Readonly<Record<string, number>>;
}

export interface FilaSerieSource {
  preset: SeriePreset;
  /** Listagem da pasta da série (índice `{projeto_prefix}_{N} {Tema}.xml/.srt`). */
  serieNames: readonly string[];
  /** Listagem da pasta dos exports (`editados_dir`; `""` = a própria pasta). */
  exports: FilaDirListing;
}

export interface FilaPublished {
  /** Slugs com `corte.json` autorizado (`publish_confirmed_at`). */
  slugs: ReadonlySet<string>;
  /** sha256 dos vídeos aprovados (`publish_confirmed_content.video_sha256` e `videos_sha256`). */
  shas: ReadonlySet<string>;
}

export interface FilaItem {
  tipo: "serie" | "avulso";
  serie: string | null;
  episodio: number | null;
  tema: string | null;
  /** Rótulo do trio (`{rótulo}_{Rede}_V{n}`); no avulso é o `--nome`. */
  nome: string;
  /** Pasta dos exports (absoluta). */
  pasta: string;
  /** Slug do corte (`{serie}-{N}` ou `{nome}-{AAMMDD}`). */
  slug: string;
  /** Export de cada rede (nome do arquivo). */
  exports: Partial<Record<SerieRede, string>>;
  /** Maior mtime do trio (ms): ordena os avulsos e intercala as filas. */
  mtimeMs: number;
  date: string;
  at: string;
  /** Data de hoje com o horário já passado: sai na hora. */
  imediato: boolean;
  /** Argumentos do `serie-vertical.ts` para o plano deste item (modo explícito). */
  args: string[];
  avisos: string[];
}

export interface FilaFora {
  nome: string;
  pasta: string;
  serie: string | null;
  episodio: number | null;
  motivo: string;
}

export interface FilaPublicado {
  nome: string;
  pasta: string;
  serie: string | null;
  episodio: number | null;
  /** Como foi reconhecido: slug autorizado ou sha256 de um vídeo aprovado. */
  por: "slug" | "sha256";
  ref: string;
}

export interface Fila {
  itens: FilaItem[];
  fora: FilaFora[];
  publicados: FilaPublicado[];
  avisos: string[];
}

// #15408: o mesmo sufixo da escolha (cópia " (1)" do Drive incluída).
const TRIO_RE = new RegExp(`^(.+)${SERIE_EXPORT_SUFFIX_RE}`, "i");

/** Pure: rótulos dos trios de uma listagem (o 1º nome visto de cada rótulo, sem acento/caixa para agrupar). */
export function trioLabels(names: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const n of names) {
    const m = TRIO_RE.exec(n);
    if (!m) continue;
    const key = normalizeTema(m[1]!);
    if (!seen.has(key)) seen.set(key, m[1]!);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/** Pure: redes que o vertical precisa (rede padrão + versões próprias). */
function neededRedes(cfg: VerticalPublishCfg): SerieRede[] {
  return [...new Set<SerieRede>([cfg.rede_padrao, ...Object.values(cfg.versoes)])].sort();
}

function joinDir(dir: string, name: string): string {
  return `${dir.replace(/[\\/]+$/, "")}/${name}`;
}

interface Candidate {
  tipo: "serie" | "avulso";
  serie: string | null;
  episodio: number | null;
  tema: string | null;
  nome: string;
  pasta: string;
  /** Slug fixo (série); o avulso deriva da data. */
  slug: string | null;
  exports: Partial<Record<SerieRede, string>>;
  mtimeMs: number;
  avisos: string[];
  /** Ordem da fonte: índice da série no config, avulsos por último. */
  fonte: number;
}

/**
 * Pure: trio → candidato, ou o motivo de ficar fora (incompleto, ambíguo).
 * `label` é o rótulo completo (com o `export_prefix`, quando houver).
 */
function resolveTrio(
  cfg: VerticalPublishCfg,
  listing: FilaDirListing,
  label: string,
): { exports: Partial<Record<SerieRede, string>>; mtimeMs: number; avisos: string[] } | { motivo: string } {
  const { picked, ambiguous, unversioned, semVersao, driveCopies } = pickSerieExports(listing.names, "", label);
  const amb = Object.entries(ambiguous);
  if (amb.length) return { motivo: `ambíguo: ${amb.map(([r, f]) => `${r} (${(f ?? []).join(" | ")})`).join("; ")}` };
  const missing = neededRedes(cfg).filter((r) => !picked[r]);
  if (missing.length) return { motivo: `trio incompleto: falta ${missing.join(", ")} (esperado ${label}_{Rede}_V{n}.mp4)` };
  const exports: Partial<Record<SerieRede, string>> = {};
  let mtimeMs = 0;
  for (const r of SERIE_REDES) {
    const e = picked[r];
    if (!e) continue;
    exports[r] = e.file;
    mtimeMs = Math.max(mtimeMs, listing.mtimes[e.file] ?? 0);
  }
  return { exports, mtimeMs, avisos: [...unversioned.map((f) => unversionedAviso(f, semVersao.includes(f))), ...driveCopies.map(driveCopyAviso)] };
}

/**
 * Pure: candidatos de uma série. Episódio N casa pelo rótulo
 * (`episodios.{N}.export`, senão o tema do índice), com o `export_prefix`.
 * Trio que não casa com episódio nenhum volta em `sobras` (entra como avulso).
 */
function serieCandidates(
  src: FilaSerieSource,
  fonte: number,
  fora: FilaFora[],
): { candidates: Candidate[]; sobras: string[]; naoReconhecidos: FilaFora[] } {
  const { preset } = src;
  const index = parseEpisodeIndex(src.serieNames, preset.projeto_prefix);
  const nums = [...new Set([...index.keys(), ...Object.keys(preset.episodios).map(Number)])].sort((a, b) => a - b);
  const byLabel = new Map<string, number[]>();
  for (const n of nums) {
    const tema = index.get(n);
    const rotulo = preset.episodios[n]?.export ?? (typeof tema === "string" ? tema : null);
    if (!rotulo) continue;
    const full = normalizeTema(preset.export_prefix ? `${preset.export_prefix}_${rotulo}` : rotulo);
    byLabel.set(full, [...(byLabel.get(full) ?? []), n]);
  }
  const candidates: Candidate[] = [];
  const sobras: string[] = [];
  for (const label of trioLabels(src.exports.names)) {
    const ns = byLabel.get(normalizeTema(label));
    if (!ns) {
      sobras.push(label);
      continue;
    }
    const n = ns[0]!;
    const tema = index.get(n);
    const base = { nome: label, pasta: src.exports.dir, serie: preset.slug, episodio: n };
    if (typeof tema !== "string") {
      fora.push({ ...base, motivo: tema === null ? `episódio ${n} com dois temas na pasta da série` : `episódio ${n} sem .xml/.srt "${preset.projeto_prefix}_${n} {Tema}" na pasta da série` });
      continue;
    }
    const r = resolveTrio(preset, src.exports, label);
    if ("motivo" in r) {
      fora.push({ ...base, motivo: r.motivo });
      continue;
    }
    const avisos = [...r.avisos];
    if (ns.length > 1) avisos.push(`rótulo ${label} casa com os episódios ${ns.join(", ")} de ${preset.slug}: assumido o ${n}`);
    candidates.push({ tipo: "serie", serie: preset.slug, episodio: n, tema, nome: label, pasta: src.exports.dir, slug: episodeCorteSlug(preset, n), exports: r.exports, mtimeMs: r.mtimeMs, avisos, fonte });
  }
  // #15554: .mp4 do prefixo da série fora do padrão (rede digitada errado) vai para
  // `fora` com o motivo, um por arquivo; antes sumia em silêncio da fila. Volta
  // separado: o chamador descarta o do episódio já publicado (#15579).
  const naoReconhecidos: FilaFora[] = [];
  for (const u of unrecognizedSerieExports(src.exports.names, preset.export_prefix)) {
    const full = normalizeTema(preset.export_prefix ? `${preset.export_prefix}_${u.label}` : u.label);
    const n = byLabel.get(full)?.[0] ?? null;
    naoReconhecidos.push({ nome: u.file, pasta: src.exports.dir, serie: preset.slug, episodio: n, motivo: u.motivo });
  }
  return { candidates, sobras, naoReconhecidos };
}

/** Pure: algum export do trio é um vídeo já aprovado? Hash só quando há o que comparar. */
function shaPublished(
  c: Candidate,
  published: FilaPublished,
  shaOf: (path: string) => string | null,
  redePadrao: SerieRede,
): string | null {
  if (!published.shas.size) return null;
  const order = [redePadrao, ...SERIE_REDES.filter((r) => r !== redePadrao)];
  for (const r of order) {
    const f = c.exports[r];
    if (!f) continue;
    const sha = shaOf(joinDir(c.pasta, f));
    if (sha && published.shas.has(sha)) return sha;
  }
  return null;
}

/**
 * Pure: separa os candidatos da série em prontos (`vivos`) e já publicados
 * (corte autorizado do episódio, ou sha256 de vídeo aprovado). Critério único
 * da fila e do horário do atrasado no plano (#18182).
 */
function splitPublished(
  preset: SeriePreset,
  candidates: readonly Candidate[],
  published: FilaPublished,
  shaOf: (path: string) => string | null,
): { vivos: Candidate[]; publicados: (FilaPublicado & { episodio: number })[] } {
  const vivos: Candidate[] = [];
  const publicados: (FilaPublicado & { episodio: number })[] = [];
  for (const c of candidates) {
    const base = { nome: c.nome, pasta: c.pasta, serie: c.serie, episodio: c.episodio! };
    const slug = episodeAuthorizedSlug(published.slugs, preset, c.episodio!);
    if (slug) {
      publicados.push({ ...base, por: "slug", ref: slug });
      continue;
    }
    const sha = shaPublished(c, published, shaOf, preset.rede_padrao);
    if (sha) publicados.push({ ...base, por: "sha256", ref: sha });
    else vivos.push(c);
  }
  return { vivos, publicados };
}

/**
 * Pure (#18182): slugs dos episódios com vídeo pronto e ainda não publicado.
 * `interessa` limita os que precisam de resposta (evita hashear os demais).
 */
export function readyEpisodeSlugs(input: {
  series: readonly FilaSerieSource[];
  published: FilaPublished;
  shaOf: (path: string) => string | null;
  interessa?: (preset: SeriePreset, episodio: number) => boolean;
}): Set<string> {
  return new Set(
    input.series.flatMap((src, i) => {
      const candidates = serieCandidates(src, i, []).candidates.filter((c) => input.interessa?.(src.preset, c.episodio!) ?? true);
      return splitPublished(src.preset, candidates, input.published, input.shaOf).vivos.map((c) => c.slug!);
    }),
  );
}

/**
 * Pure: monta a fila. `shaOf` devolve o sha256 de um caminho absoluto (ou
 * `null` se ilegível); só é chamado para trio completo que o slug não tirou.
 */
export function buildVerticalQueue(input: {
  /** `vertical_por_rede`: o que o avulso usa. */
  cfg: VerticalPublishCfg;
  series: readonly FilaSerieSource[];
  /** Raiz dos avulsos e subpastas (as pastas de série já excluídas pelo CLI). */
  avulsoDirs: readonly FilaDirListing[];
  published: FilaPublished;
  shaOf: (path: string) => string | null;
  now: Date;
  /** Data do último vertical deste fluxo já autorizado (`null` = nenhum). */
  lastAuthorizedDate: string | null;
  /**
   * #15649: horário (HH:MM) desse último vertical. Ausente/`null` = o dia
   * inteiro conta como ocupado (o modo antigo, 1 por dia).
   */
  lastAuthorizedAt?: string | null;
  /** #18118: horários já autorizados (inclusive os de data prometida), só para avisar choque; `at: null` = o dia inteiro. */
  occupied?: readonly (GradeSlot & { slug: string })[];
  /** #18118: datas prometidas sem corte autorizado (`promisedReservations`); a escolha automática as pula. */
  reserved?: readonly (GradeSlot & { slug: string })[];
  /** #18170: presets de todas as séries, para o horário dos atrasados (default: os de `series`). */
  presets?: readonly SeriePreset[];
  /** Sobrescreve o horário do preset (`--at`). */
  at?: string;
  /** Sobrescreve o 1º dia da fila (`--date`). */
  startDate?: string;
}): Fila {
  const fora: FilaFora[] = [];
  const publicados: FilaPublicado[] = [];
  const avisos: string[] = [];
  const streams: Candidate[][] = [];
  const avulsos: Candidate[] = [];
  const pastasDeSerie = new Set(input.series.map((s) => s.exports.dir));

  const addAvulso = (listing: FilaDirListing, label: string, extra: string[]) => {
    const r = resolveTrio(input.cfg, listing, label);
    if ("motivo" in r) {
      fora.push({ nome: label, pasta: listing.dir, serie: null, episodio: null, motivo: r.motivo });
      return;
    }
    avulsos.push({ tipo: "avulso", serie: null, episodio: null, tema: null, nome: label, pasta: listing.dir, slug: null, exports: r.exports, mtimeMs: r.mtimeMs, avisos: [...r.avisos, ...extra], fonte: input.series.length });
  };

  input.series.forEach((src, i) => {
    const { candidates, sobras, naoReconhecidos } = serieCandidates(src, i, fora);
    const { vivos, publicados: daSerie } = splitPublished(src.preset, candidates, input.published, input.shaOf);
    publicados.push(...daSerie);
    // Episódios desta série já publicados (por slug ou pelo sha256 do trio).
    const episodiosPublicados = new Set(daSerie.map((p) => p.episodio));
    // #15579: .mp4 fora do padrão de um episódio já publicado (o export com typo que
    // ficou na pasta depois do reexport certo) não pede mais ação: não vai para `fora`.
    for (const u of naoReconhecidos) {
      if (u.episodio !== null && (episodiosPublicados.has(u.episodio) || episodeAuthorizedSlug(input.published.slugs, src.preset, u.episodio))) continue;
      fora.push(u);
    }
    streams.push(vivos.sort((a, b) => a.episodio! - b.episodio!));
    for (const label of sobras) addAvulso(src.exports, label, [`rótulo ${label} na pasta da série ${src.preset.slug} não casa com nenhum episódio (episodios.{N}.export ou tema do índice): entra como avulso`]);
  });
  for (const listing of input.avulsoDirs) {
    if (pastasDeSerie.has(listing.dir)) continue;
    for (const label of trioLabels(listing.names)) addAvulso(listing, label, []);
  }
  const avulsosVivos = avulsos.filter((c) => {
    const sha = shaPublished(c, input.published, input.shaOf, input.cfg.rede_padrao);
    if (sha) publicados.push({ nome: c.nome, pasta: c.pasta, serie: null, episodio: null, por: "sha256", ref: sha });
    return !sha;
  });
  streams.push(avulsosVivos.sort((a, b) => a.mtimeMs - b.mtimeMs || a.nome.localeCompare(b.nome)));

  // Intercala pela data do export da cabeça de cada fila (mais antigo primeiro;
  // empate: a ordem das séries no config, avulsos por último).
  const ordered: Candidate[] = [];
  const heads = streams.map(() => 0);
  for (;;) {
    let best = -1;
    for (let s = 0; s < streams.length; s++) {
      const c = streams[s]![heads[s]!];
      if (!c) continue;
      const b = best >= 0 ? streams[best]![heads[best]!]! : null;
      if (!b || c.mtimeMs < b.mtimeMs || (c.mtimeMs === b.mtimeMs && c.fonte < b.fonte)) best = s;
    }
    if (best < 0) break;
    ordered.push(streams[best]![heads[best]!]!);
    heads[best]!++;
  }

  const today = brtNow(input.now).aammdd;
  // #15649: cursor = o último horário ocupado (o autorizado, depois cada item da fila).
  const lastDate = input.lastAuthorizedDate && /^\d{6}$/.test(input.lastAuthorizedDate) ? input.lastAuthorizedDate : null;
  // #15656: com `--at` a grade vira `[at]` e vale "1 vertical por dia" (como o `resolveSlot` do plano
  // de um vertical só): o dia do último autorizado conta inteiro, senão um `hhmm` anterior ao `--at`
  // deixava o 1º item no mesmo dia.
  const lastAt = input.at !== undefined ? null : input.lastAuthorizedAt ?? null;
  let cursor: GradeSlot | null = input.startDate === undefined && lastDate ? { date: lastDate, at: lastAt } : null;
  let from = input.startDate ?? (lastDate && lastDate > today ? lastDate : today);
  const itens: FilaItem[] = [];
  const gradeDe = (c: Candidate) => (input.at !== undefined ? [input.at] : c.tipo === "serie" ? input.series[c.fonte]!.preset.horarios : input.cfg.horarios);
  const prometidaDe = (c: Candidate) => (c.tipo === "serie" ? episodeDate(input.series[c.fonte]!.preset, c.episodio!) : null);
  // --date explícito vence a data prometida, como no plano de um vertical.
  const fixaDe = (c: Candidate) => {
    const p = prometidaDe(c);
    return input.startDate === undefined && p !== null && p >= today ? p : null;
  };
  // #18118: sem --date, a escolha pula o ocupado, o reservado e os itens em data fixa da própria fila.
  const pula = input.startDate === undefined;
  // #18170: atrasados têm horário próprio, calculado como no plano de um vertical.
  const presets = input.presets ?? input.series.map((s) => s.preset);
  const atrasados = pula
    ? lateEpisodeSlots({
        now: input.now,
        presets,
        geral: generalGrade(input.cfg.horarios, presets),
        authorizedSlugs: [...input.published.slugs],
        prontos: new Set(ordered.flatMap((c) => (c.tipo === "serie" ? [c.slug!] : []))),
        occupied: input.occupied ?? [],
        at: input.at,
      })
    : new Map<string, { date: string; at: string }>();
  const tomados = pula
    ? [
        ...(input.occupied ?? []),
        ...(input.reserved ?? []),
        ...ordered.flatMap((c) => {
          const date = fixaDe(c);
          if (date) return [{ slug: c.slug!, date, at: gradeDe(c)[0]! }];
          const atrasado = c.slug ? atrasados.get(c.slug) : undefined;
          return atrasado ? [{ slug: c.slug!, ...atrasado }] : [];
        }),
      ]
    : [];
  for (const c of ordered) {
    const grade = gradeDe(c);
    // #18118: episódio com data prometida fica nela e não move o cursor dos demais.
    const prometida = prometidaDe(c);
    const fixa = fixaDe(c);
    if (prometida !== null && !fixa && prometida >= today) c.avisos = [...c.avisos, `--date explícito: data prometida ${prometida} ignorada`];
    const atrasado = c.slug ? atrasados.get(c.slug) : undefined;
    const taken = fixa ? [] : tomados.filter((t) => t.slug !== c.slug);
    const { date, at, imediato } = atrasado
      ? { ...atrasado, imediato: false }
      : nextQueueSlot({ grade, after: fixa ? null : cursor, from: fixa ?? from, now: input.now, taken });
    if (prometida !== null && prometida < today) {
      const preset = input.series[c.fonte]!.preset;
      const aviso = lateEpisodeAviso({ now: input.now, preset, episodio: c.episodio!, date, at, assumido: pula, authorizedSlugs: [...input.published.slugs], occupied: input.occupied ?? [], horarioPrometidos: input.at });
      c.avisos = [...c.avisos, aviso];
    }
    let slug = c.slug;
    if (!slug) {
      try {
        slug = avulsoCorteSlug(c.nome, date);
      } catch (e) {
        fora.push({ nome: c.nome, pasta: c.pasta, serie: null, episodio: null, motivo: (e as Error).message });
        continue;
      }
      // Mesmas recusas do modo explícito (#15401): falhar já na fila, não no Passo 0.
      const bad = validateCorteSlug(slug);
      const clash = input.series.map((s) => s.preset.slug).find((sl) => slug === sl || new RegExp(`^${sl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d+$`).test(slug!));
      if (bad || clash) {
        const motivo = bad ? `${bad}; passe --slug mais curto` : `slug ${slug} cai no espaço da série ${clash} ({serie}-{N}); passe --slug com outro nome`;
        fora.push({ nome: c.nome, pasta: c.pasta, serie: null, episodio: null, motivo });
        continue;
      }
      // V2 reexportado depois do "pode publicar" não casa no sha256: avisa (gate humano), sem excluir.
      const base = slug.replace(/-\d{6}$/, "");
      const previo = [...input.published.slugs].find((s) => s.startsWith(`${base}-`) && /^\d{6}$/.test(s.slice(base.length + 1)));
      if (previo) c.avisos = [...c.avisos, `já existe corte autorizado ${previo} com este rótulo: se este for uma nova versão do mesmo vídeo, tire da fila`];
    }
    const args =
      c.tipo === "serie"
        ? ["--serie", c.serie!, "--episodio", String(c.episodio), "--date", date, "--at", at]
        : ["--avulso", "--nome", c.nome, "--pasta", c.pasta, "--slug", slug, "--date", date, "--at", at];
    // Item datado não move o cursor: sem isto, dois vencidos cairiam no mesmo horário.
    tomados.push({ slug, date, at });
    itens.push({
      tipo: c.tipo,
      serie: c.serie,
      episodio: c.episodio,
      tema: c.tema,
      nome: c.nome,
      pasta: c.pasta,
      slug,
      exports: c.exports,
      mtimeMs: c.mtimeMs,
      date,
      at,
      imediato,
      args,
      avisos: [...c.avisos, ...(imediato ? [`${at} de hoje já passou: sai na hora (Facebook publica direto; o resto na próxima execução do timer do 300)`] : [])],
    });
    // Episódio datado não move o cursor dos demais, mesmo fora da data prometida.
    if (prometida === null) {
      cursor = { date, at };
      from = date;
    }
  }
  // #18118: item em data prometida não anda pelo cursor, então o choque é avisado aqui.
  const ocupados = [...(input.occupied ?? []), ...itens];
  for (const i of itens) {
    const outros = slotOccupants(ocupados, i.date, i.at, i.slug);
    if (outros.length) i.avisos = [...i.avisos, `${i.date} ${i.at} já tem outro vertical: ${outros.join(", ")}`];
  }
  if (!itens.length) avisos.push("nenhum vertical pronto e não publicado nas pastas varridas");
  return { itens, fora, publicados, avisos };
}

#!/usr/bin/env node
/**
 * scripts/youtube-thumb-ab-test.ts (#13192) — teste A/B da capa do horizontal
 * no lançamento ("Testar e comparar" do YouTube Studio), passo da Parte A do
 * `/diaria-publica` (Passo A3b). O Studio é pelo Chrome logado; este script só
 * prepara e registra.
 *
 * Uso:
 *   npx tsx scripts/youtube-thumb-ab-test.ts plan AAMMDD [--copy-atual] [--edition-dir DIR]
 *   npx tsx scripts/youtube-thumb-ab-test.ts status AAMMDD [--edition-dir DIR]
 *   npx tsx scripts/youtube-thumb-ab-test.ts record AAMMDD --status active|pending|failed [--video-id ID] [--variants atual,van-gogh,van-gogh-logo] [--reason TEXTO] [--force] [--edition-dir DIR]
 *   npx tsx scripts/youtube-thumb-ab-test.ts result AAMMDD --winner atual|van-gogh|van-gogh-logo|none --detail TEXTO [--edition-dir DIR]
 *   npx tsx scripts/youtube-thumb-ab-test.ts due [--editions-root DIR]
 *
 * - `plan`: confere as variantes em `{edição}/capa-teste-13192/` (existência e
 *   limite de 2 MB). `--copy-atual` copia antes `04-youtube-thumb.jpg` (a capa
 *   que o upload usou) para `capa-atual.jpg`. Exit 0 = pronto para subir;
 *   1 = falta variante obrigatória ou arquivo grande demais.
 * - `status`: imprime o registro da edição (`{ record: null }` sem registro).
 * - `record`: grava `_internal/youtube-thumb-ab-test.json`. `active` (teste
 *   salvo e conferido após reload) calcula a releitura (14 dias); `pending`
 *   (o Studio não ofereceu o teste ainda, ex. vídeo agendado) e `failed`
 *   (Chrome indisponível, erro) exigem `--reason`. Transições pela
 *   `canTransition` da lib: sobre um `active` só `result` (ou `active
 *   --force`, que troca as variantes sem refazer as datas); `read` é final.
 *   `--video-id` default = o `videoId` de `_internal/05-youtube-published.json`;
 *   os dois juntos têm de bater. Imprime o JSON com `issue_comment`, o texto
 *   do comentário na #13192.
 * - `result`: grava o resultado lido no "Abrir relatório do teste" (só sobre
 *   teste `active`).
 * - `due`: lista os testes com releitura vencida (`due`) e os `pending`, em
 *   todas as edições; pendente com mais de 7 dias vira `failed` no disco
 *   (`expired`). Exit 0 = leu tudo; 1 = algum registro ou pasta ilegível
 *   (`unreadable`, relatar) ou expiração não gravada (`write_failed`: falha
 *   de disco, ou o arquivo mudou entre a leitura e a escrita, corrida pelo
 *   Drive); o laço segue nas outras edições.
 *
 * Exit: 0 ok; 1 recusa esperada (não pronto, transição proibida, entrada
 * inválida); 2 uso errado; 3 erro inesperado (registro ilegível, falha de
 * disco), com o caminho do arquivo.
 *
 * Não chama YouTube, Studio nem Chrome: só lê/grava arquivos da edição.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expandFileArgs, isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { editionDir as editionDirFor, editionsRoot } from "./lib/edition-paths.ts";
import { YOUTUBE_THUMB_FILE } from "./lib/diaria/youtube-video.ts";
import { YOUTUBE_PUBLISHED_FILE } from "./lib/diaria/youtube-upload.ts";
import {
  THUMB_AB_TEST_DIR,
  THUMB_AB_TEST_FILE,
  THUMB_AB_VARIANTS,
  ThumbAbError,
  applyThumbAbResult,
  buildThumbAbIssueComment,
  buildThumbAbTestRecord,
  expireStalePending,
  isThumbAbReadDue,
  isThumbAbVariantKey,
  parseThumbAbTestRecord,
  planThumbAbTest,
  variantFilePath,
  type ThumbAbTestRecord,
  type ThumbAbVariantFile,
  type ThumbAbVariantKey,
  type ThumbAbWinner,
} from "./lib/diaria/youtube-thumb-ab-test.ts";
refuseDryRunEntrypoint(import.meta.url, "youtube-thumb-ab-test.ts"); // #17821

const USAGE =
  "uso: youtube-thumb-ab-test.ts plan AAMMDD [--copy-atual] [--edition-dir DIR]\n" +
  "     youtube-thumb-ab-test.ts status AAMMDD [--edition-dir DIR]\n" +
  "     youtube-thumb-ab-test.ts record AAMMDD --status active|pending|failed [--video-id ID] [--variants atual,van-gogh,van-gogh-logo] [--reason TEXTO] [--force] [--edition-dir DIR]\n" +
  "     youtube-thumb-ab-test.ts result AAMMDD --winner atual|van-gogh|van-gogh-logo|none --detail TEXTO [--edition-dir DIR]\n" +
  "     youtube-thumb-ab-test.ts due [--editions-root DIR]";

export interface ThumbAbCliDeps {
  log: (l: string) => void;
  err: (l: string) => void;
  now: () => Date;
  /** Escrita do pendente expirado no `due` (injetável para testar a falha de disco). */
  writeExpired?: (path: string, rec: ThumbAbTestRecord) => void;
}

const defaultDeps: ThumbAbCliDeps = { log: (l) => console.log(l), err: (l) => console.error(l), now: () => new Date() };

function readVariantFiles(dir: string): ThumbAbVariantFile[] {
  return THUMB_AB_VARIANTS.map((v) => {
    const p = join(dir, variantFilePath(v.key));
    return { key: v.key, bytes: existsSync(p) ? statSync(p).size : null };
  });
}

/** Lê e valida o registro; erro de leitura ou de formato sai com o caminho (exit 3 no chamador). */
function readRecord(path: string): ThumbAbTestRecord | null {
  if (!existsSync(path)) return null;
  try {
    return parseThumbAbTestRecord(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    throw new Error(`registro ilegível em ${path}: ${(e as Error).message}`);
  }
}

function writeRecord(path: string, rec: ThumbAbTestRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(rec, null, 2) + "\n", "utf8");
}

function registeredVideoId(dir: string): string | null {
  const p = join(dir, YOUTUBE_PUBLISHED_FILE);
  if (!existsSync(p)) return null;
  let raw: { videoId?: unknown } | null;
  try {
    raw = JSON.parse(readFileSync(p, "utf8")) as { videoId?: unknown } | null;
  } catch (e) {
    throw new Error(`registro do upload ilegível em ${p}: ${(e as Error).message}`);
  }
  return typeof raw?.videoId === "string" && raw.videoId.trim() ? raw.videoId.trim() : null;
}

export async function main(argv: string[] = process.argv.slice(2), deps: ThumbAbCliDeps = defaultDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values, flags, positional } = parseArgs(expandFileArgs(rest, ["detail", "reason"]));

  try {
    if (cmd === "due") return due(values["editions-root"] ? resolve(values["editions-root"]) : editionsRoot(), deps);

    const aammdd = positional[0];
    if (!cmd || !["plan", "status", "record", "result"].includes(cmd) || !aammdd || !/^\d{6}$/.test(aammdd)) {
      deps.err(USAGE);
      return 2;
    }
    const dir = resolve(values["edition-dir"] ?? editionDirFor(aammdd));
    if (!existsSync(dir)) {
      deps.err(`youtube-thumb-ab-test: ${dir} não existe`);
      return 2;
    }
    const recordPath = join(dir, THUMB_AB_TEST_FILE);

    if (cmd === "plan") {
      if (flags.has("copy-atual")) {
        const src = join(dir, YOUTUBE_THUMB_FILE);
        if (!existsSync(src)) {
          deps.err(`youtube-thumb-ab-test: --copy-atual sem ${YOUTUBE_THUMB_FILE} na edição (rode o Passo A2 antes)`);
          return 1;
        }
        const dst = join(dir, variantFilePath("atual"));
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(src, dst);
        deps.err(`[ok] ${YOUTUBE_THUMB_FILE} copiada para ${variantFilePath("atual")}`);
      }
      const plan = planThumbAbTest(readVariantFiles(dir));
      for (const p of plan.problems) deps.err(`[pendente] ${p}`);
      for (const n of plan.notes) deps.err(`[premissa] ${n}`);
      deps.log(JSON.stringify({ edition: aammdd, dir: join(dir, THUMB_AB_TEST_DIR), ...plan, upload_paths: plan.files.map((f) => join(dir, f)) }, null, 2));
      return plan.ready ? 0 : 1;
    }

    if (cmd === "status") {
      deps.log(JSON.stringify({ edition: aammdd, path: recordPath, record: readRecord(recordPath) }, null, 2));
      return 0;
    }

    if (cmd === "record") {
      const status = values["status"];
      if (status !== "active" && status !== "pending" && status !== "failed") {
        deps.err("youtube-thumb-ab-test record: --status active|pending|failed obrigatório");
        return 2;
      }
      const previous = readRecord(recordPath);
      const fromRegistry = registeredVideoId(dir);
      const passed = values["video-id"]?.trim() || null;
      if (passed && fromRegistry && passed !== fromRegistry) {
        deps.err(`youtube-thumb-ab-test: --video-id ${passed} não é o horizontal registrado (${fromRegistry})`);
        return 1;
      }
      const videoId = passed ?? fromRegistry ?? previous?.video_id ?? null;
      if (!videoId) {
        deps.err(`youtube-thumb-ab-test: sem --video-id e sem videoId em ${YOUTUBE_PUBLISHED_FILE}`);
        return 1;
      }
      let variants: ThumbAbVariantKey[];
      if (values["variants"]) {
        const keys = values["variants"].split(",").map((s) => s.trim()).filter(Boolean);
        const bad = keys.filter((k) => !isThumbAbVariantKey(k));
        if (bad.length) {
          deps.err(`youtube-thumb-ab-test: variante desconhecida: ${bad.join(", ")}`);
          return 2;
        }
        variants = keys as ThumbAbVariantKey[];
      } else {
        variants = planThumbAbTest(readVariantFiles(dir)).variants;
      }
      const rec = buildThumbAbTestRecord({ edition: aammdd, videoId, status, variants, reason: values["reason"], now: deps.now(), previous, force: flags.has("force") });
      writeRecord(recordPath, rec);
      deps.err(`[ok] ${THUMB_AB_TEST_FILE}: ${status}${rec.read_after ? `, releitura a partir de ${rec.read_after}` : ""}`);
      deps.log(JSON.stringify({ ok: true, record: rec, issue_comment: buildThumbAbIssueComment(rec) }, null, 2));
      return 0;
    }

    // result
    const winner = values["winner"];
    if (!winner || (winner !== "none" && !isThumbAbVariantKey(winner))) {
      deps.err("youtube-thumb-ab-test result: --winner atual|van-gogh|van-gogh-logo|none obrigatório");
      return 2;
    }
    const rec = readRecord(recordPath);
    if (!rec) {
      deps.err(`youtube-thumb-ab-test: sem ${THUMB_AB_TEST_FILE} na edição`);
      return 1;
    }
    const updated = applyThumbAbResult(rec, winner as ThumbAbWinner, values["detail"] ?? "", deps.now());
    writeRecord(recordPath, updated);
    deps.log(JSON.stringify({ ok: true, record: updated, issue_comment: buildThumbAbIssueComment(updated) }, null, 2));
    return 0;
  } catch (e) {
    if (e instanceof ThumbAbError) {
      deps.err(`youtube-thumb-ab-test: ${e.message}`);
      return 1;
    }
    deps.err(`youtube-thumb-ab-test: erro inesperado: ${(e as Error).message}`);
    return 3;
  }
}

function due(root: string, deps: ThumbAbCliDeps): number {
  if (!existsSync(root)) {
    deps.err(`youtube-thumb-ab-test due: ${root} não existe`);
    return 2;
  }
  const now = deps.now();
  const vencidos: ThumbAbTestRecord[] = [];
  const pendentes: ThumbAbTestRecord[] = [];
  const expirados: ThumbAbTestRecord[] = [];
  const ilegiveis: string[] = [];
  const falhasEscrita: string[] = [];
  for (const mes of readdirSync(root).filter((d) => /^\d{4}$/.test(d)).sort()) {
    let edicoes: string[];
    try {
      edicoes = readdirSync(join(root, mes)).filter((d) => /^\d{6}$/.test(d)).sort();
    } catch (e) {
      ilegiveis.push(`${join(root, mes)}: ${(e as Error).message}`);
      continue;
    }
    for (const ed of edicoes) {
      const p = join(root, mes, ed, THUMB_AB_TEST_FILE);
      if (!existsSync(p)) continue;
      let rec: ThumbAbTestRecord;
      let rawText: string;
      try {
        rawText = readFileSync(p, "utf8");
        rec = parseThumbAbTestRecord(JSON.parse(rawText));
      } catch (e) {
        ilegiveis.push(`${p}: ${(e as Error).message}`);
        continue;
      }
      const expired = expireStalePending(rec, now);
      if (expired) {
        try {
          // Corrida com outra máquina pelo Drive: só regrava se o arquivo não mudou desde a leitura.
          if (readFileSync(p, "utf8") !== rawText) {
            falhasEscrita.push(`${p}: mudou durante a leitura; expiração não gravada (rodar o due de novo)`);
            continue;
          }
          (deps.writeExpired ?? writeRecord)(p, expired);
        } catch (e) {
          falhasEscrita.push(`${p}: ${(e as Error).message}`);
          continue;
        }
        expirados.push(expired);
        deps.err(`[aviso] teste da edição ${rec.edition} expirou sem aplicar: gravado como failed`);
      } else if (isThumbAbReadDue(rec, now)) vencidos.push(rec);
      else if (rec.status === "pending") pendentes.push(rec);
    }
  }
  for (const i of ilegiveis) deps.err(`[aviso] ilegível: ${i}`);
  for (const w of falhasEscrita) deps.err(`[aviso] expiração não gravada: ${w}`);
  const slim = (r: ThumbAbTestRecord) => ({ edition: r.edition, video_id: r.video_id, studio_url: r.studio_url, status: r.status, read_after: r.read_after, reason: r.reason });
  deps.log(JSON.stringify({ due: vencidos.map(slim), pending: pendentes.map(slim), expired: expirados.map(slim), unreadable: ilegiveis, write_failed: falhasEscrita }, null, 2));
  return ilegiveis.length || falhasEscrita.length ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error("youtube-thumb-ab-test:", e instanceof Error ? e.message : e);
      process.exit(3);
    },
  );
}

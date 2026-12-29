/**
 * check-cursos-links.ts (#1892)
 *
 * Guard de linkcheck do seed de cursos (`seed/courses/cursos-ia.json`). Cursos
 * saem do ar / mudam URL com mais frequência que livros — este guard pega o
 * drift (404 / redirect) antes de virar link quebrado na página pública.
 *
 * Faz um GET (com follow de redirect + timeout) em cada `url` e classifica:
 *   - ok       → 2xx, sem redirect de host (ou sem redirect)
 *   - redirect → 2xx mas a URL final difere da cadastrada (warning — vale
 *                atualizar o seed pro destino real)
 *   - broken   → 4xx/5xx/erro de rede/timeout (falha o guard)
 *
 * Uso:
 *   npx tsx scripts/check-cursos-links.ts            # reporta + exit 1 se broken
 *   npx tsx scripts/check-cursos-links.ts --json     # saída JSON
 *
 * Exit: 1 se algum `broken`; 0 caso contrário (redirects só avisam).
 */

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { safeFetch } from "./lib/safe-fetch.ts";
refuseDryRunEntrypoint(import.meta.url, "check-cursos-links.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface CourseLinkProbe {
  ok: boolean;
  status: number;
  finalUrl: string;
  originalUrl: string;
  error?: string;
}

export type CourseLinkStatus = "ok" | "redirect" | "broken";

/** Pure: host de uma URL em lowercase, sem `www.` e sem ponto final. "" se inválida. */
export function urlHost(u: string): string {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  } catch {
    return "";
  }
}

/**
 * Pure: classifica o resultado de uma sonda. `redirect` só quando o resultado é
 * 2xx mas mudou de HOST (mudança de path no mesmo host é tolerada — muitos sites
 * normalizam trailing slash / locale sem ser "drift" real). Rede/timeout/4xx/5xx
 * → broken.
 */
export function classifyCourseLink(p: CourseLinkProbe): CourseLinkStatus {
  if (p.error) return "broken";
  if (!p.ok || p.status < 200 || p.status >= 400) return "broken";
  const from = urlHost(p.originalUrl);
  const to = urlHost(p.finalUrl);
  if (from && to && from !== to) return "redirect";
  return "ok";
}

interface Course {
  id: string;
  title: string;
  platform: string;
  url: string;
}

export function loadCourses(root: string = ROOT): Course[] {
  const path = resolve(root, "seed", "courses", "cursos-ia.json");
  const data = JSON.parse(readFileSync(path, "utf8"));
  const arr: Course[] = data.courses ?? data;
  if (!Array.isArray(arr)) throw new Error("cursos-ia.json: esperava { courses: [...] }");
  return arr;
}

async function probeOnce(url: string): Promise<CourseLinkProbe> {
  try {
    const r = await safeFetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(15000),
      headers: {
        // alguns hosts bloqueiam UA vazio / bot — finge um browser.
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
      },
    });
    // #9991: só o status importa; o corpo (página inteira do curso) não lido
    // seguraria o socket e a saída via exitCode.
    await r.body?.cancel().catch(() => {});
    return { ok: r.ok, status: r.status, finalUrl: r.url || url, originalUrl: url };
  } catch (e) {
    return { ok: false, status: 0, finalUrl: url, originalUrl: url, error: (e as Error).message };
  }
}

/** #1925 review: 1 retry só em falha TRANSITÓRIA (rede/timeout/5xx) — um 4xx
 *  real não se beneficia de retry. Reduz falso-`broken` por blip momentâneo. */
async function probe(url: string): Promise<CourseLinkProbe> {
  const first = await probeOnce(url);
  const transient = !!first.error || first.status >= 500;
  if (!transient) return first;
  await new Promise((r) => setTimeout(r, 1000));
  return probeOnce(url);
}

async function main(): Promise<number | void> {
  const json = process.argv.includes("--json");
  const courses = loadCourses();

  const results = await Promise.all(
    courses.map(async (c) => {
      const p = await probe(c.url);
      return { id: c.id, platform: c.platform, url: c.url, finalUrl: p.finalUrl, status: p.status, error: p.error, klass: classifyCourseLink(p) };
    }),
  );

  const broken = results.filter((r) => r.klass === "broken");
  const redirects = results.filter((r) => r.klass === "redirect");

  if (json) {
    console.log(JSON.stringify({ total: results.length, broken, redirects, results }, null, 2));
  } else {
    console.log(`Cursos: ${results.length} | ok: ${results.length - broken.length - redirects.length} | redirect: ${redirects.length} | broken: ${broken.length}\n`);
    for (const r of redirects) {
      console.log(`↪ REDIRECT ${r.id} (${r.platform})\n    ${r.url}\n    → ${r.finalUrl}`);
    }
    for (const r of broken) {
      console.log(`✖ BROKEN  ${r.id} (${r.platform}) [${r.error ?? r.status}]\n    ${r.url}`);
    }
  }

  if (broken.length > 0) return 1;
}

if (isMainModule(import.meta.url)) {
  // #9911: grava process.exitCode em vez de process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
  runCli(main);
}

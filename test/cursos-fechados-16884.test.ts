/**
 * #16884: curso novo fechado é publicado por KV, sem entrar no repo público.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import worker, { type Env } from "../workers/cursos/src/index.ts";
import { issueSessionCookie } from "../workers/cursos/src/cookie.ts";
import { CURSOS_FULL_HTML } from "../workers/cursos/src/courses-full.generated.ts";
import { loadCourses, type Course } from "../scripts/build-cursos-page.ts";
import {
  CURSOS_FECHADOS_KV_KEY,
  injectClosedCourses,
  parseClosedCourses,
} from "../scripts/lib/shared/cursos-fechados.ts";
import { CURSOS_KV_NAMESPACE_ID, main } from "../scripts/sync-cursos-fechados-kv.ts";

const CURSO: Course = {
  id: "curso-fechado-de-teste",
  title: "Curso fechado de teste $& <x>",
  platform: "Plataforma Nova",
  url: "https://example.com/curso",
  language: "pt-br",
  level: "iniciante",
  format: "video",
  duration_hours: 2,
  cost: "free",
  certificate: true,
  themes: ["Tema Novo"],
  summary: "Resumo do curso fechado.",
};
const kvValue = (...courses: unknown[]) => JSON.stringify({ courses });

function makeEnv(stored: string | null | Error): Env {
  return {
    ASSETS: {
      fetch: async () => new Response("<html>teaser</html>", { headers: { "Content-Type": "text/html" } }),
    } as unknown as Fetcher,
    CURSOS_SUBSCRIBERS: {
      get: async (key: string) => {
        if (key !== CURSOS_FECHADOS_KV_KEY) return null;
        if (stored instanceof Error) throw stored;
        return stored;
      },
      put: async () => {},
      delete: async () => {},
    } as unknown as KVNamespace,
    COOKIE_HMAC_SECRET: "cookie-secret",
  };
}

async function home(env: Env, logged: boolean): Promise<string> {
  const headers: Record<string, string> = {};
  if (logged) headers.Cookie = (await issueSessionCookie("cookie-secret", "a@example.com")).split(";")[0];
  const res = await worker.fetch(new Request("https://cursos.diar.ia.br/", { headers }), env);
  return res.text();
}

describe("cursos fechados via KV (#16884)", () => {
  it("quem passou no gate vê o curso do KV, com filtros; sem sessão não vê", async () => {
    const env = makeEnv(kvValue(CURSO));
    const full = await home(env, true);
    assert.ok(full.includes("Curso fechado de teste $&amp; &lt;x&gt;"));
    assert.ok(full.indexOf(CURSO.summary) < full.indexOf('<p class="empty" id="empty"'), "card dentro da grade");
    assert.match(full, /<select id="f-platform">.*<option value="plataforma-nova">Plataforma Nova<\/option><\/select>/);
    assert.match(full, /<select id="f-theme">.*<option value="tema-novo">Tema Novo<\/option><\/select>/);
    assert.match(full, /var THEME_LABELS = \{.*"tema-novo":"Tema Novo".*\};/);
    assert.ok(!(await home(env, false)).includes(CURSO.summary), "curso fechado vazou no teaser");
  });

  it("KV vazio, inválido ou fora do ar: serve o catálogo embutido", async () => {
    for (const stored of [null, "não é json", "{}", new Error("KV fora")]) {
      assert.equal(await home(makeEnv(stored), true), CURSOS_FULL_HTML);
    }
  });

  it("entrada inválida ou com URL não http fica de fora e é contada", () => {
    const { courses, invalid } = parseClosedCourses(
      kvValue(CURSO, { ...CURSO, url: "javascript:alert(1)" }, { id: "x" }, null, { ...CURSO, level: "toString" }),
    );
    assert.deepEqual(courses.map((c) => c.id), [CURSO.id]);
    assert.equal(invalid, 4);
  });

  it("HTML sem o ponto de inserção lança em vez de perder o curso em silêncio", () => {
    assert.throws(() => injectClosedCourses("<html></html>", [CURSO]));
  });

  it("o script grava no namespace do Worker só com --push, e recusa curso do seed ou aberto", async () => {
    const toml = readFileSync(resolve(import.meta.dirname, "../workers/cursos/wrangler.toml"), "utf8");
    assert.ok(toml.includes(`id = "${CURSOS_KV_NAMESPACE_ID}"`));
    const dir = mkdtempSync(join(tmpdir(), "cursos-fechados-"));
    const file = join(dir, "c.json");
    const calls: string[][] = [];
    const upload = async (value: string, key: string) => void calls.push([key, value]);
    try {
      writeFileSync(file, kvValue(CURSO));
      assert.equal(await main(["--file", file], upload), 0);
      assert.equal(calls.length, 0, "sem --push não grava");
      assert.equal(await main(["--file", file, "--push"], upload), 0);
      assert.deepEqual(calls, [[CURSOS_FECHADOS_KV_KEY, kvValue(CURSO)]]);
      for (const ruim of [loadCourses()[1], { ...CURSO, teaser: true }, { ...CURSO, summary: "" }]) {
        writeFileSync(file, kvValue(ruim));
        assert.equal(await main(["--file", file, "--push"], upload), 1);
      }
      assert.equal(calls.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

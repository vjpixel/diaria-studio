/**
 * test/meta-graph-api-token-query-string-guard.test.ts (#7893)
 *
 * Guard de REGRESSÃO, não de comportamento de runtime: varre `scripts/` e
 * `workers/` (fonte, não teste/doc) procurando o padrão `access_token=` numa
 * URL da Graph API — o mesmo vazamento que o #7779 corrigiu em
 * `publish-instagram.ts`/`publish-threads.ts`/`delete-test-schedules.ts`/
 * `workers/linkedin-cron/src/dispatch.ts` e o #7893 corrigiu em
 * `meta-capi-staleness.ts`/`ads-campaign-economics-fetch.ts` — reapareceu
 * porque os dois PRs tocaram a mesma API em paralelo na mesma rodada
 * overnight, e o fix de um não se propagou pro outro (achado da Fase 1.5,
 * rodada 260909-260910).
 *
 * Escopo deliberadamente estreito: as formas em `TOKEN_QUERY_PATTERNS`, fora de
 * `docs/`/`test/` (onde `docs/installation.md` tem um exemplo de `curl`
 * manual, e os testes desta suíte citam o padrão pra provar que NÃO
 * aparece). Não tenta reconhecer toda credencial possível — é um trip-wire
 * barato pro padrão específico que já vazou duas vezes, não uma varredura
 * de segurança geral.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname, extname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SCAN_DIRS = ["scripts", "workers"];
const EXCLUDED_SEGMENTS = new Set(["node_modules", "dist", "test", ".wrangler"]);
/** Formas de pôr o token na URL que este guard reconhece. */
const TOKEN_QUERY_PATTERNS = [
  /access_token=/g,
  // `?${new URLSearchParams({ ..., access_token })}`
  /\?\$\{\s*new URLSearchParams\(\{[^{}]*\baccess_token\b/g,
  // parâmetros de GET: objeto com `fields` e `access_token`
  /\{(?=[^{}]*\bfields\b)[^{}]*\baccess_token\s*:/g,
  /searchParams\.(?:set|append)\(\s*["'`]access_token/g,
];

const countTokenInQuery = (src: string): number =>
  TOKEN_QUERY_PATTERNS.reduce((n, re) => n + [...src.matchAll(re)].length, 0);

/**
 * Pendências da #16393 no master (GET/DELETE ainda com o token na URL, além do
 * `me/accounts` do setup). A contagem é exata: ocorrência nova reprova, e
 * correção exige baixar o número aqui.
 */
const PENDING_16393: Record<string, number> = {
  "scripts/facebook-page-token-setup.ts": 1,
  "scripts/publish-shorts/confirm.ts": 1,
  "scripts/publish-shorts/facebook.ts": 8,
  "scripts/publish-shorts/instagram-confirm.ts": 1,
  "scripts/publish-shorts/instagram.ts": 4,
};

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (EXCLUDED_SEGMENTS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, out);
    } else if (st.isFile() && (extname(entry) === ".ts" || extname(entry) === ".js")) {
      if (entry.endsWith(".test.ts")) continue;
      out.push(full);
    }
  }
}

describe("#7893 — nenhum access_token na query string de chamadas à Graph API", () => {
  it("grep de regressão: scripts/ e workers/ só têm token na URL nas pendências da #16393", () => {
    const files: string[] = [];
    for (const dir of SCAN_DIRS) {
      const abs = join(ROOT, dir);
      try {
        walk(abs, files);
      } catch {
        // diretório pode não existir em checkout parcial — não é o que este
        // guard verifica, segue pros demais.
      }
    }

    const found: Record<string, number> = {};
    for (const file of files) {
      const n = countTokenInQuery(readFileSync(file, "utf8"));
      if (n > 0) found[relative(ROOT, file).replaceAll("\\", "/")] = n;
    }

    assert.deepEqual(
      found,
      PENDING_16393,
      "token na query string diferente do registrado: mover pro header Authorization: Bearer (#7779/#7893/#16393) " +
        "ou, se corrigiu uma pendência, baixar PENDING_16393.",
    );
  });

  for (const bad of [
    "const u = `${GRAPH}/me?access_token=${t}`;",
    "const u = `${GRAPH}/${id}?${new URLSearchParams({ ...params, access_token: token() })}`;",
    "await fetch(`${GRAPH}/${id}?${new URLSearchParams({ access_token: t })}`);",
    'await graphGet(deps, id, { fields: "status", access_token: t }, v);',
    "const q = new URLSearchParams({ fields, access_token: token() });",
    'url.searchParams.set("access_token", t);',
  ]) {
    it(`caso ruim conhecido é reprovado: ${bad} (#16507)`, () => {
      assert.ok(countTokenInQuery(bad) > 0);
    });
  }

  it("token no corpo do POST não conta", () => {
    assert.equal(countTokenInQuery("const body = new URLSearchParams({ ...campos, access_token: token() });"), 0);
  });
});

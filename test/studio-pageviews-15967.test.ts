import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync,writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recordPageview,
  classifyRoute,
  normalizeRoute,
  pageviewsPath,
} from "../scripts/lib/studio-pageviews.ts";
import { startStudioServer } from "../scripts/studio-ui/server.ts";
import { buildReport, readPageviews, formatReport } from "../scripts/page-usage-report.ts";

const NOW = new Date("2026-12-19T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

describe("studio-pageviews (#15967)", () => {
  it("classifica página, API e ignora asset", () => {
    assert.equal(classifyRoute("/apoios"), "page");
    assert.equal(classifyRoute("/api/state"), "api");
    assert.equal(classifyRoute("/static/app.css"), null);
  });

  it("normaliza ids e barra final", () => {
    assert.equal(normalizeRoute("/edicao/260418/"), "/edicao/:id");
    assert.equal(normalizeRoute("/"), "/");
  });

  it("grava uma linha JSON por visita e ignora asset", async () => {
    const root = mkdtempSync(join(tmpdir(), "pv-"));
    try {
      assert.equal(await recordPageview(root, "/apoios", NOW, "m1"), true);
      assert.equal(await recordPageview(root, "/api/state", NOW, "m1"), true);
      assert.equal(await recordPageview(root, "/x.css", NOW, "m1"), false);
      const lines = readFileSync(pageviewsPath(root), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.deepEqual(lines, [
        { ts: NOW.toISOString(), route: "/apoios", kind: "page", machine: "m1" },
        { ts: NOW.toISOString(), route: "/api/state", kind: "api", machine: "m1" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fail-soft: falha de escrita não lança", async () => {
    const root = mkdtempSync(join(tmpdir(), "pv-"));
    try {
      // `data` é um arquivo: mkdir/append falham
      writeFileSync(join(root, "data"), "x");
      assert.equal(await recordPageview(root, "/apoios", NOW, "m1"), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#15998: escrita lenta não bloqueia o chamador; erro de E/S não rejeita", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let wrote = false;
    const slow = {
      mkdir: async () => {},
      append: async () => {
        await gate;
        wrote = true;
      },
    };
    const p = recordPageview("/x", "/apoios", NOW, "m1", slow);
    assert.equal(wrote, false, "retorna antes de a E/S terminar");
    release();
    assert.equal(await p, true);
    assert.equal(wrote, true);
    const failing = {
      mkdir: async () => {},
      append: async () => {
        throw new Error("mount travado");
      },
    };
    assert.equal(await recordPageview("/x", "/apoios", NOW, "m1", failing), false);
  });

  it("#15998: server não registra rota inexistente (404) e registra rota resolvida", async () => {
    const root = mkdtempSync(join(tmpdir(), "pv-"));
    const server = await startStudioServer({ port: 0, rootDir: root, pollIntervalMs: 30 });
    try {
      const missing = await fetch(new URL("/api/rota-que-nao-existe-15998", server.url));
      assert.equal(missing.status, 404);
      await missing.text();
      const ok = await fetch(new URL("/api/state", server.url));
      await ok.text();
      assert.equal(ok.status, 200);
      const f = pageviewsPath(root);
      const read = () => (existsSync(f) ? readFileSync(f, "utf8") : "");
      // a escrita é assíncrona (#15998): espera o CONTEÚDO (o arquivo pode existir vazio), teto 5s
      for (let i = 0; i < 250 && !read().includes("/api/state"); i++) await new Promise((r) => setTimeout(r, 20));
      // folga para uma escrita indevida do 404 aparecer, se existisse
      await new Promise((r) => setTimeout(r, 150));
      const body = read();
      assert.ok(body.includes("/api/state"), "rota resolvida registra");
      assert.ok(!body.includes("rota-que-nao-existe-15998"), "404 não registra");
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("relatório: janelas 30/60/90, última visita, ignora API, linha inválida e known", () => {
    const root = mkdtempSync(join(tmpdir(), "pv-"));
    try {
      mkdirSync(join(root, "data"));
      const rec = (route: string, ts: string, kind = "page") => JSON.stringify({ ts, route, kind, machine: "m" });
      writeFileSync(
        pageviewsPath(root),
        [
          rec("/a", daysAgo(1)),
          rec("/a", daysAgo(45)),
          rec("/a", daysAgo(80)),
          rec("/a", daysAgo(120)),
          rec("/b", daysAgo(70)),
          rec("/api/state", daysAgo(1), "api"),
          "{linha quebrada",
        ].join("\n") + "\n",
      );
      const rows = buildReport(readPageviews(pageviewsPath(root)), NOW, { known: ["/c"] });
      const by = Object.fromEntries(rows.map((r) => [r.route, r]));
      assert.equal(by["/api/state"], undefined);
      assert.deepEqual([by["/a"].d30, by["/a"].d60, by["/a"].d90, by["/a"].total], [1, 2, 3, 4]);
      assert.equal(by["/a"].last, daysAgo(1));
      assert.deepEqual([by["/b"].d30, by["/b"].d60, by["/b"].d90], [0, 0, 1]);
      assert.equal(by["/c"].last, null);
      assert.match(formatReport(rows), /\/c\t0\t0\t0\tnunca/);
      const withApi = buildReport(readPageviews(pageviewsPath(root)), NOW, { includeApi: true });
      assert.ok(withApi.some((r) => r.route === "/api/state"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("relatório sem arquivo devolve vazio", () => {
    assert.deepEqual(readPageviews("/nao/existe.jsonl"), []);
  });
});

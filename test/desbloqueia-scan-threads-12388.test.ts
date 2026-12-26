/**
 * test/desbloqueia-scan-threads-12388.test.ts
 *
 * #12388 — `desbloqueia-scan.ts` lia corpo e comentários de cada candidata e
 * jogava tudo fora: o JSON trazia só metadados e o coordenador de
 * `/diaria-desbloqueia` refazia 1 `gh issue view --json body,comments` por
 * candidata (54 numa rodada). Estes testes rodam o pipeline inteiro com um
 * `gh` fake e travam: (1) a saída default não muda de forma; (2)
 * `includeThreads` devolve corpo + comentários (só autor confiável, #9752);
 * (3) `dumpThreadsDir` grava 1 arquivo por candidata e aponta `threadFile`;
 * (4) falha de leitura vira `comments: null`, nunca thread vazia; (5) o scan
 * não faz nenhuma chamada `gh` a mais para isso.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runDesbloqueioScan,
  threadFileName,
  trustedThreadComments,
  type GhRunFn,
} from "../scripts/desbloqueia-scan.ts";
import { GH_PAGINATED_TIMEOUT_MS, GH_SPAWN_TIMEOUT_MS } from "../scripts/lib/shared/gh-run.ts";
import { withOwnerAuthors } from "./_helpers/rest-authors.ts";

const ISSUE_BODY = "Corpo da issue 42: falta o token X.";

function fakeGh(opts: { commentsFail?: boolean } = {}): { run: GhRunFn; calls: string[][] } {
  const calls: string[][] = [];
  const run: GhRunFn = (args) => {
    calls.push(args);
    if (args[1] === "list") {
      return {
        status: 0,
        stdout: JSON.stringify([
          {
            number: 42,
            title: "issue 42",
            labels: [{ name: "external-blocker" }],
            body: ISSUE_BODY,
            state: "OPEN",
            updatedAt: "2026-09-01T00:00:00Z",
          },
        ]),
        stderr: "",
      };
    }
    if (opts.commentsFail) return { status: 1, stdout: "", stderr: "rede caiu" };
    return {
      status: 0,
      stdout: JSON.stringify({
        comments: [
          {
            body: "comentário do editor",
            authorAssociation: "OWNER",
            author: { login: "vjpixel" },
            createdAt: "2026-09-02T10:00:00Z",
          },
          { body: "spam forjado", authorAssociation: "NONE", author: { login: "estranho" }, createdAt: "2026-09-03T00:00:00Z" },
        ],
      }),
      stderr: "",
    };
  };
  return { run: withOwnerAuthors(run), calls };
}

describe("#12388 — desbloqueia-scan devolve a thread que já leu", () => {
  it("sem flag: saída sem thread/threadFile/threadsDir (consumidores existentes intactos)", () => {
    const report = runDesbloqueioScan(".", { runGh: fakeGh().run });
    const [c] = report.precisaPergunta;
    assert.equal(c.number, 42);
    assert.equal("thread" in c, false);
    assert.equal("threadFile" in c, false);
    assert.equal("threadsDir" in report, false);
  });

  it("includeThreads: corpo + comentários de autor confiável, com autor e data", () => {
    const report = runDesbloqueioScan(".", { runGh: fakeGh().run, includeThreads: true });
    const [c] = report.precisaPergunta;
    assert.deepEqual(c.thread, {
      body: ISSUE_BODY,
      comments: [{ author: "vjpixel", createdAt: "2026-09-02T10:00:00Z", body: "comentário do editor" }],
    });
  });

  it("não faz chamada gh extra para devolver a thread (1 list + 1 view por candidata)", () => {
    const { run, calls } = fakeGh();
    runDesbloqueioScan(".", { runGh: run, includeThreads: true });
    assert.equal(calls.length, 2);
  });

  it("dumpThreadsDir: 1 arquivo por candidata, threadFile e threadsDir apontando pra ele", () => {
    const dir = mkdtempSync(join(tmpdir(), "desbloqueia-threads-12388-"));
    try {
      const report = runDesbloqueioScan(".", { runGh: fakeGh().run, dumpThreadsDir: dir });
      const [c] = report.precisaPergunta;
      assert.equal(report.threadsDir, dir);
      assert.equal("thread" in c, false, "dump não infla o stdout");
      assert.deepEqual(readdirSync(dir), [threadFileName("vjpixel/diaria-studio", 42)]);
      assert.ok(c.threadFile);
      const record = JSON.parse(readFileSync(c.threadFile, "utf8"));
      assert.equal(record.ref, "vjpixel/diaria-studio#42");
      assert.equal(record.title, "issue 42");
      assert.equal(record.body, ISSUE_BODY);
      assert.deepEqual(
        record.comments.map((x: { body: string }) => x.body),
        ["comentário do editor"],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falha de leitura dos comentários: comments null (nunca thread vazia) e candidata em erroLeitura", () => {
    const report = runDesbloqueioScan(".", { runGh: fakeGh({ commentsFail: true }).run, includeThreads: true });
    const [c] = report.erroLeitura;
    assert.equal(c.number, 42);
    assert.deepEqual(c.thread, { body: ISSUE_BODY, comments: null });
  });

  it("threadFileName separa repos (o #N colide entre issue_repos, #10935)", () => {
    assert.notEqual(threadFileName("vjpixel/diaria-studio", 21), threadFileName("vjpixel/diaria-design", 21));
    assert.equal(threadFileName("vjpixel/diaria-design", 21), "vjpixel__diaria-design__21.json");
  });

  it("trustedThreadComments: descarta autor sem vínculo e associação ausente", () => {
    assert.deepEqual(
      trustedThreadComments([
        { body: "a", authorAssociation: "MEMBER" },
        { body: "b" },
        { body: "c", authorAssociation: "CONTRIBUTOR" },
        { authorAssociation: "OWNER" },
      ]),
      [{ author: null, createdAt: null, body: "a" }],
    );
    assert.deepEqual(trustedThreadComments(null), []);
  });
});

describe("#17019 — leitura em lote sem resposta", () => {
  const morto = { status: null, stdout: "", stderr: "" };
  /** As `n` primeiras chamadas que casam com `alvo` não respondem. */
  function lento(alvo: "api" | "list", n: number) {
    const inner = fakeGh().run;
    const tetos: Array<number | undefined> = [];
    const run: GhRunFn = (args, cwd, timeoutMs) => {
      if (args[0] === alvo || args[1] === alvo) {
        tetos.push(timeoutMs);
        if (tetos.length <= n) return morto;
      }
      return inner(args, cwd);
    };
    return { run, tetos };
  }

  for (const alvo of ["api", "list"] as const) {
    it(`${alvo}: a 2ª tentativa funciona e o scan conclui, com teto maior que o padrão`, () => {
      const { run, tetos } = lento(alvo, 1);
      const report = runDesbloqueioScan(".", { runGh: run });
      assert.equal(report.precisaPergunta.length, 1);
      assert.deepEqual(tetos, [GH_PAGINATED_TIMEOUT_MS, GH_PAGINATED_TIMEOUT_MS]);
      assert.ok(GH_PAGINATED_TIMEOUT_MS > GH_SPAWN_TIMEOUT_MS);
    });

    it(`${alvo}: todas falhando, a mensagem cita timeout`, () => {
      assert.throws(() => runDesbloqueioScan(".", { runGh: lento(alvo, 99).run }), /timeout após 60 s \(2 tentativa/);
    });
  }
});

describe("#17055 — thread de issue pedida fora do escopo", () => {
  const foraDoEscopo: GhRunFn = (args, cwd) =>
    args[1] === "list"
      ? {
          status: 0,
          stdout: JSON.stringify([
            { number: 7, title: "já roteada", labels: [{ name: "triada-overnight" }], body: "corpo 7", state: "OPEN", updatedAt: "2026-09-01T00:00:00Z" },
          ]),
          stderr: "",
        }
      : fakeGh().run(args, cwd);

  it("--issues + --dump-threads grava a thread e aponta threadFile", () => {
    const dir = mkdtempSync(join(tmpdir(), "desbloqueia-threads-17055-"));
    try {
      const report = runDesbloqueioScan(".", { runGh: withOwnerAuthors(foraDoEscopo), issues: [7], dumpThreadsDir: dir });
      assert.deepEqual(report.foraDoEscopo, [7]);
      const file = report.foraDoEscopoTracks[0].threadFile!;
      const dump = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(dump.ref, "vjpixel/diaria-studio#7");
      assert.equal(dump.body, "corpo 7");
      assert.deepEqual(dump.comments.map((c: { body: string }) => c.body), ["comentário do editor"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sem --issues, fora do escopo segue sem arquivo nem chamada extra", () => {
    const dir = mkdtempSync(join(tmpdir(), "desbloqueia-threads-17055-"));
    try {
      const report = runDesbloqueioScan(".", { runGh: withOwnerAuthors(foraDoEscopo), dumpThreadsDir: dir });
      assert.equal(report.foraDoEscopoTracks[0].threadFile, undefined);
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

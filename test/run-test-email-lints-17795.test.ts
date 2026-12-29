/**
 * #17795: o review-test-email perdeu o Bash; os lints passaram para
 * `run-test-email-lints.ts`. O que se trava aqui: lint que falha ou não roda
 * nunca vira "sem achados".
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mapIssues, reconstructDecodedUrl, runTestEmailLints, type RunnerDeps } from "../scripts/run-test-email-lints.ts";
import { lintReportBlocksOk, testEmailReportPath } from "../scripts/lib/test-email-lint-report.ts";
import { extractEncodingDropCharAndContext } from "../scripts/lib/agent-issue-validator.ts";
import { filterAgentIssues, mergeReviewIssues } from "../scripts/lib/agent-issue-validator.ts";
import { buildKitReviewRecord } from "../scripts/lib/kit-review-record.ts";
import { buildTestEmailQueries } from "../scripts/fetch-test-email.ts";

const ROOT = resolve(import.meta.dirname, "..");

function edition(opts: { finalHtml?: string; body?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "lints-17795-"));
  const dir = join(root, "261008");
  const internal = join(dir, "_internal");
  mkdirSync(internal, { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), "DESTAQUE 1\n");
  const emailFile = join(internal, ".email-body.tmp");
  writeFileSync(emailFile, opts.body ?? "<p>corpo</p>");
  writeFileSync(join(internal, "newsletter-final.html"), opts.finalHtml ?? "<p>corpo</p>");
  const title = join(internal, "arg-email-title.txt");
  writeFileSync(title, "Manchete");
  writeFileSync(join(internal, "arg-subject-received.txt"), "[teste] Manchete");
  return {
    dir,
    internal,
    opts: {
      editionDir: dir,
      emailFile,
      subjectExpectedFile: title,
      subjectReceivedFile: join(internal, "arg-subject-received.txt"),
    },
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Lints falsos: gravam `issues` no `--out`, salvo os listados em `broken`. */
function deps(issues: Record<string, unknown[]> = {}, broken: Record<string, number> = {}): RunnerDeps {
  return {
    run: (script, args) => {
      if (script in broken) return { code: broken[script], stderr: "boom" };
      writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify({ issues: issues[script] ?? [] }));
      return { code: 0, stderr: "" };
    },
    resolves: async () => true,
  };
}

describe("run-test-email-lints: lint que não roda aparece (#17795)", () => {
  it("todos rodam → status ran, dump e laudo gravados, ok permitido", async () => {
    const e = edition();
    try {
      const r = await runTestEmailLints(e.opts, deps());
      assert.equal(r.status, "ran");
      assert.deepEqual(r.failed, []);
      assert.ok(existsSync(join(e.internal, "test-email-261008.txt")));
      assert.equal(lintReportBlocksOk(e.dir, e.opts.emailFile), null);
    } finally {
      e.done();
    }
  });

  // Exit 1 sem JSON é o caso da exceção não tratada: parece "achou blocker".
  for (const code of [1, 2]) {
    it(`exit ${code} sem JSON → lint_failed no issues e ok recusado`, async () => {
      const e = edition();
      try {
        // Saída velha no disco não pode passar por saída desta rodada.
        writeFileSync(join(e.internal, "lint-encoding-261008.json"), '{"issues":[]}');
        const r = await runTestEmailLints(e.opts, deps({}, { "lint-test-email-encoding.ts": code }));
        assert.equal(r.status, "lint_failed");
        assert.deepEqual(r.failed, ["encoding"]);
        assert.ok(r.issues.some((i) => i.startsWith("lint_failed: encoding:")));
        assert.match(lintReportBlocksOk(e.dir) ?? "", /lint_failed/);
      } finally {
        e.done();
      }
    });
  }

  it("sem assunto recebido o check não roda e o laudo diz isso", async () => {
    const e = edition();
    try {
      const r = await runTestEmailLints({ ...e.opts, subjectReceivedFile: undefined }, deps());
      assert.ok(r.failed.includes("subject"));
    } finally {
      e.done();
    }
  });

  it("assunto recebido sai do resumo do fetch quando é o mesmo e-mail", async () => {
    const e = edition();
    try {
      writeFileSync(
        join(e.internal, "test-email-fetch.json"),
        JSON.stringify({ email_file: e.opts.emailFile, email_subject: "[teste] Manchete", body_bytes: 12 }),
      );
      const r = await runTestEmailLints({ ...e.opts, subjectReceivedFile: undefined }, deps());
      assert.deepEqual(r.failed, []);
    } finally {
      e.done();
    }
  });

  it("e-mail vazio lança e apaga o laudo anterior", async () => {
    const e = edition();
    try {
      await runTestEmailLints(e.opts, deps());
      writeFileSync(e.opts.emailFile, "  ");
      await assert.rejects(() => runTestEmailLints(e.opts, deps()), /vazio/);
      assert.ok(!existsSync(testEmailReportPath(e.dir)));
      assert.match(lintReportBlocksOk(e.dir) ?? "", /ausente/);
    } finally {
      e.done();
    }
  });

  it("fetch truncado → truncated_fetch e sem section_missing", async () => {
    const e = edition({ finalHtml: "x".repeat(100_000) });
    try {
      const r = await runTestEmailLints(
        e.opts,
        deps({ "lint-test-email-structure.ts": [{ type: "section_missing", section: "RADAR" }] }),
      );
      assert.equal(r.completeness, "incomplete");
      assert.equal(r.status, "truncated_fetch");
      assert.ok(!r.issues.some((i) => i.includes("section_missing")));
    } finally {
      e.done();
    }
  });

  it("tamanho: reaproveita a medida do fetch mais nova que o e-mail; mede de novo com número novo", async () => {
    const e = edition();
    try {
      writeFileSync(
        join(e.internal, "lint-size-261008.json"),
        '{"issues":[{"type":"warning","category":"delivered_size_near_clip","detail":"d"}]}',
      );
      const broken = deps({}, { "lint-test-email-size.ts": 2 });
      const reused = await runTestEmailLints(e.opts, broken);
      assert.ok(reused.issues.includes("info:delivered_size_near_clip: d"));
      const measured = await runTestEmailLints({ ...e.opts, sizeEstimate: "1000" }, broken);
      assert.deepEqual(measured.failed, ["size"]);
    } finally {
      e.done();
    }
  });

  it("ok exige o corpo em disco: sem --email-file ou com arquivo apagado, recusa", async () => {
    const e = edition();
    try {
      await runTestEmailLints(e.opts, deps());
      assert.match(lintReportBlocksOk(e.dir) ?? "", /--email-file/);
      rmSync(e.opts.emailFile);
      assert.match(lintReportBlocksOk(e.dir, e.opts.emailFile) ?? "", /--email-file/);
    } finally {
      e.done();
    }
  });

  it("sem newsletter-final.html a completude não rodou: nunca sai `ran`", async () => {
    const e = edition();
    try {
      rmSync(join(e.internal, "newsletter-final.html"));
      const r = await runTestEmailLints(e.opts, deps());
      assert.equal(r.status, "lint_failed");
      assert.deepEqual(r.failed, ["completeness"]);
    } finally {
      e.done();
    }
  });

  it("nova busca do e-mail apaga o laudo anterior", () => {
    const src = readFileSync(join(ROOT, "scripts/fetch-test-email.ts"), "utf8");
    assert.match(src, /rmSync\(resolve\(internalDir, `lint-test-email-\$\{edition\}\.json`\)/);
  });

  it("laudo de outro corpo de e-mail não libera ok", async () => {
    const e = edition();
    try {
      await runTestEmailLints(e.opts, deps());
      writeFileSync(e.opts.emailFile, "<p>outro</p>");
      assert.match(lintReportBlocksOk(e.dir, e.opts.emailFile) ?? "", /outro corpo/);
    } finally {
      e.done();
    }
  });

  it("CLI do record-kit-review: --status ok sem laudo sai 1 e não grava", () => {
    const e = edition();
    try {
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/record-kit-review.ts", "--edition-dir", e.dir, "--status", "ok"],
        { cwd: ROOT, encoding: "utf8", env: { ...process.env, DIARIA_RUN_LOG_PATH: join(e.internal, "run-log.jsonl") } },
      );
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /laudo dos lints ausente/);
      assert.ok(!existsSync(join(e.internal, "05-review-kit.json")));
    } finally {
      e.done();
    }
  });

  it("com os lints reais (sem rede no corpo), o laudo sai completo", async () => {
    // Link com merge tag: extraído e pulado pelo lint de links, sem rede.
    const body = '<a href="https://poll.diaria.workers.dev/vote?email={{email}}&edition=261008&choice=A">v</a>';
    const e = edition({ body, finalHtml: body });
    try {
      const r = spawnSync(
        process.execPath,
        [
          "--import", "tsx", "scripts/run-test-email-lints.ts",
          "--edition-dir", e.dir, "--email-file", e.opts.emailFile,
          "--subject-expected-file", e.opts.subjectExpectedFile,
          "--subject-received-file", e.opts.subjectReceivedFile,
        ],
        { cwd: ROOT, encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const report = JSON.parse(readFileSync(testEmailReportPath(e.dir), "utf8"));
      assert.deepEqual(
        Object.keys(report.lints).sort(),
        ["content", "encoding", "image_freshness", "link_tracking", "size", "structure"],
      );
    } finally {
      e.done();
    }
  });
});

describe("run-test-email-lints: mapeamento e guard #4694", () => {
  it("encoding_drop mantém o formato que o filtro de falso-positivo lê (#4629)", () => {
    const [line] = mapIssues("encoding", [{ type: "char_dropped", codepoint: "U+00E3", char: "ã", source_context: "não" }]);
    assert.equal(line, "email:encoding_drop: U+00E3 'ã' em '…não…'");
    assert.ok(extractEncodingDropCharAndContext(line));
  });

  it("imagem confirmada no upload não vira linha por imagem, mas é contada", () => {
    const issue = { type: "image_unreachable", severity: "warning", url: "https://w/img/a.jpg", expected_local_file: "a.jpg" };
    assert.deepEqual(mapIssues("image_freshness", [issue], '{"url":"https://w/img/a.jpg"}'), [
      "info:image_freshness_unverified: 1 imagem(ns) do upload não baixada(s) agora",
    ]);
    assert.match(mapIssues("image_freshness", [issue], "{}")[0], /^info:image_unreachable/);
  });

  it("reconstrói a URL corrompida por double-decode, com merge tag expandida", () => {
    const html = '<a href="https://v.test/vote?email={{ subscriber.email_address }}&amp;edition=260806">A</a>';
    assert.equal(
      reconstructDecodedUrl("https://v.test/vote?email=a@b.com&edition&0806", html),
      "https://v.test/vote?email=a@b.com&edition=260806",
    );
    assert.equal(reconstructDecodedUrl("https://v.test/outra", html), null);
  });

  it("link_dead de artefato vira info: só quando a URL reconstruída resolve", async () => {
    for (const ok of [true, false]) {
      const e = edition({ finalHtml: '<a href="https://v.test/x?edition=260806">A</a>' });
      try {
        const d = deps({
          "lint-test-email-link-tracking.ts": [
            { type: "link_dead", severity: "blocker", url: "https://v.test/x?edition&0806", details: "HTTP 404" },
          ],
        });
        const r = await runTestEmailLints(e.opts, { ...d, resolves: async () => ok });
        const line = r.issues.find((i) => i.includes("v.test")) ?? "";
        assert.ok(line.startsWith(ok ? "info:link_decode_artifact:" : "email:link_dead:"), line);
      } finally {
        e.done();
      }
    }
  });

  it("Brevo: 2ª query sem remetente", () => {
    assert.deepEqual(buildTestEmailQueries("brevo", "Mensal"), [
      'subject:"Mensal" from:brevo.com newer_than:1d',
      'subject:"Mensal" newer_than:1d',
    ]);
  });
});

describe("info: não decide o status do review (#17795)", () => {
  const info = "info:reveal_previous_edition_confirmed: x";

  it("filterAgentIssues separa info: de kept", async () => {
    const r = await filterAgentIssues([info, "email:subject_mismatch: y"], "<p>x</p>", "261008");
    assert.deepEqual(r.kept, ["email:subject_mismatch: y"]);
    assert.deepEqual(r.info, [info]);
  });

  it("record: ok aceita info:, recusa email:/lint_failed:; issues_unfixable só com info: é recusado", () => {
    assert.equal(buildKitReviewRecord({ status: "ok", issues: [info] }).review_status, "ok");
    for (const i of ["email:x", "publish:x", "lint_failed: x"]) {
      assert.throws(() => buildKitReviewRecord({ status: "ok", issues: [i] }), /#17795/);
    }
    assert.throws(() => buildKitReviewRecord({ status: "issues_unfixable", issues: [info] }), /só com linhas info:/);
  });

  it("record guarda os achados email: do laudo num ok", () => {
    const r = buildKitReviewRecord({ status: "ok", lintFindings: ["email:link_dead: u"] });
    assert.deepEqual(r.lint_findings_on_ok, ["email:link_dead: u"]);
  });

  it("linha rebaixada pelo agente (K16) não volta pela união com o laudo; lint_failed não rebaixa", () => {
    const merged = mergeReviewIssues(
      ["email:intentional", "lint_failed: size: x", info],
      [info],
      [
        { issue: "email:intentional", reason: "K16" },
        { issue: "lint_failed: size: x", reason: "nao pode" },
      ],
    );
    assert.deepEqual(merged, ["lint_failed: size: x", info]);
  });

  it("reconstructDecodedUrl casa URL do dump que ainda tem &amp;", () => {
    // `=26` lido como quoted-printable vira `&` no dump.
    const src = '<a href="https://x.test/p?a=1&amp;edition=260806">l</a>';
    assert.equal(
      reconstructDecodedUrl("https://x.test/p?a=1&amp;edition&0806", src),
      "https://x.test/p?a=1&edition=260806",
    );
  });
});

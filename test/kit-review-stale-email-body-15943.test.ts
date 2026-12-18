/**
 * #15943 — `record-kit-review --email-file` aceitava o `.email-body.tmp` de um
 * teste anterior quando o `fetch-test-email` não achava o e-mail novo (exit 3).
 * Dois fechos: o fetch apaga o corpo velho antes de buscar, e o registro recusa
 * arquivo com mtime anterior ao `test_sent_at`. Só fixtures em tmp, nada ao vivo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { fetchTestEmail, type FetchDeps } from "../scripts/fetch-test-email.ts";
import { staleEmailFileReason } from "../scripts/record-kit-review.ts";
import { makeEditionDir } from "./_helpers/make-edition-dir.ts";

const SENT_AT = "2026-12-18T09:00:00.000Z";
const sentMs = Date.parse(SENT_AT);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const TSX_URL = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

function setup() {
  const dir = makeEditionDir("kit-review-stale-15943-");
  const internal = resolve(dir, "_internal");
  const body = resolve(internal, ".email-body.tmp");
  writeFileSync(body, "<p>corpo do teste ANTERIOR</p>");
  writeFileSync(
    resolve(internal, "newsletter-kit-published.json"),
    JSON.stringify({ test_mode: "broadcast", test_sent_at: SENT_AT }),
  );
  return { dir, internal, body };
}

function emptyGmail(): FetchDeps {
  let t = sentMs;
  return {
    gmailGet: async () => ({ threads: [] }),
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
  };
}

describe("fetchTestEmail apaga o corpo obsoleto (#15943)", () => {
  it("not_found_timeout (exit 3) não deixa o .email-body.tmp da busca anterior", async () => {
    const { dir, body } = setup();
    try {
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T", timeoutSeconds: 10, pollSeconds: 5 },
        emptyGmail(),
      );
      assert.equal(s.status, "not_found_timeout");
      assert.equal(existsSync(body), false);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("gmail_api_unavailable (exit 4) também não deixa o corpo velho", async () => {
    const { dir, body } = setup();
    try {
      const s = await fetchTestEmail(
        { editionDir: dir, platform: "kit", title: "T" },
        {
          ...emptyGmail(),
          gmailGet: async () => {
            throw new Error("Gmail fora");
          },
        },
      );
      assert.equal(s.status, "gmail_api_unavailable");
      assert.equal(existsSync(body), false);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("record-kit-review recusa --email-file anterior ao test_sent_at (#15943)", () => {
  it("mtime antes do envio do teste, motivo de recusa", () => {
    const { dir, body } = setup();
    try {
      const old = new Date(sentMs - 3_600_000);
      utimesSync(body, old, old);
      assert.match(staleEmailFileReason(dir, body) ?? "", /anterior ao envio do teste atual/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("mtime depois do envio aceita; dentro da folga de 5 s aceita", () => {
    const { dir, body } = setup();
    try {
      const fresh = new Date(sentMs + 30_000);
      utimesSync(body, fresh, fresh);
      assert.equal(staleEmailFileReason(dir, body), null);
      const skew = new Date(sentMs - 3_000);
      utimesSync(body, skew, skew);
      assert.equal(staleEmailFileReason(dir, body), null);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("sem test_sent_at ou sem estado, sem âncora, não recusa", () => {
    const { dir, internal, body } = setup();
    try {
      const old = new Date(sentMs - 3_600_000);
      utimesSync(body, old, old);
      writeFileSync(resolve(internal, "newsletter-kit-published.json"), JSON.stringify({ test_mode: "ui" }));
      assert.equal(staleEmailFileReason(dir, body), null);
      rmSync(resolve(internal, "newsletter-kit-published.json"));
      assert.equal(staleEmailFileReason(dir, body), null);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("CLI: --status ok com corpo velho sai exit 1 e NÃO grava 05-review-kit.json", () => {
    const { dir, internal, body } = setup();
    try {
      const old = new Date(sentMs - 3_600_000);
      utimesSync(body, old, old);
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/record-kit-review.ts", "--edition-dir", dir, "--status", "ok", "--email-file", body],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /#15943/);
      assert.equal(existsSync(resolve(internal, "05-review-kit.json")), false);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  for (const status of ["ok", "issues_unfixable", "inconclusive"] as const) {
    it(`CLI #15956: --status ${status} com corpo velho ${status === "inconclusive" ? "grava com aviso (exit 0)" : "recusa (exit 1, sem registro)"}`, () => {
      const { dir, internal, body } = setup();
      try {
        const old = new Date(sentMs - 3_600_000);
        utimesSync(body, old, old);
        // #15960: cwd em tmp, senão o logEvent do caminho inconclusive grava no
        // data/run-log.jsonl real do repo (replicado entre máquinas).
        const logCwd = mkdtempSync(resolve(tmpdir(), "kit-review-cwd-15960-"));
        const r = spawnSync(
          process.execPath,
          ["--import", TSX_URL, resolve(REPO_ROOT, "scripts/record-kit-review.ts"), "--edition-dir", dir, "--status", status, "--email-file", body],
          { encoding: "utf8", cwd: logCwd },
        );
        try {
          if (status === "inconclusive") {
            assert.match(readFileSync(resolve(logCwd, "data/run-log.jsonl"), "utf8"), /record-kit-review/);
          }
        } finally {
          rmSync(logCwd, { recursive: true, force: true });
        }
        const recordPath = resolve(internal, "05-review-kit.json");
        if (status === "inconclusive") {
          assert.equal(r.status, 0, r.stderr);
          assert.match(r.stderr, /WARN .*anterior ao envio do teste atual/);
          assert.equal(existsSync(recordPath), true);
          assert.equal(JSON.parse(readFileSync(recordPath, "utf8")).review_status, "inconclusive");
        } else {
          assert.equal(r.status, 1, r.stderr);
          assert.match(r.stderr, /#15943/);
          assert.equal(existsSync(recordPath), false);
        }
      } finally {
        rmSync(dir, { recursive: true });
      }
    });
  }
});

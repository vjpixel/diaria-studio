/**
 * test/social-published-lock-foreign-namespace-14738.test.ts (#14738)
 *
 * Regressão: no `300` cada chamada do Bash do Claude Code roda num namespace
 * de PID próprio (sandbox), e o `lockHostId()` do `file-lock` inclui esse
 * namespace. Um `06-social-published.json.lock` deixado por um publisher
 * morto noutra chamada tinha `host` diferente do atual, o `file-lock` não
 * confere pid de outro namespace e nunca o reclamava: os 4 publishers sociais
 * concorrentes saíram com `lock timeout after 10000ms` (edição 261204).
 *
 * Agora o store passa `foreignHostStaleMs` (a seção crítica é só I/O local) e
 * um lock de outro host/namespace mais velho que o teto é reclamado. O
 * default genérico do `file-lock` (sem opção) continua nunca roubando.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, releaseLock, lockHostId } from "../scripts/lib/file-lock.ts";
import {
  appendSocialPosts,
  rewriteSocialPosts,
  SOCIAL_PUBLISHED_FOREIGN_LOCK_STALE_MS,
  SOCIAL_PUBLISHED_LOCK_TIMEOUT_MS,
  type PostEntry,
} from "../scripts/lib/social-published-store.ts";

/** Dono gravado por um processo de OUTRO namespace de PID com o mesmo hostname. */
function foreignNamespaceOwner(): string {
  return JSON.stringify({ pid: 7812, host: `${lockHostId()}-outro-ns#pid:[4026531836]`, ts: Date.now(), token: "linkedin-morto" });
}

function setup(lockAgeMs: number): { dir: string; published: string; lock: string } {
  const dir = mkdtempSync(join(tmpdir(), "social-lock-14738-"));
  const published = join(dir, "06-social-published.json");
  const lock = published + ".lock";
  writeFileSync(lock, foreignNamespaceOwner());
  const t = (Date.now() - lockAgeMs) / 1000;
  utimesSync(lock, t, t);
  return { dir, published, lock };
}

const post: PostEntry = { platform: "instagram", destaque: "d1", url: null, status: "scheduled", scheduled_at: "2026-12-04T12:00:00Z" };

describe("06-social-published.json — lock órfão de outro namespace de PID (#14738)", () => {
  it("o teto de órfão estrangeiro é menor que a espera do lock (órfão recente ainda é reclamado na espera)", () => {
    assert.ok(SOCIAL_PUBLISHED_FOREIGN_LOCK_STALE_MS < SOCIAL_PUBLISHED_LOCK_TIMEOUT_MS);
    assert.ok(SOCIAL_PUBLISHED_LOCK_TIMEOUT_MS > 10_000, "timeout mais folgado que o default de 10 s");
  });

  it("appendSocialPosts reclama lock velho de outro namespace e grava sem esperar o timeout", () => {
    const { dir, published, lock } = setup(SOCIAL_PUBLISHED_FOREIGN_LOCK_STALE_MS + 60_000);
    try {
      const t0 = Date.now();
      appendSocialPosts(published, [post]);
      assert.ok(Date.now() - t0 < 2_000, "não deveria girar até o timeout");
      const data = JSON.parse(readFileSync(published, "utf8"));
      assert.equal(data.posts.length, 1);
      assert.equal(data.posts[0].platform, "instagram");
      assert.equal(existsSync(lock), false, "lock solto ao fim");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rewriteSocialPosts também reclama o órfão estrangeiro", () => {
    const { dir, published } = setup(SOCIAL_PUBLISHED_FOREIGN_LOCK_STALE_MS + 60_000);
    try {
      writeFileSync(published, JSON.stringify({ posts: [post] }));
      rewriteSocialPosts(published, (posts) => posts.map((p) => ({ ...p, status: "failed" as const })));
      assert.equal(JSON.parse(readFileSync(published, "utf8")).posts[0].status, "failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("acquireLock genérico (sem opção) continua NUNCA roubando lock de outro host", () => {
    const { dir, lock } = setup(SOCIAL_PUBLISHED_FOREIGN_LOCK_STALE_MS + 60_000);
    try {
      assert.throws(() => acquireLock(lock, 300), /lock timeout/);
      assert.match(readFileSync(lock, "utf8"), /linkedin-morto/, "lock estrangeiro intacto");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("acquireLock com foreignHostStaleMs não rouba lock estrangeiro mais novo que o teto", () => {
    const { dir, lock } = setup(0);
    try {
      assert.throws(() => acquireLock(lock, 300, { foreignHostStaleMs: 60_000 }), /lock timeout/);
      assert.match(readFileSync(lock, "utf8"), /linkedin-morto/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("acquireLock com foreignHostStaleMs rouba lock estrangeiro acima do teto", () => {
    const { dir, lock } = setup(5_000);
    try {
      acquireLock(lock, 2_000, { foreignHostStaleMs: 1_000 });
      const owner = JSON.parse(readFileSync(lock, "utf8"));
      assert.equal(owner.pid, process.pid);
      releaseLock(lock);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

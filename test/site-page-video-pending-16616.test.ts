/**
 * #16616: republicação que ficou com PR aberta e `published: false` é tentada
 * de novo pela task do vídeo, com limite; PR já mergeada não gera outra.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { republishSitePageIfVideoMissing, sitePageRepublishArgs } from "../scripts/video-d1-link-watch.ts";
import { writeSitePageState } from "../scripts/publish-edition-site-page.ts";
import { MAX_SITE_VIDEO_REPUBLISH_ATTEMPTS } from "../scripts/lib/site-page-video-republish.ts";

const ID = "RVQp8Ov9FK8";
const URL_ = `https://youtu.be/${ID}`;
const PR = "https://github.com/vjpixel/diaria-studio/pull/77";
const PENDING = { code: 3, published: false, prUrl: PR, prNumber: 77, pr_video_url: URL_ };

function withEdition(state: unknown, run: (dir: string, read: () => Record<string, unknown>) => void): void {
  const root = mkdtempSync(join(tmpdir(), "site-pending-16616-"));
  const dir = join(root, "2611", "261103");
  const statePath = join(dir, "_internal", "site-page-published.json");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal", "05-video-url.txt"), `${URL_}\n`);
  writeFileSync(statePath, JSON.stringify(state));
  try {
    run(dir, () => JSON.parse(readFileSync(statePath, "utf8")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const open = () => ({ state: "OPEN", headRefName: "site-publish/meu-slug" });
const merged = () => ({ state: "MERGED", headRefName: "site-publish/meu-slug" });
const never = () => {
  throw new Error("não deveria chamar o publisher");
};

describe("#16616 — republicação pendente da página", () => {
  it("state com prUrl e published:false: tenta de novo e conta a tentativa", () => {
    withEdition(PENDING, (dir, read) => {
      const calls: string[][] = [];
      const out = republishSitePageIfVideoMissing(dir, () => {}, (args) => {
        calls.push(args);
        return { status: 3 };
      }, open);
      assert.deepEqual(calls, [sitePageRepublishArgs(dir)]);
      assert.deepEqual({ ran: out.ran, ok: out.ok, gaveUp: out.gaveUp }, { ran: true, ok: false, gaveUp: undefined });
      assert.equal((read().video_republish as { attempts: number }).attempts, 1);
    });
  });

  it("limite: falha sem prUrl não apaga a pendência; avisa ao esgotar e para", () => {
    withEdition(PENDING, (dir, read) => {
      let calls = 0;
      // O publisher real regrava o state (aqui, commit/push falhou: sem prUrl).
      const spawn = () => {
        calls++;
        writeSitePageState(dir, { code: 3, reason: "commit/push falhou" });
        return { status: 3 };
      };
      const outs = [];
      for (let i = 0; i <= MAX_SITE_VIDEO_REPUBLISH_ATTEMPTS; i++) {
        outs.push(republishSitePageIfVideoMissing(dir, () => {}, spawn, open));
      }
      assert.equal(calls, MAX_SITE_VIDEO_REPUBLISH_ATTEMPTS);
      assert.equal(outs[0].gaveUp, undefined);
      assert.equal(outs[MAX_SITE_VIDEO_REPUBLISH_ATTEMPTS - 1].gaveUp?.prUrl, PR);
      assert.equal(outs[MAX_SITE_VIDEO_REPUBLISH_ATTEMPTS].ran, false);
      assert.equal(outs[MAX_SITE_VIDEO_REPUBLISH_ATTEMPTS].gaveUp?.prUrl, PR);
      assert.equal(read().published, false);
    });
  });

  it("PR já mergeada por outro processo: atualiza o state, sem republicar", () => {
    withEdition({ ...PENDING, mergeBlocker: "x" }, (dir, read) => {
      const out = republishSitePageIfVideoMissing(dir, () => {}, never, merged);
      assert.deepEqual({ ran: out.ran, ok: out.ok }, { ran: false, ok: true });
      const s = read();
      assert.deepEqual(
        { published: s.published, merged: s.merged, slug: s.slug, video_url: s.video_url, mergeBlocker: s.mergeBlocker },
        { published: true, merged: true, slug: "meu-slug", video_url: URL_, mergeBlocker: undefined },
      );
    });
  });

  it("PR mergeada SEM o vídeo (aberta pela Etapa 5/6): republica", () => {
    withEdition({ ...PENDING, pr_video_url: null }, (dir) => {
      let calls = 0;
      republishSitePageIfVideoMissing(dir, () => {}, () => ({ status: (calls++, 3) }), merged);
      assert.equal(calls, 1);
    });
  });

  it("PR fechada sem merge: não reabre, avisa", () => {
    withEdition(PENDING, (dir) => {
      const out = republishSitePageIfVideoMissing(dir, () => {}, never, () => ({ state: "CLOSED", headRefName: "x" }));
      assert.equal(out.gaveUp?.prUrl, PR);
    });
  });

  it("state sem PR: segue como hoje", () => {
    withEdition({ published: false, code: 3 }, (dir) => {
      const out = republishSitePageIfVideoMissing(dir, () => {}, never, never);
      assert.deepEqual({ ran: out.ran, ok: out.ok }, { ran: false, ok: true });
    });
  });

  it("writeSitePageState registra o vídeo da PR pendente e solta o contador ao publicar", () => {
    withEdition({ video_republish: { attempts: 1 } }, (dir, read) => {
      writeSitePageState(dir, { code: 3, reason: "head atrasado", prUrl: PR, prNumber: 77 });
      assert.equal(read().pr_video_url, URL_);
      assert.deepEqual(read().video_republish, { attempts: 1 });
      writeSitePageState(dir, { code: 0, slug: "meu-slug", bytes: 1, published: true });
      assert.equal(read().video_republish, undefined);
      assert.equal(read().pr_video_url, undefined);
    });
  });
});

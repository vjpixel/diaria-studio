/**
 * #16616: republicação que ficou com PR aberta e `published: false` é tentada
 * de novo pela task do vídeo, na mesma execução e com limite.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SITE_REPUBLISH_RETRY_DELAY_MS,
  SITE_REPUBLISH_RUN_ATTEMPTS,
  notifySiteRepublishGaveUp,
  republishSitePageIfVideoMissing,
  republishSitePageWithRetries,
  sitePageRepublishArgs,
} from "../scripts/video-d1-link-watch.ts";
import { writeSitePageState } from "../scripts/publish-edition-site-page.ts";
import { MAX_SITE_VIDEO_REPUBLISH_ATTEMPTS } from "../scripts/lib/site-page-video-republish.ts";

const ID = "RVQp8Ov9FK8";
const URL_ = `https://youtu.be/${ID}`;
const PR = "https://github.com/vjpixel/diaria-studio/pull/77";
const PENDING = { code: 3, published: false, prUrl: PR, prNumber: 77 };

async function withEdition(
  state: unknown,
  run: (dir: string, read: () => Record<string, unknown>) => void | Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "site-pending-16616-"));
  const dir = join(root, "2611", "261103");
  const statePath = join(dir, "_internal", "site-page-published.json");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal", "05-video-url.txt"), `${URL_}\n`);
  writeFileSync(statePath, JSON.stringify(state));
  try {
    await run(dir, () => JSON.parse(readFileSync(statePath, "utf8")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const open = () => ({ state: "OPEN" });
const merged = () => ({ state: "MERGED" });
const never = () => {
  throw new Error("não deveria chamar o publisher");
};

describe("#16616 — republicação pendente da página", () => {
  it("state com prUrl e published:false: tenta de novo e conta a tentativa", () => {
    return withEdition(PENDING, (dir, read) => {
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
    return withEdition(PENDING, (dir, read) => {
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

  it("PR mergeada (o head pode ser o antigo, sem o vídeo): republica sempre, mesmo com o limite gasto", () => {
    // `SitePrHeadMismatch`: o push do vídeo saiu, mas a PR ficou no head anterior.
    const spent = { video_id: ID, attempts: MAX_SITE_VIDEO_REPUBLISH_ATTEMPTS, prUrl: PR };
    return withEdition({ ...PENDING, video_republish: spent }, (dir, read) => {
      let calls = 0;
      const spawn = () => {
        calls++;
        writeSitePageState(dir, { code: 0, slug: "meu-slug", bytes: 1, published: true, merged: true, noChanges: true });
        return { status: 0 };
      };
      const out = republishSitePageIfVideoMissing(dir, () => {}, spawn, merged);
      assert.equal(calls, 1);
      assert.deepEqual({ ran: out.ran, ok: out.ok }, { ran: true, ok: true });
      assert.equal(read().video_republish, undefined);
    });
  });

  it("state regravado durante a consulta da PR: não grava por cima nem republica", () => {
    return withEdition(PENDING, (dir, read) => {
      const out = republishSitePageIfVideoMissing(dir, () => {}, never, () => {
        writeSitePageState(dir, { code: 0, slug: "meu-slug", bytes: 1, published: true });
        return { state: "OPEN" };
      });
      assert.equal(out.stale, true);
      assert.equal(read().published, true);
      assert.equal(read().video_republish, undefined);
    });
  });

  it("mesma execução: repete com espera até esgotar e avisa o editor", () => {
    return withEdition({ published: true, video_url: null }, async (dir) => {
      let calls = 0;
      const waits: number[] = [];
      // 1ª publicação deixa a PR pendente; as seguintes falham sem prUrl.
      const spawn = () => {
        writeSitePageState(
          dir,
          calls++ === 0 ? { code: 3, reason: "head atrasado", prUrl: PR, prNumber: 77 } : { code: 3, reason: "push falhou" },
        );
        return { status: 3 };
      };
      const out = await republishSitePageWithRetries(dir, () => {}, {
        spawn,
        viewPr: open,
        sleep: async (ms) => void waits.push(ms),
      });
      assert.equal(calls, SITE_REPUBLISH_RUN_ATTEMPTS);
      assert.deepEqual(waits, [SITE_REPUBLISH_RETRY_DELAY_MS, SITE_REPUBLISH_RETRY_DELAY_MS]);
      assert.equal(out.gaveUp?.prUrl, PR);

      const sent: Array<{ fingerprint: string; body: string }> = [];
      await notifySiteRepublishGaveUp("261103", dir, out.gaveUp, () => {}, async (n) => {
        sent.push(n);
        return {} as never;
      });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].fingerprint, "261103");
      assert.ok(sent[0].body.includes(PR));
      // À mão, o publisher precisa deixar um waiter para mergear a PR.
      assert.ok(sent[0].body.includes("--no-wait-merge"));
      assert.ok(!sent[0].body.includes("--no-merge-waiter"));
    });
  });

  it("gh indisponível: não republica e avisa depois das tentativas", () => {
    return withEdition(PENDING, async (dir) => {
      const out = await republishSitePageWithRetries(dir, () => {}, { spawn: never, viewPr: () => null, sleep: async () => {} });
      assert.deepEqual({ ran: out.ran, ok: out.ok, prUrl: out.gaveUp?.prUrl }, { ran: false, ok: false, prUrl: PR });
    });
  });

  it("PR fechada sem merge: não reabre, avisa", () => {
    return withEdition(PENDING, (dir) => {
      const out = republishSitePageIfVideoMissing(dir, () => {}, never, () => ({ state: "CLOSED", headRefName: "x" }));
      assert.equal(out.gaveUp?.prUrl, PR);
    });
  });

  it("state sem PR: segue como hoje", () => {
    return withEdition({ published: false, code: 3 }, (dir) => {
      const out = republishSitePageIfVideoMissing(dir, () => {}, never, never);
      assert.deepEqual({ ran: out.ran, ok: out.ok }, { ran: false, ok: true });
    });
  });

  it("writeSitePageState herda o contador e o solta ao publicar", () => {
    return withEdition({ video_republish: { attempts: 1 } }, (dir, read) => {
      writeSitePageState(dir, { code: 3, reason: "head atrasado", prUrl: PR, prNumber: 77 });
      assert.deepEqual(read().video_republish, { attempts: 1 });
      writeSitePageState(dir, { code: 0, slug: "meu-slug", bytes: 1, published: true });
      assert.equal(read().video_republish, undefined);
    });
  });
});

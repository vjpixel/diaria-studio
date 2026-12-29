/**
 * test/x-send-unknown-16735.test.ts (#16735)
 *
 * X pela Buffer: resposta perdida depois de a Buffer criar o post virava
 * `failed`, e a re-execução do Stage 5 devolvia o destaque (post em dobro numa
 * conta pública). Agora o envio ambíguo é `send_unknown` e não volta para
 * `posts` até a conferência regravar `scheduled` ou `failed`.
 *
 * Nenhuma chamada à Buffer nem rede: só o prep, o append (subprocess) e o
 * store em diretório temporário.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { prepTwitterPosts } from "../scripts/prep-twitter-posts.ts";
import { findExistingUseMelhorEntry } from "../scripts/lib/use-melhor-dispatch.ts";
import { planRetraction } from "../scripts/retract-social-destaque.ts";
import { gridFromSocialPublished } from "../scripts/lib/social-slot-planner.ts";
import { planD1VideoLink } from "../scripts/lib/diaria/d1-video-link.ts";
import { buildTikTokEntry } from "../scripts/append-tiktok-published.ts";
import { isHandedToEditor } from "../scripts/lib/social-published-store.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const APPEND = resolve(ROOT, "scripts/append-twitter-published.ts");
const DUE_AT = "2030-10-15T18:00:00-03:00";

const CONFIG = {
  publishing: {
    social: {
      twitter: { enabled: true },
      timezone: "America/Sao_Paulo",
      fallback_schedule: { d1_time: "18:00", d2_time: "12:00", d3_time: "21:00" },
    },
  },
};

function withEdition(fn: (editionDir: string, publishedPath: string) => void): void {
  const tmp = mkdtempSync(join(tmpdir(), "diaria-x-unknown-"));
  try {
    const editionDir = join(tmp, "301015");
    mkdirSync(join(editionDir, "_internal"), { recursive: true });
    writeFileSync(join(editionDir, "03-social.md"), "# Curto\n\n## d1\n\nTexto do destaque um.\n");
    fn(editionDir, join(editionDir, "_internal", "06-social-published.json"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function append(publishedPath: string, args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", APPEND, "--published-path", publishedPath, "--destaque", "d1", ...args],
    { encoding: "utf8", cwd: ROOT, timeout: 30_000 },
  );
}

const prep = (editionDir: string) =>
  prepTwitterPosts(editionDir, { config: CONFIG, now: Date.parse("2030-10-14T12:00:00Z"), logRootDir: editionDir });

describe("#16735: X com envio ambíguo (send_unknown)", () => {
  it("destaque em send_unknown não volta em posts; com a conferência negativa (failed), volta", () => {
    withEdition((editionDir, publishedPath) => {
      const r = append(publishedPath, ["--status", "send_unknown", "--reason", "timeout", "--scheduled-at", DUE_AT]);
      assert.equal(r.status, 0, `stderr: ${r.stderr}`);
      const entry = JSON.parse(readFileSync(publishedPath, "utf8")).posts[0];
      assert.equal(entry.status, "send_unknown");
      assert.equal(entry.scheduled_at, DUE_AT);
      assert.equal(entry.reason, "timeout");

      const held = prep(editionDir);
      assert.deepEqual(held.posts, []);
      assert.deepEqual(held.skipped, [{ destaque: "d1", reason: "already send_unknown" }]);
      assert.deepEqual(held.to_check, [{ destaque: "d1", dueAt: DUE_AT, channelId: null }]);

      const neg = append(publishedPath, ["--status", "failed", "--reason", "ausente no list_posts"]);
      assert.equal(neg.status, 0, `stderr: ${neg.stderr}`);
      assert.deepEqual(prep(editionDir).posts.map((p) => p.destaque), ["d1"]);
    });
  });

  it("post entregue ao editor sai em to_check com manual: list_posts não decide (#17715)", () => {
    withEdition((editionDir, publishedPath) => {
      append(publishedPath, ["--status", "send_unknown", "--reason", "entregue ao editor para postar à mão", "--scheduled-at", DUE_AT]);
      assert.deepEqual(prep(editionDir).to_check, [{ destaque: "d1", dueAt: DUE_AT, channelId: null, manual: true }]);
    });
  });

  // #17796: antes, a entrega ao editor era o começo do texto de `--reason`; um
  // motivo parafraseado perdia o `manual` e o post podia sair de novo.
  it("#17796: --manual marca a entrega com qualquer motivo e sobrevive à regravação sem a flag", () => {
    withEdition((editionDir, publishedPath) => {
      const r = append(publishedPath, ["--status", "send_unknown", "--manual", "--reason", "sem Buffer, o editor vai postar", "--scheduled-at", DUE_AT]);
      assert.equal(r.status, 0, `stderr: ${r.stderr}`);
      assert.equal(JSON.parse(readFileSync(publishedPath, "utf8")).posts[0].manual, true);
      append(publishedPath, ["--status", "send_unknown", "--reason", "editor disse que agendou", "--scheduled-at", DUE_AT]);
      assert.deepEqual(prep(editionDir).to_check, [{ destaque: "d1", dueAt: DUE_AT, channelId: null, manual: true }]);
      append(publishedPath, ["--status", "failed", "--reason", "editor não postou"]);
      assert.equal(JSON.parse(readFileSync(publishedPath, "utf8")).posts[0].manual, undefined);
    });
  });

  it("#17796: --manual com outro status ou com valor é recusado", () => {
    withEdition((_dir, publishedPath) => {
      assert.notEqual(append(publishedPath, ["--status", "failed", "--manual", "--reason", "x"]).status, 0);
      assert.notEqual(append(publishedPath, ["--status", "send_unknown", "--manual", "sim", "--reason", "x", "--scheduled-at", DUE_AT]).status, 0);
      assert.ok(!existsSync(publishedPath));
    });
  });

  it("#17796: entrada antiga, só com o texto, continua manual (inclusive regravada)", () => {
    withEdition((editionDir, publishedPath) => {
      writeFileSync(publishedPath, JSON.stringify({ posts: [{ platform: "twitter", destaque: "d1", url: null, status: "send_unknown", scheduled_at: DUE_AT, reason: "Entregue para o editor" }] }));
      assert.equal(prep(editionDir).to_check[0].manual, true);
      assert.deepEqual(prep(editionDir).posts, []);
      append(publishedPath, ["--status", "send_unknown", "--reason", "agendou", "--scheduled-at", DUE_AT]);
      assert.equal(prep(editionDir).to_check[0].manual, true);
    });
  });

  it("send_unknown exige --reason e --scheduled-at (chave da conferência)", () => {
    withEdition((_dir, publishedPath) => {
      assert.notEqual(append(publishedPath, ["--status", "send_unknown", "--scheduled-at", DUE_AT]).status, 0);
      assert.notEqual(append(publishedPath, ["--status", "send_unknown", "--reason", "timeout"]).status, 0);
      assert.ok(!existsSync(publishedPath));
    });
  });

  it("scheduled sem --buffer-post-id é recusado (resposta sem id é send_unknown)", () => {
    withEdition((_dir, publishedPath) => {
      const r = append(publishedPath, ["--status", "scheduled", "--scheduled-at", DUE_AT]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /send_unknown/);
      assert.ok(!existsSync(publishedPath));
    });
  });

  it("to_check sai do store mesmo sem destaque no # Curto, com o canal da Buffer", () => {
    withEdition((editionDir, publishedPath) => {
      writeFileSync(join(editionDir, "03-social.md"), "# Curto\n");
      append(publishedPath, ["--status", "send_unknown", "--reason", "timeout", "--scheduled-at", DUE_AT]);
      const r = prepTwitterPosts(editionDir, {
        config: { publishing: { social: { twitter: { enabled: true, buffer_channel_id: "canal-x" } } } },
      });
      assert.deepEqual(r.posts, []);
      assert.deepEqual(r.to_check, [{ destaque: "d1", dueAt: DUE_AT, channelId: "canal-x" }]);
    });
  });

  it("retirada do destaque: X em send_unknown vira manual, com a instrução de conferir na Buffer", () => {
    const [t] = planRetraction(
      [{ platform: "twitter", destaque: "d1", url: null, status: "send_unknown", scheduled_at: DUE_AT }],
      "d1",
      ["twitter"],
    );
    assert.equal(t.action, "manual");
    assert.match(t.reason ?? "", /conferir na Buffer.*apagar se existir/);
  });

  it("send_unknown com horário ocupa o slot na grade", () => {
    const grid = gridFromSocialPublished({
      posts: [{ platform: "twitter", destaque: "d1", url: null, status: "send_unknown", scheduled_at: DUE_AT }],
    });
    assert.deepEqual(grid.map((s) => [s.account, s.at]), [["twitter:diaria", DUE_AT]]);
  });

  it("link do vídeo: D1 do X não confirmado tem motivo próprio", () => {
    const step = planD1VideoLink({
      videoUrl: "https://www.youtube.com/watch?v=abc123def45",
      entries: [{ platform: "twitter", destaque: "d1", url: null, status: "send_unknown", scheduled_at: DUE_AT }],
      now: new Date("2030-10-14T12:00:00Z"),
    }).find((s) => s.destination === "twitter");
    assert.equal(step?.action, "no_post");
    assert.match(step?.reason ?? "", /send_unknown/);
  });

  it("4º post (um) em send_unknown também não é redespachado", () => {
    assert.ok(findExistingUseMelhorEntry([{ platform: "twitter", destaque: "um", status: "send_unknown" }], "twitter"));
    assert.equal(findExistingUseMelhorEntry([{ platform: "twitter", destaque: "um", status: "failed" }], "twitter"), undefined);
  });
});

describe("#17796: TikTok entregue ao editor", () => {
  const base = { destaque: "d1", status: "send_unknown", reason: "o editor vai postar" };

  it("--manual vira campo, com qualquer motivo", () => {
    const built = buildTikTokEntry(base, new Set(["manual"]));
    assert.ok(built.ok && built.entry.manual === true);
    assert.equal(isHandedToEditor(built.entry), true);
  });

  it("--manual só com send_unknown e sem valor", () => {
    assert.equal(buildTikTokEntry({ ...base, status: "failed" }, new Set(["manual"])).ok, false);
    assert.equal(buildTikTokEntry({ ...base, manual: "sim" }).ok, false);
  });
});

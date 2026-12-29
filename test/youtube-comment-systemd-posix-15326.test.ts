/**
 * test/youtube-comment-systemd-posix-15326.test.ts (#15326)
 *
 * As unidades do comentário do YouTube rodam no 300 (Linux), mas podem ser
 * montadas em qualquer máquina (`--dry-run` no Neo, testes locais no Windows).
 * Com `path.join`, o caminho do script saía `\repo\scripts\...` no Windows.
 * No CI (Linux) `path.join` e `path.posix.join` coincidem, então além do
 * comportamento há uma trava de fonte no corpo de `buildYouTubeCommentUnits`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildYouTubeCommentJob, youtubeCommentJobName } from "../scripts/lib/diaria/youtube-comment.ts";
import { buildYouTubeCommentUnits } from "../scripts/youtube-post-comment.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "scripts", "youtube-post-comment.ts");

/** Corpo da função no fonte (até o `}` de fechamento na coluna 0). */
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`export function ${name}(`);
  assert.ok(start >= 0, `${name} não encontrado em ${SRC}`);
  const end = src.indexOf("\n}\n", start);
  assert.ok(end > start, `fim de ${name} não encontrado`);
  return src.slice(start, end);
}

describe("#15326 unidades do comentário com caminho POSIX", () => {
  it("o script do timer sai com barras normais", () => {
    const job = buildYouTubeCommentJob({
      videoId: "v1AC7xEk8CY",
      text: "Aula completa: https://exemplo.com/aula",
      at: "2026-12-10T12:05:00-03:00",
      now: new Date("2026-12-10T14:00:00Z"),
    });
    const jobDir = `/home/x/.local/state/diaria/yt-comment-jobs/${youtubeCommentJobName(job)}`;
    const { service } = buildYouTubeCommentUnits({ job, jobDir, root: "/home/x/diaria-studio", nodePath: "/usr/bin/node" });
    assert.ok(service.includes(`"/home/x/diaria-studio/scripts/youtube-post-comment.ts"`), service);
  });

  it("buildYouTubeCommentUnits não usa path.join/resolve do sistema (só posix.*)", () => {
    const body = functionBody(readFileSync(SRC, "utf8"), "buildYouTubeCommentUnits");
    const bare = [...body.matchAll(/(^|[^.\w])(join|resolve|normalize|relative)\(/g)].map((m) => m[2]);
    assert.deepEqual(bare, [], `chamada de path do sistema na unidade (use posix.*): ${bare.join(", ")}`);
  });
});

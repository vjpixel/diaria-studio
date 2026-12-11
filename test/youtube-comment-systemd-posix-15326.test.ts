/**
 * test/youtube-comment-systemd-posix-15326.test.ts (#15326)
 *
 * O argv do `systemd-run` que arma o comentário do YouTube roda no 300
 * (Linux), mas pode ser montado em qualquer máquina, inclusive nos testes
 * locais do Neo (Windows). Com `path.join`, o caminho do script saía
 * `\repo\scripts\youtube-post-comment.ts` no Windows e o caso do #15227
 * quebrava só lá; no CI (Linux) `path.join` e `path.posix.join` coincidem,
 * então um teste só de comportamento não pega a volta do bug.
 *
 * Por isso dois cortes: (1) o comportamento, com o caminho POSIX esperado;
 * (2) uma trava de fonte no corpo de `buildSystemdRunArgs`, que reprova
 * qualquer `join(` / `resolve(` sem o prefixo `posix.` — é o que discrimina
 * mesmo rodando no Linux. Simular o `path` do Windows em runtime não serve:
 * no Linux `path.posix === path`, e trocar `path.join` troca os dois.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSystemdRunArgs, buildYouTubeCommentJob, youtubeCommentJobName } from "../scripts/lib/diaria/youtube-comment.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "scripts", "lib", "diaria", "youtube-comment.ts");

/** Corpo de `buildSystemdRunArgs` no fonte (até o `}` de fechamento na coluna 0). */
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`export function ${name}(`);
  assert.ok(start >= 0, `${name} não encontrado em ${SRC}`);
  const end = src.indexOf("\n}\n", start);
  assert.ok(end > start, `fim de ${name} não encontrado`);
  return src.slice(start, end);
}

describe("#15326 argv do systemd-run com caminho POSIX", () => {
  it("o script do timer sai com barras normais", () => {
    const job = buildYouTubeCommentJob({
      videoId: "v1AC7xEk8CY",
      text: "Aula completa: https://exemplo.com/aula",
      at: "2026-12-10T12:05:00-03:00",
      now: new Date("2026-12-10T14:00:00Z"),
    });
    const jobDir = `/home/x/.local/state/diaria/yt-comment-jobs/${youtubeCommentJobName(job)}`;
    const args = buildSystemdRunArgs({ job, jobDir, root: "/home/x/diaria-studio", nodePath: "/usr/bin/node" });
    const script = args.find((a) => a.endsWith("youtube-post-comment.ts"));
    assert.equal(script, "/home/x/diaria-studio/scripts/youtube-post-comment.ts");
    assert.ok(!args.some((a) => a.includes("\\")), `argv com barra invertida: ${JSON.stringify(args)}`);
  });

  it("buildSystemdRunArgs não usa path.join/resolve do sistema (só posix.*)", () => {
    const body = functionBody(readFileSync(SRC, "utf8"), "buildSystemdRunArgs");
    const bare = [...body.matchAll(/(^|[^.\w])(join|resolve|normalize|relative)\(/g)].map((m) => m[2]);
    assert.deepEqual(bare, [], `chamada de path do sistema no argv do systemd-run (use posix.*): ${bare.join(", ")}`);
  });
});

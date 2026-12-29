/**
 * test/youtube-comment-timer-17802.test.ts (#17802)
 *
 * Antes: `systemd-run --user` criava a unidade em tmpfs e o comentário sumia se
 * o 300 reiniciasse antes do horário. `systemctl`, rede, fila, e-mail, alarme e
 * relógio são falsos: nada arma timer, comenta ou avisa de verdade.
 *
 * Formas das respostas falsas da YouTube Data API (só os campos lidos):
 * - `commentThreads.list` (`kind`, `items[]`):
 *   https://developers.google.com/youtube/v3/docs/commentThreads/list
 * - `commentThreads.insert` devolve o `commentThread` criado (`id`):
 *   https://developers.google.com/youtube/v3/docs/commentThreads/insert
 * - `snippet.topLevelComment` é um `comment` (`snippet.textOriginal`, `snippet.authorChannelId.value`):
 *   https://developers.google.com/youtube/v3/docs/commentThreads
 *   https://developers.google.com/youtube/v3/docs/comments
 * - `channels.list` (`items[].id`):
 *   https://developers.google.com/youtube/v3/docs/channels/list
 *   https://developers.google.com/youtube/v3/docs/channels
 * - `videos.list` (`items[].id`, `items[].status.privacyStatus`):
 *   https://developers.google.com/youtube/v3/docs/videos/list
 *   https://developers.google.com/youtube/v3/docs/videos
 * A documentação não especifica se `items` vem na listagem de um vídeo sem
 * comentário, e não há captura real desse caso.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { main, takeCommentClaim, youtubeCommentNotify, type YouTubeCommentCliDeps } from "../scripts/youtube-post-comment.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = Date.parse("2030-10-15T12:00:00Z");
const AT = "2030-10-15T12:00:00-03:00"; // 15:00Z
const AT_MS = Date.parse(AT);
const VIDEO = "v1AC7xEk8CY";
const CHANNEL = "UCcanal";
const TEXT = "Aula completa: https://exemplo.invalid/aula";
const UNIT = `diaria-yt-comment-${VIDEO}-20301015-150000Z`;
const HOUR = 3_600_000;

interface Harness {
  deps: YouTubeCommentCliDeps;
  clock: { now: number };
  /** Comentários que o canal tem no vídeo (o insert falso acrescenta). */
  comments: string[];
  inserts: number;
  public: boolean;
  delivery: { queue: boolean; email: boolean; issue: boolean };
  notices: Array<{ severity: string; fingerprint: string }>;
  pins: number;
  systemctl: string[];
  logs: string[];
  textFile: string;
  jobDir: string;
}

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "diaria-ytc-"));
  const h = {
    clock: { now: NOW }, comments: [] as string[], inserts: 0, public: true,
    delivery: { queue: true, email: true, issue: true }, notices: [] as Harness["notices"], pins: 0,
    systemctl: [] as string[], logs: [] as string[], textFile: join(tmp, "texto.txt"),
    jobDir: join(tmp, "jobs", UNIT.slice("diaria-".length)),
  } as Harness;
  writeFileSync(h.textFile, TEXT);
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  h.deps = {
    root: ROOT,
    platform: "linux",
    jobsRoot: join(tmp, "jobs"),
    unitsDir: join(tmp, "units"),
    stampDir: join(tmp, "stamps"),
    nodePath: "/opt/node/bin/node",
    path: "/usr/bin",
    log: (l) => void h.logs.push(l),
    now: () => new Date(h.clock.now),
    sleep: async (ms) => void (h.clock.now += ms),
    systemctl: (args) => (h.systemctl.push(args.join(" ")), { ok: true }),
    lingerEnabled: () => true,
    pid: 100,
    bootId: () => "boot-a",
    pidAlive: () => false,
    loadEnv: () => {},
    env: { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s", YOUTUBE_REFRESH_TOKEN: "r", YOUTUBE_CHANNEL_ID: CHANNEL },
    fetch: (async (url: string, init?: { method?: string; body?: unknown }) => {
      const u = String(url);
      if (u.includes("oauth2")) return json({ access_token: "t" });
      if (u.includes("/channels")) return json({ items: [{ id: CHANNEL }] });
      if (u.includes("/videos")) return json({ items: [{ id: VIDEO, status: { privacyStatus: h.public ? "public" : "private" } }] });
      if (init?.method === "POST") {
        h.inserts++;
        h.comments.push(TEXT);
        return json({ id: "Ugx-novo" });
      }
      return json({ kind: "youtube#commentThreadListResponse", items: h.comments.map((t) => ({ id: "Ugx-velho", snippet: { topLevelComment: { snippet: { textOriginal: t, authorChannelId: { value: CHANNEL } } } } })) });
    }) as YouTubeCommentCliDeps["fetch"],
    enqueuePin: async () => (h.pins++, h.delivery.queue ? { ok: true, action: "created" as const } : { ok: false, error: "disco" }),
    sendEmail: async () => ({ ok: h.delivery.email }),
    notify: async (n) => (h.notices.push(n), { ok: h.delivery.issue }),
  };
  const log = console.log;
  console.log = () => {};
  try {
    await fn(h);
  } finally {
    console.log = log;
    rmSync(tmp, { recursive: true, force: true });
  }
}

const arm = (h: Harness) => main(["--video", VIDEO, "--text-file", h.textFile, "--at", AT], h.deps);
const run = (h: Harness) => main(["--run", "--job", h.jobDir], h.deps);
const units = (h: Harness) => (existsSync(h.deps.unitsDir) ? readdirSync(h.deps.unitsDir).sort() : []);
const claim = (h: Harness, body: string) => writeFileSync(join(h.jobDir, "claimed"), body);

describe("#17802: armar", () => {
  it("unidades em disco, enable e Persistent=true (sobrevivem ao reboot)", async () => {
    await withHarness(async (h) => {
      assert.equal(await arm(h), 0);
      assert.deepEqual(units(h), [`${UNIT}.service`, `${UNIT}.timer`]);
      const timer = readFileSync(join(h.deps.unitsDir, `${UNIT}.timer`), "utf8");
      assert.match(timer, /^OnCalendar=2030-10-15 15:00:00 UTC$/m);
      assert.match(timer, /^Persistent=true$/m);
      assert.match(timer, /^OnStartupSec=2min$/m);
      assert.match(timer, /^WantedBy=timers\.target$/m);
      assert.deepEqual(h.systemctl, ["daemon-reload", `enable --now ${UNIT}.timer`]);
      assert.ok(existsSync(join(h.jobDir, "job.json")));
    });
  });

  it("2º armar do mesmo vídeo e horário é recusado; --dry-run não grava nada", async () => {
    await withHarness(async (h) => {
      assert.equal(await main(["--video", VIDEO, "--text-file", h.textFile, "--at", AT, "--dry-run"], h.deps), 0);
      assert.deepEqual([units(h), h.systemctl, existsSync(h.jobDir)], [[], [], false]);
      assert.equal(await arm(h), 0);
      assert.equal(await arm(h), 1);
    });
  });

  it("--cancel desarma e apaga; recusa com o comentário em execução", async () => {
    await withHarness(async (h) => {
      await arm(h);
      claim(h, JSON.stringify({ pid: 42, boot: "boot-a" }));
      h.deps.pidAlive = () => true;
      assert.equal(await main(["--cancel", "--job", h.jobDir], h.deps), 1);
      assert.equal(units(h).length, 2);
      h.deps.pidAlive = () => false;
      assert.equal(await main(["--cancel", "--job", h.jobDir], h.deps), 0);
      assert.deepEqual([units(h), existsSync(h.jobDir)], [[], false]);
    });
  });
});

describe("#17802: rodar", () => {
  it("disparo do boot antes da hora não comenta nem desarma", async () => {
    await withHarness(async (h) => {
      await arm(h);
      assert.equal(await run(h), 0);
      assert.deepEqual([h.inserts, units(h).length, h.clock.now], [0, 2, NOW]);
    });
  });

  it("na hora comenta uma vez, pede a fixação e limpa unidades e job", async () => {
    await withHarness(async (h) => {
      await arm(h);
      h.clock.now = AT_MS;
      assert.equal(await run(h), 0);
      assert.deepEqual([h.inserts, h.pins, units(h), existsSync(h.jobDir)], [1, 1, [], false]);
    });
  });

  it("300 ligado dias depois: comenta assim mesmo, com janela nova de tentativas", async () => {
    await withHarness(async (h) => {
      await arm(h);
      h.clock.now = AT_MS + 72 * HOUR;
      h.public = false;
      const sleep = h.deps.sleep;
      h.deps.sleep = async (ms) => {
        await sleep(ms);
        h.public = true; // a 1ª tentativa falha; sem janela nova não haveria 2ª
      };
      assert.equal(await run(h), 0);
      assert.deepEqual([h.inserts, h.notices.length], [1, 0]);
    });
  });

  it("atrasado e já comentado: não comenta de novo", async () => {
    await withHarness(async (h) => {
      await arm(h);
      h.comments.push(TEXT);
      h.clock.now = AT_MS + 2 * HOUR;
      assert.equal(await run(h), 0);
      assert.deepEqual([h.inserts, h.pins], [0, 1]);
    });
  });

  it("aviso que não chegou mantém job e unidades; o próximo boot reentrega sem comentar de novo", async () => {
    await withHarness(async (h) => {
      await arm(h);
      h.delivery = { queue: false, email: false, issue: false };
      h.clock.now = AT_MS;
      assert.equal(await run(h), 0);
      assert.deepEqual([h.inserts, units(h).length, existsSync(h.jobDir)], [1, 2, true]);
      // o comentário saiu da 1ª página da listagem: o registro local segura a repetição
      h.comments.length = 0;
      h.delivery.queue = true;
      assert.equal(await run(h), 0);
      assert.deepEqual([h.inserts, h.pins, units(h), existsSync(h.jobDir)], [1, 2, [], false]);
    });
  });

  it("falha da postagem: alarme urgente, exit 1, unidades removidas", async () => {
    await withHarness(async (h) => {
      await arm(h);
      h.public = false;
      h.clock.now = AT_MS;
      assert.equal(await run(h), 1);
      assert.deepEqual(h.notices.map((n) => [n.severity, n.fingerprint]), [["urgente", `${VIDEO}:failed`]]);
      assert.deepEqual([units(h), existsSync(h.jobDir)], [[], false]);
    });
  });

  it("2º --run com o dono vivo não comenta; dono morto (outro boot) assume", async () => {
    await withHarness(async (h) => {
      await arm(h);
      claim(h, JSON.stringify({ pid: 42, boot: "boot-a" }));
      h.deps.pidAlive = () => true;
      h.clock.now = AT_MS;
      assert.equal(await run(h), 0);
      assert.deepEqual([h.inserts, units(h).length], [0, 2]);
      h.deps.bootId = () => "boot-b";
      assert.equal(await run(h), 0);
      assert.equal(h.inserts, 1);
    });
  });

  it("claimed vazio e recente é dono gravando, não dono morto", async () => {
    await withHarness(async (h) => {
      await arm(h);
      claim(h, "");
      h.clock.now = AT_MS;
      utimesSync(join(h.jobDir, "claimed"), new Date(AT_MS), new Date(AT_MS));
      assert.equal(await run(h), 0);
      assert.equal(h.inserts, 0);
    });
  });

  it("2º --run durante a limpeza não comenta nem reentrega", async () => {
    await withHarness(async (h) => {
      await arm(h);
      h.clock.now = AT_MS;
      let second: number | undefined;
      h.deps.removeTree = () => {
        assert.equal(existsSync(h.jobDir), false, "a pasta sai do nome do job antes do rm");
        second = 1;
      };
      assert.equal(await run(h), 0);
      assert.equal(second, 1);
      assert.equal(await run(h), 1);
      assert.equal(h.inserts, 1);
    });
  });

  it("job.json ilegível com unidade em disco: alarma e desarma, sem comentar", async () => {
    await withHarness(async (h) => {
      await arm(h);
      writeFileSync(join(h.jobDir, "job.json"), "{");
      h.clock.now = AT_MS;
      assert.equal(await run(h), 1);
      assert.deepEqual([h.inserts, units(h), h.notices.length], [0, [], 1]);
    });
  });

  it("exceção no meio do --run vira alarme urgente", async () => {
    await withHarness(async (h) => {
      await arm(h);
      h.clock.now = AT_MS;
      h.deps.loadEnv = () => {
        throw new Error("env quebrado");
      };
      assert.equal(await run(h), 1);
      assert.deepEqual(h.notices.map((n) => n.severity), ["urgente"]);
      assert.match(h.notices[0].fingerprint, /:excecao$/);
    });
  });

  it("job armado pelo código antigo (sem arquivo de unidade) roda, comenta e apaga a pasta", async () => {
    await withHarness(async (h) => {
      mkdirSync(h.jobDir, { recursive: true });
      writeFileSync(join(h.jobDir, "job.json"), JSON.stringify({ version: 1, video_id: VIDEO, text: TEXT, at: new Date(AT_MS).toISOString(), deadline: new Date(AT_MS + HOUR).toISOString(), created_at: new Date(NOW).toISOString() }));
      h.clock.now = AT_MS;
      assert.equal(await run(h), 0);
      assert.deepEqual([h.inserts, h.systemctl, existsSync(h.jobDir)], [1, [], false]);
    });
  });

  it("gh fora: alarme que saiu só por e-mail conta como entregue e o timer sai", async () => {
    await withHarness(async (h) => {
      h.deps.notify = youtubeCommentNotify(async () => ({ severity: "urgente", emailPolicy: "urgent_only", emailSent: true, issue: { issueNumber: null, url: null, action: "failed", error: "gh fora" } }) as never);
      await arm(h);
      h.public = false;
      h.clock.now = AT_MS;
      assert.equal(await run(h), 1);
      assert.deepEqual([units(h), existsSync(h.jobDir)], [[], false]);
    });
  });

  it("sem e-mail e sem issue o aviso não conta como entregue", async () => {
    const notify = youtubeCommentNotify(async () => ({ severity: "urgente", emailPolicy: "urgent_only", emailSent: false, issue: { issueNumber: null, url: null, action: "failed", error: "gh fora" } }) as never);
    assert.deepEqual(await notify({ severity: "urgente", fingerprint: "f", subject: "s", body: "b" }), { ok: false, error: "gh fora" });
  });

  it("exceção com alarme entregue fecha o job e tira as unidades; sem entrega, ficam", async () => {
    for (const delivered of [true, false]) {
      await withHarness(async (h) => {
        await arm(h);
        h.delivery.issue = delivered;
        h.clock.now = AT_MS;
        h.deps.loadEnv = () => {
          throw new Error("env quebrado");
        };
        assert.equal(await run(h), 1);
        assert.deepEqual([units(h).length, existsSync(join(h.jobDir, "closed"))], delivered ? [0, true] : [2, false]);
      });
    }
  });

  it("listagem 200: vazia publica; ilegível ou incompleta espera e nunca posta em cima", async () => {
    const KIND = "youtube#commentThreadListResponse";
    const cases: Array<[string, number]> = [
      [JSON.stringify({ kind: KIND, pageInfo: { totalResults: 0 } }), 1],
      [JSON.stringify({ kind: KIND, items: [] }), 1],
      [JSON.stringify({ kind: KIND, pageInfo: { totalResults: 3 } }), 0],
      [JSON.stringify({ kind: KIND, items: "x" }), 0],
      ["{}", 0],
      ["<html>", 0],
    ];
    for (const [body, inserts] of cases) {
      await withHarness(async (h) => {
        await arm(h);
        const real = h.deps.fetch;
        h.deps.fetch = (async (url: string, init?: RequestInit) =>
          String(url).includes("/commentThreads") && !init?.method ? new Response(body, { status: 200 }) : real(url, init as never)) as YouTubeCommentCliDeps["fetch"];
        h.clock.now = AT_MS;
        assert.equal(await run(h), inserts ? 0 : 1, body);
        assert.equal(h.inserts, inserts, body);
      });
    }
  });

  it("--run-now recusa enquanto o timer do mesmo vídeo está comentando", async () => {
    await withHarness(async (h) => {
      await arm(h);
      claim(h, JSON.stringify({ pid: 42, boot: "boot-a" }));
      h.deps.pidAlive = () => true;
      const runNow = () => main(["--video", VIDEO, "--text-file", h.textFile, "--run-now"], h.deps);
      assert.equal(await runNow(), 1);
      assert.equal(h.inserts, 0);
      h.deps.pidAlive = () => false;
      assert.equal(await runNow(), 0);
      assert.equal(h.inserts, 1);
    });
  });

  it("dois --run assumindo o mesmo dono morto: só um prossegue", async () => {
    await withHarness(async (h) => {
      await arm(h);
      claim(h, JSON.stringify({ pid: 42, boot: "boot-a" }));
      const base = { bootId: () => "boot-a", now: h.deps.now };
      let second: boolean | undefined;
      // O 2º assume por inteiro enquanto o 1º ainda está julgando o dono.
      const first = takeCommentClaim(h.jobDir, {
        ...base,
        pid: 100,
        pidAlive: () => {
          second = takeCommentClaim(h.jobDir, { ...base, pid: 200, pidAlive: () => false });
          return false;
        },
      });
      assert.deepEqual([first, second], [false, true]);
      assert.equal(JSON.parse(readFileSync(join(h.jobDir, "claimed"), "utf8")).pid, 200);
    });
  });
});

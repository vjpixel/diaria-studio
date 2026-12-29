/**
 * test/one-shot-timer-17717.test.ts (#17717)
 *
 * Antes: o one-shot do `/diaria-publica-agy` era um `systemd-run` à mão, sem
 * alarme, sem retry e perdido no reboot (unidade transitória em tmpfs).
 *
 * `systemctl`, processo filho e alarme são injetados: nada arma timer real,
 * manda e-mail ou abre issue. Relógio fixo.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { main, runChild, type OneShotCliDeps } from "../scripts/one-shot-timer.ts";
import { parseOneShotCommand, hasIncompleteSend, claimOwnerAlive, ONE_SHOT_CHILD_TIMEOUT_MS, ONE_SHOT_WINDOW_MS, ONE_SHOT_CLAIM_FILE, type ChildResult } from "../scripts/lib/diaria/one-shot-timer.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = Date.parse("2030-10-15T12:00:00Z");
const AT = "2030-10-15T12:00:00-03:00"; // 15:00Z
const AT_MS = Date.parse(AT);
const CMD = ["npx", "tsx", "scripts/publish-shorts.ts", "301015", "--only", "x", "--publish", "--confirm-publish", "301015"];
const UNIT = "diaria-oneshot-301015-x-20301015-150000Z";

interface Harness {
  deps: OneShotCliDeps;
  clock: { now: number };
  ran: string[][];
  alarms: Array<{ fingerprint: string; subject: string; body: string }>;
  systemctl: string[];
  logs: string[];
  jobDir: string;
}

async function withHarness(fn: (h: Harness) => Promise<void>, over: { results?: ChildResult[]; delivered?: boolean } = {}): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "diaria-oneshot-"));
  const results = [...(over.results ?? [{ started: true, code: 0 }])];
  const h = { clock: { now: NOW }, ran: [] as string[][], alarms: [] as Harness["alarms"], systemctl: [] as string[], logs: [] as string[], jobDir: join(tmp, "jobs", UNIT) } as Harness;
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
    systemctl: (args) => {
      h.systemctl.push(args.join(" "));
      return { ok: true };
    },
    lingerEnabled: () => true,
    pid: 100,
    bootId: () => "boot-a",
    pidAlive: () => false,
    run: (command) => {
      h.ran.push(command);
      return results.shift() ?? { started: true, code: 0 };
    },
    alarm: async (a) => {
      h.alarms.push(a);
      return over.delivered ?? true;
    },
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

const arm = (h: Harness, extra: string[] = [], cmd: string[] = CMD) =>
  main(["--name", "301015-x", "--at", AT, ...extra, "--", ...cmd], h.deps);
const run = (h: Harness) => main(["--run", "--job", h.jobDir], h.deps);
const units = (h: Harness) => (existsSync(h.deps.unitsDir) ? readdirSync(h.deps.unitsDir).sort() : []);

describe("#17717: armar", () => {
  it("grava unidades em disco (sobrevivem ao reboot), sem o comando nelas, e ativa o timer", async () => {
    await withHarness(async (h) => {
      assert.equal(await arm(h), 0);
      assert.deepEqual(units(h), [`${UNIT}.service`, `${UNIT}.timer`]);
      const timer = readFileSync(join(h.deps.unitsDir, `${UNIT}.timer`), "utf8");
      assert.match(timer, /^OnCalendar=2030-10-15 15:00:00 UTC$/m);
      assert.match(timer, /^Persistent=true$/m);
      assert.match(timer, /^OnStartupSec=2min$/m);
      assert.match(timer, /^WantedBy=timers\.target$/m);
      const service = readFileSync(join(h.deps.unitsDir, `${UNIT}.service`), "utf8");
      assert.match(service, /one-shot-timer\.ts" "--run" "--job"/);
      assert.doesNotMatch(service, /publish-shorts|EnvironmentFile/);
      assert.deepEqual(h.systemctl, ["daemon-reload", `enable --now ${UNIT}.timer`]);
      assert.deepEqual(JSON.parse(readFileSync(join(h.jobDir, "job.json"), "utf8")).command, CMD.slice(2));
    });
  });

  it("--dry-run não arma nada; a flag do comando agendado depois de -- não conta", async () => {
    await withHarness(async (h) => {
      assert.equal(await arm(h, ["--dry-run"]), 0);
      assert.deepEqual([units(h), h.systemctl, existsSync(h.jobDir)], [[], [], false]);
      assert.equal(await arm(h, [], [...CMD, "--dry-run"]), 0);
      assert.ok(existsSync(h.jobDir), "o --dry-run do comando não é ensaio do timer");
    });
  });

  it("fora do Linux recusa com o comando e o horário", async () => {
    await withHarness(async (h) => {
      h.deps.platform = "win32";
      assert.equal(await arm(h), 2);
      assert.match(h.logs.join("\n"), new RegExp(`${AT.replace("+", "\\+")}: npx tsx scripts/publish-shorts\\.ts`));
      assert.deepEqual(units(h), []);
    });
  });

  it("systemctl que falha desfaz tudo", async () => {
    await withHarness(async (h) => {
      h.deps.systemctl = (args) => (args[0] === "enable" ? { ok: false, error: "sem bus" } : { ok: true });
      assert.equal(await arm(h), 1);
      assert.deepEqual([units(h), existsSync(h.jobDir)], [[], false]);
    });
  });

  it("só npx tsx scripts/... do checkout, sem credencial em argumento", () => {
    for (const bad of [
      ["rm", "-rf", "x"],
      ["npx", "tsx", "-e", "1"],
      ["npx", "tsx", "scripts/../test/x.ts"],
      ["npx", "tsx", "scripts/nao-existe.ts"],
      ["npx", "tsx", "scripts/one-shot-timer.ts"],
      ["npx", "tsx", "scripts/publish-shorts.ts", "--api-key=abc"],
      ["/diaria-publica"],
    ]) {
      assert.equal(parseOneShotCommand(bad, ROOT).ok, false, bad.join(" "));
    }
    assert.equal(parseOneShotCommand(CMD, ROOT).ok, true);
  });
});

describe("#17717: rodar", () => {
  it("antes da hora não faz nada; na hora roda uma vez e limpa", async () => {
    await withHarness(async (h) => {
      await arm(h);
      assert.equal(await run(h), 0);
      assert.equal(h.ran.length, 0);
      h.clock.now = AT_MS;
      assert.equal(await run(h), 0);
      assert.deepEqual(h.ran, [CMD.slice(2)]);
      assert.deepEqual([units(h), existsSync(h.jobDir), h.alarms.length], [[], false, 0]);
      assert.equal(await run(h), 0, "disparo repetido depois de concluído não vira erro nem execução");
      assert.equal(h.ran.length, 1);
    });
  });

  it("comando que iniciou e falhou NÃO é repetido: alarma e desarma", async () => {
    await withHarness(
      async (h) => {
        await arm(h);
        h.clock.now = AT_MS;
        assert.equal(await run(h), 0);
        assert.equal(await run(h), 0);
        assert.equal(h.ran.length, 1);
        assert.deepEqual(h.alarms.map((a) => a.fingerprint), [`${UNIT}:falhou`]);
        assert.match(h.alarms[0].body, /pode ter publicado/);
        assert.deepEqual(units(h), []);
        assert.ok(existsSync(h.jobDir), "o job fica para o editor conferir");
      },
      { results: [{ started: true, code: 1 }] },
    );
  });

  it("exit 0 sem tudo ter saído alarma e não dá o envio por feito", async () => {
    for (const k of ["unknown", "skipped", "pending", "buffer", "guided", "failed", "chave_nova"]) {
      assert.equal(hasIncompleteSend(JSON.stringify({ summary: { published: 1, [k]: 1 } }, null, 2)), true, k);
    }
    assert.equal(hasIncompleteSend(JSON.stringify({ summary: { published: 1, scheduled: 2, unknown: 0, skipped: 0, guided: 0 } }, null, 2)), false);
    assert.equal(hasIncompleteSend("saída sem summary", ["scripts/publish-facebook.ts"]), true); // #17820
    assert.equal(hasIncompleteSend("saída sem summary", ["scripts/publish-shorts.ts", "--edition", "261229", "--publish"]), true);
    assert.equal(hasIncompleteSend("ok", ["scripts/clarice-envio-run.ts"]), false);
    assert.equal(hasIncompleteSend("{}", ["scripts/publish-shorts.ts", "--corte", "x", "--cancel"]), false);
    await withHarness(
      async (h) => {
        await arm(h);
        h.clock.now = AT_MS;
        assert.equal(await run(h), 0);
        assert.deepEqual(h.alarms.map((a) => a.fingerprint), [`${UNIT}:envio-incompleto`]);
      },
      { results: [{ started: true, code: 0, unconfirmed: true }] },
    );
  });

  it("processo que nem nasceu é tentado de novo", async () => {
    await withHarness(
      async (h) => {
        await arm(h);
        h.clock.now = AT_MS;
        assert.equal(await run(h), 0);
        assert.equal(h.ran.length, 2);
        assert.equal(h.alarms.length, 0);
      },
      { results: [{ started: false, code: null, error: "EAGAIN" }] },
    );
  });

  it("nunca nasce: desiste no fim da janela e alarma", async () => {
    await withHarness(
      async (h) => {
        await arm(h);
        h.clock.now = AT_MS;
        assert.equal(await run(h), 0);
        assert.deepEqual(h.alarms.map((a) => a.fingerprint), [`${UNIT}:nao-iniciou`]);
        assert.ok(h.clock.now <= AT_MS + 3_600_000);
      },
      { results: Array.from({ length: 20 }, () => ({ started: false, code: null })) },
    );
  });

  it("reboot no meio da execução (marca sem desfecho): não repete, alarma", async () => {
    await withHarness(async (h) => {
      await arm(h);
      mkdirSync(h.jobDir, { recursive: true });
      writeFileSync(join(h.jobDir, ONE_SHOT_CLAIM_FILE), "x");
      h.clock.now = AT_MS + 120_000;
      assert.equal(await run(h), 0);
      assert.equal(h.ran.length, 0);
      assert.deepEqual(h.alarms.map((a) => a.fingerprint), [`${UNIT}:desfecho-desconhecido`]);
    });
  });

  it("boot depois da janela: não executa, alarma com o comando", async () => {
    await withHarness(async (h) => {
      await arm(h);
      h.clock.now = AT_MS + 2 * 3_600_000;
      assert.equal(await run(h), 0);
      assert.equal(h.ran.length, 0);
      assert.match(h.alarms[0].body, /npx tsx scripts\/publish-shorts\.ts 301015/);
    });
  });

  it("alarme não entregue: repete poucas vezes, sai 1 e mantém as unidades, sem re-executar", async () => {
    await withHarness(
      async (h) => {
        await arm(h);
        h.clock.now = AT_MS;
        assert.equal(await run(h), 1);
        assert.equal(h.alarms.length, 3);
        assert.equal(h.clock.now, AT_MS + 2 * 300_000);
        assert.equal(units(h).length, 2);
        assert.equal(await run(h), 1);
        assert.equal(h.ran.length, 1);
      },
      { results: [{ started: true, code: 1 }], delivered: false },
    );
  });

  it("alarme que entra na 2ª tentativa fecha o job", async () => {
    await withHarness(
      async (h) => {
        await arm(h);
        h.clock.now = AT_MS;
        let calls = 0;
        h.deps.alarm = async () => ++calls > 1;
        assert.equal(await run(h), 0);
        assert.deepEqual([calls, units(h)], [2, []]);
      },
      { results: [{ started: true, code: 1 }] },
    );
  });

  it("filho morto pelo teto de tempo: alarma desfecho desconhecido, sem repetir", async () => {
    await withHarness(
      async (h) => {
        await arm(h);
        assert.match(readFileSync(join(h.deps.unitsDir, `${UNIT}.service`), "utf8"), /^TimeoutStartSec=4h\nKillMode=control-group$/m);
        h.clock.now = AT_MS;
        assert.equal(await run(h), 0);
        assert.equal(h.ran.length, 1);
        assert.deepEqual(h.alarms.map((a) => a.fingerprint), [`${UNIT}:tempo-esgotado`]);
        assert.match(h.alarms[0].body, /não se sabe o que saiu/);
      },
      { results: [{ started: true, code: null, timedOut: true }] },
    );
  });

  it("runChild passa o teto ao spawn e reconhece o ETIMEDOUT", () => {
    let options: { timeout?: number; killSignal?: string } = {};
    const fake = ((_cmd: string, _args: string[], o: typeof options) => {
      options = o;
      return { pid: 7, status: null, stdout: "", error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }) };
    }) as unknown as Parameters<typeof runChild>[2];
    const r = runChild(ROOT, ["scripts/publish-shorts.ts"], fake);
    assert.deepEqual([r.started, r.timedOut], [true, true]);
    assert.deepEqual([options.timeout, options.killSignal], [ONE_SHOT_CHILD_TIMEOUT_MS, "SIGKILL"]);
    assert.ok(ONE_SHOT_CHILD_TIMEOUT_MS > ONE_SHOT_WINDOW_MS);
  });

  it("flag desconhecida não arma nem roda (#16789)", async () => {
    await withHarness(async (h) => {
      assert.equal(await main(["--name", "x", "--att", AT, "--", ...CMD], h.deps), 2);
      assert.equal(existsSync(h.deps.unitsDir) ? units(h).length : 0, 0);
      assert.equal(h.ran.length, 0);
    });
  });

  it("2º --run com o dono vivo não alarma nem desarma", async () => {
    await withHarness(async (h) => {
      await arm(h);
      writeFileSync(join(h.jobDir, ONE_SHOT_CLAIM_FILE), JSON.stringify({ pid: 42, boot: "boot-a" }));
      h.deps.pidAlive = (pid) => pid === 42;
      h.clock.now = AT_MS;
      assert.equal(await run(h), 0);
      assert.deepEqual([h.ran.length, h.alarms.length, units(h).length], [0, 0, 2]);
      // mesmo PID vivo, outro boot: é reaproveitamento de PID, não o dono
      h.deps.bootId = () => "boot-b";
      assert.equal(claimOwnerAlive(h.jobDir, h.deps), false);
      assert.equal(await run(h), 0);
      assert.deepEqual(h.alarms.map((a) => a.fingerprint), [`${UNIT}:desfecho-desconhecido`]);
    });
  });

  it("--cancel recusa com o comando em execução e avisa se ele foi interrompido", async () => {
    await withHarness(async (h) => {
      await arm(h);
      writeFileSync(join(h.jobDir, ONE_SHOT_CLAIM_FILE), JSON.stringify({ pid: 42, boot: "boot-a" }));
      h.deps.pidAlive = () => true;
      assert.equal(await main(["--cancel", "--job", h.jobDir], h.deps), 1);
      assert.match(h.logs.join("\n"), /nada foi cancelado/);
      assert.deepEqual([units(h).length, existsSync(h.jobDir)], [2, true]);
      h.deps.pidAlive = () => false;
      assert.equal(await main(["--cancel", "--job", h.jobDir], h.deps), 0);
      assert.match(h.logs.join("\n"), /confira o que saiu/);
      assert.equal(existsSync(h.jobDir), false);
    });
  });

  it("job.json adulterado não executa nada", async () => {
    await withHarness(async (h) => {
      await arm(h);
      const path = join(h.jobDir, "job.json");
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), command: ["-e", "1"] }));
      h.clock.now = AT_MS;
      assert.equal(await run(h), 0);
      assert.equal(h.ran.length, 0);
      assert.equal(h.alarms.length, 1);
    });
  });

  it("--cancel desarma e apaga o job", async () => {
    await withHarness(async (h) => {
      await arm(h);
      assert.equal(await main(["--cancel", "--job", h.jobDir], h.deps), 0);
      assert.deepEqual([units(h), existsSync(h.jobDir)], [[], false]);
    });
  });

  it("#17802: `total` do summary não é envio incompleto; `draft` é", () => {
    const out = (summary: object) => JSON.stringify({ summary }, null, 2);
    assert.equal(hasIncompleteSend(out({ total: 3, draft: 0, scheduled: 3, failed: 0, send_unknown: 0 })), false);
    assert.equal(hasIncompleteSend(out({ total: 3, draft: 1, scheduled: 2, failed: 0, send_unknown: 0 })), true);
    assert.equal(hasIncompleteSend(out({ rescheduled: 2, skipped: 0, failed: 0 })), false);
  });

  it("#17863: send_unknown de rodada anterior em destino pedido é envio incompleto; de destino não pedido, não", () => {
    const cmd = ["scripts/publish-shorts.ts", "261229", "--publish", "--only", "instagram"];
    const out = (sendUnknown: string[], destinations: string[]) =>
      JSON.stringify(
        {
          dry_run: false,
          items: destinations.map((destination) => ({ destination, mode: "api", action: "skip_done" })),
          results: [],
          summary: { published: 0, scheduled: 0, failed: 0, unknown: 0, skipped: 0 },
          send_unknown: sendUnknown,
        },
        null,
        2,
      ) + "\n";
    assert.equal(hasIncompleteSend(out(["instagram"], ["instagram"]), cmd), true);
    assert.equal(hasIncompleteSend(`linha solta antes\n${out(["instagram"], ["instagram"])}`, cmd), true);
    assert.equal(hasIncompleteSend(out(["facebook:diaria"], ["instagram"]), cmd), false);
    assert.equal(hasIncompleteSend(out([], ["instagram"]), cmd), false);
    // saída ilegível com ambíguo: não dá para saber de quem é, não vira sucesso
    assert.equal(hasIncompleteSend(out(["facebook:diaria"], ["instagram"]).slice(0, -3), cmd), true);
  });

  it("#17802: claimed vazio e recente é dono gravando; vazio antigo é dono morto", async () => {
    await withHarness(async (h) => {
      await arm(h);
      const path = join(h.jobDir, ONE_SHOT_CLAIM_FILE);
      writeFileSync(path, "");
      h.clock.now = AT_MS;
      utimesSync(path, new Date(AT_MS), new Date(AT_MS));
      assert.equal(await run(h), 0);
      assert.deepEqual([h.ran.length, h.alarms.length, units(h).length], [0, 0, 2]);
      h.clock.now = AT_MS + 120_000;
      assert.equal(await run(h), 0);
      assert.deepEqual(h.alarms.map((a) => a.fingerprint), [`${UNIT}:desfecho-desconhecido`]);
    });
  });

  it("#17802: a limpeza tira a pasta do nome do job antes de apagar", async () => {
    await withHarness(async (h) => {
      await arm(h);
      h.clock.now = AT_MS;
      let seen = false;
      h.deps.removeTree = () => {
        seen = true;
        assert.equal(existsSync(h.jobDir), false);
      };
      assert.equal(await run(h), 0);
      assert.ok(seen);
      assert.equal(await run(h), 0);
      assert.equal(h.ran.length, 1);
    });
  });

  it("#17802: pasta que some entre a leitura e a marca não vira execução nem alarme", async () => {
    await withHarness(async (h) => {
      await arm(h);
      let calls = 0;
      h.deps.now = () => {
        // 2ª leitura do relógio = checagem do prazo, logo antes do `claimed`.
        if (++calls === 2) renameSync(h.jobDir, `${h.jobDir}.removendo`);
        return new Date(AT_MS);
      };
      assert.equal(await run(h), 0);
      assert.deepEqual([h.ran.length, h.alarms.length], [0, 0]);
    });
  });

  it("#17802: exceção no --run alarma em vez de derrubar o wrapper", async () => {
    await withHarness(async (h) => {
      await arm(h);
      h.clock.now = AT_MS;
      h.deps.run = () => {
        throw new Error("spawn quebrou");
      };
      assert.equal(await run(h), 0);
      assert.deepEqual(h.alarms.map((a) => a.fingerprint), [`${UNIT}:excecao`]);
      assert.deepEqual(units(h), []);
    });
  });
});

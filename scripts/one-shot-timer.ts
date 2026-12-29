#!/usr/bin/env node
/**
 * scripts/one-shot-timer.ts (#17717)
 *
 * Agenda um `npx tsx scripts/...` para rodar uma vez, num horário marcado, no
 * 300 (Linux, systemd --user), com alarme de falha e sobrevivendo a reboot.
 * Lógica e testes em `scripts/lib/diaria/one-shot-timer.ts`.
 *
 * Uso:
 *   npx tsx scripts/one-shot-timer.ts --name SLUG --at ISO [--dry-run] -- npx tsx scripts/x.ts [args]
 *     Arma o timer para `--at` (ISO com fuso). `--dry-run` só imprime o plano.
 *     Tudo depois de `--` é o comando agendado, inclusive as flags dele.
 *   npx tsx scripts/one-shot-timer.ts --cancel --job DIR
 *     Desarma e apaga o job. Recusa se o comando está em execução.
 *   npx tsx scripts/one-shot-timer.ts --run --job DIR
 *     O que o timer roda. Sucesso apaga unidades e job. Falha abre alarme
 *     `urgente` (issue + e-mail) e NÃO repete o comando; só há nova tentativa
 *     quando o processo nem chegou a iniciar. Sai 0 com o alarme entregue.
 *
 * Saída: 0 = armado, executado ou falha já alarmada; 1 = falhou sem aviso ou não armou; 2 = uso inválido ou máquina sem systemd.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRunValue, refuseDryRun, applyCliAction, type CliSpec } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { notifyEditor } from "./lib/editor-notify.ts";
import { sendPushNotification } from "./lib/push-notify.ts";
import { stageChildEnv } from "./lib/stage-child-env.ts";
import {
  ONE_SHOT_CHILD_TIMEOUT_MS,
  ONE_SHOT_CLAIM_FILE,
  ONE_SHOT_CLOSED_FILE,
  ONE_SHOT_JOB_FILE,
  claimOwnerAlive,
  armOneShot,
  defaultTimerHostDeps,
  failOneShotOnException,
  removeJobDir,
  buildOneShotJob,
  buildOneShotUnits,
  disarmOneShot,
  displayCommand,
  hasIncompleteSend,
  parseOneShotCommand,
  runOneShotJob,
  type ChildResult,
  type RunOneShotDeps,
  type TimerHostDeps,
} from "./lib/diaria/one-shot-timer.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface OneShotCliDeps extends RunOneShotDeps, TimerHostDeps {
  jobsRoot: string;
}

export function runChild(root: string, command: string[], spawn: typeof spawnSync = spawnSync): ChildResult {
  const [script, ...args] = command;
  // Sem chave no ambiente do filho: o script a lê do `.env` pelo preload (#16362).
  const r = spawn(process.execPath, ["--import", "tsx", join(root, script), ...args], {
    cwd: root,
    env: stageChildEnv(process.env, []),
    // stdout capturado para ver o `summary`; o teto folgado evita o ENOBUFS matar um envio.
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: ONE_SHOT_CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const stdout = String(r.stdout ?? "");
  if (stdout) process.stdout.write(stdout);
  return { started: Boolean(r.pid), code: r.status, unconfirmed: hasIncompleteSend(stdout, command), timedOut: (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT", ...(r.error ? { error: r.error.message } : {}) };
}

function defaultDeps(): OneShotCliDeps {
  const host = defaultTimerHostDeps();
  const { log } = host;
  return {
    ...host,
    root: ROOT,
    jobsRoot: join(homedir(), ".local", "state", "diaria", "oneshot-jobs"),
    run: (command) => runChild(ROOT, command),
    alarm: async (a) => {
      try {
        const res = await notifyEditor({ check: "one-shot-timer", family: "evento", severity: "urgente", ...a }, { cwd: ROOT });
        if (res.issue && res.issue.action !== "failed") return true;
      } catch (e) {
        log(`[aviso] alarme falhou: ${(e as Error).message}`);
      }
      const sent = await sendPushNotification({ subject: a.subject, body: a.body }, { platformConfigPath: join(ROOT, "platform.config.json") });
      return sent.ok;
    },
  };
}

const CLI_SPEC: CliSpec = {
  script: "scripts/one-shot-timer.ts",
  booleans: ["run", "cancel", "dry-run"],
  values: ["name", "at", "job"],
  errorExit: 2,
  usage: [
    "uso: npx tsx scripts/one-shot-timer.ts --name ID --at ISO [--dry-run] -- npx tsx scripts/SCRIPT.ts [args]",
    "     npx tsx scripts/one-shot-timer.ts --run --job DIR | --cancel --job DIR",
  ].join("\n"),
};

export async function main(argv: string[] = process.argv.slice(2), deps: OneShotCliDeps = defaultDeps()): Promise<number> {
  const split = argv.indexOf("--");
  const own = split === -1 ? argv : argv.slice(0, split);
  if (refuseDryRunValue(own, "one-shot-timer")) return 2; // #17711
  const cliExit = applyCliAction(own, CLI_SPEC, { out: deps.log, err: deps.log }); // #16789
  if (cliExit !== null) return cliExit;
  const { flags, values } = parseArgs(own);
  if (refuseDryRun(own, "one-shot-timer.ts", ["run", "cancel"], deps.log)) return 2; // #17292

  if (flags.has("run") || flags.has("cancel")) {
    const jobDir = values["job"];
    if (!jobDir) {
      deps.log("one-shot-timer: --run e --cancel exigem --job DIR");
      return 2;
    }
    if (flags.has("cancel")) {
      const dir = resolve(jobDir);
      if (!existsSync(join(dir, ONE_SHOT_JOB_FILE))) {
        deps.log(`one-shot-timer: ${dir} não tem job`);
        return 1;
      }
      const ran = existsSync(join(dir, ONE_SHOT_CLAIM_FILE)) && !existsSync(join(dir, ONE_SHOT_CLOSED_FILE));
      if (ran && claimOwnerAlive(dir, deps)) {
        deps.log(`one-shot-timer: ${basename(dir)} está em execução; nada foi cancelado. Para interromper: systemctl --user stop ${basename(dir)}.service (o que já saiu não volta)`);
        return 1;
      }
      if (ran) deps.log("[aviso] este job começou a rodar e não registrou desfecho: confira o que saiu");
      disarmOneShot(basename(dir), deps);
      removeJobDir(dir, deps);
      deps.log(`[ok] cancelado: ${basename(dir)}`);
      return 0;
    }
    try {
      loadProjectEnv(deps.root); // credenciais do alarme (e-mail)
      return await runOneShotJob(resolve(jobDir), deps);
    } catch (e) {
      return failOneShotOnException(resolve(jobDir), e, deps);
    }
  }

  const cmd = parseOneShotCommand(split === -1 ? [] : argv.slice(split + 1), deps.root);
  if (!cmd.ok) {
    deps.log(`one-shot-timer: ${cmd.error}`);
    return 2;
  }
  const built = buildOneShotJob({ name: values["name"] ?? "", at: values["at"] ?? "", command: cmd.command, now: deps.now() });
  if (!built.ok) {
    deps.log(`one-shot-timer: ${built.error}`);
    return 2;
  }
  const { job } = built;
  const jobDir = join(deps.jobsRoot, job.unit);
  const units = () => buildOneShotUnits({ job, jobDir, root: deps.root, nodePath: deps.nodePath, path: deps.path });
  if (flags.has("dry-run")) {
    console.log(JSON.stringify({ dry_run: true, job, job_dir: jobDir, units: units() }, null, 2));
    return 0;
  }
  if (deps.platform !== "linux") {
    deps.log(`one-shot-timer: o timer só é armado no 300 (Linux, systemd --user). Nada armado. Rode à mão em ${values["at"]}: ${displayCommand(cmd.command)}`);
    return 2;
  }
  const armed = armOneShot({ job, jobDir, units: units() }, deps);
  if (!armed.ok) {
    deps.log(`one-shot-timer: ${armed.error}. Rode à mão em ${values["at"]}: ${displayCommand(cmd.command)}`);
    return 1;
  }
  if (!deps.lingerEnabled()) deps.log("[aviso] linger desligado (`loginctl enable-linger`): depois de um reboot o timer só volta quando houver login");
  deps.log(`[ok] timer armado: ${job.unit} às ${job.at}; cancelar com --cancel --job ${jobDir}`);
  console.log(JSON.stringify({ armed: true, job, job_dir: jobDir, unit: job.unit }, null, 2));
  return 0;
}

if (isMainModule(import.meta.url)) {
  main().then((code) => process.exit(code));
}

/**
 * test/ci-install-ffmpeg-15101.test.ts (#15101)
 *
 * O passo "Install ffmpeg" do `ci.yml` era `sudo apt-get update && sudo
 * apt-get install -y ffmpeg` cru, sem teto: em 08/12/2026 travou duas vezes no
 * apt (37 e 45 min) e segurou o shard até alguém cancelar à mão. Este arquivo
 * trava as duas metades do conserto:
 *
 * 1. Workflows: todo passo de qualquer workflow que chame `apt-get` tem
 *    `timeout-minutes` próprio e curto, e o ffmpeg só é instalado pelo
 *    `scripts/ci-install-ffmpeg.sh` (nunca apt cru no `run:`).
 * 2. O script, executado de verdade com um `apt-get` falso no PATH: pula o apt
 *    quando o ffmpeg já existe, mata o comando que trava e tenta de novo, e
 *    desiste em tempo limitado com exit 1 quando o apt trava sempre.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, chmodSync, symlinkSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const WORKFLOWS_DIR = resolve(ROOT, ".github", "workflows");
const SCRIPT = resolve(ROOT, "scripts", "ci-install-ffmpeg.sh");
/** Teto do passo, em minutos. O pior caso do script com os defaults é ~12,5 min. */
const MAX_APT_STEP_MINUTES = 20;

type Step = { name?: string; run?: string; "timeout-minutes"?: number };
type Workflow = { jobs?: Record<string, { steps?: Step[] }> };

function workflowFiles(): string[] {
  return readdirSync(WORKFLOWS_DIR).filter((f) => /\.ya?ml$/.test(f));
}

function stepsOf(file: string): Array<{ job: string; step: Step }> {
  const wf = parse(readFileSync(join(WORKFLOWS_DIR, file), "utf8")) as Workflow;
  const out: Array<{ job: string; step: Step }> = [];
  for (const [job, def] of Object.entries(wf.jobs ?? {})) {
    for (const step of def?.steps ?? []) out.push({ job, step });
  }
  return out;
}

describe("#15101 workflows: apt nunca sem teto", () => {
  it("todo passo que chama apt-get ou o script tem timeout-minutes curto", () => {
    const offenders: string[] = [];
    let seen = 0;
    for (const file of workflowFiles()) {
      for (const { job, step } of stepsOf(file)) {
        const run = step.run ?? "";
        if (!/\bapt(-get)?\b|ci-install-ffmpeg\.sh/.test(run)) continue;
        seen++;
        const t = step["timeout-minutes"];
        if (typeof t !== "number" || t <= 0 || t > MAX_APT_STEP_MINUTES) {
          offenders.push(`${file} > ${job} > ${step.name ?? "(sem nome)"}: timeout-minutes=${String(t)}`);
        }
      }
    }
    assert.ok(seen >= 2, `esperava ao menos ci.yml e weekly-e2e.yml instalando ffmpeg, achei ${seen} passos`);
    assert.deepEqual(offenders, [], "passo com apt sem timeout-minutes curto (#15101)");
  });

  it("ffmpeg só é instalado pelo script, nunca por apt cru no run:", () => {
    const raw: string[] = [];
    for (const file of workflowFiles()) {
      for (const { job, step } of stepsOf(file)) {
        if (/apt(-get)?\s+install[^\n]*\bffmpeg\b/.test(step.run ?? "")) raw.push(`${file} > ${job}`);
      }
    }
    assert.deepEqual(raw, []);
  });

  it("ci.yml e weekly-e2e.yml chamam o script (os dois que rodam npm test)", () => {
    for (const file of ["ci.yml", "weekly-e2e.yml"]) {
      const hit = stepsOf(file).some(({ step }) => /bash scripts\/ci-install-ffmpeg\.sh/.test(step.run ?? ""));
      assert.ok(hit, `${file} não chama scripts/ci-install-ffmpeg.sh`);
    }
  });
});

// O script é bash + coreutils `timeout`; no Windows do editor não roda.
const which = (cmd: string) => spawnSync("bash", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
const canRun = process.platform !== "win32" && which("timeout").status === 0;

describe("#15101 scripts/ci-install-ffmpeg.sh com apt-get falso", { skip: !canRun && "sem bash/timeout (Windows)" }, () => {
  let base: string;

  before(() => {
    base = mkdtempSync(join(tmpdir(), "ci-ffmpeg-15101-"));
  });
  after(() => {
    rmSync(base, { recursive: true, force: true });
  });

  /**
   * Monta um PATH isolado: só os utilitários que o script usa (links para os
   * reais) + um apt-get falso. Isolar importa: se a máquina que roda o teste
   * tem ffmpeg em /usr/bin, o script pularia o apt e o teste não provaria nada.
   */
  function sandbox(name: string, aptBody: string, opts: { ffmpegPresent?: boolean } = {}) {
    const dir = join(base, name);
    const bin = join(dir, "bin");
    spawnSync("mkdir", ["-p", bin]);
    for (const tool of ["bash", "timeout", "sleep", "env", "cat", "echo", "touch", "chmod", "mkdir"]) {
      const p = which(tool).stdout.trim();
      if (p && p.startsWith("/")) symlinkSync(p, join(bin, tool));
    }
    const log = join(dir, "apt.log");
    const counter = join(dir, "count");
    const fake = `#!${which("bash").stdout.trim()}
BIN='${bin}'
LOG='${log}'
COUNTER='${counter}'
n=$(cat "$COUNTER" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$COUNTER"
sub=""; for a in "$@"; do case "$a" in update|install) sub="$a";; esac; done
echo "$n $sub" >> "$LOG"
mk_ffmpeg() { for b in ffmpeg ffprobe; do printf '#!/bin/sh\\nexit 0\\n' > "$BIN/$b"; chmod +x "$BIN/$b"; done; }
${aptBody}
`;
    writeFileSync(join(bin, "apt-get"), fake);
    chmodSync(join(bin, "apt-get"), 0o755);
    if (opts.ffmpegPresent) {
      for (const b of ["ffmpeg", "ffprobe"]) {
        writeFileSync(join(bin, b), "#!/bin/sh\nexit 0\n");
        chmodSync(join(bin, b), 0o755);
      }
    }
    const run = () => {
      const t0 = Date.now();
      const r = spawnSync(which("bash").stdout.trim(), [SCRIPT], {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: bin,
          SUDO: "",
          FFMPEG_INSTALL_CMD_TIMEOUT: "1",
          FFMPEG_INSTALL_BACKOFF: "0",
          FFMPEG_INSTALL_ATTEMPTS: "3",
        },
      });
      const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
      return { status: r.status, out: `${r.stdout}${r.stderr}`, calls, ms: Date.now() - t0 };
    };
    return { run, bin };
  }

  it("ffmpeg e ffprobe já no PATH: sai 0 sem chamar o apt", () => {
    const { run } = sandbox("presente", "exit 0", { ffmpegPresent: true });
    const r = run();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, []);
    assert.match(r.out, /já presente/);
  });

  it("1º update trava: o teto mata, a 2ª tentativa instala e sai 0", () => {
    const { run, bin } = sandbox(
      "trava-uma-vez",
      `if [ "$n" = 1 ]; then exec sleep 300; fi
if [ "$sub" = install ]; then mk_ffmpeg; fi
exit 0`,
    );
    const r = run();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, ["1 update", "2 update", "3 install"]);
    assert.ok(existsSync(join(bin, "ffmpeg")));
    assert.ok(r.ms < 30_000, `levou ${r.ms} ms: o teto por comando não cortou o travamento`);
  });

  it("apt trava sempre: desiste depois de 3 tentativas com exit 1, em tempo limitado", () => {
    const { run } = sandbox("trava-sempre", "exec sleep 300");
    const r = run();
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(r.calls, ["1 update", "2 update", "3 update"]);
    assert.match(r.out, /ERRO: ffmpeg não instalado depois de 3 tentativas/);
    assert.ok(r.ms < 30_000, `levou ${r.ms} ms`);
  });

  it("apt sai 0 mas não instala o binário: não conta como sucesso", () => {
    const { run } = sandbox("mentiroso", "exit 0");
    const r = run();
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /apt saiu 0 mas ffmpeg\/ffprobe não estão no PATH/);
  });

  it("install falha com erro (não trava): tenta de novo", () => {
    const { run } = sandbox(
      "install-falha",
      `if [ "$sub" = install ] && [ "$n" = 2 ]; then exit 100; fi
if [ "$sub" = install ]; then mk_ffmpeg; fi
exit 0`,
    );
    const r = run();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, ["1 update", "2 install", "3 update", "4 install"]);
  });
});

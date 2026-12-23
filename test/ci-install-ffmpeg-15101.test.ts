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
  function sandbox(name: string, aptBody: string, opts: { ffmpegPresent?: boolean; dpkgBody?: string } = {}) {
    const dir = join(base, name);
    const bin = join(dir, "bin");
    spawnSync("mkdir", ["-p", bin]);
    for (const tool of ["bash", "timeout", "sleep", "env", "cat", "echo", "touch", "chmod", "mkdir", "rm", "mv", "tee", "cp", "sha256sum"]) {
      const p = which(tool).stdout.trim();
      if (p && p.startsWith("/")) symlinkSync(p, join(bin, tool));
    }
    const log = join(dir, "apt.log");
    const counter = join(dir, "count");
    const fake = `#!${which("bash").stdout.trim()}
BIN='${bin}'
DIR='${dir}'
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
    // dpkg falso (#15110): registra a chamada no mesmo log, com prefixo
    // "dpkg", sem mexer no contador do apt-get.
    const fakeDpkg = `#!${which("bash").stdout.trim()}
DIR='${dir}'
echo "dpkg $*" >> '${log}'
${opts.dpkgBody ?? "exit 0"}
`;
    writeFileSync(join(bin, "dpkg"), fakeDpkg);
    chmodSync(join(bin, "dpkg"), 0o755);
    if (opts.ffmpegPresent) {
      for (const b of ["ffmpeg", "ffprobe"]) {
        writeFileSync(join(bin, b), "#!/bin/sh\nexit 0\n");
        chmodSync(join(bin, b), 0o755);
      }
    }
    /** `envOverrides`: valor `undefined` tira a variável do ambiente. */
    const run = (envOverrides: Record<string, string | undefined> = {}) => {
      const env: Record<string, string> = {
        PATH: bin,
        SUDO: "",
        FFMPEG_INSTALL_CMD_TIMEOUT: "1",
        FFMPEG_INSTALL_BACKOFF: "0",
        FFMPEG_INSTALL_ATTEMPTS: "3",
      };
      for (const [k, v] of Object.entries(envOverrides)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      const t0 = Date.now();
      const r = spawnSync(which("bash").stdout.trim(), [SCRIPT], {
        encoding: "utf8",
        timeout: 60_000,
        env,
      });
      const seq = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
      const calls = seq.filter((l) => !l.startsWith("dpkg "));
      return { status: r.status, out: `${r.stdout}${r.stderr}`, calls, seq, ms: Date.now() - t0 };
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

  // #15110 (run 48118384846): o timeout matou o install no meio do unpack e as
  // tentativas seguintes saíram 100 com "dpkg was interrupted". O apt-get falso
  // reproduz isso: o 1º install trava e deixa a marca; com a marca, todo
  // apt-get sai 100; só o `dpkg --configure -a` apaga a marca.
  it("install morto deixa o dpkg interrompido: dpkg --configure -a antes do retry e a 2ª tentativa instala", () => {
    const { run, bin } = sandbox(
      "dpkg-interrompido",
      `if [ -e "$DIR/interrupted" ]; then
  echo "E: dpkg was interrupted, you must manually run 'sudo dpkg --configure -a' to correct the problem." >&2
  exit 100
fi
if [ "$sub" = install ] && [ "$n" = 2 ]; then touch "$DIR/interrupted"; exec sleep 300; fi
if [ "$sub" = install ]; then mk_ffmpeg; fi
exit 0`,
      { dpkgBody: `if [ "$1" = --configure ] && [ "$2" = -a ]; then rm -f "$DIR/interrupted"; fi\nexit 0` },
    );
    const r = run({ FFMPEG_INSTALL_CMD_TIMEOUT: undefined, FFMPEG_INSTALL_UPDATE_TIMEOUT: "1", FFMPEG_INSTALL_INSTALL_TIMEOUT: "1" });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.seq, ["1 update", "2 install", "dpkg --configure -a", "3 update", "4 install"]);
    assert.ok(existsSync(join(bin, "ffmpeg")));
  });

  it("dpkg --configure -a só roda antes de nova tentativa, nunca na 1ª", () => {
    const { run } = sandbox("sem-retry", `if [ "$sub" = install ]; then mk_ffmpeg; fi\nexit 0`);
    const r = run();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.seq, ["1 update", "2 install"]);
  });

  it("dpkg --configure -a falhando não interrompe as tentativas", () => {
    const { run } = sandbox("dpkg-falha", "exec sleep 300", { dpkgBody: "exit 2" });
    const r = run();
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(r.seq, ["1 update", "dpkg --configure -a", "2 update", "dpkg --configure -a", "3 update"]);
    assert.match(r.out, /dpkg --configure -a falhou/);
  });

  it("install tem teto próprio, maior que o do update: install lento mas progredindo termina", () => {
    const { run, bin } = sandbox(
      "install-lento",
      `if [ "$sub" = install ]; then sleep 2; mk_ffmpeg; fi
exit 0`,
    );
    const r = run({ FFMPEG_INSTALL_CMD_TIMEOUT: undefined, FFMPEG_INSTALL_UPDATE_TIMEOUT: "1", FFMPEG_INSTALL_INSTALL_TIMEOUT: "5" });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.seq, ["1 update", "2 install"]);
    assert.ok(existsSync(join(bin, "ffmpeg")));
  });

  // #15796: o repositório da Microsoft devolve 403 no InRelease e derruba o
  // `apt-get update` em todas as tentativas. O apt-get falso reproduz: sai 100
  // enquanto houver arquivo ou linha da Microsoft ativos no diretório de apt.
  const MS_FAIL = `if grep_ms; then echo "E: Failed to fetch https://packages.microsoft.com/ubuntu/26.04/prod/dists/resolute/InRelease  403  Forbidden" >&2; exit 100; fi
if [ "$sub" = install ]; then mk_ffmpeg; fi
exit 0`;
  // grep_ms: há linha ativa (não comentada) com packages.microsoft.com no apt dir?
  const MS_HELPER = `grep_ms() { for f in "$APT"/sources.list.d/*.list "$APT"/sources.list.d/*.sources "$APT"/sources.list; do [ -f "$f" ] || continue; while IFS= read -r l || [ -n "$l" ]; do case "$l" in '#'*) ;; *packages.microsoft.com*) return 0;; esac; done < "$f"; done; return 1; }`;

  function msSandbox(name: string, files: Record<string, string>) {
    const apt = join(base, `${name}-apt`);
    spawnSync("mkdir", ["-p", join(apt, "sources.list.d")]);
    for (const [rel, body] of Object.entries(files)) writeFileSync(join(apt, rel), body);
    const sb = sandbox(name, `APT='${apt}'\n${MS_HELPER}\n${MS_FAIL}`);
    return { ...sb, apt, runMs: () => sb.run({ FFMPEG_INSTALL_APT_DIR: apt }) };
  }

  it("#15796: arquivo só da Microsoft em sources.list.d é desligado antes do update e o install passa", () => {
    const { runMs, apt, bin } = msSandbox("ms-arquivo", {
      "sources.list.d/microsoft-prod.list": "deb [arch=amd64] https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n",
      "sources.list.d/ubuntu.sources": "Types: deb\nURIs: http://archive.ubuntu.com/ubuntu\n",
    });
    const r = runMs();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, ["1 update", "2 install"]);
    assert.ok(!existsSync(join(apt, "sources.list.d/microsoft-prod.list")));
    assert.ok(existsSync(join(apt, "sources.list.d/microsoft-prod.list.disabled-15796")));
    assert.ok(existsSync(join(apt, "sources.list.d/ubuntu.sources")), "repositório do Ubuntu não pode ser tocado");
    assert.match(r.out, /repositório da Microsoft desligado/);
    assert.ok(existsSync(join(bin, "ffmpeg")));
  });

  it("#15796: linha da Microsoft em sources.list misto é comentada e a do Ubuntu fica", () => {
    const { runMs, apt } = msSandbox("ms-misto", {
      "sources.list": "deb http://archive.ubuntu.com/ubuntu resolute main\ndeb https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n",
    });
    const r = runMs();
    assert.equal(r.status, 0, r.out);
    const txt = readFileSync(join(apt, "sources.list"), "utf8");
    assert.match(txt, /^deb http:\/\/archive\.ubuntu\.com\/ubuntu resolute main$/m);
    assert.match(txt, /^# \(#15796\) deb https:\/\/packages\.microsoft\.com/m);
    assert.deepEqual(r.calls, ["1 update", "2 install"]);
  });

  it("#15796: sem repositório da Microsoft nada é tocado (mesma sequência de antes)", () => {
    const { runMs, apt } = msSandbox("ms-ausente", {
      "sources.list.d/ubuntu.sources": "Types: deb\nURIs: http://archive.ubuntu.com/ubuntu\n",
    });
    const r = runMs();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, ["1 update", "2 install"]);
    assert.ok(existsSync(join(apt, "sources.list.d/ubuntu.sources")));
    assert.doesNotMatch(r.out, /Microsoft/);
  });

  it("#15796: o desligar não consome o prazo nem muda os tetos (cabe nos 780 s)", () => {
    const src = readFileSync(SCRIPT, "utf8");
    assert.match(src, /FFMPEG_INSTALL_DEADLINE:-780/);
    // Chamado uma vez, antes do laço de tentativas, sem apt nem timeout.
    const fnBody = /disable_microsoft_repo\(\) \{[\s\S]*?\n\}\n/.exec(src)?.[0] ?? "";
    assert.ok(fnBody.length > 0 && !/apt-get|timeout|sleep/.test(fnBody));
    assert.ok(src.indexOf("\ndisable_microsoft_repo\n") < src.indexOf("attempt=1"));
  });

  it("prazo total corta os tetos: apt travado com tetos longos desiste dentro do prazo", () => {
    const { run } = sandbox("prazo", "exec sleep 300");
    // Prazo 14 s menos a folga de 10 s do --kill-after: 4 s para o 1º update,
    // nenhuma tentativa depois.
    const r = run({ FFMPEG_INSTALL_CMD_TIMEOUT: undefined, FFMPEG_INSTALL_UPDATE_TIMEOUT: "120", FFMPEG_INSTALL_DEADLINE: "14" });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /prazo total de 14s esgotado/);
    assert.deepEqual(r.calls, ["1 update"]);
    assert.ok(r.ms < 20_000, `levou ${r.ms} ms: o prazo total não cortou o teto do update`);
  });
});

describe("#15110 prazo total do script cabe no timeout-minutes do passo", () => {
  it("FFMPEG_INSTALL_DEADLINE default + folga do --kill-after < timeout-minutes de todo passo que chama o script", () => {
    const src = readFileSync(SCRIPT, "utf8");
    const deadline = Number(/FFMPEG_INSTALL_DEADLINE:-(\d+)/.exec(src)?.[1]);
    const killAfter = Number(/^KILL_AFTER=(\d+)/m.exec(src)?.[1]);
    assert.ok(deadline > 0 && killAfter > 0, "não achei o default do prazo ou o KILL_AFTER no script");
    // O último comando pode começar com o teto inteiro do que resta e ainda
    // levar o --kill-after; o sleep do backoff também é cortado pelo prazo.
    const worst = deadline + killAfter;
    for (const file of workflowFiles()) {
      for (const { job, step } of stepsOf(file)) {
        if (!/ci-install-ffmpeg\.sh/.test(step.run ?? "")) continue;
        const t = step["timeout-minutes"] ?? 0;
        assert.ok(worst < t * 60, `${file} > ${job}: pior caso ${worst}s não cabe em timeout-minutes=${t}`);
      }
    }
  });
});

/**
 * test/ci-ffmpeg-cache-16550.test.ts (#16550)
 *
 * O `Install ffmpeg` baixava 81 pacotes do apt em cada shard e caía junto com
 * o espelho do Ubuntu. Trava: com o cache dos .deb presente o script não toca
 * o espelho; sem cache (ou com hash divergente, ou com o install do cache
 * falhando) cai no caminho do apt; a falha final se declara infraestrutura; e
 * os workflows restauram/gravam o cache com action fixada por SHA.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SCRIPT = resolve(ROOT, "scripts", "ci-install-ffmpeg.sh");

const which = (cmd: string) => spawnSync("bash", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).stdout.trim();
const canRun = process.platform !== "win32" && which("timeout") !== "" && which("sha256sum") !== "";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("#16550 scripts/ci-install-ffmpeg.sh com cache", { skip: !canRun && "sem bash/timeout/sha256sum" }, () => {
  let base: string;
  before(() => {
    base = mkdtempSync(join(tmpdir(), "ci-ffmpeg-16550-"));
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  const DEBS = { "ffmpeg_7%3a8.0_amd64.deb": "pacote-ffmpeg", "libx264_1_amd64.deb": "pacote-x264" };

  /**
   * PATH isolado com apt-get e dpkg falsos. `local` no log = install de
   * arquivos do cache com o índice isolado; sem o isolamento o falso faz o que
   * o apt real fez no run 51366869968: baixa do espelho (`local-pela-rede`); `update`/`install` = caminho do espelho, que "baixa"
   * um .deb no Dir::Cache::archives recebido.
   */
  function sandbox(name: string, opts: { cache?: Record<string, string>; manifest?: string; local?: string; mirror?: string } = {}) {
    const dir = join(base, name);
    const bin = join(dir, "bin");
    const cache = join(dir, "ffmpeg-debs");
    mkdirSync(bin, { recursive: true });
    for (const tool of ["bash", "timeout", "sleep", "env", "cat", "touch", "chmod", "mkdir", "rm", "mv", "tee", "cp", "sha256sum"]) {
      symlinkSync(which(tool), join(bin, tool));
    }
    const log = join(dir, "apt.log");
    writeFileSync(
      join(bin, "apt-get"),
      `#!${which("bash")}
BIN='${bin}'
sub=""; dl=""; local_debs=0; fix=""; nolist=0; noparts=0; lists=""; nopkg=0; nosrc=0
for a in "$@"; do case "$a" in update|install) sub="$a";; Dir::Cache::archives=*) dl="\${a#*=}";; *.deb) local_debs=1;; -f) fix=" -f";;
  Dir::Etc::sourcelist=/dev/null) nolist=1;; Dir::Etc::sourceparts=/dev/null) noparts=1;; Dir::State::lists=*) lists="\${a#*=}";;
  Dir::Cache::pkgcache=) nopkg=1;; Dir::Cache::srcpkgcache=) nosrc=1;; esac; done
isolated=0
if [ "$nolist$noparts$nopkg$nosrc" = 1111 ] && [ -d "\${lists}partial" ]; then
  isolated=1
  for f in "\${lists}"*; do [ "\${f##*/}" = partial ] || isolated=0; done
fi
mk_ffmpeg() { for b in ffmpeg ffprobe; do printf '#!/bin/sh\\nexit 0\\n' > "$BIN/$b"; chmod +x "$BIN/$b"; done; }
if [ "$local_debs" = 1 ]; then
  if [ "$isolated" != 1 ]; then
    echo local-pela-rede >> '${log}'
    echo "Get:1 http://azure.archive.ubuntu.com/ubuntu resolute/universe amd64 ffmpeg amd64 7:8.0 [2 MB]"
    mk_ffmpeg; exit 0
  fi
  echo local >> '${log}'; ${opts.local ?? "mk_ffmpeg; exit 0"}
fi
echo "$sub$fix" >> '${log}'
${opts.mirror ?? `if [ "$sub" = install ]; then [ -n "$dl" ] && printf baixado > "$dl/novo_1_amd64.deb"; mk_ffmpeg; fi; exit 0`}
`,
    );
    writeFileSync(join(bin, "dpkg"), `#!${which("bash")}\necho "dpkg $*" >> '${log}'\n`);
    chmodSync(join(bin, "apt-get"), 0o755);
    chmodSync(join(bin, "dpkg"), 0o755);
    if (opts.cache) {
      mkdirSync(cache, { recursive: true });
      for (const [f, body] of Object.entries(opts.cache)) writeFileSync(join(cache, f), body);
      const manifest = opts.manifest ?? Object.entries(opts.cache).map(([f, b]) => `${sha(b)}  ${f}\n`).join("");
      writeFileSync(join(cache, "SHA256SUMS"), manifest);
    }
    const output = join(dir, "output");
    const summary = join(dir, "summary");
    writeFileSync(output, "");
    writeFileSync(summary, "");
    const run = () => {
      const r = spawnSync(which("bash"), [SCRIPT], {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: bin,
          SUDO: "",
          FFMPEG_INSTALL_CMD_TIMEOUT: "5",
          FFMPEG_INSTALL_BACKOFF: "0",
          FFMPEG_INSTALL_APT_DIR: join(dir, "sem-apt"),
          FFMPEG_DEB_CACHE_DIR: cache,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
        },
      });
      return {
        status: r.status,
        out: `${r.stdout}${r.stderr}`,
        calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
        output: readFileSync(output, "utf8"),
        summary: readFileSync(summary, "utf8"),
      };
    };
    return { run, cache };
  }

  it("cache íntegro: instala dos arquivos locais, sem update nem espelho, e não pede gravação", () => {
    const r = sandbox("hit", { cache: DEBS }).run();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, ["local"]);
    assert.equal(r.output, "");
    assert.match(r.out, /sem baixar do espelho/);
    assert.doesNotMatch(r.out, /^Get:\d+ http/m);
  });

  it("se o apt baixar mesmo assim, o script não afirma que não baixou", () => {
    const local = 'echo "Get:1 http://azure.archive.ubuntu.com/ubuntu resolute/main amd64 x"; mk_ffmpeg; exit 0';
    const r = sandbox("hit-com-get", { cache: DEBS, local }).run();
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /sem baixar do espelho/);
    assert.match(r.out, /::warning title=Cache do ffmpeg/);
  });

  it("teto do install do cache é curto", () => {
    const d = Number(/FFMPEG_CACHE_INSTALL_TIMEOUT:-(\d+)/.exec(readFileSync(SCRIPT, "utf8"))?.[1]);
    assert.ok(d > 0 && d <= 90, String(d));
  });

  it("sem cache: caminho do apt, e os .deb baixados viram cache com manifesto", () => {
    const sb = sandbox("miss");
    const r = sb.run();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, ["update", "install"]);
    assert.equal(r.output, "save=true\n");
    assert.deepEqual(readdirSync(sb.cache).sort(), ["SHA256SUMS", "novo_1_amd64.deb"]);
    assert.equal(readFileSync(join(sb.cache, "SHA256SUMS"), "utf8"), `${sha("baixado")}  novo_1_amd64.deb\n`);
  });

  const good = Object.entries(DEBS).map(([f, b]) => `${sha(b)}  ${f}\n`);
  const bad: Array<[string, string]> = [
    ["hash divergente", `${sha("outro")}  ffmpeg_7%3a8.0_amd64.deb\n${good[1]}`],
    [".deb fora do manifesto", good[0]],
    [".deb fora do manifesto, escondido por linha repetida", `${good[0]}${good[0]}`],
    ["manifesto aponta arquivo ausente", `${good.join("")}${sha("x")}  sumiu_1_amd64.deb\n`],
    ["manifesto com caminho", `${good.join("")}${sha("x")}  ../fora.deb\n`],
    ["manifesto vazio", ""],
  ];
  bad.forEach(([name, manifest], i) => {
    it(`${name}: cache recusado antes de qualquer install dele, cai no apt`, () => {
      const r = sandbox(`ruim-${i}`, { cache: DEBS, manifest }).run();
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /cache recusado/);
      assert.deepEqual(r.calls, ["update", "install"]);
    });
  });

  it("install do cache falha: dpkg --configure -a e apt com -f", () => {
    const r = sandbox("local-falha", { cache: DEBS, local: "exit 100" }).run();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, ["local", "dpkg --configure -a", "update", "install -f"]);
  });

  it("tudo falha: exit 1 e o resumo do job diz que foi infraestrutura", () => {
    const r = sandbox("tudo-falha", { mirror: "exit 100" }).run();
    assert.equal(r.status, 1, r.out);
    assert.match(r.summary, /INFRAESTRUTURA, não de teste/);
    assert.match(r.out, /::error title=Infraestrutura/);
    assert.equal(r.output, "");
  });
});

describe("#16550 workflows usam o cache do ffmpeg", () => {
  type Step = { id?: string; uses?: string; if?: string; run?: string; env?: Record<string, string>; with?: Record<string, string>; "continue-on-error"?: boolean };
  for (const file of ["ci.yml", "weekly-e2e.yml"]) {
    it(`${file}: restore antes, save depois do install, por SHA, sem derrubar o job`, () => {
      const wf = parse(readFileSync(join(ROOT, ".github/workflows", file), "utf8")) as { jobs: Record<string, { steps: Step[] }> };
      const steps = Object.values(wf.jobs).map((j) => j.steps).find((s) => s.some((x) => x.id === "ffmpeg"))!;
      const at = (p: (s: Step) => boolean) => steps.findIndex(p);
      const key = at((s) => s.id === "ffmpeg-key");
      const restore = at((s) => !!s.uses?.startsWith("actions/cache/restore@"));
      const install = at((s) => s.id === "ffmpeg");
      const save = at((s) => !!s.uses?.startsWith("actions/cache/save@"));
      assert.ok(key >= 0 && key < restore && restore < install && install < save, `${key} ${restore} ${install} ${save}`);
      assert.match(steps[key].run!, /ImageVersion/);
      for (const i of [restore, save]) {
        assert.match(steps[i].uses!, /@[0-9a-f]{40}$/);
        assert.equal(steps[i]["continue-on-error"], true);
        assert.equal(steps[i].with!.path, steps[install].env!.FFMPEG_DEB_CACHE_DIR);
        assert.equal(steps[i].with!.key, "${{ steps.ffmpeg-key.outputs.key }}");
      }
      assert.match(steps[save].if!, /steps\.ffmpeg\.outputs\.save == 'true'/);
    });
  }
});

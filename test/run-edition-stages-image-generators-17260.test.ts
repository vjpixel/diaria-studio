/**
 * #17260 — `run-edition-stages.ts` avisa, antes do 1º spawn e no resumo, quando
 * a máquina não consegue gerar as imagens da Etapa 3. Nenhum `codex`/`agy`/
 * `claude` real: todos os executores são injetados.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../scripts/run-edition-stages.ts";
import { checkImageGenerators, formatImageGeneratorNotice } from "../scripts/lib/image-generator-availability.ts";
import type { ApiKeyLockOptions, CodexStatusResult } from "../scripts/lib/preflight-external-locks.ts";

const OK_AGY: CodexStatusResult = { status: 0, stdout: "Gemini Models\tWeekly Limit Remaining\t94%" };
const NO_AGY: CodexStatusResult = { status: null, error: { code: "ENOENT", message: "spawn agy ENOENT" } };
const OK_CODEX: CodexStatusResult = { status: 0, stdout: "Logged in using ChatGPT" };
const NO_CODEX: CodexStatusResult = { status: null, error: { code: "ENOENT", message: "spawn codex ENOENT" } };

function locks(agy: CodexStatusResult, codex: CodexStatusResult, extra: Partial<ApiKeyLockOptions> = {}): ApiKeyLockOptions {
  return {
    runAgyUsage: () => agy,
    runCodexStatus: () => codex,
    readCodexAuth: () => ({ kind: "fresh", detail: "válido" }),
    runCodexProbe: () => {
      throw new Error("sonda não esperada");
    },
    ...extra,
  };
}

/** Config em que o 4:5 depende só do Codex (arranjo anterior ao #17651). */
function withCodexOnly45(fn: (configPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "diaria-17651-"));
  try {
    const p = join(dir, "platform.config.json");
    writeFileSync(p, JSON.stringify({
      image_generator: "codex", codex: { fallback: "antigravity" },
      image_generator_by_use: { eia: "antigravity" }, antigravity: { fallback: "codex" },
    }));
    fn(p);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const noticeFor = (opts: ApiKeyLockOptions) => formatImageGeneratorNotice(checkImageGenerators(opts), "261228");

describe("#17260 checkImageGenerators (config real do repo)", () => {
  it("agy ausente + Codex ausente → bloqueado nas Etapas 1 e 3, com o que fazer", () => {
    const n = noticeFor(locks(NO_AGY, NO_CODEX));
    assert.ok(n);
    assert.match(n, /sem gerador de imagem utilizável/);
    assert.match(n, /Etapa\(s\) 1 e 3/);
    assert.match(n, /Antigravity CLI/);
    assert.match(n, /Codex CLI/);
    assert.match(n, /Ação: /);
    assert.match(n, /\/diaria-3-imagens 261228/);
  });

  it("só o agy ausente (Codex cobre tudo) → sem aviso", () => {
    assert.equal(noticeFor(locks(NO_AGY, OK_CODEX)), null);
  });

  it("só o Codex ausente (agy cobre tudo, #17651) → sem aviso", () => {
    assert.equal(noticeFor(locks(OK_AGY, NO_CODEX)), null);
  });

  it("4:5 só no Codex e Codex ausente → avisa Etapa 3, não a 1", () => {
    withCodexOnly45((configPath) => {
      const n = noticeFor(locks(OK_AGY, NO_CODEX, { configPath }));
      assert.ok(n);
      assert.match(n, /Etapa\(s\) 3\./);
      assert.match(n, /não cobre todos os formatos.*Antigravity/);
    });
  });

  it("Codex 'Logged in' com refresh token inválido → bloqueado", () => {
    const n = noticeFor(
      locks(NO_AGY, OK_CODEX, {
        readCodexAuth: () => ({ kind: "needs-refresh", detail: "access token expirou" }),
        runCodexProbe: () => ({ status: 1, stderr: "Failed to refresh token: please sign in again" }),
      }),
    );
    assert.ok(n);
    assert.match(n, /sem gerador de imagem utilizável/);
    assert.match(n, /codex login --device-auth/);
  });

  it("timeout do `codex login status` / `agy usage` → não verificado, não 'vai falhar'", () => {
    const timeout: CodexStatusResult = { status: null, error: { code: "ETIMEDOUT", message: "spawnSync ETIMEDOUT" } };
    assert.equal(checkImageGenerators(locks(OK_AGY, timeout)).status, "ok"); // agy cobre tudo
    assert.equal(checkImageGenerators(locks(timeout, NO_CODEX)).status, "unverified"); // o agy ainda pode cobrir
    withCodexOnly45((configPath) => {
      assert.equal(checkImageGenerators(locks(OK_AGY, timeout, { configPath })).status, "unverified");
      assert.equal(checkImageGenerators(locks(timeout, NO_CODEX, { configPath })).status, "blocked"); // ausência do Codex é certa
    });
    assert.equal(checkImageGenerators(locks(timeout, timeout)).status, "unverified");
    assert.equal(checkImageGenerators(locks(timeout, OK_CODEX)).status, "ok"); // Codex cobre tudo
    // agy ausente + Codex sem resposta: o Codex cobriria tudo, então não é certo.
    assert.equal(checkImageGenerators(locks(NO_AGY, timeout)).status, "unverified");
  });

  it("sonda que lança → não verificado, nunca ok", () => {
    const check = checkImageGenerators(
      locks(OK_AGY, OK_CODEX, {
        readCodexAuth: () => ({ kind: "unknown", detail: "sem auth.json" }),
        runCodexProbe: () => {
          throw new Error("boom");
        },
      }),
    );
    assert.equal(check.status, "unverified");
    assert.match(formatImageGeneratorNotice(check, "261228") ?? "", /NÃO VERIFICADO.*boom/);
  });

  it("sonda inconclusiva (timeout) → não verificado", () => {
    const check = checkImageGenerators(
      locks(NO_AGY, OK_CODEX, {
        readCodexAuth: () => ({ kind: "needs-refresh", detail: "perto de expirar" }),
        runCodexProbe: () => ({ status: null, error: { code: "ETIMEDOUT", message: "timeout" } }),
      }),
    );
    assert.equal(check.status, "unverified");
  });
});

describe("#17260 main", () => {
  function run(argv: string[], over: Parameters<typeof main>[1] = {}) {
    const root = mkdtempSync(join(tmpdir(), "diaria-17260-"));
    const log: string[] = [];
    let checks = 0;
    try {
      const code = main(argv, {
        execFn: (() => {
          log.push("SPAWN");
          throw Object.assign(new Error("stage falhou"), { status: 1 });
        }) as never,
        resolveClaudeBinFn: () => "claude-fake",
        authPreflightFn: () => ({ error: null, warning: null }),
        assertSentinelFn: (() => ({ ok: false, reason: "sentinel_missing" })) as never,
        imagesStageDoneFn: () => false,
        imageCheckFn: () => {
          checks++;
          return checkImageGenerators(locks(NO_AGY, NO_CODEX));
        },
        env: {},
        stdout: (l) => log.push(`OUT ${l}`),
        stderr: (l) => log.push(`ERR ${l}`),
        repoRootAbs: root,
        ...over,
      });
      return { code, log, checks };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("avisa antes do 1º spawn e no resumo, checando uma vez; plano sem a Etapa 3 também", () => {
    const { log, checks, code } = run(["--edition", "261228", "--through", "1"]);
    assert.equal(code, 1); // exit do stage, não do aviso
    const warnAt = log.findIndex((l) => l.startsWith("ERR AVISO (#17260)"));
    assert.ok(warnAt >= 0 && warnAt < log.indexOf("SPAWN"), JSON.stringify(log));
    assert.match(log.at(-1)!, /^OUT Edição 261228[\s\S]*AVISO \(#17260\)/);
    assert.equal(checks, 1);
  });

  it("aviso não muda o exit code de etapas que passam, e sai no --json", () => {
    // Etapas 1 e 2 concluídas (puladas), 3 pendente fora do plano.
    const { code, log } = run(["--edition", "261228", "--through", "2", "--json"], {
      assertSentinelFn: ((_d: string, s: number) => ({ ok: s < 3 })) as never,
    });
    assert.equal(code, 0);
    const json = JSON.parse(log.at(-1)!.slice(4));
    assert.match(json.imageGeneratorWarning, /sem gerador de imagem/);
  });

  it("Etapa 3 já concluída → não verifica nem avisa", () => {
    const { log, checks } = run(["--edition", "261228"], {
      assertSentinelFn: (() => ({ ok: true })) as never,
      imagesStageDoneFn: () => true,
    });
    assert.equal(checks, 0);
    assert.ok(!log.some((l) => l.includes("#17260")), JSON.stringify(log));
  });

  it("verificação que lança não derruba a execução", () => {
    const { log } = run(["--edition", "261228", "--through", "1"], {
      imageCheckFn: () => {
        throw new Error("quebrou");
      },
    });
    assert.ok(log.includes("SPAWN"));
    assert.ok(log.some((l) => /NÃO VERIFICADO.*quebrou/.test(l)), JSON.stringify(log));
  });

  it("teste que esquece o imageCheckFn não chama CLI nenhuma: não verificado", () => {
    assert.equal(process.env.DIARIA_TEST_SUITE, "1");
    const { log } = run(["--edition", "261228", "--check-image-generators"], { imageCheckFn: undefined });
    assert.match(log[0]!, /NÃO VERIFICADO.*nada foi chamado/);
  });

  it("--check-image-generators só verifica: sem spawn, exit 0", () => {
    const { code, log } = run(["--edition", "261228", "--check-image-generators"]);
    assert.equal(code, 0);
    assert.ok(!log.includes("SPAWN"));
    assert.match(log[0]!, /^OUT AVISO \(#17260\)/);
  });
});

describe("#17260 /diaria-edicao", () => {
  it("manda checar os geradores, em foreground, antes de disparar o Passo 2", () => {
    const skill = readFileSync(join(import.meta.dirname, "..", ".claude", "skills", "diaria-edicao", "SKILL.md"), "utf8");
    const check = skill.indexOf("run-edition-stages.ts --edition $1 --check-image-generators");
    const spawn = skill.indexOf("run-edition-stages.ts --edition $1 --stage4-pre-gate");
    const spawnNoGates = skill.indexOf("run-edition-stages.ts --edition $1 --through 3");
    assert.ok(check >= 0, "skill não roda --check-image-generators");
    assert.ok(check < spawn && check < spawnNoGates, "a checagem precisa vir antes dos dois spawns");
    assert.match(skill.slice(check - 300, check + 600), /foreground[\s\S]*AVISO[\s\S]*ao editor[\s\S]*seguir sem esperar resposta/);
  });
});

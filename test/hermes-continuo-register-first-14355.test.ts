/**
 * test/hermes-continuo-register-first-14355.test.ts (#14355)
 *
 * Regressão: o registro da sessão do tick (`session-registry.ts register
 * --kind continuo`) era o item 3 do passo 1 da skill do Hermes, depois do
 * resgate (#7130), do `sync-code.ts`, da leitura do relatório anterior e do
 * guard de colisão editorial. Tick que parava antes dele ficava sem sessão, e
 * `check-continuo-session-registration.ts` (#7890) alarmava (tick
 * `cron_5d791ef6fc2c_20261127_090717`). O wrapper `register-continuo-tick.sh`
 * (#8740) existia, mas dependia de um deploy de pré-cron que nunca saiu.
 *
 * O fix põe o wrapper como 1º comando do tick. Este teste trava a ORDEM: o
 * comando do wrapper aparece no passo 1 antes de qualquer outro comando, e o
 * registro inline (o fallback antigo) não volta para depois do guard.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_MD = join(ROOT, "hermes", "skills", "hermes-diaria-continuo", "SKILL.md");
const WRAPPER_CMD = "bash hermes/scripts/register-continuo-tick.sh";

/** Recorta o passo 1 ("### 1." até o próximo "### "). */
export function extractStep1(skill: string): string {
  const start = skill.indexOf("### 1. ");
  assert.ok(start >= 0, "SKILL.md sem o cabeçalho '### 1. '");
  const next = skill.indexOf("\n### ", start + 1);
  return next < 0 ? skill.slice(start) : skill.slice(start, next);
}

/** Posição da 1ª linha de comando (`npx tsx`, `cat `, `bash `) do trecho. */
export function firstCommandIndex(step: string): number {
  const re = /(npx tsx scripts\/|cat\s+data\/|bash\s+hermes\/scripts\/)/g;
  const m = re.exec(step);
  return m ? m.index : -1;
}

describe("hermes-diaria-continuo: registro da sessão é o 1º comando do tick (#14355)", () => {
  const skill = readFileSync(SKILL_MD, "utf8");
  const step1 = extractStep1(skill);

  it("o passo 1 roda o register-continuo-tick.sh", () => {
    assert.ok(step1.includes(WRAPPER_CMD), `passo 1 sem '${WRAPPER_CMD}'`);
  });

  it("o wrapper vem antes de qualquer outro comando do passo 1", () => {
    const wrapperAt = step1.indexOf(WRAPPER_CMD);
    for (const later of [
      "rescue-continuo-orphaned-work.ts",
      "sync-code.ts",
      "last-tick-report.md",
      "find-current-edition.ts",
    ]) {
      const at = step1.indexOf(later);
      assert.ok(at >= 0, `passo 1 perdeu '${later}' (o teste precisa ser revisto)`);
      assert.ok(wrapperAt < at, `'${WRAPPER_CMD}' precisa vir antes de '${later}'`);
    }
    // Nenhum outro comando antes do wrapper.
    const first = firstCommandIndex(step1);
    assert.equal(
      step1.slice(first, first + WRAPPER_CMD.length),
      WRAPPER_CMD,
      "o 1º comando do passo 1 precisa ser o register-continuo-tick.sh",
    );
  });

  it("o SESSION_ID sai do stdout do wrapper, no mesmo comando", () => {
    assert.match(step1, /SESSION_ID="\$\(bash hermes\/scripts\/register-continuo-tick\.sh\)"/);
  });

  it("o registro inline não volta para o meio do passo 1", () => {
    assert.ok(
      !/session-registry\.ts\s+register\s+--kind\s+continuo/.test(step1),
      "o passo 1 voltou a chamar 'session-registry.ts register --kind continuo' inline; use o wrapper no início",
    );
  });

  it("extractStep1/firstCommandIndex discriminam a ordem antiga", () => {
    const antigo = [
      "### 1. Preparar",
      "0. `npx tsx scripts/rescue-continuo-orphaned-work.ts --push`",
      "3. `bash hermes/scripts/register-continuo-tick.sh`",
      "### 2. Classificar",
    ].join("\n");
    const s = extractStep1(antigo);
    assert.ok(!s.includes("### 2."));
    const first = firstCommandIndex(s);
    assert.notEqual(s.slice(first, first + WRAPPER_CMD.length), WRAPPER_CMD);
  });
});

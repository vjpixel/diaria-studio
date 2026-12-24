/**
 * Regressão de #16375 / #16376 (auditoria de 22/12/2026, AG-06 e AG-10):
 * action externa só por SHA, `secrets: inherit` proibido, job com segredo além
 * de GITHUB_TOKEN no environment `production`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");

interface Job {
  uses?: string;
  secrets?: string | Record<string, string>;
  environment?: string;
  steps?: { uses?: string }[];
}
interface Workflow {
  on?: { workflow_call?: { secrets?: Record<string, unknown> } };
  jobs: Record<string, Job>;
}

const workflows = readdirSync(DIR)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((file) => {
    const text = readFileSync(resolve(DIR, file), "utf8");
    return { file, text, yaml: parse(text) as Workflow };
  });

/** Nomes de segredo citados num trecho; `secrets[...]`/`toJSON(secrets)` viram "*". */
function secretsUsed(node: unknown): string[] {
  const found = JSON.stringify(node ?? null).matchAll(/\bsecrets(?:\.([A-Za-z_]\w*)|\s*\[|\s*\))/g);
  return [...new Set([...found].map((m) => m[1] ?? "*"))].filter((n) => n !== "GITHUB_TOKEN");
}

const jobs = workflows.flatMap((w) => Object.entries(w.yaml.jobs).map(([name, job]) => ({ w, name, job })));

describe("workflows: actions externas e segredos (#16375, #16376)", () => {
  it("todo `uses:` externo termina em SHA de 40 caracteres, com a versão em comentário", () => {
    let seen = 0;
    for (const { file, text } of workflows) {
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*(?:-\s+)?["']?uses["']?:\s*(.+)$/);
        if (!m || m[1].startsWith("./")) continue;
        seen++;
        assert.match(m[1], /^[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/, `${file}: ${line.trim()}`);
      }
    }
    // Nenhum `uses:` em forma que o regex de linha não veja (ex.: `- {uses: x}`).
    const parsed = jobs.flatMap(({ job }) => [job.uses, ...(job.steps ?? []).map((s) => s.uses)]);
    assert.equal(seen, parsed.filter((u) => u && !u.startsWith("./")).length);
    assert.ok(seen > 0);
  });

  it("`secrets: inherit` é proibido", () => {
    for (const { w, name, job } of jobs) assert.notEqual(job.secrets, "inherit", `${w.file}:${name}`);
  });

  it("job que usa segredo além de GITHUB_TOKEN declara o environment dono dele", () => {
    for (const { w, name, job } of jobs) {
      if (job.uses) continue; // o GitHub não aceita environment aqui; coberto abaixo
      const used = secretsUsed(job);
      if (used.length === 0) continue;
      // A chave do App mora só no `bot-pr`, sem outro segredo junto.
      const expected = used.includes("BOT_APP_PRIVATE_KEY") ? "bot-pr" : "production";
      if (expected === "bot-pr") assert.deepEqual(used, ["BOT_APP_PRIVATE_KEY"], `${w.file}:${name}`);
      assert.equal(job.environment, expected, `${w.file}:${name}`);
    }
    // `env:` no topo do workflow escaparia do environment.
    for (const { file, yaml } of workflows) {
      assert.deepEqual(secretsUsed({ ...yaml, jobs: undefined, on: undefined }), [], file);
    }
  });

  it("o caller passa por nome exatamente os segredos que o reusável declara e usa", () => {
    const calls = jobs.filter(({ job }) => job.uses);
    assert.ok(calls.length > 0);
    for (const { w, name, job } of calls) {
      const where = `${w.file}:${name}`;
      const callee = workflows.find((c) => job.uses === `./.github/workflows/${c.file}`);
      assert.ok(callee, `${where}: reusável fora do repo ou inexistente`);
      const declared = Object.keys(callee.yaml.on?.workflow_call?.secrets ?? {}).sort();
      const passed = (job.secrets ?? {}) as Record<string, string>;
      assert.deepEqual(Object.keys(passed).sort(), declared, where);
      for (const key of declared) assert.equal(passed[key], `\${{ secrets.${key} }}`, where);
      for (const used of secretsUsed(callee.yaml.jobs)) assert.ok(declared.includes(used), `${where}: ${used}`);
    }
  });
});

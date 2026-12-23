// #16564: formas de segredo que seguiam na cópia redigida da config do Hermes.
// Valores fictícios; os de prefixo conhecido são montados em tempo de teste
// para o scanner do pre-push não ler este arquivo como vazamento.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { redactConfigText, UnsafeRedactionError } from "../scripts/lib/hermes-config-writer.ts";

const V = "valor-ficticio-123";

/** O valor some da saída, ou a cópia é recusada. */
function gone(text: string, value = V): void {
  let out: string;
  try {
    out = redactConfigText(text).redacted;
  } catch (e) {
    assert.ok(e instanceof UnsafeRedactionError, String(e));
    return;
  }
  assert.ok(!out.includes(value), `${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
}

describe("cópia redigida: formas de segredo (#16564)", () => {
  it("comentários não são copiados, mesmo sem nada a redigir", () => {
    for (const text of [
      `# api_key: ${V}\nmodel: a\n`,
      `model: a # antes: ${V}\n`,
      `a:\n  # ${V}\n  b: 1\n  # ${V}\n`,
      `a: 1\n---\n# ${V}\nb: 2\n`,
      `# ${V}\n`,
      `k: | # ${V}\n  texto\n`,
    ]) gone(text);
  });

  it("par nome e valor em lista", () => {
    gone(`env:\n  - name: OPENAI_API_KEY\n    value: ${V}\n`);
    gone(`env:\n  - key: SERVICE_TOKEN\n    value: ${V}\n`);
    gone(`{"env":[{"name":"X_API_KEY","value":"${V}"}]}`);
  });

  it("argumento de linha de comando em lista ou separado por espaço", () => {
    gone(`args: ["--api-key", "${V}"]\n`);
    gone(`args:\n  - --token\n  - ${V}\n`);
    gone(`command: server --password ${V} --port 1\n`);
    gone(`command: server --api-key "${V}"\n`);
    gone(`{"args":["--secret","${V}"]}`);
  });

  it("YAML ou JSON dentro de um bloco de texto", () => {
    gone(`blob: |\n  api_key: ${V}\n`);
    gone(`blob: |\n  # password: ${V}\n`);
    gone(`blob: |\n  password:\n    ${V}\n`);
    gone(`blob: |\n  password: |\n    ${V}\n`);
    gone(`blob: |\n  credentials:\n    user: ${V}\n`);
    gone(`blob: |\n  env:\n    - name: X_TOKEN\n      value: ${V}\n`);
    gone(`blob: |\n  {\n    "api_key": "${V}"\n  }\n`);
    gone(`blob: 'exemplo {"token": "${V}"} no meio'\n`);
  });

  it("chaves passphrase, passwd e credentials", () => {
    gone(`passphrase: ${V}\n`);
    gone(`db_passwd: ${V}\n`);
    gone(`credentials:\n  user: a\n  pass: ${V}\n`);
    gone(`{"credentials":"${V}"}`);
  });

  it("URL com senha e sem usuário", () => {
    gone(`url: redis://:${V}@localhost:6379/0\n`);
  });

  it("valor com prefixo conhecido solto em texto ou chave", () => {
    const token = `sk-ant-${"a1".repeat(20)}`;
    gone(`nota: usar ${token} no teste\n`, token);
    gone(`lista:\n  - ${token}\n`, token);
    gone(`${token}: 1\n`, token);
    gone(`{"${token}":1}`, token);
  });

  it("config comum segue legível", () => {
    const text = [
      "model:",
      "  default: modelo-x",
      "  max_tokens: 4096",
      "providers:",
      "  outro:",
      "    key_env: OUTRO_API_KEY",
      "    base_url: http://localhost:11434/v1",
      "env:",
      "  - name: LOG_LEVEL",
      "    value: debug",
      'args: [ "--port", "8080", "--max-tokens", "100" ]',
      "system_prompt: |",
      "  # Regras",
      "  Nota: responda curto.",
      "  Use max_tokens: 100 quando pedirem.",
      "",
    ].join("\n");
    const { redacted, matchedKeys } = redactConfigText(text);
    assert.equal(redacted, text);
    assert.deepEqual(matchedKeys, []);
  });
});

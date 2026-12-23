import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSecrets, redactSecrets } from "../.claude/hooks/lib/secret-patterns.mjs";
import { loadEnvSecrets, parseEnvSecrets } from "../.claude/hooks/lib/env-secrets.mjs";
import { evaluate, requiredBodyFiles } from "../.claude/hooks/block-gh-comment-secrets.mjs";
import { evaluateGhInvocation, requiresStdin } from "../hermes/scripts/lib/gh-wrapper-core.mjs";
import { addedText, scanPush } from "../scripts/hooks/pre-push-scan.mjs";
import { installHook } from "../scripts/install-git-hooks.mjs";

// Amostras SINTÉTICAS montadas em runtime (nenhum literal com formato real no
// arquivo, para não disparar secret scanning).
const fill = (n: number, unit = "a1B2c3D4") => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const hex = (n: number) => fill(n, "0a1b2c3d");
const SAMPLES: Array<[string, string]> = [
  ["Stripe", "sk_" + "live_" + fill(32)],
  ["Stripe", "rk_" + "test_" + fill(32)],
  ["Stripe webhook", "wh" + "sec_" + fill(32)],
  ["Meta", "E" + "AA" + fill(180)],
  ["Instagram", "IG" + "AA" + fill(150)],
  ["Threads", "TH" + "QV" + fill(190)],
  ["Google OAuth access", "ya" + "29." + fill(60)],
  ["Google OAuth refresh", "1/" + "/0" + fill(60)],
  ["Google OAuth client", "GOC" + "SPX-" + fill(28)],
  ["Cloudflare", "cf" + "ut_" + fill(48)],
  ["Kit", "ki" + "t_" + hex(32)],
  ["Resend", "r" + "e_" + fill(8) + "_" + fill(24)],
  ["OpenAI (projeto)", "sk-" + "proj-" + fill(30) + "-_" + fill(30)],
  ["Perplexity", "pp" + "lx-" + fill(48)],
  ["Telegram bot", "123456789:" + "AA" + fill(33)],
  ["Chave privada PEM", "-----BEGIN " + "PRIVATE KEY-----\n" + fill(64) + "\n" + fill(64)],
  ["Chave privada PEM", "-----BEGIN " + "RSA PRIVATE KEY-----\\n" + fill(64) + "\\n"],
];
const ENV = [{ name: "BUFFER_ACCESS_TOKEN", value: fill(43, "Zq9xW7") }];

describe("#16378: formatos dos provedores do projeto", () => {
  for (const [name, sample] of SAMPLES) {
    it(`reconhece e redige: ${name}`, () => {
      assert.ok(findSecrets(`erro: ${sample} fim`).includes(name));
      assert.ok(!redactSecrets(`erro: ${sample} fim`).includes(sample));
    });
  }
  it("prosa, identificadores e blob base64 não são falso positivo", () => {
    for (const text of [
      "Prefixos: sk_live_, whsec_, EAA, ya29., 1//, GOCSPX-, kit_ e re_.",
      "a função re_validate_the_whole_payload_again_please",
      "https://exemplo.com//0" + "x".repeat(5),
      "data:image/png;base64,iVBOR" + "A" + "E" + "AA" + fill(80),
      "O cabeçalho -----BEGIN PRIVATE KEY----- marca o começo do arquivo.",
    ]) assert.deepEqual(findSecrets(text), [], text);
  });
});

describe("#16378: valores do .env", () => {
  it("guarda só segredo com 16+ caracteres, com aspas e comentário", () => {
    const names = parseEnvSecrets(
      [
        `BUFFER_ACCESS_TOKEN="${fill(30)}"`,
        `export POLL_SECRET=${hex(64)} # hmac`,
        `R2_ACCESS_KEY_ID=${hex(32)}`,
        `MAKE_LINKEDIN_WEBHOOK_URL=https://hook.example.com/${fill(30)}`,
        "SHORT_TOKEN=abc123",
        "POLL_WORKER_URL=https://poll.example.com/caminho",
        `FACEBOOK_PAGE_ID=${"1".repeat(18)}`,
        `KV_NAMESPACE_ID=${hex(32)}`,
        "DIARIA_VIDEO_CACHE_DIR=C:/caminho/bem/longo/do/cache",
        "# COMENTADO_TOKEN=aaaaaaaaaaaaaaaaaaaaaaaa",
      ].join("\r\n"),
    ).map((s) => s.name);
    assert.deepEqual(names, ["BUFFER_ACCESS_TOKEN", "POLL_SECRET", "R2_ACCESS_KEY_ID", "MAKE_LINKEDIN_WEBHOOK_URL"]);
  });
  it("acha o valor sem formato, cita só o nome, e .env ausente não falha", () => {
    assert.deepEqual(findSecrets(`x ${ENV[0].value} y`, ENV), [".env:BUFFER_ACCESS_TOKEN"]);
    assert.ok(!redactSecrets(`x ${ENV[0].value}`, ENV).includes(ENV[0].value));
    const reason = evaluate(`gh issue comment 1 --body "${ENV[0].value}"`, "/", undefined, { envSecrets: ENV });
    assert.match(reason ?? "", /\.env:BUFFER_ACCESS_TOKEN/);
    assert.ok(!reason!.includes(ENV[0].value));
    assert.deepEqual(loadEnvSecrets(["/nao/existe/.env"]), []);
  });
});

describe("#16378: arquivo de corpo ilegível é negado", () => {
  const missing = () => {
    throw new Error("ENOENT");
  };
  for (const cmd of [
    "gh issue create -t t --body-file /x/issue-1234.md",
    "gh pr create -t t -F /x/pr-1234.md",
    "gh pr merge 1 --squash --body-file=/x/m-1234.md",
    "gh release create v1 --notes-file /x/n.md",
    "gh api repos/o/r/issues/1/comments -F body=@/x/c.md",
    "gh api graphql --input /x/q.json",
    'gh pr comment 1 --body "$(cat /x/c.md)"',
    'gh issue comment 1 --body-file "$NAO_EXISTE_16378"',
    "cp /etc/x /x/c-1234.md && gh issue comment 1 --body-file /x/c-1234.md",
  ]) {
    it(`nega: ${cmd}`, () => assert.match(evaluate(cmd, "/w", missing, { env: {} }) ?? "", /#16378/));
  }
  for (const cmd of [
    "gh issue comment 1 --body-file - <<'EOF'\nok\nEOF",
    "cat > /x/c-1234.md <<'EOF'\ncorpo limpo\nEOF\ngh issue comment 1 --body-file /x/c-1234.md",
    "rm -f /x/velho && gh pr comment 1 --body ok",
    "tail -f log | gh issue comment 1 --body ok",
    "gh pr comment 1 --body \"$(cat <<'EOF'\nok\nEOF\n)\"",
    "gh api repos/o/r/issues/1/comments -f body='@fulano obrigado'",
  ]) {
    it(`não exige arquivo: ${cmd}`, () => assert.equal(evaluate(cmd, "/w", missing, { env: {} }), null));
  }
  it("resolve variável atribuída no comando e cd antes do gh", () => {
    const seen: string[] = [];
    const read = (p: string) => (seen.push(p.replaceAll("\\", "/")), "limpo");
    assert.equal(evaluate('F=c-1234.md; gh issue comment 1 --body-file "$F"', "/w", read, { env: {} }), null);
    assert.equal(evaluate("cd sub && gh issue comment 1 --body-file c.md", "/w", read, { env: {} }), null);
    assert.ok(seen.some((p) => p.endsWith("/w/c-1234.md")));
    assert.ok(seen.some((p) => p.endsWith("/w/sub/c.md")));
    assert.deepEqual(requiredBodyFiles("gh pr view 1 -F x"), []);
  });
  it("wrapper: recusa ilegível; /dev/stdin vem do stdin", () => {
    const r = evaluateGhInvocation(["pr", "comment", "1", "--body-file", "nope.md"], { readFileSync: missing });
    assert.deepEqual(r.unreadable, ["nope.md"]);
    assert.ok(requiresStdin(["pr", "comment", "1", "--body-file", "/dev/stdin"]));
    const env = evaluateGhInvocation(["pr", "comment", "1", "--body-file", "/dev/stdin"], {
      readFileSync: missing,
      stdinText: ENV[0].value,
      envSecrets: ENV,
    });
    assert.deepEqual(env.secrets, [".env:BUFFER_ACCESS_TOKEN"]);
  });
});

describe("#16378: pre-push", () => {
  const sha = "a".repeat(40);
  const stripe = SAMPLES[0][1];
  const log = (line: string) => `\u0001commit\nmensagem\n\ndiff --git a/x b/x\n+++ b/x\n${line}\n`;
  it("olha mensagem e linhas adicionadas, não as removidas", () => {
    assert.ok(addedText(log(`+${stripe}`)).includes(stripe));
    assert.ok(!addedText(log(`-${stripe}`)).includes(stripe));
    assert.ok(addedText(`\u0001commit\nfix ${stripe}\n`).includes(stripe));
  });
  it("recusa commit com segredo, ignora deleção de branch e propaga falha do git", () => {
    const stdin = `refs/heads/b ${sha} refs/heads/b ${"0".repeat(40)}\n`;
    assert.deepEqual(scanPush(stdin, { git: () => log(`+${stripe}`) }), ["Stripe"]);
    assert.deepEqual(scanPush(`(delete) ${"0".repeat(40)} refs/heads/b ${sha}\n`, { git: () => log(`+${stripe}`) }), []);
    assert.throws(() => scanPush(stdin, { git: () => { throw new Error("git"); } }));
  });
  it("merge: varre a resolução do conflito, não o que veio limpo do master", () => {
    const dir = mkdtempSync(join(tmpdir(), "prepush-merge-16378-"));
    const run = (...args: string[]) =>
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=.nenhum", ...args], { cwd: dir, encoding: "utf8" });
    const git = (...args: string[]) => {
      const r = run(...args);
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const commit = (file: string, text: string) => {
      writeFileSync(join(dir, file), `${text}\n`);
      git("add", file);
      git("commit", "-q", "-m", file);
    };
    try {
      git("init", "-q", "-b", "master");
      commit("x", "base");
      git("checkout", "-q", "-b", "b");
      commit("x", "da branch");
      const pushed = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/b", pushed);
      git("checkout", "-q", "master");
      commit("x", "do master");
      commit("antigo", SAMPLES[2][1]); // já publicado no master
      git("update-ref", "refs/remotes/origin/master", "HEAD");
      git("checkout", "-q", "b");
      assert.notEqual(run("merge", "-q", "master").status, 0, "esperava conflito");
      commit("x", `resolvido ${stripe}`);
      const stdin = `refs/heads/b ${git("rev-parse", "HEAD")} refs/heads/b ${pushed}\n`;
      assert.deepEqual(scanPush(stdin, { cwd: dir }), ["Stripe"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("instala sem sobrescrever hook alheio, e o package.json arma no prepare", () => {
    const dir = mkdtempSync(join(tmpdir(), "hooks-16378-"));
    try {
      assert.equal(installHook("pre-push", dir, "scripts/hooks"), "installed");
      assert.equal(installHook("pre-push", dir, "scripts/hooks"), "unchanged");
      writeFileSync(join(dir, "pre-push"), "#!/bin/sh\necho alheio\n");
      assert.equal(installHook("pre-push", dir, "scripts/hooks"), "foreign");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.match(pkg.scripts.prepare, /install-git-hooks\.mjs pre-push/);
  });
});

import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSecrets, redactSecrets } from "../.claude/hooks/lib/secret-patterns.mjs";
import { loadEnvSecrets, parseEnvSecrets } from "../.claude/hooks/lib/env-secrets.mjs";
import { evaluate, isGhPublishCommand, requiredBodyFiles, runHook } from "../.claude/hooks/block-gh-comment-secrets.mjs";
import { evaluateGhInvocation, requiresStdin } from "../hermes/scripts/lib/gh-wrapper-core.mjs";
import { addedText, MESSAGE_LABEL, runPrePush, scanPush } from "../scripts/hooks/pre-push-scan.mjs";
import { installHook, main as installMain } from "../scripts/install-git-hooks.mjs";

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
  const log = (line: string) => `\u0001commit ${sha}\nmensagem\n\u0001patch\ndiff --git a/x b/x\n+++ b/x\n@@ -1 +1 @@\n${line}\n`;
  it("olha mensagem e linhas adicionadas, não as removidas", () => {
    assert.ok(addedText(log(`+${stripe}`)).includes(stripe));
    assert.ok(!addedText(log(`-${stripe}`)).includes(stripe));
    assert.ok(addedText(`\u0001commit ${sha}\nfix ${stripe}\n`).includes(stripe));
  });
  it("recusa commit com segredo, ignora deleção de branch e propaga falha do git", () => {
    const stdin = `refs/heads/b ${sha} refs/heads/b ${"0".repeat(40)}\n`;
    assert.deepEqual(scanPush(stdin, { git: () => log(`+${stripe}`) }), [{ name: "Stripe", commit: sha, file: "x" }]);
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
      assert.deepEqual(scanPush(stdin, { cwd: dir }).map((f) => [f.name, f.file]), [["Stripe", "x"]]);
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

/** Repo git descartável. */
function tempRepo(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=.nenhum", ...args], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "master");
  return { dir, git, rm: () => rmSync(dir, { recursive: true, force: true }) };
}

const unreadableFile = () => {
  throw new Error("ENOENT");
};

describe("#16432: $(cat) só conta quando forma o que o gh publica", () => {
  for (const cmd of [
    "gh pr comment 1 --body-file - <<'EOF'\nx=$(cat /nao/existe.md)\nEOF",
    "gh pr comment 1 --body 'troque $(cat a.md)'",
    "N=$(cat /nao/pr.txt); gh pr edit 1 --body ok",
    "gh pr comment 1 --body ok # $(cat a.md)",
    "echo $(cat /nao/a.md) && gh pr comment 1 --body ok 2>&1",
  ]) {
    it(`libera: ${cmd}`, () => assert.equal(evaluate(cmd, "/w", unreadableFile, { env: {} }), null));
  }
  for (const cmd of [
    "gh pr comment 1 --body $(cat /x/c.md)",
    "gh pr comment 1 --body-file - <<EOF\n$(cat /x/c.md)\nEOF",
    'B=$(cat /x/c.md); gh pr comment 1 --body "$B"',
    "bash -c 'gh pr comment 1 --body \"$(cat /x/c.md)\"'",
  ]) {
    it(`exige o arquivo: ${cmd}`, () => assert.match(evaluate(cmd, "/w", unreadableFile, { env: {} }) ?? "", /#16378/));
  }
});

describe("#16432: flags globais, gh.exe, gist e anexos de release", () => {
  it("conta como publicação", () => {
    for (const cmd of ["gh -R o/r issue comment 1 -b x", "gh.exe pr comment 1 -b x", '"C:/Program Files/gh.exe" --repo=o/r pr create', "gh pr -R o/r comment 1 -b x", "gh release upload v1 a.zip"]) {
      assert.ok(isGhPublishCommand(cmd), cmd);
    }
    assert.ok(!isGhPublishCommand("gh -R o/r pr view 1"));
  });
  for (const cmd of [
    "gh -R o/r issue comment 1 --body-file /x/c-1234.md",
    "gh pr -R o/r comment 1 -F /x/c-1234.md",
    "gh.exe pr comment 1 --body-file /x/c-1234.md",
    "gh gist create -d nota /x/g.txt",
    "gh release create v1 /x/anexo.txt#rotulo",
    "gh release upload v1 /x/anexo.txt --clobber",
  ]) {
    it(`nega ilegível: ${cmd}`, () => assert.match(evaluate(cmd, "/w", unreadableFile, { env: {} }) ?? "", /#16378/));
  }
  it("lê o anexo legível", () => {
    const read = () => SAMPLES[0][1];
    assert.match(evaluate("gh release create v1 /x/anexo.txt", "/w", read, { env: {} }) ?? "", /Stripe/);
  });
});

describe("#16432: .env", () => {
  it("URL com credencial conta; _HOSTS, _DOMAIN e _AUD não", () => {
    const out = parseEnvSecrets(
      [
        `DATABASE_URL=postgres://user:${fill(24)}@db.example.com/x`,
        `FEED_URL=https://example.com/rss?token=${fill(24)}`,
        `ALLOWED_HOSTS=${"a.example.com,".repeat(3)}`,
        `SITE_DOMAIN=${"sub.".repeat(4)}example.com`,
        `JWT_AUD=${fill(30)}`,
      ].join("\n"),
    );
    assert.deepEqual([...new Set(out.map((s) => s.name))], ["DATABASE_URL", "FEED_URL"]);
    assert.ok(out.some((s) => s.value === fill(24)));
  });
  it("ilegível: o hook nega e o pre-push recusa; inexistente segue", () => {
    const dir = mkdtempSync(join(tmpdir(), "env-16432-"));
    try {
      const unreadable: string[] = [];
      // um diretório no lugar do arquivo dá erro de leitura diferente de ENOENT
      loadEnvSecrets([dir], { onUnreadable: (f) => unreadable.push(f) });
      assert.equal(unreadable.length, 1);
      const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "gh pr comment 1 --body ok" } });
      let out = "";
      runHook(payload, (s) => (out += s), { envFiles: [dir] });
      assert.match(out, /"permissionDecision":"deny"/);
      out = "";
      runHook(payload, (s) => (out += s), { envFiles: [join(dir, "nao-existe")] });
      assert.equal(out, "");
      const msgs: string[] = [];
      assert.equal(runPrePush("", { envFiles: [dir], log: (m) => msgs.push(m) }), 1);
      assert.equal(runPrePush("", { envFiles: [join(dir, "nao-existe")], log: (m) => msgs.push(m) }), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#16432: o que o pre-push lê", () => {
  const stripe = SAMPLES[0][1];
  const sha = "b".repeat(40);
  const zero = "0".repeat(40);
  const stdin = `refs/heads/b ${sha} refs/heads/b ${zero}\n`;

  it("arquivo com NUL e UTF-16, e linha que começa com ++", () => {
    const { dir, git, rm } = tempRepo("prepush-nul-16432-");
    try {
      writeFileSync(join(dir, "zero.txt"), `a\u0000b\n${stripe}\n`);
      writeFileSync(join(dir, "u16.txt"), Buffer.from(`\ufeffchave ${SAMPLES[2][1]}\n`, "utf16le"));
      writeFileSync(join(dir, "mais.txt"), `++ ${SAMPLES[3][1]}\n`);
      git("add", ".");
      git("commit", "-q", "-m", "arquivos");
      const head = git("rev-parse", "HEAD");
      const found = scanPush(`refs/heads/b ${head} refs/heads/b ${zero}\n`, { cwd: dir });
      assert.deepEqual(found.map((f) => f.file).sort(), ["mais.txt", "u16.txt", "zero.txt"]);
    } finally {
      rm();
    }
  });
  it("diff --git dentro da mensagem não liga o modo diff", () => {
    const log = `\u0001commit ${sha}\ndiff --git a/x b/x\n${stripe}\n\u0001patch\n`;
    assert.deepEqual(scanPush(stdin, { git: () => log }), [{ name: "Stripe", commit: sha, file: MESSAGE_LABEL }]);
  });
  it("git sem remerge cai para cc com aviso", () => {
    const warnings: string[] = [];
    const combined = `\u0001commit ${sha}\nmerge\n\u0001patch\ndiff --cc x\n@@@ -1 -1 +1 @@@\n++${stripe}\n`;
    const git = (args: string[]) => {
      if (args.includes("--diff-merges=remerge")) throw new Error("git log falhou: fatal: unknown value for --diff-merges: remerge");
      assert.ok(args.includes("--diff-merges=cc"));
      return combined;
    };
    assert.deepEqual(scanPush(stdin, { git, warn: (m) => warnings.push(m) }).map((f) => f.file), ["x"]);
    assert.equal(warnings.length, 1);
  });
  it("push para URL não filtra --remotes pelo nome", () => {
    const seen: string[][] = [];
    const git = (args: string[]) => (seen.push(args), "");
    scanPush(stdin, { git, remote: "https://github.com/o/r.git" });
    scanPush(stdin, { git, remote: "origin" });
    const logs = seen.filter((a) => a.includes("log"));
    assert.ok(logs[0].includes("--remotes"));
    assert.ok(logs[1].includes("--remotes=origin"));
  });
  it("mensagem diz commit e arquivo, sem o segredo, e pede revogação", () => {
    const msgs: string[] = [];
    const log = (m: string) => msgs.push(m);
    const git = () => `\u0001commit ${sha}\nm\n\u0001patch\ndiff --git a/cfg b/cfg\n@@ -0,0 +1 @@\n+${stripe}\n`;
    assert.equal(runPrePush(stdin, { envFiles: [], git, log }), 1);
    const text = msgs.join("\n");
    assert.match(text, /commit bbbbbbbbbb, cfg: Stripe/);
    assert.match(text, /revogue/);
    assert.ok(!text.includes(stripe));
    msgs.length = 0;
    const broken = () => {
      throw new Error("x");
    };
    assert.equal(runPrePush(stdin, { envFiles: [], git: broken, log }), 1);
    assert.match(msgs.join("\n"), /Próximo passo/);
  });
});

describe("#16432: hook armado", () => {
  it("pre-push sem o scanner avisa e não bloqueia", () => {
    const { dir, rm } = tempRepo("prepush-sem-scan-16432-");
    try {
      copyFileSync("scripts/hooks/pre-push", join(dir, "pre-push"));
      const r = spawnSync("sh", ["pre-push"], { cwd: dir, encoding: "utf8", input: "" });
      assert.equal(r.status, 0);
      assert.match(r.stderr, /SEM checagem/);
    } finally {
      rm();
    }
  });
  it("avisa com core.hooksPath em outro lugar e quando rev-parse falha", () => {
    const { dir, git, rm } = tempRepo("hookspath-16432-");
    const bare = mkdtempSync(join(tmpdir(), "sem-git-16432-"));
    try {
      const warnings: string[] = [];
      const warn = (m: string) => warnings.push(m);
      git("config", "core.hooksPath", "outro");
      installMain([], dir, { warn });
      assert.match(warnings.join(), /core\.hooksPath/);
      warnings.length = 0;
      writeFileSync(join(bare, ".git"), "gitdir: nao-existe\n");
      installMain([], bare, { warn });
      assert.match(warnings.join(), /rev-parse falhou/);
    } finally {
      rm();
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("#16432: formatos acrescentados", () => {
  for (const [name, sample] of [
    ["Gemini", "A" + "Q." + fill(40)],
    ["Stripe", "sk_" + "org_live_" + fill(32)],
    ["GitHub", "gh" + "r_" + fill(36)],
  ]) {
    it(`reconhece: ${name}`, () => assert.ok(findSecrets(`x ${sample} y`).includes(name)));
  }
});

describe("#16432: nenhuma linha adicionada é descartada", () => {
  const stripe = SAMPLES[0][1];
  const sha = "c".repeat(40);
  const zero = "0".repeat(40);
  const UNKNOWN = "(arquivo desconhecido)";

  /** Commit montado só com objetos do git: aceita nome que o disco recusaria. */
  function commitTree(dir: string, files: Record<string, string>): string {
    const run = (args: string[], input?: string) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8", input });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const entries = Object.entries(files)
      .map(([name, text]) => `100644 blob ${run(["hash-object", "-w", "--stdin"], text)}\t${name}\0`)
      .join("");
    return run(["commit-tree", run(["mktree", "-z"], entries), "-m", "c"]);
  }
  const scanHead = (dir: string, head: string) => scanPush(`refs/heads/b ${head} refs/heads/b ${zero}\n`, { cwd: dir });
  const inRepo = (files: Record<string, string>, config: string[][] = []) => {
    const { dir, git, rm } = tempRepo("prepush-nome-16432-");
    try {
      for (const c of config) git("config", ...c);
      return scanHead(dir, commitTree(dir, files)).map((f) => f.file);
    } finally {
      rm();
    }
  };

  it("acento no primeiro arquivo", () => {
    assert.deepEqual(inRepo({ "edição.txt": `${stripe}\n` }), ["edição.txt"]);
  });
  it("acento no segundo, com o nome certo no achado", () => {
    assert.deepEqual(inRepo({ "a.txt": "limpo\n", "edição.txt": `${stripe}\n` }), ["edição.txt"]);
  });
  for (const [label, name] of [["aspas", 'a"b.txt'], ["tab", "a\tb.txt"], ["barra invertida", "a\\b.txt"]]) {
    it(`nome com ${label}`, () => {
      const found = inRepo({ "0.txt": "limpo\n", [name]: `${stripe}\n` }, [["core.protectNTFS", "false"]]);
      assert.equal(found.length, 1);
      // #16431: a citação do git é desfeita, o nome chega como o arquivo se chama
      assert.equal(found[0], name);
    });
  }
  it("diff.noprefix", () => {
    assert.deepEqual(inRepo({ "x.txt": `${stripe}\n` }, [["diff.noprefix", "true"]]), ["x.txt"]);
  });
  it("diff.srcPrefix e diff.dstPrefix", () => {
    assert.deepEqual(inRepo({ "x.txt": `${stripe}\n` }, [["diff.srcPrefix", "um/"], ["diff.dstPrefix", "dois/"]]), ["x.txt"]);
  });
  for (const merges of ["remerge", "cc"]) {
    it(`merge com conflito em arquivo acentuado (${merges})`, () => {
      const { dir, git, rm } = tempRepo("prepush-merge-nome-16432-");
      const commit = (text: string) => {
        writeFileSync(join(dir, "edição.txt"), `${text}\n`);
        git("add", ".");
        git("commit", "-q", "-m", "c");
      };
      try {
        commit("base");
        git("checkout", "-q", "-b", "b");
        commit("da branch");
        git("checkout", "-q", "master");
        commit("do master");
        git("update-ref", "refs/remotes/origin/master", "HEAD");
        git("checkout", "-q", "b");
        const pushed = git("rev-parse", "HEAD");
        git("update-ref", "refs/remotes/origin/b", pushed);
        assert.notEqual(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "merge", "-q", "master"], { cwd: dir }).status, 0);
        commit(`resolvido ${stripe}`);
        const realGit = (args: string[], cwd?: string) => {
          if (merges === "cc" && args.includes("--diff-merges=remerge")) throw new Error("unknown value for --diff-merges: remerge");
          const r = spawnSync("git", args, { cwd, encoding: "utf8" });
          assert.equal(r.status, 0, r.stderr);
          return r.stdout;
        };
        const stdin = `refs/heads/b ${git("rev-parse", "HEAD")} refs/heads/b ${pushed}\n`;
        const found = scanPush(stdin, { cwd: dir, git: realGit, warn: () => {} });
        assert.deepEqual(found.map((f) => f.file), ["edição.txt"]);
      } finally {
        rm();
      }
    });
  }
  it("cabeçalho que o parser não entende: a linha ainda é checada", () => {
    for (const patch of [
      `diff --git x y\n@@ -0,0 +1 @@\n+${stripe}`,
      `diff --outro "q\\303"\n@@ -0,0 +1 @@\n+${stripe}`,
      `@@ -0,0 +1 @@\n+${stripe}`,
      `+${stripe}`,
    ]) {
      const git = () => `\u0001commit ${sha}\nm\n\u0001patch\n${patch}\n`;
      const found = scanPush(`refs/heads/b ${sha} refs/heads/b ${zero}\n`, { git });
      assert.deepEqual(found.map((f) => f.name), ["Stripe"], patch);
      assert.ok(found[0].file === UNKNOWN || found[0].file.startsWith("diff --"), found[0].file);
    }
  });
});

describe("#16432: aliases new", () => {
  for (const cmd of ["gh pr new -t t --body-file /x/c-1234.md", "gh issue new -t t -F /x/c-1234.md"]) {
    it(`nega ilegível: ${cmd}`, () => {
      assert.ok(isGhPublishCommand(cmd));
      assert.deepEqual(requiredBodyFiles(cmd), ["/x/c-1234.md"]);
    });
  }
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  findSecrets,
  redactSecrets,
  isGhPublishCommand,
  bodyFileArgs,
  evaluate,
  evaluateBodyFileName,
  isUniqueBodyFileName,
  BODY_FILE_STALE_MS,
  ASSIGN_VALUE_LIMIT,
} from "../.claude/hooks/block-gh-comment-secrets.mjs";
import { OVERNIGHT_REQUIRED_BASH_COMMANDS } from "../scripts/lib/overnight-required-bash-commands.ts";
import { tokenizeShell } from "../scripts/lib/protected-path-bash-write.mjs";

// #8827: a chave OpenRouter do Hermes vazou num comentário da PR #8800
// (repo público) e foi revogada. Os valores abaixo são SINTÉTICOS e montados
// em runtime — um literal com formato real faria os scanners de segredo do
// GitHub/OpenRouter disparar contra este próprio arquivo.
const OR_KEY = "sk-or-v1-" + "a1b2c3d4".repeat(8);
const ANT_KEY = "sk-ant-api03-" + "Z9".repeat(20);

describe("findSecrets / redactSecrets (#8827)", () => {
  it("acha chave OpenRouter e Anthropic", () => {
    assert.deepEqual(findSecrets(`x ${OR_KEY} y`), ["OpenRouter"]);
    assert.ok(findSecrets(ANT_KEY).includes("Anthropic"));
  });
  it("não acusa só o NOME da variável nem prefixo curto", () => {
    assert.deepEqual(findSecrets("defina OPENROUTER_API_KEY=... (sk-or-v1-...)"), []);
  });
  it("redige: o padrão sk-or-v1- nunca sobra no texto final", () => {
    const out = redactSecrets(`erro: Bearer ${OR_KEY} recusado`);
    assert.ok(!out.includes(OR_KEY));
    assert.ok(!/sk-or-v1-[A-Za-z0-9]{20,}/.test(out));
    assert.match(out, /\[REDACTED_OPENROUTER\]/);
  });
});

describe("isGhPublishCommand (#8827)", () => {
  it("reconhece os caminhos que publicam texto", () => {
    for (const c of [
      'gh pr comment 8800 --body "x"',
      "gh issue comment 1 --body-file f.md",
      "gh pr create --title t --body b",
      "gh issue create -t t -b b",
      "gh api repos/o/r/issues/1/comments -f body=x",
    ]) assert.ok(isGhPublishCommand(c), c);
  });
  it("ignora leitura", () => {
    assert.ok(!isGhPublishCommand("gh pr view 8800"));
    assert.ok(!isGhPublishCommand("gh api repos/o/r/issues/1/comments --jq .[].id"));
  });
});

describe("bodyFileArgs", () => {
  it("extrai --body-file, -F body=@arq e ignora -F literal", () => {
    assert.deepEqual(bodyFileArgs('gh pr comment 1 --body-file "/tmp/a b.md"'), ["/tmp/a b.md"]);
    assert.deepEqual(bodyFileArgs("gh api x/comments -F body=@c.md -F n=1"), ["c.md"]);
  });
});

describe("evaluate (#8827 — regressão do vazamento da PR #8800)", () => {
  it("bloqueia gh pr comment com a chave no --body", () => {
    const r = evaluate(`gh pr comment 8800 --body "log: ${OR_KEY}"`, "/");
    assert.ok(r && r.includes("OpenRouter"));
    assert.ok(!r.includes(OR_KEY), "a mensagem de bloqueio não pode ecoar o segredo");
  });
  it("bloqueia quando o segredo está no --body-file", () => {
    const r = evaluate("gh pr comment 8800 --body-file body.md", "/w", () => `dump ${OR_KEY}`);
    assert.ok(r);
  });
  it("deixa passar comentário limpo e comandos que não publicam", () => {
    assert.equal(evaluate('gh pr comment 8800 --body "LGTM"', "/"), null);
    assert.equal(evaluate(`echo ${OR_KEY} > /dev/null`, "/"), null);
  });
  it("#16378: arquivo de corpo ilegível é negado", () => {
    const r = evaluate("gh pr comment 1 --body-file nope.md", "/", () => {
      throw new Error("ENOENT");
    });
    assert.match(r ?? "", /#16378/);
  });
});

describe("brechas apontadas no review da PR #8880", () => {
  const leak = () => `dump ${OR_KEY}`;
  for (const cmd of [
    "gh api repos/o/r/issues/1/comments -f body=@s.txt -X POST",
    "gh api repos/o/r/issues/1/comments --field body=@s.txt",
    "gh api repos/o/r/issues/1/comments --raw-field body=@s.txt",
    "gh release create v1 --notes-file s.txt",
    "gh gist create -d desc s.txt",
    'gh pr comment 1 --body "$(cat s.txt)"',
    'gh pr comment 1 --body "$(< s.txt)"',
    "gh api graphql --input s.txt",
  ]) {
    it(`bloqueia: ${cmd}`, () => {
      assert.ok(evaluate(cmd, "/w", leak), cmd);
    });
  }
  it("gh gist create: descrição não é tratada como arquivo", () => {
    assert.deepEqual(bodyFileArgs("gh gist create -d minha-desc a.txt"), ["a.txt"]);
  });
});

describe("paridade de padrões hook × bash (#8827/#8884)", () => {
  // Desde o #8884, `redact_public_text` deixou de duplicar os padrões via
  // sed — delega pro mesmo módulo (`.claude/hooks/lib/secret-patterns.mjs`)
  // que este próprio hook importa. "Paridade" agora é literal: mesma fonte,
  // não duas cópias que podem divergir.
  it("redact_public_text delega para o módulo compartilhado de padrões", () => {
    const src = readFileSync("hermes/scripts/continuo-pr-review.sh", "utf8");
    assert.ok(src.includes(".claude/hooks/lib/secret-patterns.mjs"));
  });
  it("o hook usa o mesmo módulo compartilhado (não duplica os padrões)", () => {
    const src = readFileSync(".claude/hooks/block-gh-comment-secrets.mjs", "utf8");
    assert.ok(src.includes("./lib/secret-patterns.mjs"));
  });
});

describe("hook como processo (contrato PreToolUse)", () => {
  const run = (command: string) =>
    spawnSync(process.execPath, [".claude/hooks/block-gh-comment-secrets.mjs"], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: process.cwd() }),
      encoding: "utf8",
    });
  it("emite deny para comentário com segredo", () => {
    const out = JSON.parse(run(`gh pr comment 1 --body "${OR_KEY}"`).stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  });
  it("silencioso para comentário limpo", () => {
    assert.equal(run('gh pr comment 1 --body "ok"').stdout, "");
  });
});

describe("continuo-pr-review.sh redige o REJECT_BODY (#8827)", () => {
  const src = readFileSync("hermes/scripts/continuo-pr-review.sh", "utf8");
  it("passa o corpo por redact_public_text antes do gh pr comment", () => {
    const redactAt = src.indexOf('REJECT_BODY=$(redact_public_text "$REJECT_BODY")');
    const commentAt = src.indexOf('gh pr comment "$pr" --body "$REJECT_BODY"');
    assert.ok(redactAt > 0 && commentAt > redactAt);
  });
  it("redact_public_text remove a chave de verdade (bash, via o módulo Node compartilhado)", () => {
    const fn = src.slice(src.indexOf("redact_public_text() {"), src.indexOf("INFRA_ERROR_LOG="));
    const r = spawnSync(
      "bash",
      ["-c", `REPO="$(pwd)"\n${fn}\nredact_public_text "$1"`, "_", `motivo ${OR_KEY} fim`],
      { encoding: "utf8", cwd: process.cwd() },
    );
    assert.equal(r.status, 0);
    assert.ok(!r.stdout.includes(OR_KEY));
    assert.match(r.stdout, /\[REDACTED_OPENROUTER\]/);
  });
});

// #9065: mesmo gap do #9056 (GitHub) nos padrões Slack/Doppler/Google/AWS —
// o `\b` antes do prefixo deixava escapar segredo colado a uma letra (flag
// curta colada ao valor, `-bxoxb-…`). Valores sintéticos montados em runtime.
describe("#9065: Slack/Doppler/Google/AWS sem word boundary antes do prefixo", () => {
  const SLACK = "xox" + "b-" + "1234567890-abcdefghijklmnop";
  const DOPPLER = "dp" + ".st." + "prd_" + "A1b2C3d4E5f6G7h8I9j0K1l2";
  const GOOGLE = "AI" + "za" + "Sy" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q";
  const AWS = "AK" + "IA" + "ABCDEFGH12345678";
  const cases: Array<[string, string]> = [
    ["Slack", SLACK],
    ["Doppler", DOPPLER],
    ["Google API", GOOGLE],
    ["AWS", AWS],
  ];
  it("sanidade dos sintéticos: comprimentos de Google (39) e AWS (20)", () => {
    assert.equal(GOOGLE.length, 39);
    assert.equal(AWS.length, 20);
  });
  for (const [name, secret] of cases) {
    it(`${name}: colado a uma letra é detectado e redigido`, () => {
      for (const text of [`-b${secret}`, `key${secret}`, `token:x${secret} fim`]) {
        assert.ok(findSecrets(text).includes(name), `${name} em ${JSON.stringify(text)}`);
        assert.ok(!redactSecrets(text).includes(secret), `redação de ${name}`);
      }
    });
    it(`${name}: isolado continua detectado`, () => {
      assert.ok(findSecrets(`veja ${secret} aqui`).includes(name));
    });
  }
  it("menção do prefixo em prosa não é falso positivo", () => {
    for (const body of [
      "Tokens Slack começam com xoxb- (bot) ou xoxp- (user).",
      "O Doppler usa dp.st. para service tokens e dp.pt. para pessoais.",
      "Chaves do Google começam com AIza e as da AWS com AKIA.",
      "O MAKIA123 e o XAIzaABC são identificadores curtos.",
      "Rodei o dp.st.curto e o xoxb-curto sem problema.",
    ]) {
      assert.deepEqual(findSecrets(body), [], body);
    }
  });
});

// #12746: a #12547 nasceu com o corpo da #12348 (0 edições na API). Causa
// provável: `--body-file` de nome genérico reaproveitado, com a escrita do
// corpo novo falhando em silêncio. Guard: nome sem número de 4+ dígitos é
// recusado; arquivo velho gera aviso sem recusa.
describe("#12746: nome único e frescor do --body-file", () => {
  const NOW = 1_800_000_000_000;
  const fresh = { statMtimeMs: () => NOW - 30_000, now: NOW };
  it("recusa o caso da issue: gh issue create com --body-file genérico", () => {
    for (const cmd of [
      "gh issue create --title t --label P3 --body-file /tmp/issue-body.md",
      "gh issue comment 12547 --body-file /tmp/scratch/comment.md",
      "gh pr create --title t --body-file pr-body.md",
      "gh pr edit 12135 --body-file=f1.md",
      "gh issue edit 12547 -F body.md",
      'cd /w && gh -R vjpixel/diaria-design issue create -t t -F "/tmp/a b.md"',
      "gh issue create -t t --body-file /tmp/12547/body.md",
    ]) {
      const r = evaluateBodyFileName(cmd, "/w", fresh);
      assert.ok(r.deny, cmd);
      assert.match(r.deny, /#12746/);
    }
  });
  it("aceita nome com número de 4+ dígitos, stdin e nome com expansão", () => {
    for (const cmd of [
      "gh pr create --title 'x (#12746)' --body-file /tmp/pr-body-12746-4821.md",
      "gh issue comment 12547 --body-file /tmp/c-12547-77.md",
      "gh issue create -t t --body-file /tmp/issue-nova-1762871234.md",
      "gh issue comment 1 --body-file - <<'EOF'\ncorpo\nEOF",
      'gh issue comment 1 --body-file "$F"',
      "gh pr create --body-file /tmp/pr-body-$RANDOM.md",
      "gh issue create --body-file issue-$(date +%s).md",
    ]) {
      assert.deepEqual(evaluateBodyFileName(cmd, "/w", fresh), {}, cmd);
    }
  });
  it("só gh issue|pr create|comment|edit: -F de gh api e texto citado não contam", () => {
    for (const cmd of [
      "gh api repos/o/r/issues/1/comments -F body=@c.md",
      "gh pr view 1 --json body",
      'git commit -m "rode gh issue comment 1 --body-file f.md"',
      "gh issue comment 1 --body-file - <<'EOF'\nexemplo: gh issue create --body-file body.md\nEOF",
      "cat > /tmp/x-12746-1.md <<'EOF'\ngh pr create --body-file pr.md\nEOF",
    ]) {
      assert.deepEqual(evaluateBodyFileName(cmd, "/w", fresh), {}, cmd);
    }
  });
  it("avisa sem recusar quando o arquivo tem mais de 10 min; recém-escrito ou ausente fica calado", () => {
    const cmd = "gh issue create -t t --body-file /tmp/issue-12547-1234.md";
    const old = evaluateBodyFileName(cmd, "/w", { statMtimeMs: () => NOW - BODY_FILE_STALE_MS - 60_000, now: NOW });
    assert.equal(old.deny, undefined);
    assert.match(old.warn ?? "", /#12746/);
    assert.match(old.warn ?? "", /11 min/);
    assert.deepEqual(evaluateBodyFileName(cmd, "/w", fresh), {});
    const missing = evaluateBodyFileName(cmd, "/w", {
      statMtimeMs: () => {
        throw new Error("ENOENT");
      },
      now: NOW,
    });
    assert.deepEqual(missing, {});
  });
  it("review da PR #12846: wrappers antes do gh, -Fx.md/-F=x.md, /dev/stdin e /dev/fd/0", () => {
    for (const cmd of [
      "env GH_TOKEN=x gh issue comment 1 --body-file body.md",
      "command gh pr create -t t --body-file pr.md",
      "exec gh issue edit 1 -F body.md",
      "timeout 30 gh issue create -t t --body-file issue.md",
      "nice -n 5 gh pr comment 1 --body-file c.md",
      "sudo -u x gh issue comment 1 --body-file c.md",
      "echo 1 | xargs -I{} gh issue comment {} --body-file c.md",
      "gh issue comment 1 -Fbody.md",
      "gh issue comment 1 -F=body.md",
    ]) {
      assert.ok(evaluateBodyFileName(cmd, "/w", fresh).deny, cmd);
    }
    for (const cmd of [
      "gh issue comment 1 --body-file /dev/stdin <<'EOF'\nok\nEOF",
      "gh issue comment 1 --body-file /dev/fd/0 < /tmp/x-12846-1.md",
      "gh issue comment 1 -F- <<'EOF'\nok\nEOF",
      "env A=1 gh issue comment 1 -F=/tmp/c-12846-1.md",
    ]) {
      assert.deepEqual(evaluateBodyFileName(cmd, "/w", fresh), {}, cmd);
    }
  });
  it("caminho relativo do --body-file é resolvido contra o cwd para o aviso de frescor", () => {
    const seen: string[] = [];
    evaluateBodyFileName("gh issue comment 1 --body-file sub/c-12846-1.md", "/w", {
      statMtimeMs: (p) => {
        seen.push(p);
        return NOW;
      },
      now: NOW,
    });
    // resolve() em vez do literal: no Windows o caminho resolvido é `C:\w\sub\...` (#13243).
    assert.deepEqual(seen, [resolve("/w", "sub/c-12846-1.md")]);
  });
  it("comandos obrigatórios do overnight (OVERNIGHT_REQUIRED_BASH_COMMANDS) não são negados pela regra de nome", () => {
    for (const c of OVERNIGHT_REQUIRED_BASH_COMMANDS) {
      assert.equal(evaluateBodyFileName(c.command, "/w", fresh).deny, undefined, c.command);
    }
  });
  it("isUniqueBodyFileName: mesma regra do gh-pr-review-api.ts (#12169), só o nome-base", () => {
    assert.ok(isUniqueBodyFileName("/tmp/sr-12169-4821.md"));
    assert.ok(!isUniqueBodyFileName("/tmp/12169/f1.md"));
    assert.ok(!isUniqueBodyFileName("C:\\tmp\\12169\\body.md"));
  });
  const runHook = (command: string) =>
    spawnSync(process.execPath, [".claude/hooks/block-gh-comment-secrets.mjs"], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: process.cwd() }),
      encoding: "utf8",
    });
  it("processo do hook: deny para nome genérico, aviso sem deny para arquivo velho, calado no stdin", () => {
    const deny = JSON.parse(runHook("gh issue create -t t --body-file /tmp/body.md").stdout);
    assert.equal(deny.hookSpecificOutput.permissionDecision, "deny");
    assert.match(deny.hookSpecificOutput.permissionDecisionReason, /#12746/);
    const dir = mkdtempSync(join(tmpdir(), "bodyfile-12746-"));
    const oldFile = join(dir, "issue-12746-4821.md");
    writeFileSync(oldFile, "corpo antigo");
    const past = new Date(Date.now() - BODY_FILE_STALE_MS - 5 * 60_000);
    utimesSync(oldFile, past, past);
    // Barras normais: no comando de shell a `\` do caminho do Windows vira escape (#13243).
    const warn = JSON.parse(runHook(`gh issue comment 1 --body-file "${oldFile.replace(/\\/g, "/")}"`).stdout);
    assert.equal(warn.hookSpecificOutput.permissionDecision, undefined);
    assert.match(warn.hookSpecificOutput.additionalContext, /#12746/);
    assert.match(warn.systemMessage, /#12746/);
    rmSync(dir, { recursive: true, force: true });
    assert.equal(runHook("gh issue comment 1 --body-file - <<'EOF'\nok\nEOF").stdout, "");
  });
  it("processo do hook: segredo no corpo é recusado pelo #8827 mesmo com --body-file genérico no mesmo comando", () => {
    const out = JSON.parse(runHook(`gh issue comment 1 --body "${OR_KEY}" && gh issue comment 2 --body-file /tmp/body.md`).stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /#8827/);
  });
  it("o tokenizer entra por import dinâmico em try: a checagem de segredos não depende dele", () => {
    const src = readFileSync(".claude/hooks/block-gh-comment-secrets.mjs", "utf8");
    assert.doesNotMatch(src, /^import[^\n]*protected-path-bash-write/m);
    assert.match(src, /try \{\n\s*shellLib = await import\("\.\.\/\.\.\/scripts\/lib\/protected-path-bash-write\.mjs"\);/);
  });
});

describe("#16505: heredoc não dispensa o que pode não ser o conteúdo publicado", () => {
  const post = "gh issue comment 1 --body-file c-16505.md";
  const write = "cat > c-16505.md <<'EOF'\ntexto\nEOF\n";
  const missing = () => {
    throw new Error("ENOENT");
  };
  // arquivo já existente com conteúdo antigo limpo
  const stale = () => "antigo";

  for (const extra of [
    "cp s.txt c-16505.md",
    "mv s.txt c-16505.md",
    "sed -i 's/texto/x/' c-16505.md",
    "cp s.txt ./c-16505.md",
    "cp s.txt *.md",
    "cp /x/c-16505.md .",
    "cat s.txt > ./c-16505.md",
    'cat s.txt > "$F"',
    "cat s.txt | tee ./c-16505.md",
    "bash -c 'cp s.txt c-16505.md'",
    "python3 fix.py",
    "git checkout -- c-16505.md",
    "if true; then cp s.txt c-16505.md; fi",
    "echo $(cp s.txt c-16505.md)",
  ]) {
    it(`nega sobrescrita depois do heredoc: ${extra}`, () => {
      const cmd = `${write}${extra}\n${post}`;
      assert.match(evaluate(cmd, "/w", missing) ?? "", /#16505/, cmd);
      assert.match(evaluate(cmd, "/w", stale) ?? "", /#16505/, cmd);
    });
  }

  for (const body of ["$(cat a.txt b.txt)", "`cat a.txt b.txt`", "x $(head -n 9 a.txt b.txt) y"]) {
    it(`nega heredoc sem aspas com substituição no corpo: ${body}`, () => {
      const cmd = `cat > c-16505.md <<EOF\n${body}\nEOF\n${post}`;
      assert.match(evaluate(cmd, "/w", missing) ?? "", /#16505/, cmd);
      assert.match(evaluate(cmd, "/w", stale) ?? "", /#16505/, cmd);
      const nested = `bash <<'FIM'\n${cmd}\nFIM`;
      assert.ok(evaluate(nested, "/w", missing), nested);
    });
  }

  for (const cmd of [
    `${write}${post}`,
    `mkdir -p x && ${write}${post} && rm c-16505.md`,
    `${write}git add a && git commit -m m && git push\n${post}`,
    `cat <<'EOF' | tee c-16505.md\ntexto\nEOF\n${post}`,
    `cat > c-16505.md <<EOF\ncusta \\$(x) e \\\`y\\\`\nEOF\n${post}`,
    `cat > c-16505.md <<'EOF'\nuse <<FIM e \`cp\` ou $(cat a b)\nEOF\n${post}`,
  ]) {
    it(`segue liberando: ${cmd.split("\n")[0]} (${cmd.length})`, () => {
      assert.equal(evaluate(cmd, "/w", missing), null, cmd);
    });
  }
});

describe("#16505: ajustes do review (cd, operador citado, delimitador numérico, maiúsculas)", () => {
  const post = "gh issue comment 1 --body-file c-16505.md";
  const write = "cat > c-16505.md <<'EOF'\ntexto\nEOF\n";
  const missing = () => {
    throw new Error("ENOENT");
  };
  const stale = () => "antigo";
  const denies = (cmd: string) => {
    assert.match(evaluate(cmd, "/w", missing) ?? "", /#16505/, cmd);
    assert.match(evaluate(cmd, "/w", stale) ?? "", /#16505/, cmd);
  };

  it("nega cd depois da gravação de caminho relativo", () => {
    denies(`${write}cd "$B"\n${post}`);
    denies(`${write}cd ../b && ${post}`);
  });
  it("libera cd antes da gravação e cd depois com caminho absoluto", () => {
    assert.equal(evaluate(`cd /x && ${write}${post}`, "/w", missing), null);
    const abs = "cat > /t/c-16505.md <<'EOF'\ntexto\nEOF\ncd /x\ngh issue comment 1 --body-file /t/c-16505.md";
    assert.equal(evaluate(abs, "/w", missing), null);
  });
  it("outro heredoc que cita a linha de abertura não esconde o operador real", () => {
    denies(
      `echo a\ncat > c-16505.md <<EOF\n$(cat a b)\nEOF\ncat <<'X'\ncat > c-16505.md <<EOF\nX\n${post}`,
    );
  });
  it("delimitador que começa por dígito", () => {
    denies(`cat > c-16505.md <<1\n$(cat a b)\n1\n${post}`);
  });
  it("nome comparado sem distinção de maiúsculas", () => {
    denies(`${write}cat s.txt > ./C-16505.MD\n${post}`);
    denies(`${write}cat s.txt | tee ./C-16505.MD\n${post}`);
  });
});

describe("#16505: heredoc sem aspas não libera variável de substituição ou com nome de segredo", () => {
  const stdin = (body: string) => `gh issue comment 1 --body-file - <<EOF\n${body}\nEOF`;
  const denies = (cmd: string) => assert.match(evaluate(cmd, "/w", () => "limpo") ?? "", /#16505/, cmd);
  const allows = (cmd: string) => assert.equal(evaluate(cmd, "/w", () => "limpo"), null, cmd);

  for (const assign of [
    "T=$(cat s.txt)",
    'T="$(cat s.txt)"',
    "T=`cat s.txt`",
    'export T="Bearer $(printenv X)"',
    "A=$(cat s.txt); T=$A",
    "T+=$(cat s.txt)",
    "for T in $(cat s.txt); do :; done",
    'read -r T <<<"$(cat s.txt)"',
    "read -r T < <(cat s.txt)",
    'printf -v T %s "$(cat s.txt)"',
    ': "${T:=$(cat s.txt)}"',
    "T=($(cat s.txt))",
  ]) {
    it(`nega variável atribuída por ${assign}`, () => {
      denies(`${assign}\n${stdin("valor $T")}`);
      denies(`${assign}\n${stdin("valor ${T}")}`);
    });
  }

  for (const name of ["GH_TOKEN", "OPENROUTER_API_KEY", "CLIENT_SECRET", "DB_PASSWORD", "STRIPE_KEY", "api_key"]) {
    it(`nega variável com nome de segredo: ${name}`, () => {
      denies(stdin(`x $${name} y`));
      denies(stdin(`x \${${name}:-nada} y`));
    });
  }

  for (const assign of [
    "T=$GH_TOKEN",
    'T="${OPENROUTER_API_KEY}"',
    "A=$GH_TOKEN; T=$A",
    "while read -r T; do :; done < <(cat s.txt)",
    "cat s.txt | while read -r T; do :; done",
    "cat s.txt | while IFS= read -r T; do :; done",
    "cat s.txt | { read T; }",
    "A=$(cat s.txt); T='Bearer '\"$A\"",
  ]) {
    it(`nega cópia ou leitura: ${assign}`, () => denies(`${assign}\n${stdin("valor $T")}`));
  }

  it("nega valor que passa do teto de análise, sem custo quadrático", () => {
    denies(`T="${"x".repeat(ASSIGN_VALUE_LIMIT + 1)}$GH_TOKEN"\n${stdin("$T")}`);
    allows(`T="${"x".repeat(100)}"\n${stdin("$T")}`);
    const start = Date.now();
    for (const filler of ['a="'.repeat(34_000), "read ".repeat(20_000), Array.from({ length: 14_000 }, (_, i) => `a${i}="`).join("")]) {
      evaluate(`${filler}\n${stdin("$T")}`, "/w", () => "limpo");
    }
    assert.ok(Date.now() - start < 60_000, `levou ${Date.now() - start} ms`);
  });

  it("nega nas outras formas de o heredoc chegar ao gh", () => {
    const set = "T=$(cat s.txt)\n";
    denies(`${set}cat <<EOF | gh pr comment 1 --body-file -\n$T\nEOF`);
    denies(`${set}gh pr comment 1 --body "$(cat <<EOF\n$T\nEOF\n)"`);
    denies(`${set}cat > c-16505.md <<EOF\n$T\nEOF\ngh issue comment 1 --body-file c-16505.md`);
    denies(`${set}cat > c-16505.md <<1\n$T\n1\ngh issue comment 1 --body-file c-16505.md`);
    denies(`bash <<'FIM'\n${set}${stdin("$T")}\nFIM`);
  });

  it("segue liberando o que não vem de comando nem tem nome de segredo", () => {
    allows(stdin("em $HOME e $PWD, item $N"));
    allows(`T=abc\n${stdin("$T")}`);
    allows(`n=$((1+2))\n${stdin("$n")}`);
    allows(`T=$(date)\n${stdin("custa \\$T e ${#T} letras")}`);
    allows("T=$(date)\ngh issue comment 1 --body-file - <<'EOF'\n$T $GH_TOKEN\nEOF");
  });
});

describe("#17155: quebra de linha e comentário entre o pipe e o gh", () => {
  const gh = "gh pr comment 1 --body-file -";
  const cat = "cat a-17155.md s-17155.md";
  const forms = [
    `echo "$(${cat})" |\n # c\n ${gh}`,
    `echo "$(${cat})" |\n ${gh}`,
    `echo "$(${cat})" | # c\n\n ${gh}`,
    `${cat} |\n # c\n ${gh}`,
    // subshell que recebe o pipe
    `${cat} | (${gh})`,
    `${cat} |\n # c\n (${gh})`,
    `${cat} | ( true; ${gh} )`,
    `${cat} | (cd . && ${gh})`,
    `${cat} | ( (${gh}) )`,
    `${cat} | (echo $(date); ${gh})`,
    `${cat} | (cat) | ${gh}`,
    `${cat} | { ${gh}; }`,
  ];
  it("nega quando o arquivo do pipe tem segredo", () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-17155-"));
    try {
      writeFileSync(join(dir, "a-17155.md"), "texto");
      writeFileSync(join(dir, "s-17155.md"), OR_KEY);
      // #8827 = segredo visto; #16473 = produtor opaco. Os dois negam.
      for (const c of forms) assert.match(evaluate(c, dir) ?? "", /#8827|#16473/, c);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("o subshell não prende ao pipeline o que vem depois dele", () => {
    const [a, b, c, d] = tokenizeShell("x | (y; z)\nw");
    assert.deepEqual([b.pipeline, c.pipeline], [a.pipeline, a.pipeline]);
    assert.notEqual(d.pipeline, a.pipeline);
  });
});

describe("#17173: heredoc de um irmão no subshell não vale pelo arquivo do outro", () => {
  const post = "gh pr comment 1 --body-file f-17173.md";
  const sub = (body: string) => `cat s-17173.md | (${body}\nx\nEOF\n${post}`;
  const forms = [
    sub("cat <<'EOF' >/dev/null; cat > f-17173.md)"),
    sub("cat <<'EOF' >/dev/null && cat > f-17173.md)"),
    sub("cat <<'EOF' | cat >/dev/null; cat > f-17173.md)"),
    sub("(cat <<'EOF' >/dev/null); cat > f-17173.md)"),
    sub("cat <<'EOF' >/dev/null; cat | tee f-17173.md)"),
    `cat s-17173.md | (cat <<'EOF' >/dev/null\nx\nEOF\ncat > f-17173.md)\n${post}`,
  ];
  it("nega o arquivo que ainda não existe", () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-17173-"));
    try {
      writeFileSync(join(dir, "s-17173.md"), OR_KEY);
      for (const c of forms) assert.notEqual(evaluate(c, dir), null, c);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("heredoc que de fato alimenta a gravação segue liberado", () => {
    for (const c of [`cat <<'EOF' | (cat > f-17173.md)\nx\nEOF\n${post}`, `true | (cat > f-17173.md <<'EOF'\nx\nEOF\n)\n${post}`]) {
      assert.equal(evaluate(c, "/w"), null, c);
    }
  });
});

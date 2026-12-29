// #17652: sobras do guard e do despacho no `agy`. Os comandos perigosos abaixo
// são só strings entregues ao guard: nada aqui os executa.
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error módulo .mjs sem tipos
import { askedByList, commandParts, decide, maskQuoted, matchBashRule, secretReason } from "../.agents/hooks/guard.mjs";

const reason = (CommandLine: string) => secretReason("run_command", { CommandLine });

test("remoção forçada escondida por aspas ou barra é negada", () => {
  for (const c of [
    'rm "-rf" x',
    "rm '-rf' x",
    'r"m" -rf x',
    "r''m -rf x",
    'rm -r"f" x',
    'rm "-r" "-f" x',
    'rm "--recursive" "--force" x',
    "rm $'-rf' x",
    'rm "a;b" -rf',
    "rm 'a|b' -rf",
    'rm "a\nb" -rf',
    "rm a\\;b -rf",
    "r\\m -rf x",
    "rm \\-rf x",
    'bash -c \'rm "a;b" -rf\'',
    'bash -c \'r"m" -rf x\'',
    'bash -c "rm \\"a;b\\" -rf"',
    "echo it's; rm \"-rf\" x; echo it's",
    "git commit -m 'a' && rm \"-rf\" x",
    'Remove-"Item" -Recurse -Force x',
    // Já negados antes.
    "rm -rf x",
    "rm -r -f x",
    'bash -c "rm -rf x"',
    "rm \\\n-rf x",
    "echo 'rm -rf x'",
  ]) assert.ok(reason(c), c);
});

test("texto citado e comandos comuns continuam passando", () => {
  for (const c of [
    "git commit -m 'evita rm -rf'",
    'git commit -m "evita rm -rf"',
    "git commit -m 'evita rm \"-rf\"'",
    "git commit -m 'a; rm -rf b'",
    "rm -r x; ls -f",
    'rm "a;b"',
    'rm "a b" && ls -rf',
    "rm -f 'x-r'",
    "echo \"não use rm\"",
    'grep -rf padroes.txt "src;lib"',
  ]) assert.equal(reason(c), undefined, c);
});

const RULES = ["Bash(curl *)", "Bash(node -e*)", "Bash(git push*)", "Bash(gh pr *)"];

test("embrulho com valor de opção não esconde o comando proibido", () => {
  for (const c of [
    "timeout -s KILL 5 curl x",
    "timeout -k 2 --signal KILL 5s curl x",
    "timeout --signal=KILL 0.5 curl x",
    "timeout 0.5 curl x",
    "timeout .5s curl x",
    "nice -n 10 curl x",
    "nice -10 curl x",
    "env -i curl x",
    "env -u HOME -i A=1 curl x",
    "env -- curl x",
    "time -p curl x",
    "exec -a nome curl x",
    "command -p curl x",
    "nohup nice -n 5 timeout -s TERM 3 curl x",
    'echo ok && bash -c "env -i curl x"',
    // Já negados antes.
    "timeout 5 curl x",
    "timeout -v 5 curl x",
    "nice curl x",
    "env A=1 curl x",
    "time curl x",
    'A="a b" curl x',
    'MSG="x" curl y',
    'CMD="curl x"; $CMD',
    "eval 'curl x'",
  ]) assert.ok(matchBashRule(RULES, c), c);
  assert.ok(askedByList({ permissions: { ask: RULES } }, "nice -n 10 git push"));
});

test("embrulho não inventa comando proibido", () => {
  for (const c of ["command -v curl", "env -u curl ls", "timeout -s KILL 5 ls curl", "nice -n 10 npm test", 'echo "falhou curl x"', "grep curl docs"]) {
    assert.equal(matchBashRule(RULES, c), undefined, c);
  }
});

test("opção repetida não trava o guard (guard que estoura o prazo libera a ação)", () => {
  const started = Date.now();
  for (const c of ["timeout " + "-s ".repeat(60) + "x", "nice " + "-n -5 ".repeat(60), "env " + "-u ".repeat(60), "time " + "-o ".repeat(60) + "x"]) {
    matchBashRule(RULES, c);
  }
  assert.ok(Date.now() - started < 2000);
});

test("as leituras de PREFIX continuam entre os pedaços", () => {
  assert.ok(commandParts("nice -n 10 ls").includes("-n 10 ls"));
});

test("a recusa da etapa sem supervisão orienta a passar texto por arquivo", () => {
  const call = { toolCall: { id: "1", name: "run_command", args: { CommandLine: "x --reason 'falhou (gh pr view 3)'" } } };
  const r = decide(call, { settings: {}, env: { DIARIA_AGY_DENY: JSON.stringify(RULES) }, bash: null, platform: "linux" });
  assert.equal(r.decision, "deny");
  assert.match(r.reason, /texto por arquivo/);
});

test("conteúdo citado que é comando se lê com os separadores dele", () => {
  for (const c of [
    "bash -c 'rm -f /tmp/a; grep -rn foo src'",
    'bash -lc "set -e; rm -f a.txt; cp -r b c"',
    `node -e "x('rm'); y('a -r'); z('b -f')"`,
    `gh pr create --body "$(cat <<'EOF'\n- remove o rm antigo\n- flag -r nova\n- flag -f nova\nEOF\n)"`,
    "sh -c \"bash -c 'rm -f a; ls -r'\"",
  ]) assert.equal(reason(c), undefined, c);
  for (const c of [
    'rm "a;b" -rf',
    "bash -c 'rm \"a;b\" -rf'",
    'bash -c "rm \\"a;b\\" -rf"',
    "sh -c \"bash -c 'rm \\\"a;b\\\" -rf'\"",
    '/bin/rm "a|b" -r -f',
    '"rm" "a\nb" -rf',
    "echo it's; rm \"a;b\" -rf; echo it's",
  ]) assert.ok(reason(c), c);
});

test("secretReason com 120 KB termina em tempo linear (hook que estoura o prazo libera a ação)", () => {
  const fill = (unit: string) => unit.repeat(Math.ceil(120_000 / unit.length));
  for (const c of [
    `cat '${fill("linha rm x -r;\n")}'`,
    `echo '${fill("rm;")}'`,
    fill("rm "),
    fill("rm -r "),
    `echo ${fill('"\\')}`,
    `echo ${fill("'")}`,
    `echo ${fill('\\"')}`,
    fill("Remove-Item "),
    fill("oauth"),
  ]) {
    const started = Date.now();
    reason(c);
    assert.ok(Date.now() - started < 2000, `${c.slice(0, 30)}: ${Date.now() - started} ms`);
  }
});

test("a checagem linear nega o mesmo que o regex que ela substituiu", () => {
  const old = /\brm\b(?=[^;&|\n]*\s(-\w*r|--recursive\b))(?=[^;&|\n]*\s(-\w*f|--force\b))|\bRemove-Item\b(?=.*-Recurse)(?=.*-Force)/i;
  const tokens = ["rm", "RM", " ", " ", "-", "--", "r", "f", "x", "recursive", "force", ";", "&", "|", "\n", "\r", "\u2028", "Remove-Item", "-Recurse", "-Force", "_"];
  let seed = 17652;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 20_000; i++) {
    const c = Array.from({ length: 1 + next(14) }, () => tokens[next(tokens.length)]).join("");
    if (old.test(c)) assert.ok(reason(c), JSON.stringify(c));
  }
});

test("o prazo do guard conta também a leitura do comando", () => {
  const times = [0, 200_000];
  const call = { toolCall: { id: "1", name: "run_command", args: { CommandLine: "ls" } } };
  const r = decide(call, { settings: { hooks: { PreToolUse: [{ hooks: [{ command: "x", args: [] }] }] } }, env: {}, bash: null, platform: "linux", now: () => times.shift()!, run: () => ({ status: 0 }) });
  assert.match(r.reason, /estouraram o prazo/);
});

test("máscara de aspas: igual ao regex que substituiu, e linear", () => {
  const old = /"(?:\\.|[^"\\])*"|'[^']*'|`[^`]*`|\$\([^()]*\)/g;
  const tokens = ['"', '"', "'", "`", "\\", "\\", "$", "(", ")", ";", "|", "&", "\n", "\r", "\u2028", "x", " "];
  let seed = 8412;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 50_000; i++) {
    const c = Array.from({ length: 1 + next(16) }, () => tokens[next(tokens.length)]).join("");
    assert.equal(maskQuoted(c), c.replace(old, (q) => q.replace(/[;|&\n]/g, "_")), JSON.stringify(c));
  }
  const started = Date.now();
  matchBashRule(RULES, `echo ${'\\"'.repeat(60_000)}`);
  assert.ok(Date.now() - started < 2000);
});

test("oauth…token segue negado", () => {
  for (const c of ["cat google-oauth-token.json", "cat oauthx_oauth_token", "cat OAUTH_TOKEN"]) assert.ok(reason(c), c);
  assert.equal(reason("cat oauth notas token"), undefined);
  for (const c of ["cat docs/token-oauth-notas.md", "cat token-oauth-x", "cat refresh-token-oauth.ts"]) assert.equal(reason(c), undefined, c);
});

// Recusa a mais, aceita: sem os caracteres de aspas não se distingue texto de argumento.
test("texto na mesma linha com rm e as flags entre aspas é negado", () => {
  for (const c of ['echo "rm" "-r" "-f"', 'gh pr create --body \'não use rm "-r" "-f"\'']) assert.ok(reason(c), c);
});

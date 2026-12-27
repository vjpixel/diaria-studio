/**
 * #16915: prosa com crases e `$(` gravada por `cat <<'D'`, seguida de outros
 * comandos, estourava a profundidade do detector e era negada como merge. A
 * transcrição original está noutra máquina; a forma abaixo é reconstruída.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { findGhPrMergeInvocations } from "../.claude/hooks/lib/gh-pr-merge-command.mjs";

const find = (command: string) => findGhPrMergeInvocations(command, { aliases: new Map() });

const PROSE = "// usa `$(` no texto\n".repeat(6);
const TAIL = ["grep -n 'inicio' scripts/lib/x.ts", "sed -i '2,5d' scripts/lib/x.ts"].join("\n");
// A forma do relato: com `$` na cauda ela volta a ser negada (falso positivo aceito).
const REPORTED_TAIL = [
  "START=$(grep -n 'inicio' scripts/lib/x.ts | cut -d: -f1)",
  "END=$(grep -n 'fim' scripts/lib/x.ts | cut -d: -f1)",
  'sed -i "$((START+1)),$((END-1))d" scripts/lib/x.ts',
].join("\n");
const build = (body: string, head = "cat > /tmp/s/bloco.ts <<'EOF'", tail = TAIL) =>
  `${head}\n${body}EOF\n${tail}`;

test("#16915: mínimo que disparava (crase + $( repetidos e uma linha depois do fecho)", () => {
  assert.deepEqual(find("cat > x <<'E'\n" + "`$(` ".repeat(6) + "\nE\nA=1"), []);
});

test("#16915: prosa com mais de 2000 caracteres e cauda literal não é merge", () => {
  const command = build(PROSE + "const x = 1;\n".repeat(150));
  assert.ok(command.length > 2000);
  assert.deepEqual(find(command), []);
  assert.deepEqual(find(build(PROSE, 'S=/tmp/s; cat <<"EOF" > $S/bloco.ts')), []);
  assert.ok(find(build(PROSE, undefined, REPORTED_TAIL)).length > 0);
});

test("#16915: saída de grep não chega ao sed nem à aritmética", () => {
  const deep = `: ${"$( ".repeat(10)}g{h..h} pr m{e..e}rge 5; : zzz${" )".repeat(10)}\n`;
  const assign = "A=$(grep -n zzz d | cut -d: -f1)\n";
  for (const command of [
    // nome de arquivo devolvido pelo grep sobre diretório
    build(deep, "cat > 'd/x[$(cd d;bash x*)]+1.z' <<'EOF'", `${assign}sed -n "$((A+1))p" f.txt`),
    build(deep, "cat > '1e/x;cd 1e;bash x*;#.z' <<'EOF'", `${assign}sed -n "\${A}p" f.txt`),
    // mensagem "Binary file …" avaliada como aritmética
    build(deep, "Binary='x[$(bash /tmp/x.sh)]'; cat > /tmp/x.sh <<'EOF'", `${assign}sed -n "$((A+1))p" f.txt`),
    // opções do ugrep que executam comando
    ...["--filter='sh:sh %'", "'--filter=sh:sh %'", "--pager=sh", "--view=sh", "--config=/tmp/x.sh", "---/tmp/x.sh", "-Q"]
      .map((opt) => build(deep, "cat > /tmp/x.sh <<'EOF'", `grep ${opt} x /tmp/x.sh`)),
  ]) {
    assert.ok(find(command).length > 0, command);
  }
});

test("#16915: merge escondido nas mesmas formas continua negado", () => {
  const hidden = [
    build(`${PROSE}gh pr merge 5\n`),
    build(`gh pr merge 5\n${PROSE}`),
    build(`${PROSE}g''h pr me\\rge 5\n`),
    build(`${PROSE}g\\\nh pr merge 5\n`),
    build(`${PROSE}$'\\x67\\x68' pr $'\\x6d' 5\n`),
    build(PROSE, undefined, `${TAIL}\ngh pr merge 5`),
    build(PROSE, undefined, "A=$(gh pr merge 5)"),
    build(PROSE, undefined, 'sed -i "$((A+1))d" x && gh pr merge 5'),
    // corpo que vai pra um shell, ou que o bash expande, segue lido
    build(PROSE, "cat <<'EOF' | sh"),
    build(PROSE, "cat > /tmp/s/bloco.ts <<EOF"),
    build(PROSE, "bash <<'EOF'"),
  ];
  // Sem `gh`/`merge` literais: só a cauda separa gravar de executar.
  const deep = (line: string) => `: ${"$( ".repeat(10)}${line}${" )".repeat(9)}\n`;
  const script = "cat > /tmp/x.sh <<'EOF'";
  for (const line of [
    "g{h..h} pr m{e..e}rge 5",
    "{g,g}h pr m{e,e}rge 5",
    "g{h..h} api -X PUT repos/o/r/pulls/5/m{e..e}rge",
    'GIT_EDITOR="$X" git commit',
  ]) {
    hidden.push(build(deep(line), script, "bash /tmp/x.sh"));
  }
  // `$'` partido por continuação de linha, mesmo com cauda inerte.
  hidden.push(build(deep("$\\\n'\\x67\\x68' pr m{e..e}rge 5")));
  for (const tail of [
    "sh < /tmp/x.sh",
    ". /tmp/x.sh",
    "source /tmp/x.sh",
    "/tmp/x.sh",
    "chmod +x /tmp/x.sh",
    "cat /tmp/x.sh | sh",
    "grep . /tmp/x.sh | sh",
    "grep . /tmp/x.sh > /tmp/y.sh",
    "A=$(bash /tmp/x.sh)",
    "A=$(grep -n x /tmp/x.sh | cut -d: -f2)",
    "A='x[$(bash /tmp/x.sh)]'\nsed -i \"$((A+1))d\" f.ts",
    'sed -i "$((A+1))d" f.ts',
    'sed -i "$A" f.ts',
    "sed -n '1e sh /tmp/x.sh' f.ts",
    "sed -i -f /tmp/x.sh f.ts",
    "sed -i '1d' f.ts -f /tmp/x.sh",
    "_=1\ngrep x 'y[$(bash /tmp/x.sh)]'\nsed -i \"$((_))d\" f.ts",
    "git commit -m ok",
    "echo ok; bash /tmp/x.sh",
    "echo ok && bash /tmp/x.sh",
    "echo $(bash /tmp/x.sh)",
  ]) {
    hidden.push(build(deep("g{h..h} pr m{e..e}rge 5"), script, tail));
  }
  // atribuição perigosa no cabeçalho, e arquivo com o nome de um programa da cauda
  hidden.push(build(PROSE, "BASH_ENV=/tmp/s/bloco.ts; cat > /tmp/s/bloco.ts <<'EOF'"));
  hidden.push(build(PROSE, "cat > /home/u/bin/grep <<'EOF'"));
  for (const command of hidden) assert.ok(find(command).length > 0, command);
});

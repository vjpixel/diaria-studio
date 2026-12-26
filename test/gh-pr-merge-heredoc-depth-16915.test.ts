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
const TAIL = [
  "START=$(grep -n 'inicio' scripts/lib/x.ts | cut -d: -f1)",
  "END=$(grep -n 'fim' scripts/lib/x.ts | cut -d: -f1)",
  'sed -i "$((START+1)),$((END-1))d" scripts/lib/x.ts',
].join("\n");
const build = (body: string, head = "cat > /tmp/s/bloco.ts <<'EOF'", tail = TAIL) =>
  `${head}\n${body}EOF\n${tail}`;

test("#16915: mínimo que disparava (crase + $( repetidos e uma linha depois do fecho)", () => {
  assert.deepEqual(find("cat > x <<'E'\n" + "`$(` ".repeat(6) + "\nE\nA=1"), []);
});

test("#16915: forma do relato, com mais de 2000 caracteres, não é merge", () => {
  const command = build(PROSE + "const x = 1;\n".repeat(150));
  assert.ok(command.length > 2000);
  assert.deepEqual(find(command), []);
  assert.deepEqual(find(build(PROSE, 'S=/tmp/s; cat <<"EOF" > $S/bloco.ts')), []);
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
  for (const command of hidden) assert.ok(find(command).length > 0, command);
});

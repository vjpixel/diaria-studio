import { it } from "node:test";
import assert from "node:assert/strict";
import { isGhPrMergeCommand } from "../.claude/hooks/lib/gh-pr-merge-command.mjs";

const guard = await import(new URL("../.claude/hooks/block-gh-pr-merge-subagent.mjs", import.meta.url).href);
const prose = "Relatório: o comando `gh pr merge 123 --squash` exige coordenação.\n".repeat(60);
const detects = (command: string) => guard.detectMergeForGuard(command).isMerge;

for (const quote of ["'", '"']) {
  for (const file of ["/tmp/report.md", "/tmp/report.py", "/tmp/report.sh", "/tmp/report"]) {
    for (const head of [`cat > ${file} <<${quote}EOF${quote}`, `cat <<${quote}EOF${quote} > ${file}`]) {
      const command = `${head}\n${prose}EOF`;
      it(`#16783: heredoc longo só gravado: ${head}`, () => {
        assert.ok(command.length > 2000);
        assert.equal(isGhPrMergeCommand(command, { aliases: new Map() }), false);
        assert.equal(detects(command), false);
      });
      it(`#16783: executar o arquivo mantém o bloqueio: ${head}`, () => {
        for (const tail of [`bash ${file}`, `python3 ${file}`, `. ${file}`, `cat ${file} | sh`, "gh pr merge 123 --squash"]) {
          assert.equal(detects(`${command}\n${tail}`), true, tail);
        }
      });
    }
  }
}

it("#16783: expansão de heredoc sem aspas e execução no cabeçalho continuam bloqueadas", () => {
  assert.equal(detects(`cat > /tmp/report.sh <<EOF\n${prose}$(gh pr merge 123)\nEOF`), true);
  assert.equal(detects(`cat > /tmp/report.sh <<'EOF' && sh /tmp/report.sh\n${prose}EOF`), true);
});

it("#16783: diagnóstico orienta usar Write para gravar texto", () => {
  assert.match(guard.buildRepoHint(["vjpixel/diaria-studio"], true, null, "comando com mais de 2000 caracteres"), /Para gravar texto.*Write/);
});

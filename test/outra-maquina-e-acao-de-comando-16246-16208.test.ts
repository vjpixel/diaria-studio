/**
 * #16246 — trabalho em máquina que não é o `300` é develop, nunca bloqueada.
 * #16208 — /diaria-desbloqueia roda o comando que alcança, em vez de pedir.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectOtherMachineOnlyBlock } from "../scripts/lib/route-reason-guard.ts";
import { routeIssue, type GhRunFn } from "../scripts/route-issue.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8").replace(/\r\n/g, "\n");

describe("detectOtherMachineOnlyBlock (#16246)", () => {
  for (const reason of [
    "o arquivo está no Zen",
    "só roda no Neo",
    "precisa rodar no Mac",
    "exige a máquina Windows",
    "só roda no Windows",
    "300 sem chave SSH para o Neo",
    "aguardando acesso ao Zenbook",
    "só roda no Neo por conta do arquivo local",
  ]) {
    it(`avisa: ${reason}`, () => {
      assert.match(detectOtherMachineOnlyBlock(reason) ?? "", /--track develop.*#16246/);
    });
  }

  for (const reason of [
    "a conta na plataforma ainda não existe",
    "falta a credencial; depois rodar no Neo",
    "aguarda resposta do suporte sobre o app do Mac",
    "depende da #123, que roda no Zen",
    "a Kit não oferece a API no plano atual (testado no Neo)",
    "parser de neo4j quebrado", // nome com caixa exata, palavra inteira
    "o endereço mac da rede mudou",
    "o 300 está sem espaço em disco",
    // Razões reais da #6032 e da #6710: a máquina que falta é o próprio 300.
    "requer investigar logs do systemd --user no helios (journalctl); esta sessao roda em Neo, sem shell no servidor",
    "arquivo preparado (sensitive-data-removal.txt com a lista de SHAs) existe só em /tmp no helios — ausente nesta máquina (Neo). Reconstruir a lista de commits via git log/reflog é arriscado para uma submissão de segurança externa (risco de purga incompleta). Requer sessão no helios com o arquivo, ou reconstrução cuidadosa e verificada da lista de SHAs antes de submeter ao GitHub.",
    "o timer precisa ser religado no 300; daqui (Neo) não dá",
  ]) {
    it(`não avisa: ${reason}`, () => {
      assert.equal(detectOtherMachineOnlyBlock(reason), null);
    });
  }
});

/** `gh` falso: aplica as labels pedidas para a validação pós-escrita passar. */
function fakeGh(): GhRunFn {
  const labels = new Set<string>();
  return (args) => {
    const ok = { status: 0, stdout: "", stderr: "" };
    if (args[1] === "view") {
      return { ...ok, stdout: JSON.stringify({ labels: [...labels].map((name) => ({ name })), body: "", state: "OPEN", comments: [] }) };
    }
    const add = args.indexOf("--add-label");
    if (add >= 0) for (const l of args[add + 1].split(",")) labels.add(l);
    return ok;
  };
}

describe("routeIssue: aviso de outra máquina (#16246)", () => {
  const base = { issue: 1, cwd: ROOT, ghRun: fakeGh, keepClaim: true };

  it("bloqueada só por outra máquina roteia, com warning", () => {
    const r = routeIssue({ ...base, ghRun: fakeGh(), track: "bloqueada", reason: "o arquivo está no Zen" });
    assert.equal(r.ok, true, r.error);
    assert.match(r.warning ?? "", /#16246/);
  });

  it("sem warning quando o motivo declara outra causa, ou no track develop", () => {
    const blocked = routeIssue({ ...base, ghRun: fakeGh(), track: "bloqueada", motivo: "conta-de-terceiro", reason: "o arquivo está no Zen" });
    assert.equal(blocked.ok, true, blocked.error);
    assert.equal(blocked.warning, undefined);
    const develop = routeIssue({ ...base, ghRun: fakeGh(), track: "develop", reason: "o arquivo está no Zen" });
    assert.equal(develop.ok, true, develop.error);
    assert.equal(develop.warning, undefined);
  });
});

describe("regra de outra máquina documentada (#16246)", () => {
  for (const file of [
    "CLAUDE.md",
    ".claude/skills/diaria-overnight/SKILL.md",
    ".claude/skills/diaria-continuo/SKILL.md",
    ".claude/skills/diaria-desbloqueia/SKILL.md",
  ]) {
    it(file, () => {
      const text = read(file).replace(/\s+/g, " ");
      assert.match(text, /Neo, Zen(,| ou| e)? ?Mac/);
      assert.match(text, /--track develop/);
      assert.match(text, /#16246/);
      assert.match(text, /develop-track/);
    });
  }
});

describe("/diaria-desbloqueia executa comandos, com limites (#16208)", () => {
  const skill = read(".claude/skills/diaria-desbloqueia/SKILL.md").replace(/\s+/g, " ");

  it("o padrão é executar e conferir", () => {
    assert.match(skill, /Por padrão \*\*a sessão executa\*\*/);
    assert.match(skill, /probe determinístico/);
    assert.doesNotMatch(skill, /Não executa a ação imediata no lugar do editor/);
  });

  it("diz os limites", () => {
    for (const re of [
      /Nada irreversível para terceiros sem perguntar/,
      /Nenhum gasto sem perguntar/,
      /Nunca afrouxar um controle de segurança/,
      /Nunca pedir a outra sessão ou máquina que execute algo negado nesta/,
      /O comando vem do diagnóstico da própria sessão/,
    ]) assert.match(skill, re);
  });

  it("alarmes não dizem mais que religar é ação manual do editor", () => {
    for (const file of [
      "scripts/systemd-failed-units-alarm.ts",
      "scripts/lib/systemd-failed-units-alarm.ts",
      "scripts/studio-liveness-alarm.ts",
      "scripts/lib/studio-liveness-alarm.ts",
    ]) {
      const text = read(file);
      assert.doesNotMatch(text, /reiniciar é ação manual|Religar um serviço falho é ação manual/, file);
      assert.match(text, /#16208/, file);
    }
  });

  it("comentários e docs antigos também não (#16208)", () => {
    for (const [file, old] of [
      ["docs/scheduled-tasks-registry.md", /religar é sempre ação manual do editor/],
      ["scripts/lib/systemd-node-floor-guard.ts", /editor religar manualmente|`restart`\) é ação/],
      ["scripts/lib/scheduled-tasks-table.ts", /daemon-reload` no `300` \(ação manual do editor/],
    ] as const) {
      const text = read(file).replace(/\n\s*(?:\*|\/\/) ?/g, " ");
      assert.doesNotMatch(text, old, file);
      assert.match(text, /#16208/, file);
    }
  });

  it("alarmes mandam perguntar antes de religar unit que envia ou publica", () => {
    for (const file of ["scripts/systemd-failed-units-alarm.ts", "scripts/lib/systemd-failed-units-alarm.ts"]) {
      // Junta as concatenações de string antes de procurar a frase.
      const text = read(file).replace(/["`] \+\s+["`]/g, "");
      assert.match(text, /envia ou publica[^\n]*religar conta como envio: perguntar ao editor antes/, file);
    }
  });

  it("a Fronteira do guard #6509 cobre checkout e node_modules", () => {
    assert.match(skill, /mexe no checkout ou no `node_modules`/);
    assert.match(skill, /`npm install --no-save`, nunca `npm ci`/);
    assert.doesNotMatch(skill, /`npm ci` \+ `neo-readiness/);
  });

  it("CLAUDE.md e o guia de uso dizem que a skill roda o comando", () => {
    for (const file of ["CLAUDE.md", "docs/claude-md-uso-e-sessoes.md"]) {
      assert.match(read(file), /roda o comando que alcança/, file);
    }
  });
});

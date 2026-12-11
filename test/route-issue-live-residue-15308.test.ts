/**
 * #15308 — resíduo "falta rodar ao vivo" não vai para `develop`.
 *
 * Corpus: as razões REAIS dos 5 rerroteamentos overnight→develop de
 * 11/12/2026 (#15217, #15224, #15225, #15227, #15246), copiadas dos
 * comentários `route-issue`. Nenhuma chamada `gh` real: `ghRun` é injetado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { routeIssue } from "../scripts/route-issue.ts";
import { detectLiveExecutionResidue } from "../scripts/lib/route-reason-guard.ts";

const RAZOES_REAIS: Array<[string, string]> = [
  ["#15217", "doc e docblock entraram pela PR #15268; resta o teste real por DM no TikTok, ação do editor (item 3)"],
  ["#15224", "REFS #15237 mergeada: falta medir ao vivo o teto da @vjpixel (rota video_url); exige publicação real com o editor"],
  [
    "#15225",
    "triada para overnight em 11/12, mas o código entrou pela PR #15255; o que resta é a primeira execução real contra Worker e Graph API (envio ao vivo, vedado ao overnight) e o Buffer manual",
  ],
  [
    "#15227",
    "REFS #15237 mergeada: faltam (a) pedido de auditoria do YouTube pela conta do editor e (b) medir publishAt ao vivo; exigem o editor e publicação real",
  ],
  [
    "#15246",
    "triada para overnight em 11/12, mas os itens 1 a 4 entraram pela PR #15289; o que resta exige execução ao vivo no 300 (item 5) e se junta ao item d da #15227 (item 6)",
  ],
];

describe("detectLiveExecutionResidue — corpus real de 11/12/2026", () => {
  for (const [issue, reason] of RAZOES_REAIS) {
    it(`${issue}: recusa e aponta agendada --until`, () => {
      const msg = detectLiveExecutionResidue(reason);
      assert.ok(msg, "esperava recusa");
      assert.match(msg, /--track agendada --until/);
    });
  }

  const legitimas = [
    "credencial-escopo (cat. A, #5694)",
    "decisão do editor de 04/11 já registrada; a remoção ainda exige o Chrome logado do Neo",
    "as duas opções exigem import real no Premiere",
    "exige a máquina do editor (label windows)",
    "escrita em .claude/ negada no modo agendado (#11255)",
    // Testes que já existiam e são sessão de verdade (issue-route.test.ts,
    // caso #12078): o editor destrava na hora, nada espera evento.
    "editor destravou ao vivo",
    "backfill de legendas é upload ao vivo no YouTube (guard de publicação proíbe executar)",
  ];
  for (const reason of legitimas) {
    it(`não recusa razão de sessão de verdade: "${reason}"`, () => {
      assert.equal(detectLiveExecutionResidue(reason), null);
    });
  }
});

describe("routeIssue --track develop com resíduo ao vivo (#15308)", () => {
  function run(extra: Partial<Parameters<typeof routeIssue>[0]>) {
    const calls: string[][] = [];
    let labels = ["enhancement", "P2", "triada-overnight"];
    const result = routeIssue({
      issue: 15225,
      track: "develop",
      reason: RAZOES_REAIS[2][1],
      now: new Date("2026-12-11T20:00:00Z"),
      cwd: "/tmp",
      ...extra,
      ghRun(args) {
        calls.push(args);
        if (args[1] === "view") {
          return {
            status: 0,
            stderr: "",
            stdout: args.includes("-q")
              ? "corpo"
              : JSON.stringify({ labels: labels.map((name) => ({ name })), body: "corpo", state: "OPEN", comments: [] }),
          };
        }
        if (args[1] === "edit") {
          if (args.includes("--remove-label")) {
            const rm = args[args.indexOf("--remove-label") + 1].split(",");
            labels = labels.filter((l) => !rm.includes(l));
          }
          if (args.includes("--add-label")) labels.push(...args[args.indexOf("--add-label") + 1].split(","));
        }
        return { status: 0, stderr: "", stdout: "" };
      },
    });
    return { result, calls, wrote: calls.some((c) => c[1] === "edit" || c[1] === "comment") };
  }

  it("o rerroteamento real da #15225 é recusado antes de qualquer chamada gh", () => {
    const { result, calls } = run({});
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /--track develop recusado/);
    assert.match(result.error ?? "", /agendada/);
    assert.equal(calls.length, 0);
  });

  it("--force sobrepõe (resíduo que exige mesmo o editor presente)", () => {
    const { result, wrote } = run({ force: true });
    assert.equal(result.ok, true, result.error);
    assert.equal(wrote, true);
  });

  it("develop com razão de sessão de verdade segue livre", () => {
    const { result } = run({ reason: "exige a máquina do editor (label windows)" });
    assert.equal(result.ok, true, result.error);
  });
});

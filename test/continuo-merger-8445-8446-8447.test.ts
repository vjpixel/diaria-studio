import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { formatEscalateHeadMarker } from "../scripts/lib/continuo-escalate-owner.ts";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** #11243: pulado só no Windows (Neo); no CI Linux e no `300` roda normal. */
const SKIP_WIN32 = process.platform === "win32" && "#11243: roda o jq real contra o script do watcher do continuo (300, Linux); o Git Bash do Windows não tem jq";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REVIEW_SH = join(ROOT, "hermes", "scripts", "continuo-pr-review.sh");
const WATCH_SH = join(ROOT, "hermes", "scripts", "watch-continuo-health.sh");
const review = readFileSync(REVIEW_SH, "utf8");
const watch = readFileSync(WATCH_SH, "utf8");

function bashSyntaxOk(path: string): void {
  const res = spawnSync("bash", ["-n", path], { encoding: "utf8" });
  assert.equal(res.status, 0, `bash -n falhou em ${path}: ${res.stderr}`);
}

describe("#8445 — PR com review de SHA antigo é re-revisada, não empurrada pro gate", () => {
  it("sintaxe bash válida", () => bashSyntaxOk(REVIEW_SH));

  it("o atalho 'já com review' consulta a obsolescência ANTES de ir ao portão de merge", () => {
    const authBlock = review.slice(review.indexOf('AUTH_OUT=$(npx tsx scripts/check-pr-review-authenticity.ts'));
    const staleCall = authBlock.indexOf("npx tsx scripts/check-continuo-review-stale.ts");
    // ancorado no `echo` real — o mesmo texto também aparece em comentários do cabeçalho
    const shortcut = authBlock.indexOf('echo "[continuo-pr-review] PR #$PR: já com review — direto ao merge"');
    assert.ok(staleCall > 0, "o atalho não chama check-continuo-review-stale.ts");
    assert.ok(shortcut > 0, "echo do atalho direto-ao-merge não encontrado");
    assert.ok(staleCall < shortcut, "a checagem de obsolescência tem de vir antes do atalho direto-ao-merge");
  });

  it("stale (exit 10) rebaixa AUTH_RC pra 1 (cai no caminho de review real); qualquer outro rc mantém o atalho", () => {
    // 10, nunca 1: o Node sai 1 em qualquer exceção não tratada (review da PR #8451)
    assert.match(review, /if \[ "\$STALE_RC" -eq 10 \]; then[\s\S]{0,500}AUTH_RC=1/);
    assert.doesNotMatch(review, /"\$STALE_RC" -eq 1 \]/, "reagir a exit 1 confunde crash do checker com stale");
    // o atalho vive no `else` — fresh/unknown/infra não re-revisam (sem laço de custo)
    // janela de 1200: o `else` também abriga o transporte de review do #14667
    assert.match(review, /AUTH_RC=1\s*\n\s*else[\s\S]{0,1200}try_merge_gate "\$PR"\s*\n\s*continue/);
  });

  it("o caminho de review real não tem filtro de label que anule o re-review de PR já escalada/rejeitada", () => {
    // A fatia termina no fim do laço `for PR` (marcador do bloco de entrega),
    // não no fim do arquivo: o que este guard proíbe é um filtro por label
    // DENTRO do caminho de review. O bloco de entrega que vem depois do laço
    // só monta a mensagem do Telegram, e cita os nomes dos labels pra o
    // editor achar a PR — citar não é filtrar, e sem este limite o guard
    // reprovaria a própria menção (achado ao vivo, 19/09/2026).
    const start = review.indexOf("# AUTH_RC 1 (self_review) ou 2 (no_review)");
    const end = review.indexOf("# Entrega SÓ QUANDO HÁ PROBLEMA");
    assert.ok(start > 0, "âncora de início do caminho de review real não encontrada");
    assert.ok(end > start, "âncora de fim (bloco de entrega) não encontrada depois do início");
    const realReview = review.slice(start, end);
    assert.doesNotMatch(realReview, /continuo-escalado|continuo-rejeitado/, "um filtro por label reintroduziria o deadlock");
  });
});

describe("#8446 — escalada reincidente vira sinal, não repetição muda", () => {
  it("'já sinalizada' incrementa o contador de reincidentes e guarda a PR", () => {
    assert.match(
      review,
      // `( >&2)?`: a linha de log virou stderr quando a entrega do cron passou
      // a só falar havendo problema (19/09/2026). O invariante deste guard é a
      // ADJACÊNCIA — log da reincidência e incremento do contador andam juntos
      // —, não o canal em que o log sai.
      /escalate \(já sinalizada\)"( >&2)?\s*\n\s*ESCALATED_RECURRING=\$\(\(ESCALATED_RECURRING \+ 1\)\)\s*\n\s*ESCALATED_RECURRING_PRS="\$ESCALATED_RECURRING_PRS #\$pr \(\$GATE_REASON\)"/,
    );
  });

  it("reincidências acumulam contador e PRs com seus motivos sem contar escalada nova", () => {
    const start = review.indexOf('        echo "[continuo-pr-review] PR #$pr: escalate (já sinalizada)"');
    assert.ok(start > 0, "ramo de reincidência não encontrado");
    const end = review.indexOf("      fi", start);
    assert.ok(end > start, "fim do ramo de reincidência não encontrado");
    const block = review.slice(start, end);
    const result = spawnSync("bash", ["-c", `set -euo pipefail
ESCALATED_RECURRING=0
ESCALATED_RECURRING_PRS=""
ESCALATED_NEW=0
pr=123
GATE_REASON="draft"
${block}
pr=456
GATE_REASON="bloqueio-execucao"
${block}
printf '%s\\n' "$ESCALATED_RECURRING" "$ESCALATED_RECURRING_PRS" "$ESCALATED_NEW"`], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "2\n #123 (draft) #456 (bloqueio-execucao)\n0\n");
    assert.equal(result.stderr.match(/escalate \(já sinalizada\)/g)?.length, 2);
  });

  it("os contadores são inicializados (set -u não pode quebrar o tick)", () => {
    assert.match(review, /^ESCALATED_RECURRING=0$/m);
    assert.match(review, /^ESCALATED_RECURRING_PRS=""$/m);
  });

  it("o resumo do tick emite linha ATENÇÃO própria só quando há reincidentes, listando as PRs", () => {
    assert.match(review, /if \[ "\$ESCALATED_RECURRING" -gt 0 \]; then\s*\n\s*echo "\[continuo-pr-review\] ATENÇÃO:[^"]*\$ESCALATED_RECURRING_PRS/);
  });

  it("a linha 'fim —' original é preservada (consumidores existentes não quebram)", () => {
    assert.match(review, /fim — revisadas=\$REVIEWED mergeadas=\$MERGED escaladas=\$ESCALATED rejeitadas=\$REJECTED/);
  });
});

describe("#8447 — PR bot/* não conta no alarme de fila parada", () => {
  it("sintaxe bash válida", () => bashSyntaxOk(WATCH_SH));

  it("a consulta da fila (§9) exclui bot/* via --jq do próprio gh", () => {
    const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));
    assert.match(
      section,
      /QUEUE_RAW_JSON=\$\(gh pr list --state open --json number,headRefName,createdAt,isDraft,labels,isCrossRepository \\\s*\n\s*--jq '\[\.\[\] \| select\(\.isCrossRepository != true\) \| select\(\.headRefName \| startswith\("bot\/"\) \| not\) \| select/,
    );
  });

  it("não sobrou nenhuma outra consulta de fila sem o filtro (a lista de números e a idade derivam do MESMO QUEUE_JSON)", () => {
    const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));
    const unfiltered = section.match(/gh pr list --state open --json[^\n]*\n(?!\s*--jq)/g) ?? [];
    assert.deepEqual(unfiltered, [], "há `gh pr list --state open` sem filtro de bot/* na §9");
  });
});

describe("#8862 — PR de resgate (draft + bloqueio-execucao) não conta no alarme de fila parada", () => {
  it("sintaxe bash válida", () => bashSyntaxOk(WATCH_SH));

  it("a consulta da fila (§9) exclui PR draft via --jq (desde o #14835, todo draft, o que cobre o de resgate)", () => {
    const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));
    assert.match(section, /select\(\.isDraft \| not\)/);
  });

  it("o jq real filtra uma PR draft+bloqueio-execucao (caso #8858), mantendo uma PR normal e removendo bot/*", { skip: SKIP_WIN32 }, () => {
    const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));
    const match = section.match(/--jq '(\[\.\[\][^\n]*\])'/);
    assert.ok(match, "expressão --jq não encontrada na §9");
    const jqExpr = match![1];

    const input = JSON.stringify([
      {
        number: 8858,
        headRefName: "continuo/rescue-master-x",
        createdAt: "2026-09-26T15:00:00Z",
        isDraft: true,
        labels: [{ name: "bloqueio-execucao" }],
      },
      {
        number: 9000,
        headRefName: "continuo/fix-x",
        createdAt: "2026-09-26T15:00:00Z",
        isDraft: false,
        labels: [],
      },
      {
        number: 9001,
        headRefName: "bot/heatmap",
        createdAt: "2026-09-01T15:00:00Z",
        isDraft: false,
        labels: [],
      },
    ]);
    const res = spawnSync("jq", [jqExpr], { input, encoding: "utf8" });
    assert.equal(res.status, 0, `jq falhou: ${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(
      out.map((pr: { number: number }) => pr.number),
      [9000],
      "só a PR normal (#9000) deveria sobrar — rescue draft (#8858) e bot/* (#9001) saem",
    );
  });
});

describe("#9031 — PR já escalada (continuo-escalado) não conta no alarme de fila parada", () => {
  it("sintaxe bash válida", () => bashSyntaxOk(WATCH_SH));

  it("o jq real filtra PR escalada draft (#8961) e não-draft (#9004) cujo head atual é o SHA escalado, mantendo uma PR normal", { skip: SKIP_WIN32 }, () => {
    const input = [
      {
        number: 8961,
        headRefName: "overnight/fix-8941-model-mix-opus",
        createdAt: "2026-09-28T15:25:00Z",
        isDraft: true,
        labels: [{ name: "continuo-escalado" }],
        escalatedHead: "aaaaaaa1",
        headSha: "aaaaaaa1",
      },
      {
        number: 9004,
        headRefName: "fix/template-mensal-imersao-1710",
        createdAt: "2026-09-29T01:50:00Z",
        isDraft: false,
        labels: [{ name: "no-regression-test" }, { name: "continuo-escalado" }],
        escalatedHead: "bbbbbbb2",
        headSha: "bbbbbbb2",
      },
      {
        number: 9000,
        headRefName: "continuo/fix-x",
        createdAt: "2026-09-26T15:00:00Z",
        isDraft: false,
        labels: [],
      },
    ];
    assert.deepEqual(
      runQueueFilters(input),
      [9000],
      "só a PR normal (#9000) deveria sobrar — as duas escaladas (#8961, #9004) já têm dono e saem",
    );
  });
});

// Extrai as DUAS expressões jq reais da §9 (a da consulta `gh pr list` e o
// filtro de escalada) e roda a sequência completa contra o jq de verdade.
function runQueueFilters(input: object[]): number[] {
  const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));
  const listMatch = section.match(/--jq '(\[\.\[\][^\n]*\])'/);
  assert.ok(listMatch, "expressão --jq da consulta gh pr list não encontrada na §9");
  const filterMatch = section.match(/QUEUE_ESCALATION_FILTER='([^'\n]+)'/);
  assert.ok(filterMatch, "QUEUE_ESCALATION_FILTER não encontrado na §9");
  const first = spawnSync("jq", ["-c", listMatch![1]], { input: JSON.stringify(input), encoding: "utf8" });
  assert.equal(first.status, 0, `jq (lista) falhou: ${first.stderr}`);
  const second = spawnSync("jq", ["-c", filterMatch![1]], { input: first.stdout, encoding: "utf8" });
  assert.equal(second.status, 0, `jq (escalada) falhou: ${second.stderr}`);
  return JSON.parse(second.stdout).map((pr: { number: number }) => pr.number);
}

describe("#9156/#9184 — exclusão de continuo-escalado vale só pro SHA escalado (push depois volta ao alarme)", () => {
  it("sintaxe bash válida", () => bashSyntaxOk(WATCH_SH));

  it("PR escalada + push POSTERIOR à escalada (head != SHA escalado) entra na fila do alarme", { skip: SKIP_WIN32 }, () => {
    const out = runQueueFilters([
      {
        number: 9100,
        headRefName: "continuo/fix-ci",
        createdAt: "2026-09-20T10:00:00Z",
        isDraft: false,
        labels: [{ name: "continuo-escalado" }],
        escalatedHead: "1111111aaaa",
        headSha: "2222222bbbb",
      },
    ]);
    assert.deepEqual(out, [9100], "PR consertada depois da escalada tem de voltar a contar no alarme");
  });

  it("#9184 item 2: commit ANTIGO (data de committer anterior à escalada) empurrado depois volta a contar", { skip: SKIP_WIN32 }, () => {
    // Na versão por datas, escalatedAt >= lastCommitAt excluía esta PR para sempre.
    const out = runQueueFilters([
      {
        number: 9110,
        headRefName: "continuo/x",
        createdAt: "2026-09-20T10:00:00Z",
        isDraft: false,
        labels: [{ name: "continuo-escalado" }],
        escalatedAt: "2026-09-20T12:05:00Z",
        lastCommitAt: "2026-09-20T12:00:00Z",
        escalatedHead: "aaaaaaa0",
        headSha: "ccccccc9",
      },
    ]);
    assert.deepEqual(out, [9110]);
  });

  it("#9184 item 1: re-escalada do head novo (marcador novo) volta a excluir", { skip: SKIP_WIN32 }, () => {
    const out = runQueueFilters([
      { number: 9111, headRefName: "e", createdAt: "2026-09-20T10:00:00Z", isDraft: false, labels: [{ name: "continuo-escalado" }], escalatedHead: "ddddddd4", headSha: "ddddddd4" },
    ]);
    assert.deepEqual(out, []);
  });

  it("dado de escalada/head indisponível = fail-open NA DIREÇÃO DO ALARME (a PR conta)", { skip: SKIP_WIN32 }, () => {
    const out = runQueueFilters([
      { number: 9101, headRefName: "a", createdAt: "2026-09-20T10:00:00Z", isDraft: false, labels: [{ name: "continuo-escalado" }] },
      { number: 9102, headRefName: "b", createdAt: "2026-09-20T10:00:00Z", isDraft: false, labels: [{ name: "continuo-escalado" }], escalatedHead: null, headSha: "abcdef1" },
      { number: 9103, headRefName: "c", createdAt: "2026-09-20T10:00:00Z", isDraft: false, labels: [{ name: "continuo-escalado" }], escalatedHead: "abcdef1", headSha: null },
    ]);
    assert.deepEqual(out, [9101, 9102, 9103]);
  });

  it("o script enriquece só as PRs escaladas com o último marcador de head escalado e o headRefOid", () => {
    const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));
    assert.match(section, /gh api "repos\/\{owner\}\/\{repo\}\/issues\/\$EN\/comments" --paginate/);
    assert.match(section, /gh pr view "\$EN" --json headRefOid/);
    // datas saíram de vez (#9184)
    assert.doesNotMatch(section, /issues\/\$EN\/events/);
    assert.doesNotMatch(section, /committer\.date/);
    assert.match(section, /QUEUE_JSON=\$\(printf '%s' "\$QUEUE_RAW_JSON" \| jq -c --argjson enrich "\$QUEUE_ENRICH" "\$QUEUE_ENRICH_MERGE"[\s\S]{0,120}jq -c "\$QUEUE_ESCALATION_FILTER"/);
  });

  it("a expressão --jq real de captura do marcador pega o ÚLTIMO SHA (vários por comentário, vários comentários)", { skip: SKIP_WIN32 }, () => {
    const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));
    const m = section.match(/--jq '(\.\[\] \| select\([^\n]*\| \.body \| capture[^\n]*)' 2>\/dev\/null \| tail -n 1\)/);
    assert.ok(m, "expressão de captura do marcador não encontrada");
    const comments = [
      { author_association: "OWNER", body: "texto <!-- continuo-escalate: head=aaaaaaa1 --> mais <!-- continuo-escalate: head=bbbbbbb2 -->" },
      { author_association: "OWNER", body: "sem marcador" },
      { author_association: "OWNER", body: "<!-- continuo-escalate: head=ccccccc3 -->" },
      { author_association: "OWNER", body: "outro sem marcador" },
      // #9632: marcador de conta sem vínculo (repo público) nunca conta —
      // senão um terceiro silenciaria o alarme de fila postando o head atual.
      { author_association: "NONE", body: "<!-- continuo-escalate: head=ddddddd4 -->" },
    ];
    const res = spawnSync("jq", ["-r", m![1]], { input: JSON.stringify(comments), encoding: "utf8" });
    assert.equal(res.status, 0, `jq falhou: ${res.stderr}`);
    const lines = res.stdout.trim().split("\n");
    assert.deepEqual(lines, ["aaaaaaa1", "bbbbbbb2", "ccccccc3"]);
    assert.equal(lines[lines.length - 1], "ccccccc3");
  });

  it("o marcador que o watcher lê é o mesmo que check-continuo-escalate-label.ts grava", { skip: SKIP_WIN32 }, () => {
    const out = formatEscalateHeadMarker("0123abcd");
    const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));
    const m = section.match(/--jq '(\.\[\] \| select\([^\n]*\| \.body \| capture[^\n]*)' 2>\/dev\/null \| tail -n 1\)/);
    const res = spawnSync("jq", ["-r", m![1]], { input: JSON.stringify([{ author_association: "OWNER", body: out }]), encoding: "utf8" });
    assert.equal(res.stdout.trim(), "0123abcd");
  });

  it("o merge real do mapa de enriquecimento (chave string × .number numérico) alimenta o filtro", { skip: SKIP_WIN32 }, () => {
    const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));
    const mergeMatch = section.match(/QUEUE_ENRICH_MERGE='([^'\n]+)'/);
    const filterMatch = section.match(/QUEUE_ESCALATION_FILTER='([^'\n]+)'/);
    assert.ok(mergeMatch && filterMatch, "QUEUE_ENRICH_MERGE/QUEUE_ESCALATION_FILTER não encontrados");
    const raw = [
      { number: 1, headRefName: "a", createdAt: "2026-09-20T00:00:00Z", isDraft: false, labels: [{ name: "continuo-escalado" }] },
      { number: 2, headRefName: "b", createdAt: "2026-09-20T00:00:00Z", isDraft: false, labels: [{ name: "continuo-escalado" }] },
      { number: 3, headRefName: "c", createdAt: "2026-09-20T00:00:00Z", isDraft: false, labels: [] },
    ];
    const enrich = {
      "1": { escalatedHead: "aaaaaaa1", headSha: "bbbbbbb2" }, // push depois → conta
      "2": { escalatedHead: "ccccccc3", headSha: "ccccccc3" }, // escalada vigente → sai
    };
    const merged = spawnSync("jq", ["-c", "--argjson", "enrich", JSON.stringify(enrich), mergeMatch![1]], { input: JSON.stringify(raw), encoding: "utf8" });
    assert.equal(merged.status, 0, `jq (merge) falhou: ${merged.stderr}`);
    const filtered = spawnSync("jq", ["-c", filterMatch![1]], { input: merged.stdout, encoding: "utf8" });
    assert.equal(filtered.status, 0, `jq (filtro) falhou: ${filtered.stderr}`);
    assert.deepEqual(JSON.parse(filtered.stdout).map((p: { number: number }) => p.number), [1, 3]);
  });

  it("falha do filtro de escalada tem mensagem própria (não se passa por falha do gh pr list)", () => {
    const section = watch.slice(watch.indexOf("QUEUE_COUNT_THRESHOLD=5"));
    assert.match(section, /INDETERMINADO \(filtro de escalada #9156 falhou\)/);
  });
});

describe("#8445 — a verificação automática está LIGADA (não depende de alguém lembrar)", () => {
  it("watch-continuo-health.sh chama o detector e abre issue P1 no alarme", () => {
    assert.match(watch, /check-continuo-stale-review-health\.ts --json/);
    assert.match(watch, /file_issue "\[watch-continuo\] review obsoleto sem resolução"[\s\S]{0,400}"bug,P1"/);
  });

  it("a seção 14 roda ANTES do fim da varredura (senão nunca executa) e indeterminate não alarma", () => {
    const sec = watch.indexOf("# ── 14. review obsoleto");
    // #8454: a linha final virou `note` (log, não stdout) — rotina "ok"/
    // "indeterminado" nunca mais é `echo` puro, mesmo padrão das outras 13
    // seções (só `file_issue`/FAILS chegam ao stdout do tick limpo).
    const end = watch.indexOf('note "[watch] varredura concluída');
    assert.ok(sec > 0 && sec < end, "seção 14 tem de vir antes do 'varredura concluída'");
    assert.match(watch.slice(sec, end), /indeterminate" \]; then\s*\n\s*note "\[watch\] review obsoleto: indeterminado[^"]*não alarma/);
  });
});

describe("#8445 — dedup da seção 14 (guard #6771: marcador precisa ser substring do título)", () => {
  it("o marcador do file_issue da seção 14 está contido no título criado pela MESMA chamada", () => {
    const m = watch.match(/file_issue "(\[watch-continuo\] review obsoleto sem resolução)" \\s*\n\s*"([^"]+)"/);
    assert.ok(m, "chamada file_issue da seção 14 não encontrada");
    assert.ok(m![2].includes(m![1]), `marcador "${m![1]}" ausente do título "${m![2]}" — have_issue nunca acharia a issue criada e o watch duplicaria a cada corrida`);
  });
});

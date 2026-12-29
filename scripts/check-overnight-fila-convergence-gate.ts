#!/usr/bin/env npx tsx
/**
 * check-overnight-fila-convergence-gate.ts (#6435)
 *
 * Gate MECÂNICO pro re-scan de convergência da Fase 1 passo 1 de
 * `.claude/skills/diaria-overnight/SKILL.md` — o ponto DENTRO do loop
 * principal onde o coordenador precisa decidir "a fila elegível esgotou
 * de verdade, ou só parece esgotada porque não confiro `gh issue list`
 * de novo?" antes de declarar convergência e seguir pra Fase 1.5.
 *
 * Até esta issue, aquele ponto era só PROSA ("fazer um re-scan") — os 5
 * gates da Fase 2 (`check-state-changed-pending.ts` e os 4 vizinhos, ver
 * SKILL.md passos 0.5-0.9) têm `exit 1` mecânico que BLOQUEIA a compilação
 * do relatório se a condição não for satisfeita; a Fase 1 passo 1 não tinha
 * nenhum gate equivalente, e prosa é pulável sob pressão de contexto —
 * achado ao vivo na rodada 260827b (#6435): o coordenador declarou "fila
 * esgotada" e seguiu direto pra Fase 1.5 sem re-scan, e só pegou a issue
 * nova (#6431, criada depois da varredura inicial) porque o EDITOR
 * perguntou diretamente. Sem essa pergunta, a issue ficaria de fora do
 * relatório da noite.
 *
 * ## O que faz
 *
 * Cada varredura executada soma 1 em `rescans_done` no plan.json (#17819):
 * contador de observabilidade, nenhuma lógica de parada o lê (#5272).
 *
 * Reusa a MESMA lógica pura de convergência que a Fase 2 já usa
 * (`checkConvergenceScan`/`findMissingConvergenceIssues`,
 * `scripts/lib/state-changed-tracker.ts`) e o MESMO fetch fail-soft
 * (`fetchOpenIssuesForConvergence`, exportado de
 * `scripts/check-state-changed-pending.ts`) — não reimplementa nada, só dá
 * um ponto de entrada e uma mensagem dedicados ao momento DENTRO do loop
 * (antes de declarar convergência), diferente do ponto de saída (antes do
 * relatório) que `check-state-changed-pending.ts` cobre. As DUAS chamadas
 * continuam necessárias — não são redundantes: esta roda a cada vez que a
 * fila elegível esvazia dentro da Fase 1 (pode acontecer várias vezes numa
 * rodada longa, #5272 removeu o cap de re-varreduras); aquela roda 1x, no
 * fim, como último gate antes do relatório.
 *
 * `exit 0` = nenhuma issue nova/fora do conjunto conhecido — convergência
 * real, seguro declarar a fila esgotada e avançar (pra Fase 1.5, ou pro
 * próximo re-scan se `--loop` indicar que ainda há trabalho). `exit 1` =
 * lista de issues novas — voltar e classificá-las (aceitar como `mid-round`
 * elegível, ou `pulada` com motivo do vocabulário de `overnight-plan-motivo.ts`)
 * antes de repetir a checagem.
 *
 * **Multi-repo (#10618, fatia 4):** além do diaria-studio, varre todo repo
 * de `platform.config.json → issue_repos` (`scanForeignConvergence`, a mesma
 * fonte do gate da Fase 2), mesmo sem entrada dele no plano — o diaria-design
 * entra por padrão na fila da rodada. Issue nova de lá sai como
 * `owner/repo#N`; repo não varrido vira `ok PARCIAL`, nunca "confirmada".
 *
 * Uso (chamado pelo coordenador toda vez que a Fase 1 passo 1 esvaziar a fila):
 *   npx tsx scripts/check-overnight-fila-convergence-gate.ts --plan data/overnight/{AAMMDD}/plan.json
 *
 * @see scripts/lib/state-changed-tracker.ts (lógica pura, fonte única)
 * @see scripts/check-state-changed-pending.ts (gate irmão — mesma lógica, ponto de SAÍDA/Fase 2)
 * @see .claude/skills/diaria-overnight/SKILL.md Fase 1 passo 1
 */

import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { readPlanJson } from "./lib/plan-safe-backup.ts";
import {
  checkConvergenceScan,
  recordConvergenceScan,
  type PlanWithGoal,
} from "./lib/state-changed-tracker.ts";
import { fetchOpenIssuesForConvergence, scanForeignConvergence } from "./check-state-changed-pending.ts";
import { resolveAgainstMainCheckout } from "./lib/main-checkout-root.ts";
refuseDryRunEntrypoint(import.meta.url, "check-overnight-fila-convergence-gate.ts"); // #17821

if (isMainModule(import.meta.url)) {
  const { values } = parseArgs(process.argv.slice(2));
  const planPath = values.plan ? resolveAgainstMainCheckout(values.plan) : undefined; // #17819
  if (!planPath) {
    console.error("[check-overnight-fila-convergence-gate] uso: --plan {path}");
    process.exit(2);
  }
  // #11726: leitor único — recupera a cópia de conflito do OneDrive
  // (`plan-*-safeBackup-*.json`) antes de concluir que o plano não existe.
  const planRead = readPlanJson(planPath);
  if (planRead.status === "missing") {
    console.error(`[check-overnight-fila-convergence-gate] ${planRead.message}`);
    process.exit(2);
  }

  const fetched = fetchOpenIssuesForConvergence(process.cwd());
  if (fetched.error) {
    // Fail-soft (#738): `gh` indisponível não trava a rodada — mas, ao
    // contrário do gate de Fase 2 (que já tem outras 4 checagens
    // cobrindo o encerramento), este é o ÚNICO freio mecânico do meio do
    // loop. Sair 0 com aviso explícito é o comportamento correto (não
    // inventar convergência que não foi verificada), mas o texto deixa
    // claro que "ok" aqui não é "confirmado".
    console.error(
      `[check-overnight-fila-convergence-gate] gh indisponível — re-scan NÃO executado (fail-soft, #738): ${fetched.error}`,
    );
    console.log("ok (não verificado) — trate como convergência NÃO confirmada, não como 'nenhuma issue nova'.");
    process.exit(0);
  }

  if (planRead.status !== "ok") {
    console.error(
      `[check-overnight-fila-convergence-gate] plan.json malformado — re-scan NÃO executado (fail-soft, #738): ${planRead.message}`,
    );
    console.log("ok (não verificado) — trate como convergência NÃO confirmada.");
    process.exit(0);
  }
  const planRaw: unknown = planRead.plan;

  const convergence = checkConvergenceScan(planRaw as PlanWithGoal, fetched.issues);
  // #10618 (fatia 4): o diaria-design (e todo repo de `issue_repos`) entra
  // por padrão na fila da rodada, então a convergência varre também esses
  // repos — antes este gate era só-studio e uma issue nova do design criada
  // no meio da rodada passava sem ser vista.
  const foreign = scanForeignConvergence(planRaw as PlanWithGoal, process.cwd());
  recordConvergenceScan(
    planPath,
    convergence.novas_encontradas + foreign.missing.length,
    undefined,
    foreign.notScanned,
    { countRescan: true },
  );
  if (foreign.notScanned.length > 0) {
    console.error(
      `[check-overnight-fila-convergence-gate] re-scan NÃO executado para: ${foreign.notScanned.join("; ")} (#10618 — issue nova desses repos não foi checada)`,
    );
  }

  const studioMissing = convergence.status === "missing" ? convergence.issues : [];
  if (studioMissing.length === 0 && foreign.missing.length === 0) {
    if (foreign.notScanned.length > 0) {
      console.log(
        "ok PARCIAL — nenhuma issue nova nos repos varridos; os repos NÃO varridos acima ficam como convergência NÃO confirmada.",
      );
    } else {
      console.log("ok — convergência confirmada: nenhuma issue nova/fora do conjunto conhecido em gh issue list.");
    }
    process.exit(0);
  }

  const list = [...studioMissing.map((n) => `#${n}`), ...foreign.missing].join(", ");
  console.error(
    `[check-overnight-fila-convergence-gate] issue(s) nova(s) fora de goal.target_set/tiers/issues[]: ${list} — classifique cada uma (mid-round elegível OU pulada com motivo válido) antes de declarar a fila esgotada.`,
  );
  process.exit(1);
}

/**
 * orchestrator-prompt.test.ts (#634 frente C)
 *
 * Snapshot test do conteúdo dos arquivos orchestrator.md + sub-arquivos.
 * Objetivo: detectar remoção acidental de seções ou invariantes críticos
 * durante refactors. Não testa comportamento — testa presença de conteúdo.
 *
 * Para atualizar o snapshot intencionalmente após refactor legítimo:
 *   NODE_TEST_SNAPSHOTS=1 npx tsx --test test/orchestrator-prompt.test.ts
 *
 * Desde o #9709 o snapshot tem uma entrada (hash + linhas) POR playbook, uma
 * linha cada, separadas por linha em branco — PRs concorrentes que mexem em
 * playbooks diferentes fazem merge limpo do .snap.json. Formato e comparação:
 * scripts/lib/orchestrator-snapshot.ts.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ORCHESTRATOR_FILES, orchestratorFileRepoPath } from "../scripts/lib/orchestrator-files.ts";
import { readStage0Playbook, readStage1Playbook } from "../scripts/lib/stage01-playbook.ts";
import {
  buildSnapshot,
  diffSnapshot,
  formatSnapshotFailure,
  isCleanDiff,
  parseSnapshot,
  serializeSnapshot,
} from "../scripts/lib/orchestrator-snapshot.ts";
import { readStage4Playbook, readStage4FallbackViaPointer } from "../scripts/lib/stage4-playbook.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AGENTS_DIR = resolve(ROOT, ".claude/agents");
const SNAPSHOT_PATH = resolve(ROOT, "test/__snapshots__/orchestrator-prompt.snap.json");

// ORCHESTRATOR_FILES agora vive em scripts/lib/orchestrator-files.ts (#7277)
// — fonte única compartilhada com scripts/which-set-guards.ts (SET_GUARDS),
// que precisa da MESMA lista pra apontar este teste quando um subagente
// edita qualquer orchestrator-stage-*.md sem tocar este arquivo. Histórico
// de por que "orchestrator-stage-6.md" está aqui: #4574 (era um gap
// pré-existente — Stage 6 tem o guard GATE-BLOCKING de slug do WhatsApp,
// #4570, e não tinha cobertura de snapshot nenhuma antes daquela PR).

/** Invariants that must be present in the combined orchestrator content. */
const REQUIRED_INVARIANTS = [
  // Cross-file structural requirements
  "Stage 0",
  "Stage 1",
  "## Stage 0",
  "## Stage 1",
  "Etapa 2",
  "Etapa 3",
  "Etapa 4",
  "Etapa 5",
  // Critical operational invariants
  "GATE HUMANO",
  "01-categorized.md",
  "01-approved.json",
  // Anti-skip guards
  "validate-pool",                         // inject-inbox-urls sentinel
  // Stage 5 publication safety
  "confirmação explícita",
  // Smoke-compatible sections
  "inbox-drain",
  "scorer",
  "render-categorized-md",
  // #1783: marks de status que fecham a duração de S0/S4/S5 no relatório
  "--stage 0 --status running",
  "--stage 0 --status done",
  "--stage 4 --status running",
  "--stage 5 --status running",
  "mark-done canônico do Stage 5 é o §5i",
  // #2145: lint de consistência post_pixel↔D1 no gate do Stage 4
  "post_pixel-matches-d1",
];

function readOrchestratorFiles(): Record<string, string> {
  const contents: Record<string, string> = {};
  for (const file of ORCHESTRATOR_FILES) {
    const path = resolve(ROOT, orchestratorFileRepoPath(file)); // #14929: fallback do Stage 4 em context/
    assert.ok(existsSync(path), `Orchestrator file missing: ${file}`);
    contents[file] = readFileSync(path, "utf8");
  }
  return contents;
}

/**
 * Recorta a lista "Regras de apresentação:" do playbook do Stage 4 pela
 * estrutura, não por uma janela fixa de caracteres (#11752). A seção é o
 * cabeçalho seguido da lista de bullets contígua: termina na primeira linha
 * em branco (ou no fim do arquivo). Antes, o teste olhava só os 2000
 * caracteres depois do cabeçalho, e um bullet novo empurrava
 * `{social_critic_block}` para fora da janela (#11735 teve de encurtar texto
 * útil do playbook só para o teste passar).
 *
 * Devolve `null` se o cabeçalho não existir.
 */
function extractPresentationRulesSection(md: string): string | null {
  const header = "Regras de apresentação:";
  const start = md.indexOf(header);
  if (start === -1) return null;
  const rest = md.slice(start).replace(/\r\n/g, "\n");
  const blank = rest.search(/\n[ \t]*\n/);
  return blank === -1 ? rest : rest.slice(0, blank);
}

function writeSnapshot(contents: Record<string, string>): void {
  writeFileSync(SNAPSHOT_PATH, serializeSnapshot(ORCHESTRATOR_FILES, buildSnapshot(ORCHESTRATOR_FILES, contents)), "utf8");
}

describe("orchestrator-prompt (#634)", () => {
  const contents = readOrchestratorFiles();
  const combined = Object.values(contents).join("\n");

  it("todos os arquivos existem e são não-vazios", () => {
    for (const [file, content] of Object.entries(contents)) {
      assert.ok(content.length > 100, `${file} parece vazio (< 100 chars)`);
    }
  });

  it("tamanhos de arquivo dentro dos targets", () => {
    const lines = Object.fromEntries(
      Object.entries(contents).map(([f, c]) => [f, c.split("\n").length]),
    );
    // root orchestrator.md ≤ 200 linhas
    assert.ok(lines["orchestrator.md"] <= 200, `orchestrator.md tem ${lines["orchestrator.md"]} linhas (target ≤200)`);

    // #3445: teto POR-ARQUIVO (substitui o teto único 790 compartilhado por todos
    // os sub-arquivos, #634→#3202). O teto único era, na prática, um ratchet que
    // só cresceu (450→790 ao longo de ~15 bumps, ver histórico no git blame deste
    // arquivo) e nunca pegou crescimento de um arquivo PEQUENO até perto do dobro
    // do seu tamanho real — ex: stage-3.md (122 linhas) podia sextuplicar antes
    // de falhar. Cada teto abaixo é o tamanho medido em 260713 (pós-auditoria
    // #3445 — stage-1 perdeu a seção morta 1p2/#1553; stage-4 ganhou o fluxo de
    // re-humanização scoped #3446, líquido +15) + ~15 linhas de headroom. Bump
    // exige decisão consciente (igual ao teto único antigo) — só que agora por
    // arquivo, então crescimento de um sub-arquivo pequeno não passa despercebido
    // sob a sombra do teto de um arquivo grande.
    const PER_FILE_LINE_BUDGET: Record<string, number> = {
      // #3530: +6 linhas (resolução de {EDITION_DIR} em §0a + fix nested-aware
      // em §0l + resolução da edição referenciada em §0-replies). Teto bumped
      // de 520→535 com headroom (era 521 medido pós-#3530).
      // #5415: +75 linhas líquidas (91 inserções, 16 remoções — cutover pro
      // runner determinístico `scripts/stage-0-run.ts`: bloco novo "Runner
      // determinístico" no topo do Stage 0 documentando o protocolo de 2
      // fases + interpretação do JSON de saída, e um marcador "(→ coberto
      // por stage-0-run.ts; referência/fallback)" em cada header de
      // subseção que o script cobre). A prosa detalhada de cada subseção
      // foi preservada de propósito — é o fallback se o script
      // faltar/falhar, e a documentação do que o script faz e por quê (a
      // issue #5415 pede explicitamente "não apagar a documentação").
      // Arquivo foi a 610 linhas (contagem de `content.split("\n").length`,
      // igual à usada por este teste). Teto bumped de 535→625 com headroom
      // pequeno.
      // #14030: a prosa de fallback saiu para orchestrator-stage-0-fallback.md
      // e o §0-replies para orchestrator-stage-0-replies.md. Principal 239,
      // fallback 349, replies 47 linhas; tetos com headroom pequeno. O teto
      // de bytes é o de test/stage01-playbook-split-14030.test.ts.
      "orchestrator-stage-0-preflight.md": 255,
      "orchestrator-stage-0-fallback.md": 365,
      "orchestrator-stage-0-replies.md": 60,
      // #4846: +9 linhas (novo passo 1y-bis — dispatch opcional/desligado
      // por padrão de scripts/experiment-d3-radar.ts logo após os invariants
      // pós-gate-apply, antes do sentinel do Stage 1). Teto bumped de
      // 810→825 com headroom (era 813 medido pós-#4846). O experimento foi
      // apagado no #14052 (script, chave de config e menções no playbook).
      // #4988/#4985/#4986: +2 linhas líquidas (contrato explícito da
      // transformação pool-flatten em §1g-ter + 2 checkpoints determinísticos
      // de integridade de `summary`, 1m-bis e 1q.3-bis — detalhe completo
      // movido pro histórico pra caber no budget). Teto bumped de 825→835
      // com headroom (era 826 medido pós-#4988/#4985/#4986).
      // #14030: os passos cobertos pelo runner saíram para
      // orchestrator-stage-1-fallback.md. Principal 299, fallback 508 linhas.
      "orchestrator-stage-1-research.md": 315,
      "orchestrator-stage-1-fallback.md": 525,
      // #3929: +11 linhas (snapshot pós-humanizador/pré-Clarice + diff legível
      // do social em §2c, 4º arg opcional de pré-Humanizador no clarice-diff.ts
      // da newsletter em §2b, e menção ao novo diff no gate §2d — decorrelaciona
      // o check humanizer-section-coverage de reversões legítimas da Clarice).
      // Teto bumped de 548→575 com headroom (era 559 medido pós-#3929).
      // #5414: +1 linha líquida — leitura de `CLARICE_REST` do
      // `preflight-state.json` (persistência em disco dos sinais do Stage 0,
      // em vez de memória de sessão — premissa de rodar stages com contexto
      // limpo) logo após a resolução de `{EDITION_DIR}`, substituindo o
      // consumo por variável de sessão em §3b. Arquivo foi a 576 linhas.
      // Teto bumped de 575→580 com headroom pequeno.
      // #11534: +2 linhas (`--record-run` do humanizador e da Clarice antes do
      // `--write` do selo social). Arquivo foi a 581 linhas. Teto 580→585.
      // #14113: prosa de fallback do runner em orchestrator-stage-2-fallback.md.
      // Principal 149, fallback 501 linhas.
      "orchestrator-stage-2.md": 165,
      "orchestrator-stage-2-fallback.md": 520,
      // #4258 item 3: +9 linhas (novo §3a-bis — passo de humanizador+Clarice
      // sobre a frase de descrição do É IA?, único texto da edição que não
      // passava por esse fluxo). Teto bumped de 135→150 com headroom (era
      // 142 medido pós-#4258).
      "orchestrator-stage-3.md": 150,
      // #3947: +14 linhas (snapshot pós-humanizador/pré-Clarice em §4d.1
      // passos 6.3 e 6.2' + fallback/uso desse snapshot no check
      // humanizer-section-coverage do passo 6.7 — mesmo padrão do #3929,
      // adaptado pro fluxo scoped/full-file de re-humanização do Stage 4).
      // Teto bumped de 648→665 com headroom (era 649 medido pós-#3947).
      // #4076: +18 linhas (chamada do novo lint `snippet-staleness` em §4c.2
      // + doc WARN-ONLY do check — guard de staleness de snippets/boxes de
      // divulgação pós-Stage-2). Teto bumped de 665→670 com headroom pequeno
      // (era 667 medido pós-#4076 — #4140 apertou de 685 pra 670: subir 20
      // pra cobrir 2 linhas de crescimento real pré-autorizava 18 linhas de
      // bloat futuro sem revisão).
      // #4361/#4352: +4 linhas (`--check-blocking` no fact-checker §4c.6 +
      // exit code 2 GATE-BLOCKING para NOT_FOUND_IN_SOURCE não-superlativo;
      // re-audit de no-antithesis-reveal/no-trailing-editorial-hook em §4c.6c
      // pós-autofix, promovidos de WARN-ONLY a GATE-BLOCKING em §4c.2b sem
      // linhas novas). Teto bumped de 670→674 com headroom pequeno (era 672
      // medido pós-#4361/#4352).
      // #4354 (merge subsequente): +15 linhas (nova §4c.7 — roda
      // `box-click-report.ts` e apresenta o ranking de boxes de divulgação
      // por clique no gate, seção `━━━ BOXES DE DIVULGAÇÃO` + regra de
      // apresentação do `{box_click_report_block}`). Já condensado (de ~22
      // linhas brutas pra 15) antes de bumpar. Teto bumped de 674→690 com
      // headroom pequeno pra cobrir os dois PRs combinados.
      // #4505 itens 2/3: +~32 linhas — item 2 (re-auditoria sistemática)
      // acrescenta as 2 chamadas GATE-BLOCKING de no-antithesis-reveal/
      // no-trailing-editorial-hook no passo 6.7 do loop "ajustar" (§4d.1),
      // fechando a lacuna que a recorrência ao vivo 260803 expôs (essas 2
      // chamadas já rodavam em §4c.2b/§4c.6c, mas não no loop de ajuste
      // inline); item 3 (critic pass opcional) acrescenta a nova §4c.6d
      // (dispatch condicional do subagente `social-critic` via
      // `run-social-critic.ts`, gated por `platform.config.json` →
      // `social_critic_pass.enabled`) + `{social_critic_block}` no template
      // do gate + nota no passo 7 do loop "ajustar" pra re-rodar quando
      // habilitado. Arquivo tinha 690 linhas (teto já saturado pelo #4354).
      // Teto bumped de 690→735 com headroom pequeno (era 721 medido pós-#4505).
      // #4636: +8 linhas — backstop `no-xml-artifacts` GATE-BLOCKING no
      // próprio loop "ajustar" (§4d.1): passo 2 re-audita 02-reviewed.md
      // logo após a edição inline via `Edit`, e o passo 6.7 ganha a mesma
      // chamada para 03-social.md, ao lado dos outros tic-lints re-auditados
      // (#4505 item 2). O lint GATE-BLOCKING de §4c.2/§4c.2b só rodava uma
      // vez, na montagem inicial do resumo — nenhum passo do loop "ajustar"
      // o re-executava, então uma tag vazada pela própria escrita do
      // orchestrator sobrevivia até a aprovação (caso real #4636, edição
      // 260805: só um mecanismo de auto-detecção em runtime achou e
      // corrigiu, nenhum lint determinístico). Arquivo tinha 743 linhas.
      // Teto bumped de 735→760 com headroom pequeno.
      // #5083: +2 linhas — fallback de ENOENT sob a junction OneDrive ao
      // gravar `_internal/fact-check.json` (subagente reporta path no
      // scratchpad, orchestrator copia pra `{EDITION_DIR}/_internal/` antes
      // de prosseguir). Arquivo foi a 762 linhas. Teto bumped de 760→765 com
      // headroom pequeno.
      // #5101: +12 linhas — §4c.1c, sugestão de meta description do D1
      // (`buildMetaDescriptionSuggestion`, pura/determinística, sem LLM) +
      // captura de `{meta_description_suggestion}` no gate (§4d) + nota no
      // glossário de variáveis. Puramente informativo, nunca bloqueia — o
      // editor decide se cola a sugestão (trade-off contra taxa de abertura
      // do e-mail). Arquivo foi a 777 linhas. Teto bumped de 765→780 com
      // headroom pequeno.
      // #5414: +11 linhas líquidas — persistência em disco (#5414) de
      // `{whatsapp_url}` (§4c.1b) e `{meta_description_suggestion}`
      // (§4c.1c) em `stage4-capture-state.json`, lidas de volta no início
      // do gate (§4d) em vez de "capturadas em sessão". Stage 4 é o mais
      // longo do pipeline (587 turnos medidos na auditoria do #5414) — o
      // objetivo é sobreviver a corte de contexto DENTRO do próprio stage,
      // não só entre stages. Arquivo foi a 791 linhas. Teto bumped de
      // 780→800 com headroom pequeno.
      // #6171: +10 linhas líquidas — "Fluxo pós-gate" reescrita para PARAR
      // sempre (mesmo vindo de `/diaria-edicao`) em vez de encadear pra
      // `orchestrator-stage-5.md` na mesma sessão: fecha a fronteira de
      // contexto pós-gate-4 que sobrava depois do #5744 cobrir Stages 1-4.
      // Arquivo foi a 810 linhas. Teto bumped de 800→820 com headroom pequeno.
      // #7021: +5 linhas líquidas — §4c.8 exibindo no resumo consolidado
      // (§4d) o que o Stage 0 (passo 0o, #7041) já mediu sobre a rampa
      // Gmail (`kit-gmail-ramp-proposal.json`): 1 linha com veredito/tamanho
      // da onda/comando de aplicação, puramente informativa, nunca bloqueia
      // o gate. Fecha o resíduo declarado pela PR #7041 ("REFS #7021, NÃO
      // CLOSES"). Arquivo foi a 824 linhas. Teto bumped de 820→830 com
      // headroom pequeno (arquivo já chegou nesta rodada sem headroom
      // sobrando do bump anterior).
      // #7243: +6 linhas líquidas — revalidação final GATE-BLOCKING do erro
      // intencional em §4e, logo antes do sentinel: re-roda só a regra
      // `intentional-error-present-in-final` (registrada em STAGE_4_RULES)
      // contra o `02-reviewed.md` como ele está DEPOIS de qualquer edição do
      // editor (loop `ajustar`, fast-path do painel Studio #6444) — a
      // checagem de §4b step 5 roda ANTES do editor ver o gate e não cobre
      // esses caminhos (incidente real: edição 260902, poda de RADAR levou
      // junto o item com o erro, nada acusou). Arquivo já estava a 829
      // linhas (comentário do #7021 acima ficou defasado — outra PR somou
      // linhas sem atualizar este bloco). Teto bumped de 830→840 com
      // headroom pequeno.
      // #7243 (review): +6 linhas líquidas — o bloco acima só sabia
      // "apresentar a violação ao editor", sem cobrir `auto_approve = true`
      // (rodada agendada/headless, sem editor no gate). Passou a distinguir
      // os dois modos, seguindo o padrão já estabelecido pelo exit 2 do
      // fact-check `NOT_FOUND_IN_SOURCE` em §4c.6 (render-halt-banner.ts,
      // #738) em vez de inventar outro mecanismo. Arquivo foi a 846 linhas.
      // Teto bumped de 840→850 com headroom pequeno.
      // #8123 Fatia 5: +1 linha (instrumentação de timing do "ajustar" —
      // scripts/log-stage4-adjust-timing.ts). Teto bumped de 850→851, sem
      // headroom sobrando.
      // #8123 Fatia 4: +48 linhas líquidas — cascatas com preview
      // progressivo: nova seção §4d.1a (mecanismo de background pra
      // imagem/carrossel/social de um destaque afetado por troca de título
      // ou reordenação que muda quem ocupa o slot D1), passos 3/4 reescritos
      // pra citar §4d.1a em vez de regenerar tudo inline, e uma nota curta
      // no topo de §4d.1 explicando o mecanismo + por que "pesquisa nova em
      // background" (#4990) ficou fora do escopo desta Fatia (discovery-
      // searcher é um Agent call, que bloqueia o turno — diferente dos
      // scripts TS que image-generate.ts/gen-carousel-cards.ts já rodam via
      // run_in_background). Arquivo foi a 898 linhas. Teto bumped de
      // 851→910 com headroom pequeno.
      // #8784: +17 linhas líquidas — nova seção §4d.1b documentando o fluxo
      // de promover item do pool a destaque SUBSTITUINDO um existente (edição
      // já com 3 destaques; `promote-to-destaque.ts` #8757 só cobre 2→3,
      // recusa com 3), mais 1 bullet no passo 4 apontando pra ela, mais uma
      // nota no fechamento de §4d.1a sobre o estado de cascata por-destaque
      // (#8783 — mapa `{highlight: entry}`, não mais objeto único). Processo
      // documentado é manual (não há script de substituição hoje) — a issue
      // aceita isso como suficiente, construir o script é escopo maior.
      // Arquivo foi a 927 linhas. Teto bumped de 910→935 com headroom pequeno.
      // #9370: +6 linhas (§4c.9 refresh tardio pré-gate — 1 parágrafo + a
      // seção `━━━ SAIU DEPOIS DA PESQUISA` com `{late_refresh_block}` no
      // resumo do gate). Arquivo foi a 941 linhas. Teto bumped de 935→945.
      // #9678: +7 linhas (§4d passo "garantir os dois previews vivos + os
      // dois Artifacts" — `serve-preview.ts --ensure` antes de cada
      // apresentação do gate, já que os servidores agora sobem desanexados).
      // #9673: +2 linhas (`{generic_study_questions_block}` no topo do resumo
      // do gate — pergunta sim/não explícita por item 🔎 — + a regra de
      // apresentação). Com as duas, o arquivo foi a 954 linhas. Teto 960.
      // #9964: +23 linhas (doc editável do gate no Claude Docs — §4b step
      // 3b cria o doc, §4d puxa edições/acusa conflito antes de cada
      // apresentação e mantém o doc atualizado, branch `sim` faz o último
      // apply, §4e confere com `check`). Arquivo foi a 981 linhas. Teto 960→990.
      // #11534: +3 linhas (prova de humanizador + Clarice via `--record-run`
      // em §4d.1 passo 6 e bloco `--provenance` no resumo do gate). Arquivo
      // foi a 992 linhas. Teto 990→1000.
      // #14033: §4d–§4e saíram para orchestrator-stage-4-gate.md; o pré-gate
      // ficou com 549 linhas e o gate com 466. Tetos com headroom pequeno; o
      // teto de bytes é o de test/stage-playbook-byte-budget-14033.test.ts.
      "orchestrator-stage-4.md": 565,
      "orchestrator-stage-4-gate.md": 485,
      // #14929/#14944: fallback do Stage 4 (context/), lido só por ponteiro;
      // #15733: +prosa do fast path e consultas do cartão; ~580 linhas.
      // O teto de bytes do fallback segue intacto no teste #14033.
      "orchestrator-stage-4-fallback.md": 590,
      // #464 (PR #6096): +53 linhas (wiring do dispatch por backend —
      // `publishing.newsletter.backend`, #461: passo 5c-1-kit inteiro
      // [Newsletter Kit via `publish-newsletter-kit.ts`, sem browser
      // automation], branch condicional antes do 5c-1 Beehiiv, e o loop de
      // review §5f ganhou o branch Kit — `review-test-email` com
      // `platform: "kit"` e sem fix-mode automático nesse backend, mais o
      // guard do §5c-2 evitando o fallback de URL Beehiiv-específico
      // quando o backend é Kit). Arquivo foi a 508 linhas. Teto bumped de
      // 455→525 com headroom pequeno.
      // #10160 (14/10): +11 linhas — §5b-site nova (PR da página do site
      // vira a 1ª ação do dispatch, sem esperar o merge): comando + o
      // registro que o Stage 6 lê + linha no resumo. É passo EXECUTADO
      // (antes vivia em §6b-site), não referência. Teto 525→540.
      // #10659 (25/10): +11 linhas — §5b-youtube nova (baixa do Drive o
      // horizontal com "final" no nome e sobe agendado, fail-soft, antes do
      // dispatch social). Passo EXECUTADO. Teto 540→555.
      // #11698 (01/11): +15 linhas — guard de data/ defasado (--step 5),
      // frescor por sha256 e trava da edição antes da 1ª escrita, renovação
      // da trava antes do §5c e release com tombstone no §5h. Passos
      // EXECUTADOS (fail-closed). Teto 555→570. Fixer do review (+7):
      // renovação da trava no §5f/§5h e aviso de hash nos ramos de correção.
      // Teto 570→580.
      "orchestrator-stage-5.md": 580,
      // #4574: 1º teto registrado pra este arquivo (nunca tinha entry —
      // ORCHESTRATOR_FILES não o incluía até esta PR). Arquivo tinha 491
      // linhas pós-fix do #4574 (guard de slug ganhou --out + log-event +
      // fail-closed de get_post + comando exato de halt banner + nota em
      // §6g). Teto com headroom pequeno, mesmo padrão dos demais.
      // #4966: +34 linhas (§6b2 — revisão de pedidos editoriais registrados
      // no gate 6, novo passo entre §6b e §6c). Arquivo foi a 545 linhas.
      // Teto bumped de 510→560 com headroom pequeno.
      // #5772: +33 linhas (agendamento do canal Brevo diária dentro do
      // MESMO gate humano do Schedule Beehiiv — leitura de
      // brevo-diaria-published.json em §6a, linha no resumo §6b, bloco no
      // prompt do gate §6c, e a seção nova §6d-brevo que invoca
      // schedule-daily-brevo.ts fail-soft após o Schedule Beehiiv
      // confirmado). Arquivo foi a 593 linhas. Teto bumped de 560→600 com
      // headroom pequeno.
      // #464 (PR #6096): +60 linhas (mesmo wiring por backend do lado do
      // Stage 6 — §6a lê `publishing.newsletter.backend` e ramifica de
      // onde vêm os campos do resumo; §6d ganhou a nota "só roda com
      // beehiiv"; §6d-kit inteiro, nova seção espelhando §6d-brevo, que
      // invoca `schedule-newsletter-kit.ts`; §6e ganhou o skip pra backend
      // kit; e a Pre-condição de sentinel Stage 5 ganhou a explicação de
      // por que `assertSentinel` já lê o path certo automaticamente).
      // Arquivo foi a 653 linhas. Teto bumped de 600→675 com headroom pequeno.
      // #6098 (26/08): +28 linhas do clique automatizado em Schedule — a
      // sequência de 3 cliques, o fallback manual obrigatório e o exit 3 novo
      // de `verify-scheduled-post.ts`. Teto 675→700. Cabe no prompt porque é
      // o passo que o orchestrator EXECUTA; virar link externo o tornaria
      // invisível justamente pra quem precisa segui-lo.
      // #6202 (26/08): +16 linhas do §6d-site (passo que publica a página da
      // edição no Worker `diaria-site`) — teto 700. O passo é o que
      // destrava a janela de cutover do #467, então cabe no prompt em vez de
      // virar link externo que o orchestrator não lê.
      // #7405 (04/09): +28 linhas do §6d-kit-social-retry (retry automático
      // de Threads/X quando o backend Kit só resolve o slug real de
      // `public_url` pós-agendamento — achado ao vivo na 260904). Mesmo
      // padrão dos bumps acima: é o passo que o orchestrator EXECUTA
      // (comando + tabela de decisão do JSON + os 2 sub-passos de retry),
      // não referência — virar link externo o tornaria invisível pra quem
      // precisa segui-lo. Teto 700→725.
      // #7420 (04/09, mesma edição): §6d-kit-social-retry e §6d-site
      // ganharam a correção de raiz (edition_url própria, não mais
      // dependente do Kit) — a narrativa histórica mais longa (mecanismo
      // de branch+PR do #6598) migrou pra `docs/site-page-publish-mechanism.md`,
      // mas o resto (o QUE mudou e por quê, necessário pra quem executa o
      // passo) fica no prompt. Teto 725→735.
      // #6454 (04/09, mesma edição): +5 linhas líquidas — §6d-site ganhou
      // `--sitemap` como flag obrigatória (não só `--slug`), com o motivo
      // em 1 parágrafo curto. Teto 735→745 com headroom mínimo.
      // #7686 (08/09): +2 linhas — §6d-site precisa avisar que a home sai
      // deste commit SEM a edição recém-publicada, e que quem a inclui é o
      // workflow das 06:00. Sem esse aviso no prompt, a leitura natural do
      // passo ("publiquei a página e regenerei a home") faz quem executa
      // tratar a ausência como bug e desfazer o filtro do #7686 — a
      // anticipação de ~9h volta em silêncio. Teto 745→747.
      // #7983 (11/09): +2 linhas líquidas — fusão dos Stages 5 e 6 numa
      // invocação só (decisão do editor). Prosa nova avisa que o caminho
      // normal de chegada aqui é a continuação direta do Stage 5 na mesma
      // sessão, e reforça que o assert do sentinel roda mesmo assim — sem
      // isso, quem lê o playbook pode achar que "acabei de rodar o Stage 5"
      // dispensa a checagem. Teto 747→753 com headroom mínimo.
      // #8221 (17/09): +8 linhas líquidas — §6d-site (publicação da página
      // do site) moveu pra antes do gate único (nova §6b-site), decisão do
      // editor de espelhar o guard de slug (#8205). A seção antiga virou
      // uma nota de 2 linhas apontando pra §6b-site; a nova seção reusa o
      // texto (tabela de exit codes, mecanismo, fail-soft), mas troca a
      // narrativa de "roda depois do agendamento" por "roda antes do gate,
      // trade-off aceito pelo editor" e acrescenta a variável
      // `SITE_PUBLISH_OK` pro aviso dentro do template do gate (§6c). Arquivo
      // foi a 705 linhas — segue dentro do teto atual, sem bump.
      // #10160 (14/10): +3 linhas líquidas — §6b-site virou "conferir o PR
      // aberto no Stage 5" (fallback de publicação só sem registro, narrativa
      // de mecanismo enxugada pra docs/) e ganhou a trava §6c-site antes do
      // Schedule. Teto 753→760.
      "orchestrator-stage-6.md": 760,
    };
    for (const file of ORCHESTRATOR_FILES.slice(1)) {
      const budget = PER_FILE_LINE_BUDGET[file];
      assert.ok(budget !== undefined, `${file} sem teto definido em PER_FILE_LINE_BUDGET (#3445)`);
      assert.ok(
        lines[file] <= budget,
        `${file} tem ${lines[file]} linhas (target ≤${budget} — #3445 per-file budget)`,
      );
    }
  });

  it("conteúdo combinado contém todas as invariantes obrigatórias", () => {
    for (const invariant of REQUIRED_INVARIANTS) {
      assert.ok(
        combined.includes(invariant),
        `Invariante ausente no orchestrator: "${invariant}"`,
      );
    }
  });

  it("#1708: resume §0b referencia 05/06-published.json em _internal/ (não na raiz)", () => {
    // Pós-#158 os published.json moram em _internal/. Se o §0b checar a raiz, o
    // resume não detecta Stage 4 completo → re-publica (rascunho Beehiiv duplicado
    // + re-agenda 6 posts). Toda menção deve ser _internal/-prefixada.
    const stage0 = readStage0Playbook();
    // Remove TODAS as refs _internal/-prefixadas; qualquer ocorrência remanescente
    // do filename é, por definição, BARE (raiz) — pega tanto " 05-published.json"
    // (prosa) quanto ".../06-social-published.json" (path no glob inline JS, a
    // forma exata do bug #1708). Mais robusto que um regex de lookbehind frágil.
    const stripped = stage0
      .replace(/_internal\/05-published\.json/g, "")
      .replace(/_internal\/06-social-published\.json/g, "");
    assert.ok(
      !/05-published\.json/.test(stripped),
      "ref bare (raiz) a 05-published.json no stage-0 — deve ser _internal/",
    );
    assert.ok(
      !/06-social-published\.json/.test(stripped),
      "ref bare (raiz) a 06-social-published.json no stage-0 — deve ser _internal/",
    );
    // Sanity: ao menos uma menção _internal/ presente (não foi tudo removido).
    assert.ok(stage0.includes("_internal/05-published.json"), "deve referenciar _internal/05-published.json");
    assert.ok(stage0.includes("_internal/06-social-published.json"), "deve referenciar _internal/06-social-published.json");
  });

  it("sub-arquivos de stage referenciados no orchestrator.md raiz", () => {
    const root = contents["orchestrator.md"];
    assert.ok(root.includes("orchestrator-stage-0-preflight.md"), "orchestrator.md não referencia stage-0-preflight");
    assert.ok(root.includes("orchestrator-stage-1-research.md"), "orchestrator.md não referencia stage-1-research");
    assert.ok(root.includes("orchestrator-stage-2.md"), "orchestrator.md não referencia stage-2");
    assert.ok(root.includes("orchestrator-stage-4.md"), "orchestrator.md não referencia stage-4");
    assert.ok(root.includes("orchestrator-stage-5.md"), "orchestrator.md não referencia stage-5");
  });

  it("#2288: §0-replies condicionado a pre_gate (não auto_approve) — roda no /diaria-edicao pre-gate, pula em --no-gates", () => {
    const stage0 = readStage0Playbook();
    // Condição correta: pre_gate === true (editor presente, gate no Stage 4)
    assert.ok(
      stage0.includes("pre_gate === true"),
      "§0-replies deve usar condição 'pre_gate === true', não 'auto_approve === false'",
    );
    // Condição antiga não deve aparecer no contexto do §0-replies
    // (pode aparecer em outros contextos; estamos buscando especificamente na seção)
    const repliesSection = stage0.slice(stage0.indexOf("### 0-replies"));
    assert.ok(
      !repliesSection.includes("auto_approve === false"),
      "§0-replies não deve mais checar 'auto_approve === false' — já foi migrado para pre_gate (#2288)",
    );
    // Log de skip deve mencionar headless (não auto_approve)
    assert.ok(
      stage0.includes("0-replies skipped: headless --no-gates"),
      "log de skip do §0-replies deve ser 'headless --no-gates', não 'auto_approve=true'",
    );
  });

  it("#2365/#3636: stage-3 lint/image-gen/gate/sentinel são condicionais a destaque_count (não hardcoded d1/d2/d3)", () => {
    const stage3 = contents["orchestrator-stage-3.md"];

    // P2 fix: lint loop NÃO deve instruir "Para cada destaque d1, d2, d3" sem condicional
    assert.ok(
      !stage3.includes("Para cada destaque d1, d2, d3"),
      "stage-3 ainda contém loop hardcoded 'Para cada destaque d1, d2, d3' — deve ser condicional a destaque_count",
    );

    // Condicional presente nos pontos afetados (lint, gen, gate, sentinel — #3636
    // removeu os pontos drive-pull/drive-push que existiam aqui antes)
    const conditionalMatches = (stage3.match(/destaque_count/g) ?? []).length;
    assert.ok(
      conditionalMatches >= 5,
      `stage-3 deve referenciar destaque_count ≥5× (lint+gen+gate+sentinel×2) — encontrado: ${conditionalMatches}`,
    );

    // P3 fix (#3636: sentinel é o único lugar com comentário-condicional
    // "# destaque_count=N:" agora que o bloco drive-sync push foi removido):
    // verificar que 04-d3-2x1.jpg e 04-d3-1x1.jpg aparecem sob comentário
    // "destaque_count=3:" no bloco do sentinel.
    const sentinelIdx = stage3.indexOf("Escrever sentinel de conclusão do Stage 3");
    assert.ok(sentinelIdx !== -1, "seção 'Escrever sentinel de conclusão do Stage 3' ausente no stage-3");
    const sentinelSection = stage3.slice(sentinelIdx);
    const d3Sentinel = sentinelSection.indexOf("04-d3-2x1.jpg");
    assert.ok(d3Sentinel !== -1, "04-d3-2x1.jpg ausente no bloco do sentinel — deve estar no bloco condicional destaque_count=3");
    const contextBefore = sentinelSection.slice(Math.max(0, d3Sentinel - 200), d3Sentinel);
    assert.ok(
      contextBefore.includes("destaque_count=3"),
      "04-d3-2x1.jpg deve aparecer apenas sob comentário '# destaque_count=3:' — sem condicional encontrado no contexto",
    );

    // P3 fix: gate humano NÃO deve listar 6 imagens fixas — deve conter a condicional
    const gateIdx = stage3.indexOf("GATE HUMANO");
    assert.ok(gateIdx !== -1, "GATE HUMANO ausente em stage-3");
    const gateSection = stage3.slice(gateIdx, gateIdx + 600);
    assert.ok(
      gateSection.includes("destaque_count"),
      "GATE HUMANO deve referenciar destaque_count para listar imagens condicionalmente",
    );
    assert.ok(
      !gateSection.includes("8 imagens"),
      "GATE HUMANO não deve mais mencionar '8 imagens' de forma fixa",
    );
  });

  it("snapshot hash — detecta mudanças não-intencionais", () => {
    // O nome contém "snapshot hash" de propósito: o hook
    // block-pr-create-orchestrator-snapshot-stale.mjs (#8732) roda só este
    // teste via --test-name-pattern "snapshot.hash".
    const actual = buildSnapshot(ORCHESTRATOR_FILES, contents);
    if (!existsSync(SNAPSHOT_PATH)) {
      writeSnapshot(contents);
      console.log("  [snapshot] criado");
      return;
    }
    const expected = parseSnapshot(readFileSync(SNAPSHOT_PATH, "utf8"));
    const diff = diffSnapshot(ORCHESTRATOR_FILES, expected, actual);
    if (isCleanDiff(diff)) return;
    const updating = process.env.NODE_TEST_SNAPSHOTS === "1" || process.argv.includes("--update-snapshots");
    if (updating) {
      writeSnapshot(contents);
      console.log(`  [snapshot] atualizado: ${[...diff.changed.map((c) => c.file), ...diff.missing].join(", ") || "entradas extras removidas"}`);
      return;
    }
    assert.fail(formatSnapshotFailure(diff));
  });
});

describe("#3530: Stages 0-3 usam {EDITION_DIR} resolvido — sem split-brain com layout nested", () => {
  // Guard direto do risco central do #3530: se Stage 0 criasse a edição em
  // nested mas Stages 1-3 continuassem lendo/escrevendo em flat literal
  // (`data/editions/{AAMMDD}/...`), a pipeline quebraria (edição partida
  // entre 2 diretórios). Este teste garante que NENHUM dos 4 arquivos monta
  // mais esse path à mão para a edição CORRENTE — todos devem passar por
  // `{EDITION_DIR}` (resolvido via `find-current-edition.ts --resolve`).
  const STAGE_0_3_FILES = [
    "orchestrator-stage-0-preflight.md",
    "orchestrator-stage-1-research.md",
    "orchestrator-stage-2.md",
    "orchestrator-stage-3.md",
  ];

  // Padrões que representariam o bug antigo: montar o path da edição CORRENTE
  // à mão em vez de usar {EDITION_DIR}. Não cobre `data/editions/*/` (glob
  // multi-edição) nem `--editions-dir data/editions/` (root, scripts próprios
  // já enumeram os 2 layouts internamente via enumerateEditionDirs) — esses
  // permanecem literais de propósito.
  const FORBIDDEN_PATTERNS = [
    /data\/editions\/\{AAMMDD\}/,
    /data\/editions\/\{edition_date\}/,
    /data\/editions\/\{edição\}/,
  ];

  // #14030: os arquivos de fallback e o §0-replies também entram na varredura.
  for (const file of [...STAGE_0_3_FILES, "orchestrator-stage-0-fallback.md", "orchestrator-stage-0-replies.md", "orchestrator-stage-1-fallback.md", "orchestrator-stage-2-fallback.md"]) {
    it(`${file} não monta mais data/editions/{AAMMDD} (ou variantes) à mão para a edição corrente`, () => {
      const content = readFileSync(resolve(AGENTS_DIR, file), "utf8");
      for (const pattern of FORBIDDEN_PATTERNS) {
        assert.ok(
          !pattern.test(content),
          `${file} ainda contém ${pattern} — path da edição corrente deve usar {EDITION_DIR}, não ser montado à mão (risco de split-brain #3530)`,
        );
      }
    });
  }

  it("orchestrator-stage-0-preflight.md resolve {EDITION_DIR} ANTES do mkdir de criação da edição", () => {
    const content = readStage0Playbook();
    const resolveIdx = content.indexOf("find-current-edition.ts --resolve");
    const mkdirIdx = content.indexOf("mkdir -p {EDITION_DIR}");
    assert.ok(resolveIdx !== -1, "stage-0 não resolve EDITION_DIR via find-current-edition.ts --resolve");
    assert.ok(mkdirIdx !== -1, "stage-0 não usa {EDITION_DIR} no mkdir de criação");
    assert.ok(
      resolveIdx < mkdirIdx,
      "EDITION_DIR deve ser resolvido ANTES do mkdir — senão o mkdir usaria um path não-resolvido",
    );
  });

  it("Stages 1-3 documentam a resolução de {EDITION_DIR} no início do arquivo (idempotente em resume isolado)", () => {
    for (const file of STAGE_0_3_FILES.slice(1)) {
      const content = readFileSync(resolve(AGENTS_DIR, file), "utf8");
      assert.ok(
        content.includes("find-current-edition.ts --resolve"),
        `${file} não documenta a resolução de {EDITION_DIR} — stages são invocáveis isoladamente via skill própria (ex: /diaria-2-escrita), então cada um precisa resolver de novo se não herdar de uma sessão anterior`,
      );
    }
  });
});

describe("orchestrator — sem `\\n` literal em comandos (hotfix 260621)", () => {
  // O orchestrator é executado por um LLM que passa os comandos pro Bash. Um `\n`
  // LITERAL (2 chars: barra-n) no meio de um comando (ex: `resolve-edition-url.ts \n
  // --edition-dir`) chega ao shell como argumento literal e quebra o comando — pego
  // no code-review consolidado (Stage 5). Guard: nenhum arquivo deve ter `\n` literal
  // imediatamente antes de uma flag `--`.
  for (const file of ORCHESTRATOR_FILES) {
    it(`${file} não contém '\\n' literal antes de flag`, () => {
      const content = readFileSync(resolve(ROOT, orchestratorFileRepoPath(file)), "utf8");
      assert.ok(
        !/\\n\s+--/.test(content),
        `${file} tem '\\n' literal antes de uma flag — use comando single-line ou continuação real`,
      );
    });
  }
});

describe("#3727: teardown do fallback 127.0.0.1 exclui explicitamente a porta fixa do Studio", () => {
  // Achado do review consolidado (Fase 1.5, rodada 260719) sobre a PR #3718
  // (fix do #3700): o fallback de varredura `tabs_context_mcp` por abas
  // apontando pra `127.0.0.1` não escopava por porta — o Studio
  // (`scripts/studio-ui/server.ts`, porta fixa default 4174) também roda em
  // loopback e podia ser fechado junto com a aba de preview morta, derrubando
  // a sessão do editor sem aviso. Guard: a instrução de fallback (diário e
  // mensal) precisa mencionar explicitamente a exclusão da porta do Studio
  // perto da menção a `127.0.0.1`.
  const cases: Array<{ label: string; path: string }> = [
    // Teardown do gate mora no arquivo do gate desde o #14033.
    { label: "orchestrator-stage-4-gate.md (diário)", path: resolve(AGENTS_DIR, "orchestrator-stage-4-gate.md") },
    {
      label: "diaria-mensal/SKILL.md (mensal)",
      path: resolve(ROOT, ".claude/skills/diaria-mensal/SKILL.md"),
    },
  ];

  for (const { label, path } of cases) {
    it(`${label}: fallback tabs_context_mcp por 127.0.0.1 exclui a porta 4174 do Studio`, () => {
      const content = readFileSync(path, "utf8");
      // O arquivo pode mencionar 127.0.0.1 em outros contextos (ex: descrição
      // do servidor de preview em si) — o que importa é a instrução do
      // fallback de teardown, identificável pela menção a "tabs_context_mcp"
      // colada à mesma frase.
      const occurrences: number[] = [];
      let searchFrom = 0;
      for (;;) {
        const idx = content.indexOf("127.0.0.1", searchFrom);
        if (idx === -1) break;
        occurrences.push(idx);
        searchFrom = idx + 1;
      }
      assert.ok(occurrences.length > 0, `${label} deve mencionar 127.0.0.1 no teardown do fallback`);

      const fallbackWindow = occurrences
        .map((idx) => content.slice(Math.max(0, idx - 300), idx + 500))
        .find((window) => window.includes("tabs_context_mcp") || window.includes("fallback"));
      assert.ok(
        fallbackWindow,
        `${label}: nenhuma menção a 127.0.0.1 está próxima da instrução de fallback de teardown (tabs_context_mcp)`,
      );
      assert.ok(
        fallbackWindow.includes("4174"),
        `${label}: fallback 127.0.0.1 deve excluir explicitamente a porta 4174 (Studio) — #3727`,
      );
    });
  }
});

describe("#3842: Stage 1 loga qual websearch path (A/B) foi escolhido e por quê", () => {
  // Antes do #3842 o fallback Path A→Path B (BRAVE_API_KEY ausente, ou
  // WEBSEARCH_BACKEND=agents forçando o override) era completamente silencioso
  // — nenhuma entrada em run-log.jsonl. Guard: a seção §1f precisa instruir
  // explicitamente um log-event.ts para os 3 desfechos possíveis, com o nível
  // de severidade correto (info só quando Path A de fato rodou; warn nos dois
  // motivos de cair pro Path B).
  const content = readStage1Playbook();
  const section1f = content.slice(
    content.indexOf("### 1f. Dispatch de researchers e discovery"),
    content.indexOf("### 1g. Registrar saúde"),
  );

  it("§1f existe e foi isolada corretamente para o slice do teste", () => {
    assert.ok(section1f.length > 0, "slice de §1f vazio — âncoras de indexOf não bateram");
  });

  it("cobre os dois motivos de cair pro Path B: key ausente e override explícito", () => {
    assert.ok(
      section1f.includes("brave_key_missing"),
      "§1f não loga o motivo 'brave_key_missing' (BRAVE_API_KEY ausente)",
    );
    assert.ok(
      section1f.includes("WEBSEARCH_BACKEND_agents"),
      "§1f não loga o motivo 'WEBSEARCH_BACKEND_agents' (override explícito que força Path B mesmo com key presente)",
    );
  });

  it("chama scripts/log-event.ts para os 3 desfechos (Path A ok, Path B por key ausente, Path B por override)", () => {
    const logCallCount = (section1f.match(/npx tsx scripts\/log-event\.ts/g) ?? []).length;
    assert.ok(
      logCallCount >= 3,
      `§1f deve conter ≥3 chamadas a log-event.ts (1 por desfecho de path) — encontrado: ${logCallCount}`,
    );
  });

  it("nível de severidade correto: info só para Path A (brave_key_present), warn para os 2 motivos de Path B", () => {
    const reasons: Array<{ reason: string; expectedLevel: "info" | "warn" }> = [
      { reason: "brave_key_present", expectedLevel: "info" },
      { reason: "brave_key_missing", expectedLevel: "warn" },
      { reason: "WEBSEARCH_BACKEND_agents", expectedLevel: "warn" },
    ];
    for (const { reason, expectedLevel } of reasons) {
      const reasonIdx = section1f.indexOf(`"reason":"${reason}"`);
      assert.ok(reasonIdx !== -1, `reason "${reason}" não encontrado em §1f`);
      // A chamada log-event.ts correspondente está a poucas linhas ANTES do
      // --details que carrega esse reason (mesmo bloco bash). Procurar a
      // ocorrência de --level mais próxima antes do --details.
      const beforeDetails = section1f.slice(Math.max(0, reasonIdx - 300), reasonIdx);
      const levelMatch = beforeDetails.match(/--level\s+(\w+)/g);
      assert.ok(levelMatch && levelMatch.length > 0, `nenhum --level encontrado perto do reason "${reason}"`);
      const lastLevel = levelMatch[levelMatch.length - 1];
      assert.ok(
        lastLevel.includes(expectedLevel),
        `reason "${reason}" deveria logar --level ${expectedLevel}, encontrado: "${lastLevel}"`,
      );
    }
  });

  it("checagem de WEBSEARCH_BACKEND=agents acontece ANTES de rodar fetch-websearch-batch.ts (evita gastar Path A quando já sabe que vai descartar)", () => {
    const overrideLogIdx = section1f.indexOf('"WEBSEARCH_BACKEND_agents"');
    const scriptRunIdx = section1f.indexOf("npx tsx scripts/fetch-websearch-batch.ts");
    assert.ok(overrideLogIdx !== -1, "log de WEBSEARCH_BACKEND_agents não encontrado");
    assert.ok(scriptRunIdx !== -1, "chamada a fetch-websearch-batch.ts não encontrada");
    assert.ok(
      overrideLogIdx < scriptRunIdx,
      "checagem/log de WEBSEARCH_BACKEND=agents deve vir ANTES da chamada a fetch-websearch-batch.ts — senão Path A roda à toa mesmo com o override setado",
    );
  });
});

describe("#3947: fluxo scoped/full-file de re-humanização social (§4d.1) não repete o falso-positivo do #3929", () => {
  // Follow-up do #3929 (PR #3946, Stage 2): o check humanizer-section-coverage
  // não pode comparar contra o `03-social.md` FINAL (pós-Clarice) — uma
  // reversão legítima da Clarice (ela desfaz uma edição de estilo do
  // Humanizador) faria a seção parecer "não coberta pelo humanizador". O
  // Stage 4 (§4d.1 passo 6, re-humanização scoped/full-file no loop "ajustar")
  // roda humanizador → Clarice na MESMA sequência do Stage 2 e tinha a mesma
  // vulnerabilidade (#3947) — o fix é gravar `03-social-post-humanizador.md`
  // ANTES de invocar a Clarice, em ambos os fluxos, e usar esse snapshot (não
  // o arquivo final) no passo 6.7.
  // #14929/#14944: o passo 6 comando a comando mora no fallback §4d.1 passo 6
  // (ponteiro conferido pelo helper); o turno só resume a semântica.
  const section4d1 = readStage4FallbackViaPointer("4d.1 passo 6", "§4d.1 passo 6");

  it("fluxo SCOPED (passo 6.3): snapshot pós-humanizador é gravado ANTES da chamada à Clarice", () => {
    const snapshotIdx = section4d1.indexOf("03-social-post-humanizador.md");
    const clariceIdx = section4d1.indexOf("mcp__clarice__correct_text");
    assert.ok(snapshotIdx !== -1, "§4d.1 não menciona 03-social-post-humanizador.md — snapshot #3947 ausente");
    assert.ok(clariceIdx !== -1, "§4d.1 não menciona mcp__clarice__correct_text");
    assert.ok(
      snapshotIdx < clariceIdx,
      "#3947: snapshot pós-humanizador deve ser gravado ANTES da 1ª chamada à Clarice no fluxo SCOPED (6.3) — senão a Clarice já rodou quando o snapshot é tirado e ele deixa de refletir o estado pré-Clarice",
    );
  });

  it("fluxo FULL-FILE (passo 6.2'): snapshot pós-humanizador também é gravado ANTES da chamada à Clarice", () => {
    const fullFileIdx = section4d1.indexOf("Fluxo FULL-FILE");
    assert.ok(fullFileIdx !== -1, "§4d.1 não tem o fluxo FULL-FILE (6.2')");
    const afterFullFile = section4d1.slice(fullFileIdx);
    const snapshotIdx = afterFullFile.indexOf("03-social-post-humanizador.md");
    const clariceIdx = afterFullFile.indexOf("mcp__clarice__correct_text");
    assert.ok(snapshotIdx !== -1, "fluxo FULL-FILE não grava o snapshot 03-social-post-humanizador.md");
    assert.ok(clariceIdx !== -1, "fluxo FULL-FILE não menciona mcp__clarice__correct_text");
    assert.ok(
      snapshotIdx < clariceIdx,
      "#3947: no fluxo FULL-FILE (6.2') o snapshot também precisa ser gravado ANTES da Clarice",
    );
  });

  it("passo 6.7: humanizer-section-coverage usa o snapshot pós-humanizador (com fallback), não o 03-social.md final direto", () => {
    const step67Idx = section4d1.indexOf("**6.7**");
    assert.ok(step67Idx !== -1, "§4d.1 não tem o passo 6.7");
    const step67 = section4d1.slice(step67Idx, section4d1.indexOf("**6.8**"));
    assert.ok(
      step67.includes("COVERAGE_MD={EDITION_DIR}/_internal/03-social-post-humanizador.md"),
      "#3947: passo 6.7 deve resolver COVERAGE_MD para o snapshot pós-humanizador por default",
    );
    assert.ok(
      /\[\s*-f\s*"\$COVERAGE_MD"\s*\]/.test(step67),
      "#3947: passo 6.7 deve ter fallback condicional (existsSync equivalente) pro 03-social.md final quando o snapshot não existir (edições/checkpoints anteriores ao fix)",
    );
    assert.ok(
      step67.includes('--md "$COVERAGE_MD"'),
      "#3947: a chamada humanizer-section-coverage deve usar $COVERAGE_MD (resolvido acima), não {EDITION_DIR}/03-social.md hardcoded",
    );
  });
});

describe("#3953: passo 6.4 (verify-scoped-humanization.ts --post) usa o snapshot pós-humanizador, não o 03-social.md final", () => {
  // Follow-up do #3947 (PR #3952) — aquela PR corrigiu o passo 6.7
  // (humanizer-section-coverage) mas deixou o passo 6.4, ANTERIOR na mesma
  // seção, com o mesmo bug: --post apontava pro `03-social.md` FINAL
  // (pós-Clarice), quando o próprio docstring de verify-scoped-humanization.ts
  // documenta que --post deve ser o estado logo após o humanizador rodar
  // NESTA rodada scoped, antes da Clarice tocar `## post_pixel`. Fix #3953:
  // reusar o snapshot `03-social-post-humanizador.md` (já gravado no passo
  // 6.3/6.2' pelo #3947) como --post do passo 6.4, com o mesmo fallback
  // condicional usado no passo 6.7.
  // #14929/#14944: o passo 6 comando a comando mora no fallback §4d.1 passo 6
  // (ponteiro conferido pelo helper); o turno só resume a semântica.
  const section4d1 = readStage4FallbackViaPointer("4d.1 passo 6", "§4d.1 passo 6");

  it("passo 6.4: verify-scoped-humanization.ts --post usa o snapshot pós-humanizador (com fallback), não {EDITION_DIR}/03-social.md hardcoded", () => {
    const step64Idx = section4d1.indexOf("**6.4**");
    assert.ok(step64Idx !== -1, "§4d.1 não tem o passo 6.4");
    const nextStepIdx = section4d1.indexOf("**Fluxo FULL-FILE", step64Idx);
    assert.ok(nextStepIdx !== -1, "§4d.1 não tem a seção 'Fluxo FULL-FILE' logo após o passo 6.4");
    const step64 = section4d1.slice(step64Idx, nextStepIdx);

    assert.ok(
      step64.includes("VERIFY_POST_MD={EDITION_DIR}/_internal/03-social-post-humanizador.md"),
      "#3953: passo 6.4 deve resolver VERIFY_POST_MD para o snapshot pós-humanizador por default",
    );
    assert.ok(
      /\[\s*-f\s*"\$VERIFY_POST_MD"\s*\]/.test(step64),
      "#3953: passo 6.4 deve ter fallback condicional pro 03-social.md final quando o snapshot não existir (edições/checkpoints anteriores ao #3947)",
    );
    assert.ok(
      step64.includes('--post "$VERIFY_POST_MD"'),
      "#3953: a chamada verify-scoped-humanization.ts deve usar $VERIFY_POST_MD (resolvido acima), não {EDITION_DIR}/03-social.md hardcoded",
    );
    assert.ok(
      !/--post\s+\{EDITION_DIR\}\/03-social\.md/.test(step64),
      "#3953 regressão: passo 6.4 não pode voltar a apontar --post direto pro {EDITION_DIR}/03-social.md (arquivo final, pós-Clarice)",
    );
  });

  it("passo 6.4 vem DEPOIS do snapshot pós-humanizador/pré-Clarice gravado no passo 6.3 (ordem já garantida pelo #3947)", () => {
    const snapshotIdx = section4d1.indexOf("03-social-post-humanizador.md");
    const step64Idx = section4d1.indexOf("**6.4**");
    assert.ok(snapshotIdx !== -1 && step64Idx !== -1);
    assert.ok(
      snapshotIdx < step64Idx,
      "#3953: o snapshot pós-humanizador (6.3) precisa existir ANTES do passo 6.4 tentar usá-lo como --post",
    );
  });
});

describe("#4258 item 3: §3a-bis (humanizador+Clarice na descrição do É IA?) preserva as invariantes operacionais", () => {
  // Achado do review consolidado (pr-test-analyzer): a única cobertura desta
  // seção era o teto de linhas + hash do snapshot — nenhum dos dois protege
  // linguagem semântica específica (ex: uma edição futura poderia remover o
  // "retry 3x + abort" e só quebraria via --update-snapshots, que é
  // exatamente o caminho sancionado pra mudanças intencionais).
  const stage3 = readFileSync(resolve(AGENTS_DIR, "orchestrator-stage-3.md"), "utf8");
  const section3aBis = stage3.slice(stage3.indexOf("### 3a-bis"), stage3.indexOf("### 3b."));

  it("existe e cobre os 4 passos (extract → humanizador → Clarice → apply)", () => {
    assert.ok(section3aBis.includes("extract-eia-description.ts"), "§3a-bis não menciona extract-eia-description.ts");
    assert.ok(section3aBis.includes('Skill("humanizador"'), "§3a-bis não invoca a skill humanizador");
    assert.ok(section3aBis.includes("mcp__clarice__correct_text"), "§3a-bis não menciona a Clarice");
    assert.ok(section3aBis.includes("apply-eia-description.ts"), "§3a-bis não menciona apply-eia-description.ts");
  });

  it("passo 2 (humanizador) E passo 3 (Clarice) exigem retry 3x + abort Stage 3 — nenhum dos dois pode falhar em silêncio (#1072)", () => {
    const step2Idx = section3aBis.indexOf("Skill(\"humanizador\"");
    const step3Idx = section3aBis.indexOf("Clarice inline");
    assert.ok(step2Idx !== -1 && step3Idx !== -1);
    const step2Text = section3aBis.slice(step2Idx, step3Idx);
    const step4Idx = section3aBis.indexOf("apply-eia-description.ts", step3Idx);
    const step3Text = section3aBis.slice(step3Idx, step4Idx);
    assert.ok(
      /retry 3x.*abort stage 3/i.test(step2Text),
      "#4258 item 3: passo 2 (humanizador) precisa do mandato explícito 'retry 3x + abort Stage 3' (#1072)",
    );
    assert.ok(
      /retry 3x.*abort stage 3/i.test(step3Text),
      "#4258 item 3 (achado do review consolidado): passo 3 (Clarice) precisa do MESMO mandato do passo 2 — sem isso, uma falha da Clarice (MCP + fallback REST) cai no exit 2/3 de apply-eia-description.ts sem o orchestrator saber que deveria abortar em vez de prosseguir",
    );
  });

  it("instrui a rejeitar sugestões de formalização da Clarice, preservando a voz casual do produto", () => {
    assert.ok(
      /formaliza|"pra".*"para"/.test(section3aBis),
      "#4258 item 3: §3a-bis precisa instruir explicitamente a rejeitar formalização da Clarice (decisão do editor nesta sessão — a voz do produto é deliberadamente casual)",
    );
  });

  it("passo 1 (extract-eia-description.ts) distingue exit 2 (skip benigno) de exit 3 (erro de verdade) — não conflar os dois", () => {
    const step1Idx = section3aBis.indexOf("extract-eia-description.ts");
    const step2Idx = section3aBis.indexOf("Skill(\"humanizador\"");
    const step1Text = section3aBis.slice(step1Idx, step2Idx);
    assert.ok(/exit `2`/i.test(step1Text) && /exit `3`/i.test(step1Text), "passo 1 precisa documentar exit 2 E exit 3 distintos");
    assert.ok(
      /skip pra 3b/i.test(step1Text) && /halt banner/i.test(step1Text),
      "#4258 item 3 (achado do review consolidado): exit 2 (skip benigno) e exit 3 (halt banner, erro de verdade) do passo 1 não podem ser conflados na mesma ação",
    );
  });

  it("#4281: passo 4 (apply-eia-description.ts) NÃO tem mais skip benigno — todo erro (inclusive compose-context.json ausente) é halt banner", () => {
    // Antes do #4281, passo 4 tinha exit 2 (skip benigno, "sem abortar") pra
    // 01-eia-compose-context.json ausente, sob a premissa de que só acontecia
    // em edições pré-#4258. Post-mortem 260729 provou a premissa falsa — o
    // skip silencioso deixou a descrição em inglês numa edição pós-#4258. A
    // prosa agora documenta só exit 3 (sempre halt), nunca mais "sem abortar".
    const step4Idx = section3aBis.indexOf("apply-eia-description.ts", section3aBis.indexOf("Clarice inline"));
    const step4Text = section3aBis.slice(step4Idx);
    assert.ok(/exit `3`/i.test(step4Text), "passo 4 precisa documentar exit 3");
    assert.ok(!/exit `2`/i.test(step4Text), "#4281: passo 4 não deve mais documentar um exit 2 benigno pra apply-eia-description.ts");
    assert.ok(!/sem abortar/i.test(step4Text), "#4281: passo 4 não deve mais ter caminho 'sem abortar' — todo erro é halt banner");
    assert.ok(/halt banner/i.test(step4Text), "#4281: passo 4 precisa manter o halt banner pra qualquer erro");
  });
});

describe("#4505 item 2: re-auditoria sistemática dos tic-lints no loop 'ajustar' (§4d.1 passo 6.7)", () => {
  // A #4352 promoveu no-antithesis-reveal/no-trailing-editorial-hook pra
  // GATE-BLOCKING e os chamou incondicionalmente em §4c.2b + de novo em
  // §4c.6c (pós autofix de fact-check) — mas o loop "ajustar" (§4d.1, edição
  // inline no chat) tinha seu PRÓPRIO conjunto de re-lints no passo 6.7 que
  // não incluía os 2 tic-lints. Recorrência ao vivo na edição 260803 (#4505):
  // uma correção mecânica de travessão→pontuação aplicada via "ajustar"
  // reintroduziu antítese-revelação 3x seguidas na mesma sessão, cada uma só
  // pega porque o EDITOR notou e pediu "passa o humanizador de novo" — sem
  // re-auditoria automática no passo 6.7, nada fechava esse loop sozinho.
  // #14929/#14944: o passo 6 comando a comando mora no fallback §4d.1 passo 6
  // (ponteiro conferido pelo helper); o turno só resume a semântica.
  const section4d1 = readStage4FallbackViaPointer("4d.1 passo 6", "§4d.1 passo 6");

  function step67Text(): string {
    const step67Idx = section4d1.indexOf("**6.7**");
    const step68Idx = section4d1.indexOf("**6.8**");
    assert.ok(step67Idx !== -1 && step68Idx !== -1, "§4d.1 precisa ter os passos 6.7 e 6.8");
    return section4d1.slice(step67Idx, step68Idx);
  }

  it("passo 6.7 roda no-antithesis-reveal E no-trailing-editorial-hook sobre 03-social.md", () => {
    const step67 = step67Text();
    assert.ok(
      step67.includes("--check no-antithesis-reveal --md {EDITION_DIR}/03-social.md"),
      "#4505 item 2: passo 6.7 precisa re-rodar no-antithesis-reveal — mesmo tic-lint GATE-BLOCKING de §4c.2b/§4c.6c, agora também no loop 'ajustar'",
    );
    assert.ok(
      step67.includes("--check no-trailing-editorial-hook --md {EDITION_DIR}/03-social.md"),
      "#4505 item 2: passo 6.7 precisa re-rodar no-trailing-editorial-hook — mesmo tic-lint GATE-BLOCKING de §4c.2b/§4c.6c, agora também no loop 'ajustar'",
    );
  });

  it("passo 6.7 documenta os 2 tic-lints como GATE-BLOCKING (não apenas informativo)", () => {
    const step67 = step67Text();
    const ticLintsIdx = step67.indexOf("no-trailing-editorial-hook --md {EDITION_DIR}/03-social.md");
    assert.ok(ticLintsIdx !== -1);
    const afterTicLints = step67.slice(ticLintsIdx);
    assert.ok(
      /\*\*GATE-BLOCKING\*\*/.test(afterTicLints),
      "#4505 item 2: a re-auditoria dos tic-lints no passo 6.7 precisa ser GATE-BLOCKING, não apenas um warning — senão o loop 'ajustar' reabre exatamente a lacuna que a recorrência ao vivo 260803 expôs",
    );
    assert.ok(
      /4505/.test(afterTicLints),
      "passo 6.7 deve referenciar #4505 — rastreabilidade do porquê da re-auditoria explícita aqui",
    );
  });

  it("os 2 tic-lints do passo 6.7 vêm ANTES do passo 6.8 (re-confirmação do sentinel)", () => {
    const step67Idx = section4d1.indexOf("**6.7**");
    const ticLintIdx = section4d1.indexOf("--check no-antithesis-reveal --md {EDITION_DIR}/03-social.md", step67Idx);
    const step68Idx = section4d1.indexOf("**6.8**");
    assert.ok(step67Idx !== -1 && ticLintIdx !== -1 && step68Idx !== -1);
    assert.ok(
      step67Idx < ticLintIdx && ticLintIdx < step68Idx,
      "#4505 item 2: os tic-lints devem rodar DENTRO do passo 6.7, antes do passo 6.8 voltar ao gate",
    );
  });
});

describe("#4636: backstop no-xml-artifacts no próprio loop 'ajustar' (§4d.1)", () => {
  // O #4077 tinha corrigido o vazamento de tag de tool-call crua
  // (</content>, </invoke>, </function_calls>) na fonte conhecida na época
  // (chat drawer do Studio, saveReviewFile) + backstop via lint GATE-BLOCKING
  // no Stage 4 (§4c.2/§4c.2b). Mas esse lint roda só UMA VEZ, na montagem
  // inicial do resumo consolidado, ANTES do primeiro gate — o loop "ajustar"
  // (§4d.1) faz o PRÓPRIO orchestrator aplicar `Edit` diretamente em
  // `02-reviewed.md` (passo 2) e, às vezes, em `03-social.md` (passo 4/6),
  // sem nunca re-rodar esse lint depois. Recorrência ao vivo (#4636, edição
  // 260805): uma tag vazou por essa via e só foi pega por um mecanismo de
  // auto-detecção em runtime do próprio orchestrator — não por nenhum lint
  // determinístico. Este teste garante que o loop "ajustar" agora re-audita
  // os dois arquivos que ele pode escrever.
  const stage4 = readStage4Playbook();
  const section4d1 = stage4.slice(stage4.indexOf("### 4d.1"));

  it("passo 2 roda no-xml-artifacts sobre 02-reviewed.md logo após a edição inline, como GATE-BLOCKING", () => {
    const step2Idx = section4d1.indexOf("**Aplicar edição cirúrgica**");
    const step3Idx = section4d1.indexOf("**Cascata de título");
    assert.ok(step2Idx !== -1 && step3Idx !== -1, "§4d.1 precisa ter os passos 2 e 3");
    const step2Text = section4d1.slice(step2Idx, step3Idx);
    assert.ok(
      step2Text.includes("--check no-xml-artifacts --md {EDITION_DIR}/02-reviewed.md"),
      "#4636: passo 2 do loop 'ajustar' precisa re-rodar no-xml-artifacts sobre 02-reviewed.md — o lint de §4c.2 só roda uma vez, antes do primeiro gate, e não cobre edições inline aplicadas depois",
    );
    assert.ok(
      /\*\*GATE-BLOCKING\*\*/.test(step2Text),
      "#4636: a verificação no passo 2 precisa ser GATE-BLOCKING, não apenas informativa",
    );
    assert.ok(/4636/.test(step2Text), "passo 2 deve referenciar #4636 — rastreabilidade da recorrência");
  });

  it("passo 6.7 roda no-xml-artifacts sobre 03-social.md, no mesmo bloco dos outros tic-lints re-auditados", () => {
    // #14944: o passo 6.7 comando a comando mora no fallback §4d.1 passo 6.
    const passo6 = readStage4FallbackViaPointer("4d.1 passo 6", "§4d.1 passo 6");
    const step67Idx = passo6.indexOf("**6.7**");
    const step68Idx = passo6.indexOf("**6.8**");
    assert.ok(step67Idx !== -1 && step68Idx !== -1, "§4d.1 precisa ter os passos 6.7 e 6.8");
    const step67Text = passo6.slice(step67Idx, step68Idx);
    assert.ok(
      step67Text.includes("--check no-xml-artifacts --md {EDITION_DIR}/03-social.md"),
      "#4636: passo 6.7 precisa re-rodar no-xml-artifacts sobre 03-social.md — o mesmo risco de tag vazada existe quando o orchestrator reescreve ## post_pixel ou re-humaniza dentro do loop 'ajustar'",
    );
    assert.ok(
      /\*\*GATE-BLOCKING\*\*/.test(step67Text),
      "#4636: a verificação no passo 6.7 precisa ser GATE-BLOCKING, não apenas informativa — mesmo padrão do passo 2 (linha acima)",
    );
    assert.ok(/4636/.test(step67Text), "passo 6.7 deve referenciar #4636 — rastreabilidade da recorrência");
  });
});

describe("#4505 item 3: critic pass social opcional (§4c.6d)", () => {
  // Item 3 da issue #4505 — um subagente dedicado, OPCIONAL (flag em
  // platform.config.json), que faz 1 leitura holística final perguntando
  // "isso ainda soa como IA?" (passos 6-7 do rubric de 9 passos da skill
  // humanizador) sobre 03-social.md já com todas as correções mecânicas
  // aplicadas — cobre tiques que os 2 tic-lints determinísticos (regex) não
  // reconhecem.
  const stage4 = readStage4Playbook();
  const section4c6d = stage4.slice(stage4.indexOf("**4c.6d"), stage4.indexOf("**4c.7"));

  it("§4c.6d existe e referencia o flag opt-in social_critic_pass.enabled", () => {
    assert.ok(section4c6d.length > 0, "§4c.6d não encontrada em orchestrator-stage-4.md");
    assert.ok(
      section4c6d.includes("social_critic_pass.enabled"),
      "§4c.6d precisa checar platform.config.json → social_critic_pass.enabled (opt-in, #4505 item 3)",
    );
    assert.ok(
      /default `false`/.test(section4c6d) || /default.*false/.test(section4c6d),
      "§4c.6d precisa deixar explícito que o default é desligado (custo extra por edição)",
    );
  });

  it("§4c.6d dispatcha run-social-critic.ts em modo descoberta e trata exit 2 como skip (não erro)", () => {
    assert.ok(section4c6d.includes("run-social-critic.ts --edition-dir"), "§4c.6d precisa chamar run-social-critic.ts");
    assert.ok(
      /`2`.*desabilitado/.test(section4c6d) || /desabilitado.*pular/i.test(section4c6d),
      "§4c.6d precisa tratar exit 2 (desabilitado) como skip silencioso, nunca como falha",
    );
  });

  it("§4c.6d dispatcha o subagente social-critic via Agent tool", () => {
    assert.ok(
      section4c6d.includes('Agent("social-critic"'),
      "§4c.6d precisa dispatchar Agent(\"social-critic\", {...})",
    );
  });

  it("§4c.6d é warning-only — nunca bloqueia o gate", () => {
    assert.ok(
      /nunca bloqueia/i.test(section4c6d),
      "§4c.6d precisa deixar explícito que o critic pass é warning-only (não-bloqueante), análogo ao image-crop-reviewer #3951",
    );
  });

  it("o template do gate (§4d) referencia {social_critic_block} logo após {fact_check_block}", () => {
    const gateTemplateIdx = stage4.indexOf("{fact_check_block}");
    const boxesIdx = stage4.indexOf("━━━ BOXES DE DIVULGAÇÃO");
    assert.ok(gateTemplateIdx !== -1 && boxesIdx !== -1);
    const between = stage4.slice(gateTemplateIdx, boxesIdx);
    assert.ok(
      between.includes("{social_critic_block}"),
      "o template do gate precisa incluir {social_critic_block} entre {fact_check_block} e a seção de BOXES DE DIVULGAÇÃO",
    );
  });

  it("'Regras de apresentação' documenta {social_critic_block} (presente só quando habilitado)", () => {
    const regrasSection = extractPresentationRulesSection(stage4);
    assert.ok(regrasSection !== null, "'Regras de apresentação:' não encontrado no playbook do Stage 4");
    assert.ok(
      regrasSection.includes("{social_critic_block}"),
      "'Regras de apresentação' precisa documentar a regra de {social_critic_block}",
    );
  });

  it("'Regras de apresentação' é recortada como lista de bullets contígua, não como janela de caracteres (#11752)", () => {
    const regrasSection = extractPresentationRulesSection(stage4);
    assert.ok(regrasSection !== null);
    const lines = regrasSection.split("\n").slice(1);
    assert.ok(lines.length >= 3, "a lista de regras de apresentação parece vazia ou truncada");
    for (const line of lines) {
      assert.ok(
        /^\s*- /.test(line) || /^\s+\S/.test(line),
        `linha fora do formato de bullet dentro de 'Regras de apresentação': ${line.slice(0, 80)}`,
      );
    }
  });

  it("o passo 7 do loop 'ajustar' (§4d.1) menciona re-rodar o critic pass quando habilitado", () => {
    const section4d1 = stage4.slice(stage4.indexOf("### 4d.1"));
    const step7Idx = section4d1.indexOf("7. **Voltar ao §4d**");
    assert.ok(step7Idx !== -1, "§4d.1 precisa ter o passo 7 (voltar ao gate)");
    const step7Text = section4d1.slice(step7Idx, step7Idx + 600);
    assert.ok(
      /social_critic_pass\.enabled/.test(step7Text),
      "#4505 item 3: passo 7 do loop 'ajustar' precisa mencionar que o critic pass é re-rodado quando social_critic_pass.enabled — um ajuste pode reintroduzir um tique que uma rodada anterior não tinha",
    );
  });
});

describe("#4942: §1x (GATE HUMANO) guarda contra auto_approve", () => {
  // Antes do #4942, §1x nunca mencionava auto_approve — o executor
  // apresentava o gate humano incondicionalmente, inclusive em
  // /diaria-edicao modo pre-gate (#1523, Stages 1-3 sempre
  // auto_approve=true) e em /diaria-1-pesquisa --no-gates isolado. Guard:
  // a nota logo após o header ### 1x precisa instruir explicitamente o
  // skip da seção inteira quando auto_approve=true, no mesmo padrão já
  // usado em §6c (orchestrator-stage-6.md) e no gate de fact-check de
  // orchestrator-stage-4.md.
  const content = readStage1Playbook();
  const section1x = content.slice(
    content.indexOf("### 1x. GATE HUMANO"),
    content.indexOf("### 1y. Pós-gate"),
  );

  it("§1x existe e foi isolada corretamente para o slice do teste", () => {
    assert.ok(section1x.length > 0, "slice de §1x vazio — âncoras de indexOf não bateram");
  });

  it("§1x menciona auto_approve na guarda logo após o header (antes do passo 1 'Apresentar ao usuário')", () => {
    const passo1Idx = section1x.indexOf("1. **Instrução de revisão**");
    assert.ok(passo1Idx !== -1, "§1x deve conter o passo 1 'Instrução de revisão'");
    const guardText = section1x.slice(0, passo1Idx);
    assert.ok(
      /auto_approve\s*=\s*true/.test(guardText),
      "§1x precisa checar 'auto_approve = true' ANTES do passo 1 (apresentação do gate) — senão o executor apresenta o gate incondicionalmente",
    );
  });

  it("a guarda instrui pular a seção inteira e ir direto para §1y via apply-gate-edits.ts --auto", () => {
    const passo1Idx = section1x.indexOf("1. **Instrução de revisão**");
    const guardText = section1x.slice(0, passo1Idx);
    assert.ok(
      /pule esta seção inteira/i.test(guardText),
      "a guarda precisa instruir explicitamente pular a seção inteira (não só 'omitir X')",
    );
    assert.ok(
      guardText.includes("§1y") && guardText.includes("apply-gate-edits.ts --auto"),
      "a guarda precisa apontar pro caminho pós-gate correto (§1y, apply-gate-edits.ts --auto) — não deixar o executor sem próximo passo",
    );
  });
});

describe("#5566: caminho erro-intencional-placeholder do Stage 4 referencia o filtro de segurança do #3808", () => {
  // Achado ao vivo na edição 260818: o Stage 2 pulou a declaração do erro
  // intencional e o Stage 4 precisou propor um candidato sozinho, no gate,
  // sem nenhuma instrução no playbook lembrando de consultar
  // context/editorial-rules.md §10 (Regra 1 — verificável sem sair do
  // e-mail; Regra 2 — não gerar desinformação) nem o mesmo filtro de 3
  // diretrizes já documentado em orchestrator-stage-2.md. Guard: o parágrafo
  // do check `erro-intencional-placeholder` em §4c.2 precisa referenciar
  // explicitamente editorial-rules.md §10 e o filtro de segurança de Stage 2.
  const stage4 = readStage4Playbook();
  const checkIdx = stage4.indexOf("`erro-intencional-placeholder`");

  it("§4c.2 documenta o check `erro-intencional-placeholder`", () => {
    assert.ok(checkIdx !== -1, "orchestrator-stage-4.md não menciona o check erro-intencional-placeholder");
  });

  it("o parágrafo referencia explicitamente editorial-rules.md §10", () => {
    assert.ok(checkIdx !== -1, "orchestrator-stage-4.md não menciona o check erro-intencional-placeholder (mesma causa-raiz do teste anterior)");
    const nextCheckIdx = stage4.indexOf("`secondary-items-have-summary`", checkIdx + 1);
    assert.ok(nextCheckIdx !== -1 && nextCheckIdx > checkIdx);
    const paragraph = stage4.slice(checkIdx, nextCheckIdx);
    assert.ok(
      /editorial-rules\.md.*§10/.test(paragraph),
      "#5566: o parágrafo de erro-intencional-placeholder precisa referenciar context/editorial-rules.md §10 explicitamente",
    );
    assert.ok(
      /Filtro de segurança ao PROPOR candidatos/.test(paragraph) && /#3808/.test(paragraph),
      "#5566: o parágrafo precisa referenciar o mesmo 'Filtro de segurança ao PROPOR candidatos' (#3808) documentado em orchestrator-stage-2.md",
    );
    assert.ok(
      paragraph.includes("orchestrator-stage-2.md"),
      "#5566: o parágrafo precisa apontar de volta pro orchestrator-stage-2.md, onde o filtro completo vive",
    );
    assert.ok(
      /GATE-BLOCKING/.test(paragraph),
      "o caminho erro-intencional-placeholder precisa continuar documentado como GATE-BLOCKING no Stage 4",
    );
  });

  it("distingue o check de narrativa MD (erro-intencional-placeholder) do check de campos JSON (intentional-error-flagged), sem conflar os dois (achado do review consolidado)", () => {
    assert.ok(checkIdx !== -1);
    const nextCheckIdx = stage4.indexOf("`secondary-items-have-summary`", checkIdx + 1);
    assert.ok(nextCheckIdx !== -1 && nextCheckIdx > checkIdx);
    const paragraph = stage4.slice(checkIdx, nextCheckIdx);
    // erro-intencional-placeholder cobre só a narrativa MD — não deve alegar
    // que valida os campos estruturados do JSON (essa é responsabilidade do
    // check irmão intentional-error-flagged, historicamente só rodado no
    // Stage 5 — ver scripts/lib/lint-checks/intentional-error.ts).
    assert.ok(
      paragraph.includes("intentional-error-flagged"),
      "#5566: o parágrafo precisa citar o check irmão intentional-error-flagged (campos JSON), não só erro-intencional-placeholder (narrativa MD) — os dois são checks distintos em scripts/lint-newsletter-md.ts",
    );
    assert.ok(
      /--check erro-intencional-placeholder --md \{EDITION_DIR\}\/02-reviewed\.md/.test(paragraph) &&
        /--check intentional-error-flagged --md \{EDITION_DIR\}\/02-reviewed\.md/.test(paragraph),
      "#5566: o Stage 4 precisa rodar OS DOIS checks (narrativa MD + campos JSON) antes do gate, GATE-BLOCKING — não basta re-checar só erro-intencional-placeholder, que nunca lê _internal/intentional-error.json",
    );
  });

  it("orchestrator-stage-2.md ainda documenta o filtro de segurança original (fonte da verdade não duplicada)", () => {
    const stage2 = readFileSync(resolve(AGENTS_DIR, "orchestrator-stage-2.md"), "utf8");
    assert.ok(
      stage2.includes("Filtro de segurança ao PROPOR candidatos"),
      "orchestrator-stage-2.md deve seguir sendo a fonte do filtro de segurança referenciado pelo Stage 4",
    );
  });
});

describe("#6003: gate de revisão publica newsletter/social como Artifact, em paralelo ao preview local", () => {
  // Caso real que motivou (sessão 260824): o editor pediu "coloque em
  // artefatos" no meio do gate porque o link 127.0.0.1 não servia pra
  // revisão remota. Guard: os dois pontos de publicação inicial (§4b step
  // 2b / step 3) e os dois pontos de re-render (§4c.6b newsletter / social)
  // precisam chamar a tool Artifact sobre a MESMA variante embedded já
  // usada pelo preview local, com fallback warning-only, e o gate (§4d)
  // precisa expor as duas URLs resultantes.
  const stage4 = readStage4Playbook();

  it("§4b step 2b publica a variante embedded da newsletter como Artifact", () => {
    // #15018: o `file_path` é o realpath do arquivo — `data/` é junção para
    // o Drive e a tool Artifact recusa o caminho que passa por ela.
    assert.ok(
      /Artifact\(file_path: "\{newsletter_embedded_realpath\}"/.test(stage4),
      "step 2b precisa chamar Artifact() sobre o realpath da newsletter embedded (#15018)",
    );
    assert.ok(
      /realpathSync\.native\(process\.argv\[1\]\)\)" \{EDITION_DIR\}\/_internal\/newsletter-final-embedded\.html` → `\{newsletter_embedded_realpath\}`/.test(stage4),
      "step 2b precisa resolver o realpath de newsletter-final-embedded.html (mesmo arquivo do preview local) antes do Artifact (#15018)",
    );
    assert.ok(
      stage4.includes("newsletter_artifact_url"),
      "a URL do Artifact da newsletter precisa ser persistida como newsletter_artifact_url",
    );
  });

  it("§4b step 3 publica a variante embedded do social como Artifact", () => {
    assert.ok(
      /Artifact\(file_path: "\{social_embedded_realpath\}"/.test(stage4),
      "step 3 precisa chamar Artifact() sobre o realpath do social embedded (#15018)",
    );
    assert.ok(
      /`\{EDITION_DIR\}\/_internal\/social-preview-embedded\.html` → `\{social_embedded_realpath\}`/.test(stage4),
      "step 3 precisa resolver o realpath de social-preview-embedded.html (mesmo arquivo do preview local) antes do Artifact (#15018)",
    );
    assert.ok(
      stage4.includes("social_artifact_url"),
      "a URL do Artifact do social precisa ser persistida como social_artifact_url",
    );
  });

  // #14929/#14944: os comandos do re-render pós-autofix moram no fallback §4c.6b.
  const reRenderSection = readStage4FallbackViaPointer("4c.6b", "§4c.6b — re-render");

  it("re-render de §4c.6b (fact-check autofix) re-publica o Artifact da newsletter", () => {
    const stage4 = reRenderSection;
    const reRenderIdx = stage4.indexOf("Re-render obrigatório quando `applied > 0`");
    assert.ok(reRenderIdx !== -1, "§4c.6b (re-render obrigatório) não encontrado");
    const nextIdx = stage4.indexOf("Re-render do social quando", reRenderIdx);
    assert.ok(nextIdx !== -1 && nextIdx > reRenderIdx);
    const slice = stage4.slice(reRenderIdx, nextIdx);
    assert.ok(
      /Re-publicar o Artifact também/.test(slice) && slice.includes("newsletter_artifact_url"),
      "o bloco de re-render pós-autofix da newsletter precisa re-publicar o Artifact (mesmo file_path, redeploy pra mesma URL)",
    );
  });

  it("re-render social (social_modified) re-publica o Artifact do social", () => {
    const stage4 = reRenderSection;
    const reRenderIdx = stage4.indexOf("Re-render do social quando");
    assert.ok(reRenderIdx !== -1, "bloco de re-render do social não encontrado");
    // A seção do fallback termina no fim do bloco de re-render do social.
    const confirmIdx = stage4.indexOf("Confirmar que o sentinel bate", reRenderIdx);
    const nextIdx = confirmIdx === -1 ? stage4.length : confirmIdx;
    assert.ok(nextIdx > reRenderIdx);
    const slice = stage4.slice(reRenderIdx, nextIdx);
    assert.ok(
      /Re-publicar o Artifact social também/.test(slice) && slice.includes("social_artifact_url"),
      "o bloco de re-render do social precisa re-publicar o Artifact (mesmo file_path, redeploy pra mesma URL)",
    );
  });

  it("o resumo do gate (§4d) expõe as duas URLs de Artifact", () => {
    const gateTemplateIdx = stage4.indexOf("REVISÃO EDITORIAL — Edição");
    assert.ok(gateTemplateIdx !== -1, "template do gate não encontrado");
    const gateEndIdx = stage4.indexOf("Regras de apresentação:", gateTemplateIdx);
    assert.ok(gateEndIdx !== -1 && gateEndIdx > gateTemplateIdx);
    const gateSlice = stage4.slice(gateTemplateIdx, gateEndIdx);
    assert.ok(
      gateSlice.includes("{newsletter_artifact_url}") && gateSlice.includes("{social_artifact_url}"),
      "o template do gate precisa exibir {newsletter_artifact_url} e {social_artifact_url} ao lado dos previews locais",
    );
  });

  it("indisponibilidade da tool Artifact é warning-only, nunca bloqueia o gate", () => {
    // #14944: o turno diz que o Artifact nunca bloqueia; a regra detalhada mora no fallback §4b step 2b.
    assert.match(stage4, /Artifact[^\n]*nunca bloqueia/);
    const step2b = readStage4FallbackViaPointer("4b step 2b", "§4b step 2b");
    assert.ok(
      /warning-only, nunca bloqueia o gate/.test(step2b) && step2b.includes("newsletter_artifact_url"),
      "a falha/indisponibilidade da tool Artifact precisa estar documentada como warning-only (nunca gate-blocking)",
    );
  });

  it("Artifacts publicados não entram no teardown de fim de gate (sobrevivem à sessão, ao contrário do preview local)", () => {
    assert.ok(
      /Artifacts \(#6003\) não fazem parte deste teardown/.test(stage4),
      "o teardown de §4d/§4e precisa deixar explícito que Artifacts publicados não são derrubados (diferente do preview local via --stop-pid)",
    );
  });
});

describe("#6171: fronteira de contexto pós-gate 4 — /diaria-edicao nunca encadeia pra Etapa 5 na mesma sessão", () => {
  // Achado #6171 (edição 260826): o gate do Stage 4 sozinho (433 turnos) inflava
  // o contexto residente, e as Etapas 5/6 releem esse histórico a cada tool call
  // quando lidas na mesma sessão — ~268M tokens de cache_read evitáveis. A fix é
  // de playbook (parar sempre após o gate 4, instruir sessão nova) — estas
  // assertions pinam a instrução em si, não só o hash opaco do snapshot, pra
  // detectar reversão silenciosa da "PARE aqui SEMPRE".
  const stage4 = readStage4Playbook();
  const stage5 = readFileSync(resolve(AGENTS_DIR, "orchestrator-stage-5.md"), "utf8");

  it("Stage 4 instrui parar SEMPRE após o gate, mesmo vindo de /diaria-edicao", () => {
    assert.ok(
      stage4.includes("PARE aqui SEMPRE"),
      "orchestrator-stage-4.md precisa instruir parada incondicional pós-gate (independente de standalone vs /diaria-edicao)",
    );
    assert.ok(
      stage4.includes("nunca leia `orchestrator-stage-5.md` nesta mesma sessão"),
      "orchestrator-stage-4.md precisa proibir explicitamente a leitura de orchestrator-stage-5.md na mesma sessão",
    );
  });

  it("a antiga instrução condicional de encadeamento (só standalone parava) não sobrevive", () => {
    assert.ok(
      !stage4.includes("Se foi lido a partir da skill standalone `/diaria-4-revisao`, PARE aqui"),
      "texto antigo (parada condicional por caminho de invocação) deveria ter sido substituído pela parada incondicional (#6171)",
    );
    assert.ok(
      !stage4.includes("o orchestrator prossegue imediatamente para a **Etapa 5"),
      "texto antigo de encadeamento automático pós-gate não deveria sobreviver",
    );
  });

  it("a nota de sentinel do Stage 4 não contradiz a fronteira pós-gate", () => {
    assert.ok(
      !stage4.includes("detecta que a Revisão completou e pula direto para a Etapa 5"),
      "a linha de sentinel não pode mais afirmar que resume-aware pula direto pra Etapa 5 — contradiz a fronteira pós-gate (#6171)",
    );
  });

  it("a mensagem pós-gate instrui sessão nova rodando /diaria-5-publicacao", () => {
    assert.ok(
      stage4.includes("/diaria-5-publicacao {AAMMDD}"),
      "a mensagem impressa ao editor precisa nomear o comando /diaria-5-publicacao {AAMMDD}",
    );
    assert.ok(
      /abra uma sessão NOVA/.test(stage4),
      "a mensagem precisa instruir explicitamente abrir uma sessão nova",
    );
  });

  it("Stage 5 não descreve mais um caminho onde é lido como continuação direta do Stage 4", () => {
    assert.ok(
      !stage5.includes("nunca quando foi lido a partir da skill standalone `/diaria-5-publicacao`"),
      "texto antigo (Stage 5 só para quando standalone) não deveria sobreviver — Stage 5 agora é SEMPRE lido a partir de sessão nova (#6171)",
    );
    assert.ok(
      stage5.includes("#6171"),
      "orchestrator-stage-5.md precisa referenciar #6171 na nota de fronteira de sessão",
    );
  });
});

describe("#7983: fusão Stage 5+6 — /diaria-5-publicacao encadeia pro gate de agendamento na MESMA sessão", () => {
  // Decisão do editor (11/09/2026): diferente de toda outra transição de stage
  // (#5578), Stage 5 e Stage 6 passam a rodar numa invocação só. Mesma
  // disciplina do bloco #6171 acima: pinar a instrução em si (não só o hash
  // opaco do snapshot), pra detectar reversão silenciosa da fusão.
  const stage5 = readFileSync(resolve(AGENTS_DIR, "orchestrator-stage-5.md"), "utf8");
  const stage6 = readFileSync(resolve(AGENTS_DIR, "orchestrator-stage-6.md"), "utf8");

  it("Stage 5 instrui continuar lendo orchestrator-stage-6.md na MESMA sessão", () => {
    assert.ok(
      stage5.includes("CONTINUE nesta mesma sessao: leia `orchestrator-stage-6.md`"),
      "orchestrator-stage-5.md precisa instruir explicitamente a continuação pro Stage 6 na mesma sessão (#7983)",
    );
    assert.ok(
      stage5.includes("#7983"),
      "orchestrator-stage-5.md precisa referenciar #7983 na nota de fusão",
    );
  });

  it("a antiga instrução de parada pós-Stage-5 (nunca ler orchestrator-stage-6.md) não sobrevive", () => {
    assert.ok(
      !stage5.includes("nunca leia `orchestrator-stage-6.md` nesta sessao"),
      "texto antigo (Stage 5 sempre para e nunca lê Stage 6) não deveria sobreviver — a fusão #7983 inverteu esse comportamento",
    );
  });

  it("Stage 5 não imprime /diaria-6-agendamento como próximo passo do editor", () => {
    assert.ok(
      !/Proximo passo → \/diaria-6-agendamento/.test(stage5),
      "a mensagem pós-dispatch não pode mais instruir o editor a digitar /diaria-6-agendamento — o Stage 5 chega lá sozinho (#7983)",
    );
  });

  it("Stage 6 continua rodando o assert do sentinel do Stage 5 mesmo na continuação fundida", () => {
    assert.ok(
      stage6.includes("Rodar SEMPRE, inclusive vindo do Stage 5 na mesma sessao"),
      "orchestrator-stage-6.md precisa reforçar que o assert do sentinel roda mesmo quando chega via a fusão #7983 — sem isso, dispatch parcial ou backend errado (#7963) passariam sem checagem",
    );
  });

  it("Stage 6 documenta /diaria-6-agendamento como porta de retomada, não como o caminho normal", () => {
    assert.ok(
      stage6.includes("porta de RETOMADA"),
      "orchestrator-stage-6.md precisa deixar explícito que a invocação standalone é retomada, não o fluxo normal pós-fusão (#7983)",
    );
  });
});

describe("#6444: gate 4 consome a decisão gravada pelo painel do Studio (/revisao) antes de montar o resumo", () => {
  // #6447 (Fatia 4) já implementava a ESCRITA de _internal/.step-4-decision.json
  // via botão "Aprovar gate" do painel, documentada como escopo intencionalmente
  // parcial (o consumo pelo orchestrator ficou fora daquela fatia). Estas
  // assertions pinam o lado que fecha #6444 — sem elas, uma reversão futura do
  // §4d faria o gate voltar a ignorar a decisão do painel e apresentar sempre o
  // resumo completo, mesmo quando o editor já aprovou tudo remotamente.
  const stage4 = readStage4Playbook();

  it("§4d roda o CLI de leitura com freshness check antes do resumo consolidado", () => {
    const checkIdx = stage4.indexOf("scripts/lib/stage4-decision.ts --edition-dir");
    const resumoIdx = stage4.indexOf("GATE HUMANO — RESUMO CONSOLIDADO");
    assert.ok(checkIdx !== -1, "§4d precisa chamar scripts/lib/stage4-decision.ts");
    assert.ok(resumoIdx !== -1, "§4d precisa conter o header do resumo consolidado");
    assert.ok(checkIdx < resumoIdx, "a checagem da decisão do painel precisa vir ANTES do resumo consolidado");
    assert.ok(
      stage4.includes('--content-files "02-reviewed.md,03-social.md"'),
      "a checagem precisa validar freshness contra 02-reviewed.md e 03-social.md (guard de staleness)",
    );
  });

  it("usable:true pula o resumo completo e o loop sim/editar/ajustar/abortar", () => {
    assert.ok(
      stage4.includes("pular o resumo completo e o loop `sim/editar/ajustar/abortar`"),
      "§4d precisa instruir explicitamente pular a apresentação completa quando a decisão do painel for usable",
    );
    assert.ok(
      stage4.includes("gate revisao response: sim (via painel Studio"),
      "o log do gate precisa registrar a origem 'via painel Studio' quando a decisão vem de lá",
    );
  });

  it("usable:false com reason stale NUNCA é consumida — cai no fluxo normal", () => {
    assert.ok(
      stage4.includes("nunca consumir"),
      "§4d precisa proibir explicitamente consumir uma decisão stale do painel",
    );
    assert.ok(
      stage4.includes("gate_painel_decision_stale"),
      "§4d precisa logar um warn nomeado quando descartar uma decisão stale",
    );
  });

  it("falha do CLI de leitura é fail-soft — nunca bloqueia o gate", () => {
    assert.ok(
      /fail-soft.*nunca bloquear o gate/.test(stage4),
      "§4d precisa tratar falha do check como fail-soft, sem bloquear o gate humano",
    );
  });
});

describe("#7402: §4c.8/{ramp_gmail_line} saem do Stage 4 — a proposta de onda do aquecimento Gmail não existe mais", () => {
  // O #7021/#7041 tinham fechado a exibição, no gate do Stage 4, da proposta
  // de onda do aquecimento Gmail que `scripts/stage-0-run.ts` media/persistia
  // em `_internal/kit-gmail-ramp-proposal.json` (passo 0o.2). O #7402 desligou
  // esse passo — a coorte que ele servia esgotou (04/09/2026) — e parou de
  // escrever o arquivo. Um review da PR #7403 encontrou o Stage 4 dessincronizado:
  // §4c.8 continuava instruindo "ausente → sempre mostrar 'não avaliada'", o que
  // exibiria essa linha genérica pra sempre, o mesmo ruído que a remoção do
  // #7402 existe pra eliminar. Este teste tranca a remoção — nenhum resíduo do
  // mecanismo antigo pode reaparecer sem querer.
  const stage4 = readStage4Playbook();

  it("não instrui mais ler kit-gmail-ramp-proposal.json nem referencia {ramp_gmail_line}", () => {
    assert.ok(
      !/ler `\{EDITION_DIR\}\/_internal\/kit-gmail-ramp-proposal\.json`/.test(stage4),
      "orchestrator-stage-4.md não deve mais instruir a LER kit-gmail-ramp-proposal.json — o Stage 0 (#7402) parou de escrevê-lo (o nome pode seguir citado em prosa histórica explicando a remoção)",
    );
    assert.ok(
      !stage4.includes("{ramp_gmail_line}"),
      "orchestrator-stage-4.md não deve mais referenciar {ramp_gmail_line} — sem arquivo pra ler, não há o que exibir",
    );
  });

  it("o template do gate (§4d) não tem mais a linha '📮 Rampa Gmail'", () => {
    const resumoIdx = stage4.indexOf("GATE HUMANO — RESUMO CONSOLIDADO");
    const menuIdx = stage4.indexOf("Aprovar e prosseguir para Publicação");
    assert.ok(resumoIdx !== -1 && menuIdx !== -1, "§4d precisa ter o header do resumo e o menu de aprovação");
    const templateBlock = stage4.slice(resumoIdx, menuIdx);
    assert.ok(
      !templateBlock.includes("Rampa Gmail"),
      "o template do resumo consolidado não deve mais exibir uma linha de Rampa Gmail — o mecanismo que a alimentava foi removido (#7402)",
    );
  });

  it("referencia #7402 como o motivo da remoção, pra rastreabilidade histórica", () => {
    assert.ok(/7402/.test(stage4), "orchestrator-stage-4.md deve citar #7402 onde documenta a remoção do antigo §4c.8");
  });
});

describe("#7243: revalidação final do erro intencional em §4e cobre auto_approve=true com halt banner", () => {
  // Achado do review da PR #7243: a 1ª versão deste bloco só sabia "apresentar
  // a violação ao editor" — mas §4e roda IGUAL em auto_approve=true (rodada
  // agendada/headless, sem editor no gate). O padrão já estabelecido pro
  // mesmo problema (checagem GATE-BLOCKING que precisa de decisão editorial,
  // mas pode rodar sem editor presente) é o exit 2 do fact-check NOT_FOUND_IN_SOURCE
  // em §4c.6 — render-halt-banner.ts, mesmo padrão do #738. Estas assertions
  // pinam que §4e segue esse padrão em vez de inventar um novo, e que o modo
  // headless nunca segue pra Etapa 5 sozinho quando a checagem falha — senão
  // o buraco do incidente 260902 (algo desaparece, ninguém é avisado) reaparece
  // justamente no caminho desassistido que esta PR existe pra fechar.
  const stage4 = readStage4Playbook();
  const section4eIdx = stage4.indexOf("### 4e. Escrever sentinel de conclusão");
  const revalidacaoIdx = stage4.indexOf("Revalidação final do erro intencional, GATE-BLOCKING (#7243)");
  const sentinelWriteIdx = stage4.indexOf("scripts/pipeline-sentinel.ts write");

  it("§4e re-roda a regra intentional-error-present-in-final antes do sentinel, em qualquer modo", () => {
    assert.ok(section4eIdx !== -1, "orchestrator-stage-4.md precisa ter a seção §4e");
    assert.ok(revalidacaoIdx !== -1, "§4e precisa ter o bloco de revalidação final do erro intencional (#7243)");
    assert.ok(section4eIdx < revalidacaoIdx, "a revalidação precisa estar dentro de §4e");
    assert.ok(revalidacaoIdx < sentinelWriteIdx, "a revalidação precisa vir ANTES do pipeline-sentinel.ts write --step 4");
    const bloco = stage4.slice(revalidacaoIdx, sentinelWriteIdx);
    assert.ok(
      bloco.includes("check-invariants.ts --stage 4 --rule intentional-error-present-in-final"),
      "§4e precisa re-rodar SÓ a regra intentional-error-present-in-final (mais barata que o conjunto inteiro)",
    );
    assert.ok(
      /inclusive em `auto_approve = true`/.test(bloco),
      "§4e precisa deixar explícito que este passo roda igual em auto_approve=true, sem esperar gate",
    );
  });

  it("distingue gate interativo (apresenta ao editor) de auto_approve=true (halt banner, #738)", () => {
    const bloco = stage4.slice(revalidacaoIdx, sentinelWriteIdx);
    assert.ok(
      /auto_approve = false.*apresentar a violação ao editor/s.test(bloco),
      "§4e precisa manter o caminho interativo original: apresentar a violação ao editor com as duas saídas",
    );
    assert.ok(
      /auto_approve = true.*não há editor no gate/s.test(bloco),
      "§4e precisa reconhecer explicitamente que não há editor pra decidir em auto_approve=true",
    );
    assert.ok(
      bloco.includes("scripts/render-halt-banner.ts"),
      "auto_approve=true precisa renderizar halt banner (mesmo padrão do exit 2 do fact-check em §4c.6, #738) — não inventar outro mecanismo",
    );
  });

  it("proíbe explicitamente prosseguir pra Etapa 5 sozinho quando headless e a checagem falhou", () => {
    const bloco = stage4.slice(revalidacaoIdx, sentinelWriteIdx);
    assert.ok(
      /Nunca prosseguir pra Etapa 5 sozinho/.test(bloco),
      "§4e precisa proibir explicitamente seguir pra publicação sem resolução, mesmo sem editor presente — é o caminho onde o incidente 260902 reapareceria em modo headless",
    );
  });

  it("exit 0 (incluindo wrong_value ausente = warning) segue normalmente em qualquer modo", () => {
    const bloco = stage4.slice(revalidacaoIdx, sentinelWriteIdx);
    assert.ok(
      /Exit 0.*seguir normalmente, em qualquer modo/s.test(bloco),
      "§4e precisa deixar claro que exit 0 (inclui wrong_value ausente, que é warning) segue sem distinção entre modos",
    );
  });
});

describe("extractPresentationRulesSection (#11752)", () => {
  const bullet = (n: number) => `- \`{bloco_${n}}\` = ${"texto descritivo longo da regra. ".repeat(6)}`;

  it("acha {social_critic_block} mesmo bem além de 2000 caracteres do cabeçalho (regressão do #11735)", () => {
    const filler = Array.from({ length: 20 }, (_, i) => bullet(i)).join("\n");
    const md = `intro\n\nRegras de apresentação:\n${filler}\n- \`{social_critic_block}\` = stdout do critic.\n\nLogar a resposta:\n`;
    const section = extractPresentationRulesSection(md);
    assert.ok(section !== null);
    assert.ok(
      section.indexOf("{social_critic_block}") > 2000,
      "fixture precisa pôr o placeholder além da antiga janela de 2000 caracteres",
    );
    assert.ok(section.includes("{social_critic_block}"));
  });

  it("não vaza para depois da lista: placeholder só numa seção posterior não conta", () => {
    const md = `Regras de apresentação:\n${bullet(1)}\n${bullet(2)}\n\nLogar a resposta:\n- \`{social_critic_block}\` fora da lista\n`;
    const section = extractPresentationRulesSection(md);
    assert.ok(section !== null);
    assert.ok(!section.includes("{social_critic_block}"));
    assert.ok(!section.includes("Logar a resposta"));
  });

  it("tolera CRLF e lista que vai até o fim do arquivo", () => {
    const md = `Regras de apresentação:\r\n${bullet(1)}\r\n- \`{social_critic_block}\` = x`;
    const section = extractPresentationRulesSection(md);
    assert.ok(section !== null && section.includes("{social_critic_block}"));
  });

  it("devolve null sem o cabeçalho", () => {
    assert.equal(extractPresentationRulesSection("nada aqui"), null);
  });
});

/**
 * test/desbloqueia-scan.test.ts (#6628)
 *
 * Regressão pura pra `scripts/lib/desbloqueia-scan.ts` — nenhuma chamada
 * `gh` real (as funções recebem body/labels/comentários já buscados).
 * Cobre a lista pedida pelo critério de aceite da issue + os gaps
 * apontados pelo fleet review do PR #6632:
 *
 *   - issue com decisão registrada em comentário posterior ao `updatedAt`
 *     → `ja-destravada`, ZERO pergunta necessária (o teste central do
 *     requisito "ler a thread antes de perguntar")
 *   - issue com bloqueio de execução registrado e recente → `bloqueio-confirmado`
 *   - issue sem nenhum marcador recente → `precisa-pergunta`
 *   - #6961: decisão MAIS ANTIGA que `updatedAt`, mas SEM nenhum
 *     `bloqueio-execucao` mais novo → ainda `ja-destravada` (o próprio POST
 *     do marcador bumpa `updatedAt`; isso nunca invalida a decisão —
 *     regressão do bug original, que comparava contra `updatedAt`)
 *   - issue fora do escopo (`elegível`, `agendada`, `epica`, `fora-de-rodada`,
 *     `CLOSED`) → `null` / entra em `foraDoEscopo`, nunca nos grupos de ação
 *   - `commentsRead` reflete o número real de comentários passados (prova
 *     de leitura completa, não amostra)
 *   - track `develop` (não só `bloqueada`) passa pelo mesmo pipeline (#6632)
 *   - limite inclusivo `>=` — timestamp IGUAL a `updatedAt` conta como
 *     fresco (#6632)
 *   - decisão E bloqueio presentes ao mesmo tempo — decisão sempre vence,
 *     na ordem certa (#6632)
 *   - `commentsFetchError` força `erro-leitura`, NUNCA `precisa-pergunta`
 *     mesmo com `comments: []` (#6632 — falha de leitura não pode virar
 *     "sem comentário" silenciosamente)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyDesbloqueioCandidate,
  scanDesbloqueioCandidates,
  SEM_DIRECAO_LABEL,
  SEM_TRABALHO_MARKER,
  soSemTrabalhoDesde,
  type TimelineDaIssue,
  type DesbloqueioIssueInput,
} from "../scripts/lib/desbloqueia-scan.ts";
import { MOTIVO_LABEL, formatRouteIssueMarker, formatRouteOrigemMarker, hasRouteOrigem } from "../scripts/lib/issue-route.ts";
import {
  resolveDependencyStates,
  runDesbloqueioScan as runScan,
  type GhRunFn,
} from "../scripts/desbloqueia-scan.ts";
import {
  ACAO_ADIADA_COOLDOWN_DAYS,
  ACAO_ADIADA_TETO,
  contarAdiamentosSeguidos,
  formatAcaoAdiadaMarker,
  formatDecisionMarker,
  formatExecutionBlockMarker,
  ROUTE_AGENDADA_MARKER,
} from "../scripts/lib/issue-decisions.ts";
import { withOwnerAuthors } from "./_helpers/rest-authors.ts";

/** A leitura REST de autores (#16365) responde "dono" para todo fake daqui. */
const runDesbloqueioScan: typeof runScan = (cwd, opts) =>
  runScan(cwd, opts?.runGh ? { ...opts, runGh: withOwnerAuthors(opts.runGh) } : opts);

function baseInput(overrides: Partial<DesbloqueioIssueInput> = {}): DesbloqueioIssueInput {
  return {
    number: 1234,
    title: "issue de teste",
    labels: ["external-blocker"],
    body: "corpo qualquer",
    state: "OPEN",
    updatedAt: "2026-08-01T00:00:00Z",
    comments: [],
    dependencyState: null,
    ...overrides,
  };
}

describe("classifyDesbloqueioCandidate", () => {
  it("decisão registrada DEPOIS de updatedAt → ja-destravada, sem pergunta", () => {
    const marker = formatDecisionMarker({
      decided_at: "2026-08-15T00:00:00Z",
      pergunta: "Trocar X por Y?",
      resposta: "Trocar por Y",
      sessao: "develop",
    });
    const input = baseInput({
      updatedAt: "2026-08-01T00:00:00Z",
      comments: [`Decisão do editor: trocar por Y.\n\n${marker}`],
    });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "ja-destravada");
    assert.equal(result?.decision?.resposta, "Trocar por Y");
    assert.equal(result?.commentsRead, 1);
    assert.equal(result?.commentsFetchError, null);
  });

  it("#6961: decisão registrada ANTES de updatedAt, sem bloqueio mais novo → AINDA ja-destravada (updatedAt não invalida decisão)", () => {
    const marker = formatDecisionMarker({
      decided_at: "2026-07-01T00:00:00Z",
      pergunta: "Trocar X por Y?",
      resposta: "Trocar por Y",
      sessao: "develop",
    });
    const input = baseInput({
      updatedAt: "2026-08-01T00:00:00Z",
      comments: [marker],
    });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "ja-destravada");
  });

  it("#6961 — regressão do bug original: marcador grava decided_at, e o PRÓPRIO comentário que o carrega bumpa updatedAt pra DEPOIS — não deve virar precisa-pergunta", () => {
    // Reproduz a medição da issue: decided_at gerado no payload ANTES do
    // POST completar; updatedAt reflete o instante do POST, sempre um
    // pouco depois. O bug original comparava decided_at >= updatedAt,
    // condição insatisfazível por construção nesse cenário.
    const decidedAt = "2026-09-01T20:16:42.541Z";
    const updatedAtAposPost = "2026-09-01T20:17:47.000Z"; // depois do decided_at
    const marker = formatDecisionMarker({
      decided_at: decidedAt,
      pergunta: "Qual segmento usar?",
      resposta: "Usar o segmento B",
      sessao: "overnight",
    });
    const input = baseInput({ updatedAt: updatedAtAposPost, comments: [marker] });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "ja-destravada");
    assert.equal(result?.decision?.resposta, "Usar o segmento B");
  });

  it("bloqueio de execução recente sem decisão nova → bloqueio-confirmado", () => {
    const marker = formatExecutionBlockMarker({
      recorded_at: "2026-08-20T00:00:00Z",
      motivo: "falta acesso à conta X",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "falta acesso à conta X" },
    });
    const input = baseInput({
      updatedAt: "2026-08-01T00:00:00Z",
      comments: [marker],
    });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "bloqueio-confirmado");
    assert.equal(result?.executionBlock?.motivo, "falta acesso à conta X");
  });

  it("sem marcador nenhum → precisa-pergunta", () => {
    const input = baseInput({ comments: ["comentário qualquer sem marcador"] });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "precisa-pergunta");
  });

  it("#7694: issue sem label nenhuma (overnight ·sem sinal) ENTRA no escopo como sem-sinal-nao-triada", () => {
    // Antes da #7694 esta issue era `null` (fora do escopo) — era exatamente o
    // bug: o bucket mais provável de esconder um bloqueio sem label era o
    // único que a skill nunca lia.
    const input = baseInput({ labels: [], comments: ["comentário sem marcador"] });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.track, "overnight");
    assert.equal(result?.matched, "default");
    assert.equal(result?.escopo, "sem-sinal");
    assert.equal(result?.status, "sem-sinal-nao-triada");
  });

  it("#7694: overnight com sinal POSITIVO (trade-off-real) fica fora do escopo — já foi triado", () => {
    const input = baseInput({ labels: ["trade-off-real"] });
    assert.equal(classifyDesbloqueioCandidate(input), null);
  });

  it("#7694: overnight confirmado por triada-overnight fica fora do escopo", () => {
    const input = baseInput({ labels: ["triada-overnight"] });
    assert.equal(classifyDesbloqueioCandidate(input), null);
  });

  it("#7694: sem-sinal com bloqueio-execucao na thread → bloqueio-confirmado + semSinal (label FALTANDO)", () => {
    // O achado de maior valor da extensão: a thread documenta o bloqueio e
    // ninguém aplicou a label. O playbook roteia pra `bloqueada` em vez de só
    // comentar "segue valendo".
    const blocked = formatExecutionBlockMarker({
      recorded_at: "2026-08-20T00:00:00Z",
      motivo: "conta da Brevo ainda não existe",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "conta da Brevo ainda não existe" },
    });
    const result = classifyDesbloqueioCandidate(baseInput({ labels: [], comments: [blocked] }));
    assert.equal(result?.status, "bloqueio-confirmado");
    assert.equal(result?.escopo, "sem-sinal");
    assert.equal(result?.track, "overnight");
  });

  it("#7694: sem-sinal com decisao-editor na thread → ja-destravada, como qualquer outra", () => {
    const decided = formatDecisionMarker({
      decided_at: "2026-08-20T00:00:00Z",
      pergunta: "?",
      resposta: "opção B",
      sessao: "develop",
    });
    const result = classifyDesbloqueioCandidate(baseInput({ labels: [], comments: [decided] }));
    assert.equal(result?.status, "ja-destravada");
    assert.equal(result?.escopo, "sem-sinal");
  });

  it("#7694: sem-sinal com erro de leitura → erro-leitura, NUNCA sem-sinal-nao-triada", () => {
    const result = classifyDesbloqueioCandidate(
      baseInput({ labels: [], comments: [], commentsFetchError: "gh falhou" }),
    );
    assert.equal(result?.status, "erro-leitura");
    assert.equal(result?.escopo, "sem-sinal");
  });

  it("#7694: candidata COM label (bloqueada) e sem marcador continua precisa-pergunta, não sem-sinal", () => {
    const result = classifyDesbloqueioCandidate(baseInput({ labels: ["external-blocker"], comments: [] }));
    assert.equal(result?.status, "precisa-pergunta");
    assert.notEqual(result?.escopo, "sem-sinal");
    assert.equal(result?.matched, "label:external-blocker");
  });

  it("issue on-hold (fora-de-rodada) → fora do escopo, devolve null", () => {
    const input = baseInput({ labels: ["on-hold"] });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result, null);
  });

  it("issue CLOSED → fora do escopo mesmo com label de bloqueio (#6632)", () => {
    const input = baseInput({ state: "CLOSED" });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result, null);
  });

  it("commentsRead reflete o total de comentários passados, não uma amostra", () => {
    const input = baseInput({ comments: ["a", "b", "c", "d", "e"] });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.commentsRead, 5);
  });

  it("track develop (label windows) passa pelo mesmo pipeline de classificação (#6632)", () => {
    const marker = formatDecisionMarker({
      decided_at: "2026-08-15T00:00:00Z",
      pergunta: "?",
      resposta: "sim",
      sessao: "develop",
    });
    const input = baseInput({
      labels: ["windows"],
      updatedAt: "2026-08-01T00:00:00Z",
      comments: [marker],
    });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.track, "develop");
    assert.equal(result?.status, "ja-destravada");
  });

  it("decided_at === updatedAt (limite inclusivo >=) → ja-destravada (#6632)", () => {
    const marker = formatDecisionMarker({
      decided_at: "2026-08-01T00:00:00Z",
      pergunta: "?",
      resposta: "sim",
      sessao: "develop",
    });
    const input = baseInput({ updatedAt: "2026-08-01T00:00:00Z", comments: [marker] });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "ja-destravada");
  });

  it("recorded_at === updatedAt (limite inclusivo >=) → bloqueio-confirmado (#6632)", () => {
    const marker = formatExecutionBlockMarker({
      recorded_at: "2026-08-01T00:00:00Z",
      motivo: "falta token",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "falta token" },
    });
    const input = baseInput({ updatedAt: "2026-08-01T00:00:00Z", comments: [marker] });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "bloqueio-confirmado");
  });

  it("decisão E bloqueio presentes, decisão mais recente → ja-destravada vence (#6632)", () => {
    const oldBlock = formatExecutionBlockMarker({
      recorded_at: "2026-08-10T00:00:00Z",
      motivo: "faltava token",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "faltava token" },
    });
    const newDecision = formatDecisionMarker({
      decided_at: "2026-08-20T00:00:00Z",
      pergunta: "?",
      resposta: "resolvido",
      sessao: "develop",
    });
    const input = baseInput({
      updatedAt: "2026-08-01T00:00:00Z",
      comments: [oldBlock, newDecision],
    });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "ja-destravada");
  });

  it("decisão E bloqueio presentes, bloqueio mais recente (decisão velha) → bloqueio-confirmado (#6632)", () => {
    const oldDecision = formatDecisionMarker({
      decided_at: "2026-07-01T00:00:00Z",
      pergunta: "?",
      resposta: "resolvido antes",
      sessao: "develop",
    });
    const newBlock = formatExecutionBlockMarker({
      recorded_at: "2026-08-20T00:00:00Z",
      motivo: "voltou a faltar token depois da decisão",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "voltou a faltar token depois da decisão" },
    });
    const input = baseInput({
      updatedAt: "2026-08-01T00:00:00Z",
      comments: [oldDecision, newBlock],
    });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "bloqueio-confirmado");
  });

  it("decided_at === recorded_at (empate exato) → decisão vence, ja-destravada (#7013 self-review)", () => {
    const tie = "2026-08-20T00:00:00Z";
    const decision = formatDecisionMarker({
      decided_at: tie,
      pergunta: "?",
      resposta: "resolvido no empate",
      sessao: "develop",
    });
    const block = formatExecutionBlockMarker({
      recorded_at: tie,
      motivo: "bloqueio registrado no mesmo instante",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "bloqueio registrado no mesmo instante" },
    });
    const input = baseInput({
      updatedAt: "2026-08-01T00:00:00Z",
      comments: [block, decision],
    });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "ja-destravada");
  });

  it("#7343: decisão registrada ANTES do bloqueio NÃO desbloqueia um bloqueio-confirmado (bloqueio mais recente vence)", () => {
    // A garantia central de #7343: a comparação é entre os DOIS marcadores
    // ("o marcador não expira por tempo, só por evento"). Uma decisão
    // antiga não desbloqueia um bloqueio gravado depois — o bloqueio é o
    // sinal mais recente e vence, mesmo sem um `updatedAt` envolvido.
    const oldDecision = formatDecisionMarker({
      decided_at: "2026-08-01T00:00:00Z",
      pergunta: "Resolvido?",
      resposta: "sim, resolvido",
      sessao: "develop",
    });
    const newBlock = formatExecutionBlockMarker({
      recorded_at: "2026-09-01T20:16:42.541Z",
      motivo: "mesmo assim, Postmaster Tools ainda recusa o dominio",
      sessao: "develop",
      condicao: { tipo: "externo",descricao: "aguardar mais semanas de envio" },
    });
    const result = classifyDesbloqueioCandidate(
      baseInput({ updatedAt: "2026-09-01T20:20:00Z", comments: [oldDecision, newBlock] }),
    );
    assert.equal(result?.status, "bloqueio-confirmado");
    assert.equal(result?.executionBlock?.motivo, "mesmo assim, Postmaster Tools ainda recusa o dominio");
  });

  it("commentsFetchError força erro-leitura, NUNCA precisa-pergunta, mesmo com comments vazio (#6632)", () => {
    const input = baseInput({ comments: [], commentsFetchError: "gh issue view #1234 falhou (status 1)" });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "erro-leitura");
    assert.equal(result?.commentsFetchError, "gh issue view #1234 falhou (status 1)");
    assert.equal(result?.decision, null);
    assert.equal(result?.executionBlock, null);
  });

  it("#7343: comentário de revisão do Passo 2 (sem marcador, só bumpa o updatedAt) NUNCA desbloqueia um bloqueio-confirmado", () => {
    // Cenário exato da issue #7343: a skill /diaria-desbloqueia Passo 2
    // comenta "Revisado por ... — bloqueio segue valendo, nenhuma mudança".
    // Comentar move o `updatedAt` da issue, mas o comentário NÃO carrega
    // nenhum marcador — então não há novo `bloqueio-execucao` nem nova
    // `decisao-editor` na thread. O bloqueio segue confirmado.
    //
    // Antes de #6961 isto caía em `precisa-perunta` porque a comparação
    // era `recorded_at >= updatedAt` — insatisfazível por construção (o
    // próprio POST do marcador bumpa `updatedAt` pra depois do
    // `recorded_at`). Hoje a comparação é entre os dois marcadores, e um
    // comentário de revisão sem marcador não é um evento pra ela.
    const block = formatExecutionBlockMarker({
      recorded_at: "2026-09-01T20:16:42.541Z",
      motivo: "Postmaster Tools recusou news.diar.ia.br por volume acumulado insuficiente",
      sessao: "develop",
      condicao: { tipo: "externo", descricao: "aguardar mais semanas de envio" },
    });
    const reviewComment =
      "Revisado por /diaria-desbloqueia (01/09/2026) — bloqueio de execução de 2026-09-01T20:16:42Z " +
      '("Postmaster Tools recusou news.diar.ia.br por volume acumulado insuficiente") segue valendo, nenhuma mudança.';

    const antes = classifyDesbloqueioCandidate(
      baseInput({ updatedAt: "2026-09-01T20:20:00Z", comments: [block] }),
    );
    assert.equal(antes?.status, "bloqueio-confirmado");

    const depois = classifyDesbloqueioCandidate(
      baseInput({ updatedAt: "2026-09-03T16:00:00Z", comments: [block, reviewComment] }),
    );
    assert.equal(depois?.status, "bloqueio-confirmado");
    assert.equal(depois?.executionBlock?.motivo, "Postmaster Tools recusou news.diar.ia.br por volume acumulado insuficiente");
    // Prova de que o classificador NAO caiu no "nenhum marcador" — a thread
    // tem 2 comentários e o bloqueio original ainda é o mais recente válido.
    assert.equal(depois?.commentsRead, 2);
  });

  it("#7343: um bloqueio de execução REALMENTE renovado (novo marcador posterior) ainda vence o comentário de revisão", () => {
    // Mesma família do #7343, no sentido certo: um comentário de revisão
    // NÃO renova o bloqueio, mas um NOVO marcador `bloqueio-execucao`
    // gravado depois de fato muda o estado — e o classificador deve
    // reconhecê-lo (o mecanismo que corrige o bug não deve quebrar o
    // caso legítimo de renovação).
    const oldBlock = formatExecutionBlockMarker({
      recorded_at: "2026-09-01T20:16:42.541Z",
      motivo: "volume acumulado insuficiente",
      sessao: "develop",
      condicao: { tipo: "externo",descricao: "aguardar mais semanas de envio" },
    });
    const reviewComment =
      "Revisado por /diaria-desbloqueia — bloqueio de 2026-09-01 segue valendo, nenhuma mudança.";
    const newBlock = formatExecutionBlockMarker({
      recorded_at: "2026-09-04T00:00:00Z",
      motivo: "editor confirmou que o dominio foi aceito no Postmaster Tools",
      sessao: "develop",
      condicao: { tipo: "externo",descricao: "dominio aceito" },
    });
    const result = classifyDesbloqueioCandidate(
      baseInput({
        updatedAt: "2026-09-04T00:01:00Z",
        comments: [oldBlock, reviewComment, newBlock],
      }),
    );
    assert.equal(result?.status, "bloqueio-confirmado");
    assert.equal(result?.executionBlock?.motivo, "editor confirmou que o dominio foi aceito no Postmaster Tools");
  });

  it("commentsFetchError vence mesmo se, por algum motivo, comments tiver conteúdo parcial (#6632)", () => {
    const marker = formatDecisionMarker({
      decided_at: "2026-08-15T00:00:00Z",
      pergunta: "?",
      resposta: "sim",
      sessao: "develop",
    });
    const input = baseInput({
      updatedAt: "2026-08-01T00:00:00Z",
      comments: [marker],
      commentsFetchError: "timeout no meio da paginação",
    });
    const result = classifyDesbloqueioCandidate(input);
    assert.equal(result?.status, "erro-leitura");
  });
});

describe("scanDesbloqueioCandidates", () => {
  it("agrupa múltiplas issues nos 5 destinos + fora do escopo", () => {
    const decided = formatDecisionMarker({
      decided_at: "2026-08-15T00:00:00Z",
      pergunta: "?",
      resposta: "sim",
      sessao: "develop",
    });
    const blocked = formatExecutionBlockMarker({
      recorded_at: "2026-08-20T00:00:00Z",
      motivo: "falta token",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "falta token" },
    });
    const report = scanDesbloqueioCandidates([
      baseInput({ number: 1, updatedAt: "2026-08-01T00:00:00Z", comments: [decided] }),
      baseInput({ number: 2, updatedAt: "2026-08-01T00:00:00Z", comments: [blocked] }),
      baseInput({ number: 3, comments: [] }),
      baseInput({ number: 4, labels: [] }),
      baseInput({ number: 5, comments: [], commentsFetchError: "gh falhou" }),
      baseInput({ number: 6, labels: ["on-hold"] }),
    ]);
    assert.deepEqual(
      report.jaDestravadas.map((c) => c.number),
      [1],
    );
    assert.deepEqual(
      report.bloqueioConfirmado.map((c) => c.number),
      [2],
    );
    assert.deepEqual(
      report.precisaPergunta.map((c) => c.number),
      [3],
    );
    assert.deepEqual(
      report.erroLeitura.map((c) => c.number),
      [5],
    );
    // #7694 — #4 (sem label nenhuma) MIGROU de foraDoEscopo pra
    // semSinalNaoTriadas; quem sai do escopo agora é #6 (`on-hold`).
    assert.deepEqual(
      report.semSinalNaoTriadas.map((c) => c.number),
      [4],
    );
    assert.deepEqual(report.foraDoEscopo, [6]);
  });

  it("lista vazia devolve todos os grupos vazios", () => {
    const report = scanDesbloqueioCandidates([]);
    assert.deepEqual(report, {
      jaDestravadas: [],
      bloqueioConfirmado: [],
      bloqueioObsoleto: [],
      precisaPergunta: [],
      revisadasSemMudanca: [],
      semSinalNaoTriadas: [],
      acaoImediataCandidatas: [],
      acaoAdiada: [],
      decisaoDestino: [],
      reivindicadas: [],
      erroLeitura: [],
      foraDoEscopo: [],
      foraDoEscopoTracks: [],
    });
  });
});

describe("#7707 — dependência declarada que já fechou vira bloqueio-obsoleto", () => {
  const blocoDepende = (issue: number, recordedAt = "2026-09-06T00:00:00Z") =>
    formatExecutionBlockMarker({
      recorded_at: recordedAt,
      motivo: `depende do veredito de #${issue}`,
      sessao: "overnight",
      condicao: { tipo: "depends_on", issue },
    });

  it("dependência CLOSED → bloqueio-obsoleto (o caso #5734)", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ comments: [blocoDepende(7523)], dependencyState: "closed" }),
    );
    assert.equal(r?.status, "bloqueio-obsoleto");
  });

  it("dependência OPEN → segue bloqueio-confirmado", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ comments: [blocoDepende(7523)], dependencyState: "open" }),
    );
    assert.equal(r?.status, "bloqueio-confirmado");
  });

  it("dependência MISSING nunca desbloqueia — marcador podre não é condição satisfeita", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ comments: [blocoDepende(999999)], dependencyState: "missing" }),
    );
    assert.equal(r?.status, "bloqueio-confirmado");
  });

  it("dependencyState ausente (caller não resolveu) → bloqueio-confirmado, nunca obsoleto", () => {
    const r = classifyDesbloqueioCandidate(baseInput({ comments: [blocoDepende(7523)] }));
    assert.equal(r?.status, "bloqueio-confirmado");
  });

  it("condicao externo com dependencyState closed pendurado NÃO vira obsoleto", () => {
    // Defesa contra caller confuso: só `depends_on` consulta o estado.
    const externo = formatExecutionBlockMarker({
      recorded_at: "2026-09-06T00:00:00Z",
      motivo: "conta de terceiro não existe",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "conta de terceiro não existe" },
    });
    const r = classifyDesbloqueioCandidate(
      baseInput({ comments: [externo], dependencyState: "closed" }),
    );
    assert.equal(r?.status, "bloqueio-confirmado");
  });
});

describe("#7708 — fora-de-rodada no escopo + anti-fadiga do acao-adiada", () => {
  const adiada = (pedidoEm: string) =>
    formatAcaoAdiadaMarker({
      pedido_em: pedidoEm,
      acao: "reiniciar a unit diaria-reconcile-send-audiences no 300",
      motivo: "",
      sessao: "develop",
    });
  const agora = new Date("2026-09-09T12:00:00Z");
  const diasAtras = (n: number) =>
    new Date(agora.getTime() - n * 86_400_000).toISOString();

  it("alarme de estado entra no escopo como acao-imediata-candidata", () => {
    const r = classifyDesbloqueioCandidate(baseInput({ labels: ["alarm"], now: agora }));
    assert.equal(r?.track, "fora-de-rodada");
    assert.equal(r?.escopo, "fora-de-rodada");
    assert.equal(r?.status, "acao-imediata-candidata");
  });

  it("decisao-registrada também entra como acao-imediata-candidata", () => {
    const r = classifyDesbloqueioCandidate(baseInput({ labels: ["decisao-registrada"], now: agora }));
    assert.equal(r?.status, "acao-imediata-candidata");
  });

  // #10122 — sem-direção é falta de CRITÉRIO do editor: vira pergunta de
  // direção (Passo 3), não só pedido de ação imediata (3b). Antes caía em
  // acao-imediata-candidata e nenhuma superfície perguntava nada.
  it("sem-direcao-acionavel entra no escopo de PERGUNTA (#10122)", () => {
    const r = classifyDesbloqueioCandidate(baseInput({ labels: ["sem-direcao-acionavel"], now: agora }));
    assert.equal(r?.escopo, "fora-de-rodada");
    assert.equal(r?.status, "precisa-pergunta");
    const report = scanDesbloqueioCandidates([
      baseInput({ number: 10122, labels: ["sem-direcao-acionavel"], now: agora }),
    ]);
    assert.deepEqual(report.precisaPergunta.map((c) => c.number), [10122]);
    assert.deepEqual(report.acaoImediataCandidatas, []);
  });

  it("SEM_DIRECAO_LABEL bate com a label que route-issue --motivo sem-direcao aplica (#10122)", () => {
    assert.equal(SEM_DIRECAO_LABEL, MOTIVO_LABEL["sem-direcao"]);
  });

  it("sem-direcao-acionavel com adiamento ativo continua acao-adiada (#10122 não fura o cooldown)", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ labels: ["sem-direcao-acionavel"], comments: [adiada(diasAtras(1))], now: agora }),
    );
    assert.equal(r?.status, "acao-adiada");
  });

  it("on-hold/wontfix ficam FORA por default — engavetamento deliberado não se repergunta", () => {
    for (const label of ["on-hold", "wontfix"]) {
      assert.equal(classifyDesbloqueioCandidate(baseInput({ labels: [label], now: agora })), null, label);
    }
  });

  it("--incluir-engavetadas traz on-hold/wontfix pro escopo", () => {
    for (const label of ["on-hold", "wontfix"]) {
      const r = classifyDesbloqueioCandidate(
        baseInput({ labels: [label], incluirEngavetadas: true, now: agora }),
      );
      assert.equal(r?.escopo, "fora-de-rodada", label);
    }
  });

  it("issue CLOSED continua fora do escopo mesmo com --incluir-engavetadas", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ state: "CLOSED", labels: [], incluirEngavetadas: true, now: agora }),
    );
    assert.equal(r, null);
  });

  it("adiamento DENTRO do cooldown suprime a pergunta", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ labels: ["alarm"], comments: [adiada(diasAtras(2))], now: agora }),
    );
    assert.equal(r?.status, "acao-adiada");
    assert.equal(r?.acaoAdiada?.acao, "reiniciar a unit diaria-reconcile-send-audiences no 300");
  });

  it("adiamento EXPIRADO volta a ser perguntável, mas o candidate ainda carrega o pedido anterior", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({
        labels: ["alarm"],
        comments: [adiada(diasAtras(ACAO_ADIADA_COOLDOWN_DAYS + 1))],
        now: agora,
      }),
    );
    assert.equal(r?.status, "acao-imediata-candidata");
    assert.ok(r?.acaoAdiada, "o adiamento expirado continua visível pra a repergunta citar o que já foi pedido");
  });

  it("adiamento ativo suprime também numa issue bloqueada, sem apagar o bloqueio", () => {
    const bloco = formatExecutionBlockMarker({
      recorded_at: diasAtras(10),
      motivo: "falta recarregar a conta",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "falta recarregar a conta" },
    });
    const r = classifyDesbloqueioCandidate(
      baseInput({ labels: ["external-blocker"], comments: [bloco, adiada(diasAtras(1))], now: agora }),
    );
    assert.equal(r?.status, "acao-adiada");
    assert.equal(r?.executionBlock?.motivo, "falta recarregar a conta");
  });

  it("sintoma NOVO (bloqueio posterior ao adiamento) reabre a pergunta antes do cooldown", () => {
    const blocoNovo = formatExecutionBlockMarker({
      recorded_at: diasAtras(1),
      motivo: "agora é outra coisa",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "agora é outra coisa" },
    });
    const r = classifyDesbloqueioCandidate(
      baseInput({ labels: ["external-blocker"], comments: [adiada(diasAtras(3)), blocoNovo], now: agora }),
    );
    assert.equal(r?.status, "bloqueio-confirmado");
  });

  it("decisão do editor vence um adiamento ativo — não há mais o que pender", () => {
    const decisao = formatDecisionMarker({
      decided_at: diasAtras(1),
      pergunta: "?",
      resposta: "resolvido assim",
      sessao: "develop",
    });
    const r = classifyDesbloqueioCandidate(
      baseInput({ labels: ["alarm"], comments: [adiada(diasAtras(2)), decisao], now: agora }),
    );
    assert.equal(r?.status, "ja-destravada");
  });
});

describe("#7707 resolveDependencyStates — a camada de I/O", () => {
  const semRede: GhRunFn = () => {
    throw new Error("não deveria chamar gh — a issue estava na lista de abertas");
  };
  const respondendo = (payload: Record<number, { status?: number; state?: string; stdout?: string }>): GhRunFn =>
    (args) => {
      const n = Number(args[2]);
      const p = payload[n] ?? { status: 1 };
      return {
        status: p.status ?? 0,
        stdout: p.stdout ?? (p.state ? JSON.stringify({ state: p.state }) : ""),
        stderr: "",
      };
    };

  it("issue na lista de abertas resolve como open SEM nenhuma chamada gh", () => {
    const out = resolveDependencyStates([42], new Set([42]), ".", semRede);
    assert.equal(out.get(42), "open");
  });

  it("issue fora da lista e CLOSED → closed", () => {
    const out = resolveDependencyStates([7523], new Set([1]), ".", respondendo({ 7523: { state: "CLOSED" } }));
    assert.equal(out.get(7523), "closed");
  });

  it("gh falhando → missing (direção segura: o bloqueio continua de pé)", () => {
    const out = resolveDependencyStates([999], new Set(), ".", respondendo({ 999: { status: 1 } }));
    assert.equal(out.get(999), "missing");
  });

  it("JSON malformado → missing, nunca lança", () => {
    const out = resolveDependencyStates([5], new Set(), ".", respondendo({ 5: { stdout: "não é json" } }));
    assert.equal(out.get(5), "missing");
  });

  it("state desconhecido → missing", () => {
    const out = resolveDependencyStates([6], new Set(), ".", respondendo({ 6: { state: "ARQUIVADA" } }));
    assert.equal(out.get(6), "missing");
  });

  it("deduplica: a mesma dependência citada por 3 issues consulta gh 1 vez só", () => {
    let chamadas = 0;
    const contando: GhRunFn = () => {
      chamadas++;
      return { status: 0, stdout: JSON.stringify({ state: "CLOSED" }), stderr: "" };
    };
    const out = resolveDependencyStates([7523, 7523, 7523], new Set(), ".", contando);
    assert.equal(chamadas, 1);
    assert.equal(out.get(7523), "closed");
  });
});

describe("#7711 review — lacunas apontadas pelo fleet", () => {
  const agora = new Date("2026-09-09T12:00:00Z");
  const diasAtras = (n: number) => new Date(agora.getTime() - n * 86_400_000).toISOString();
  const blocoExterno = (recordedAt: string) =>
    formatExecutionBlockMarker({
      recorded_at: recordedAt,
      motivo: "falta recarregar a conta",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "falta recarregar a conta" },
    });
  const blocoDepende = (issue: number, recordedAt: string) =>
    formatExecutionBlockMarker({
      recorded_at: recordedAt,
      motivo: "depende de outra issue",
      sessao: "overnight",
      condicao: { tipo: "depends_on", issue },
    });
  const adiada = (pedidoEm: string) =>
    formatAcaoAdiadaMarker({ pedido_em: pedidoEm, acao: "reiniciar a unit", motivo: "", sessao: "develop" });

  // ── O bug de comparação de data que o code-reviewer achou ────────────────
  // `route-issue.ts` grava `recorded_at` truncado em DIA (`slice(0, 10)`),
  // enquanto `pedido_em` é timestamp completo. A comparação lexicográfica
  // antiga dava `"2026-09-09" > "2026-09-09T09:00:00Z" === false` sempre, e o
  // gatilho de sintoma novo nunca disparava no mesmo dia. Estes 3 testes
  // usam o formato REAL de produção; os antigos usavam `toISOString()` cheio
  // nos dois lados e por isso não pegavam nada.
  it("recorded_at TRUNCADO EM DIA no dia SEGUINTE reabre a pergunta", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({
        labels: ["external-blocker"],
        comments: [adiada("2026-09-08T09:00:00Z"), blocoExterno("2026-09-09")],
        now: agora,
      }),
    );
    assert.equal(r?.status, "bloqueio-confirmado", "bloqueio de dia posterior e sintoma novo");
  });

  it("recorded_at truncado no MESMO dia do adiamento mantem a supressao — limitacao assumida", () => {
    // O dado nao diz qual veio primeiro (o bloqueio so carrega o dia). A
    // escolha e manter suprimido, limitada pelo cooldown de 7 dias — nunca
    // "para sempre". Este teste PINA a escolha pra ela nao mudar por acidente.
    const r = classifyDesbloqueioCandidate(
      baseInput({
        labels: ["external-blocker"],
        comments: [adiada("2026-09-09T09:00:00Z"), blocoExterno("2026-09-09")],
        now: agora,
      }),
    );
    assert.equal(r?.status, "acao-adiada");
  });

  it("recorded_at truncado num dia ANTERIOR nao reabre — o adiamento ja respondia a ele", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({
        labels: ["external-blocker"],
        comments: [adiada("2026-09-08T09:00:00Z"), blocoExterno("2026-09-05")],
        now: agora,
      }),
    );
    assert.equal(r?.status, "acao-adiada");
  });

  // ── Precedencia que o pr-test-analyzer apontou sem cobertura ─────────────
  it("bloqueio-obsoleto VENCE um adiamento ativo — dependencia fechada destrava na hora", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({
        comments: [adiada(diasAtras(1)), blocoDepende(7523, "2026-09-08")],
        dependencyState: "closed",
        now: agora,
      }),
    );
    assert.equal(r?.status, "bloqueio-obsoleto");
  });

  // ── Combos status x escopo descobertos ──────────────────────────────────
  it("bloqueio-confirmado x develop", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ labels: ["windows"], comments: [blocoExterno("2026-09-01")], now: agora }),
    );
    assert.equal(r?.escopo, "develop");
    assert.equal(r?.status, "bloqueio-confirmado");
  });

  it("bloqueio-confirmado x fora-de-rodada", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ labels: ["alarm"], comments: [blocoExterno("2026-09-01")], now: agora }),
    );
    assert.equal(r?.escopo, "fora-de-rodada");
    assert.equal(r?.status, "bloqueio-confirmado");
  });

  it("bloqueio-obsoleto nao e exclusivo de escopo bloqueada", () => {
    const casos: Array<[string[], string]> = [
      [["windows"], "develop"],
      [["alarm"], "fora-de-rodada"],
      [[], "sem-sinal"],
    ];
    for (const [labels, escopo] of casos) {
      const r = classifyDesbloqueioCandidate(
        baseInput({ labels, comments: [blocoDepende(1, "2026-09-01")], dependencyState: "closed", now: agora }),
      );
      assert.equal(r?.escopo, escopo, labels.join(","));
      assert.equal(r?.status, "bloqueio-obsoleto", labels.join(","));
    }
  });

  it("acao-adiada x develop e x sem-sinal", () => {
    const casos: Array<[string[], string]> = [
      [["windows"], "develop"],
      [[], "sem-sinal"],
    ];
    for (const [labels, escopo] of casos) {
      const r = classifyDesbloqueioCandidate(baseInput({ labels, comments: [adiada(diasAtras(1))], now: agora }));
      assert.equal(r?.escopo, escopo, labels.join(","));
      assert.equal(r?.status, "acao-adiada", labels.join(","));
    }
  });

  // ── STATUS_TO_GROUP semantico, nao so exaustivo ─────────────────────────
  // O `satisfies Record<...>` garante que todo status TEM entrada, nao que a
  // entrada aponta pro grupo CERTO: trocar "bloqueio-obsoleto" por
  // "acaoAdiada" no mapa compila igual. Este teste pega o mis-mapeamento.
  it("scanDesbloqueioCandidates poe os 3 status NOVOS no grupo certo", () => {
    const report = scanDesbloqueioCandidates([
      baseInput({ number: 10, comments: [blocoDepende(1, "2026-09-01")], dependencyState: "closed", now: agora }),
      baseInput({ number: 11, labels: ["alarm"], now: agora }),
      baseInput({ number: 12, labels: ["alarm"], comments: [adiada(diasAtras(1))], now: agora }),
    ]);
    assert.deepEqual(
      report.bloqueioObsoleto.map((c) => c.number),
      [10],
    );
    assert.deepEqual(
      report.acaoImediataCandidatas.map((c) => c.number),
      [11],
    );
    assert.deepEqual(
      report.acaoAdiada.map((c) => c.number),
      [12],
    );
    assert.deepEqual(report.precisaPergunta, [], "nenhum dos tres deve vazar pro grupo de pergunta");
  });
});

describe("#7711 review — runDesbloqueioScan fim-a-fim (regressao da #7707, regra #633)", () => {
  // O review de cobertura apontou que o bug da #5734 vivia na FIACAO
  // (comentario -> condicao.issue -> resolver estado -> dependencyState), nao
  // no miolo puro: um teste que so exercita `classifyDesbloqueioCandidate`
  // passando `dependencyState` a mao continuaria verde se alguem removesse a
  // chamada a `resolveDependencyStates`. Estes testes rodam o pipeline
  // inteiro com um `gh` fake.
  const issueList = (entries: Array<{ number: number; labels?: string[] }>) =>
    JSON.stringify(
      entries.map((e) => ({
        number: e.number,
        title: "issue " + e.number,
        labels: (e.labels ?? ["external-blocker"]).map((name) => ({ name })),
        body: null,
        state: "OPEN",
        updatedAt: "2026-09-01T00:00:00Z",
      })),
    );

  const fakeGh =
    (spec: {
      open: Array<{ number: number; labels?: string[] }>;
      comments: Record<number, string[]>;
      states?: Record<number, string>;
    }): GhRunFn =>
    (args) => {
      if (args[1] === "list") return { status: 0, stdout: issueList(spec.open), stderr: "" };
      const n = Number(args[2]);
      if (args.includes("comments")) {
        return {
          status: 0,
          stdout: JSON.stringify({
            comments: (spec.comments[n] ?? []).map((body) => ({ body, authorAssociation: "OWNER" })),
          }),
          stderr: "",
        };
      }
      const state = spec.states?.[n];
      if (!state) return { status: 1, stdout: "", stderr: "not found" };
      return { status: 0, stdout: JSON.stringify({ state }), stderr: "" };
    };

  const blocoDepende = (issue: number) =>
    formatExecutionBlockMarker({
      recorded_at: "2026-09-06",
      motivo: "depende de outra issue",
      sessao: "overnight",
      condicao: { tipo: "depends_on", issue },
    });

  it("dependencia FECHADA vira bloqueio-obsoleto pelo pipeline real (o caso #5734)", () => {
    const report = runDesbloqueioScan(".", {
      runGh: fakeGh({
        open: [{ number: 5734 }],
        comments: { 5734: [blocoDepende(7523)] },
        states: { 7523: "CLOSED" },
      }),
    });
    assert.deepEqual(
      report.bloqueioObsoleto.map((c) => c.number),
      [5734],
    );
    assert.deepEqual(report.bloqueioConfirmado, []);
  });

  it("dependencia ABERTA descoberta via fetch (fora da lista) segue bloqueio-confirmado", () => {
    // Cobre o retorno "open" pelo caminho do gh, nao pelo fast-path da lista
    // — inverter a comparacao `state === "OPEN"` passava sem este teste.
    const report = runDesbloqueioScan(".", {
      runGh: fakeGh({
        open: [{ number: 5734 }],
        comments: { 5734: [blocoDepende(9999)] },
        states: { 9999: "OPEN" },
      }),
    });
    assert.deepEqual(
      report.bloqueioConfirmado.map((c) => c.number),
      [5734],
    );
    assert.deepEqual(report.bloqueioObsoleto, []);
    assert.deepEqual(report.dependenciasNaoResolvidas, []);
  });

  it("dependencia na LISTA de abertas resolve sem chamar gh de novo (fast-path)", () => {
    const report = runDesbloqueioScan(".", {
      runGh: fakeGh({
        open: [{ number: 5734 }, { number: 7523 }],
        comments: { 5734: [blocoDepende(7523)], 7523: [] },
        // Sem `states`: se o codigo tentar buscar, o fake devolve status 1, a
        // dependencia cai em `missing` e o assert de baixo pega.
      }),
    });
    assert.deepEqual(
      report.bloqueioConfirmado.map((c) => c.number),
      [5734],
    );
    assert.deepEqual(report.dependenciasNaoResolvidas, []);
  });

  it("gh sem rede pra dependencia devolve dependenciasNaoResolvidas, nao silencio", () => {
    const report = runDesbloqueioScan(".", {
      runGh: fakeGh({ open: [{ number: 5734 }], comments: { 5734: [blocoDepende(7523)] }, states: {} }),
    });
    assert.deepEqual(
      report.bloqueioConfirmado.map((c) => c.number),
      [5734],
    );
    assert.deepEqual(
      report.dependenciasNaoResolvidas,
      [7523],
      "quem consome o JSON precisa distinguir dependencia aberta de nao deu pra checar",
    );
  });

  it("--incluir-engavetadas muda o escopo pelo pipeline real", () => {
    const spec = { open: [{ number: 1, labels: ["on-hold"] }], comments: { 1: [] } };
    assert.deepEqual(runDesbloqueioScan(".", { runGh: fakeGh(spec) }).foraDoEscopo, [1]);
    const comFlag = runDesbloqueioScan(".", { runGh: fakeGh(spec), incluirEngavetadas: true });
    assert.deepEqual(
      comFlag.acaoImediataCandidatas.map((c) => c.number),
      [1],
    );
  });
});

describe("#9752 — runDesbloqueioScan ignora marcador de autor sem vínculo com o repo", () => {
  // Repo público: qualquer conta comenta. Um marcador de decisão forjado por
  // autor `NONE`/`CONTRIBUTOR` não pode fazer a pergunta parecer respondida.
  const decisao = formatDecisionMarker({
    decided_at: "2026-09-05T00:00:00Z",
    pergunta: "Trocar X por Y?",
    resposta: "Trocar por Y",
    sessao: "develop",
  });
  const ghCom =
    (authorAssociation: string | undefined): GhRunFn =>
    (args) => {
      if (args[1] === "list") {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              number: 42,
              title: "issue 42",
              labels: [{ name: "external-blocker" }],
              body: null,
              state: "OPEN",
              updatedAt: "2026-09-01T00:00:00Z",
            },
          ]),
          stderr: "",
        };
      }
      const comment: Record<string, unknown> = { body: decisao };
      if (authorAssociation !== undefined) comment.authorAssociation = authorAssociation;
      return { status: 0, stdout: JSON.stringify({ comments: [comment] }), stderr: "" };
    };

  for (const assoc of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", undefined]) {
    it(`autor ${assoc ?? "(sem associação)"} → segue precisa-pergunta`, () => {
      const report = runDesbloqueioScan(".", { runGh: ghCom(assoc) });
      assert.deepEqual(report.jaDestravadas, []);
      assert.deepEqual(
        report.precisaPergunta.map((c) => c.number),
        [42],
      );
    });
  }

  it("autor OWNER → ja-destravada (controle: o filtro não descarta o editor)", () => {
    const report = runDesbloqueioScan(".", { runGh: ghCom("OWNER") });
    assert.deepEqual(
      report.jaDestravadas.map((c) => c.number),
      [42],
    );
  });
});

describe("#12546 — semMudancaDesdeUltimaRevisao: não repetir o comentário de revisão", () => {
  const block = formatExecutionBlockMarker({
    recorded_at: "2026-10-27T10:00:00Z",
    motivo: "conta de terceiro não existe",
    sessao: "develop",
    condicao: { tipo: "externo", descricao: "editor abrir a conta" },
  });
  const blocoDep = formatExecutionBlockMarker({
    recorded_at: "2026-10-27T10:00:00Z",
    motivo: "depende de outra",
    sessao: "develop",
    condicao: { tipo: "depends_on", issue: 999 },
  });
  const revisao =
    "Revisado por /diaria-desbloqueia (08/11): bloqueio de execução de 2026-10-27 segue valendo, nenhuma mudança.";
  const ultimaRevisao = { body: revisao, createdAt: "2026-11-08T23:26:24Z", confiavel: true };

  it("cenário da issue: último comentário é a revisão e o updatedAt é o do próprio POST → true", () => {
    // Medido na #10731: updatedAt 23:26:25Z, revisão criada 23:26:24Z.
    const c = classifyDesbloqueioCandidate(
      baseInput({ updatedAt: "2026-11-08T23:26:25Z", comments: [block, revisao], ultimoComentario: ultimaRevisao }),
    );
    assert.equal(c?.status, "bloqueio-confirmado");
    assert.equal(c?.semMudancaDesdeUltimaRevisao, true);
  });

  it("algo mudou depois da revisão (label, edição, comentário) → updatedAt além da folga → false", () => {
    const c = classifyDesbloqueioCandidate(
      baseInput({ updatedAt: "2026-11-09T10:00:00Z", comments: [block, revisao], ultimoComentario: ultimaRevisao }),
    );
    assert.equal(c?.status, "bloqueio-confirmado");
    assert.equal(c?.semMudancaDesdeUltimaRevisao, false);
  });

  it("último comentário não é a revisão → false (primeira revisão ou comentário novo)", () => {
    const outro = "Atualização: a conta foi aberta ontem.";
    const c = classifyDesbloqueioCandidate(
      baseInput({
        updatedAt: "2026-11-08T23:26:25Z",
        comments: [block, outro],
        ultimoComentario: { body: outro, createdAt: "2026-11-08T23:26:24Z", confiavel: true },
      }),
    );
    assert.equal(c?.semMudancaDesdeUltimaRevisao, false);
  });

  it("revisão escrita por autor não confiável → false (#9752)", () => {
    const c = classifyDesbloqueioCandidate(
      baseInput({
        updatedAt: "2026-11-08T23:26:25Z",
        comments: [block],
        ultimoComentario: { ...ultimaRevisao, confiavel: false },
      }),
    );
    assert.equal(c?.semMudancaDesdeUltimaRevisao, false);
  });

  it("sem ultimoComentario, data inválida ou dependência não resolvida → false", () => {
    const sem = classifyDesbloqueioCandidate(baseInput({ comments: [block, revisao] }));
    assert.equal(sem?.semMudancaDesdeUltimaRevisao, false);
    const dataRuim = classifyDesbloqueioCandidate(
      baseInput({
        updatedAt: "2026-11-08T23:26:25Z",
        comments: [block, revisao],
        ultimoComentario: { ...ultimaRevisao, createdAt: "ontem" },
      }),
    );
    assert.equal(dataRuim?.semMudancaDesdeUltimaRevisao, false);
    const missing = classifyDesbloqueioCandidate(
      baseInput({
        updatedAt: "2026-11-08T23:26:25Z",
        comments: [blocoDep, revisao],
        dependencyState: "missing",
        ultimoComentario: ultimaRevisao,
      }),
    );
    assert.equal(missing?.status, "bloqueio-confirmado");
    assert.equal(missing?.semMudancaDesdeUltimaRevisao, false);
  });

  it("dependência fechou (bloqueio-obsoleto) → false mesmo com a revisão por último", () => {
    const c = classifyDesbloqueioCandidate(
      baseInput({
        updatedAt: "2026-11-08T23:26:25Z",
        comments: [blocoDep, revisao],
        dependencyState: "closed",
        ultimoComentario: ultimaRevisao,
      }),
    );
    assert.equal(c?.status, "bloqueio-obsoleto");
    assert.equal(c?.semMudancaDesdeUltimaRevisao, false);
  });

  it("alarme de estado (fora-de-rodada, acao-imediata-candidata) também recebe o sinal", () => {
    const revisaoAlarme = "Revisado por /diaria-desbloqueia (08/11): não há ação do editor que destrave agora.";
    const c = classifyDesbloqueioCandidate(
      baseInput({
        labels: ["on-hold"],
        incluirEngavetadas: true,
        updatedAt: "2026-11-08T23:26:21Z",
        comments: [revisaoAlarme],
        ultimoComentario: { body: revisaoAlarme, createdAt: "2026-11-08T23:26:21Z", confiavel: true },
      }),
    );
    assert.equal(c?.status, "acao-imediata-candidata");
    assert.equal(c?.semMudancaDesdeUltimaRevisao, true);
  });

  it("runDesbloqueioScan: lê o último comentário da thread INTEIRA, inclusive de autor sem vínculo", () => {
    const gh =
      (comments: Record<string, unknown>[], updatedAt: string): GhRunFn =>
      (args) => {
        if (args[1] === "list") {
          return {
            status: 0,
            stdout: JSON.stringify([
              { number: 77, title: "issue 77", labels: [{ name: "external-blocker" }], body: null, state: "OPEN", updatedAt },
            ]),
            stderr: "",
          };
        }
        return { status: 0, stdout: JSON.stringify({ comments }), stderr: "" };
      };
    const owner = (body: string, createdAt: string) => ({
      body,
      createdAt,
      authorAssociation: "OWNER",
      author: { login: "vjpixel" },
    });

    const limpo = runDesbloqueioScan(".", {
      runGh: gh([owner(block, "2026-10-27T10:00:01Z"), owner(revisao, "2026-11-08T23:26:24Z")], "2026-11-08T23:26:25Z"),
    });
    assert.equal(limpo.bloqueioConfirmado[0]?.semMudancaDesdeUltimaRevisao, true);

    // Comentário de conta sem vínculo DEPOIS da revisão: some de `comments`
    // (filtro #9752), mas é algo novo na thread — não pode suprimir.
    const comTerceiro = runDesbloqueioScan(".", {
      runGh: gh(
        [
          owner(block, "2026-10-27T10:00:01Z"),
          owner(revisao, "2026-11-08T23:26:24Z"),
          { body: "isso já foi resolvido?", createdAt: "2026-11-08T23:26:24Z", authorAssociation: "NONE", author: { login: "x" } },
        ],
        "2026-11-08T23:26:25Z",
      ),
    });
    assert.equal(comTerceiro.bloqueioConfirmado[0]?.semMudancaDesdeUltimaRevisao, false);
  });
});

describe("#15009 — develop já revisada e sem mudança sai de precisaPergunta", () => {
  const revisao = "Revisado por /diaria-desbloqueia (07/12): nada a perguntar.";
  const input = (updatedAt: string, labels = ["develop-track"]) =>
    baseInput({
      number: 14977,
      labels,
      updatedAt,
      comments: [revisao],
      ultimoComentario: { body: revisao, createdAt: "2026-12-07T10:00:00Z", confiavel: true },
    });

  it("sem mudança → revisadasSemMudanca, fora de precisaPergunta", () => {
    const report = scanDesbloqueioCandidates([input("2026-12-07T10:00:01Z")]);
    assert.deepEqual(report.precisaPergunta, []);
    assert.deepEqual(report.revisadasSemMudanca.map((c) => c.number), [14977]);
  });

  it("algo mudou depois da revisão → volta a precisaPergunta", () => {
    const report = scanDesbloqueioCandidates([input("2026-12-08T10:00:00Z")]);
    assert.deepEqual(report.precisaPergunta.map((c) => c.number), [14977]);
    assert.deepEqual(report.revisadasSemMudanca, []);
  });

  it("escopo bloqueada segue em precisaPergunta", () => {
    const report = scanDesbloqueioCandidates([input("2026-12-07T10:00:01Z", ["external-blocker"])]);
    assert.deepEqual(report.precisaPergunta.map((c) => c.number), [14977]);
  });
});

describe("#16605 — develop recém-roteada conta como revisada sem segundo comentário", () => {
  const origem = formatRouteOrigemMarker("desbloqueia");
  const rota = `${formatRouteIssueMarker("develop")}\n${origem}\n\nRoteado para **develop**.`;
  const input = (updatedAt: string, body = rota, confiavel = true) =>
    baseInput({
      number: 16400,
      labels: ["develop-track"],
      updatedAt,
      comments: confiavel ? [body] : [],
      ultimoComentario: { body, createdAt: "2026-12-23T17:00:00Z", confiavel },
    });

  it("route-issue develop por último, sem mudança → revisadasSemMudanca", () => {
    const report = scanDesbloqueioCandidates([input("2026-12-23T17:00:01Z")]);
    assert.deepEqual(report.precisaPergunta, []);
    assert.deepEqual(report.revisadasSemMudanca.map((c) => c.number), [16400]);
    assert.equal(report.revisadasSemMudanca[0]?.semMudancaDesdeUltimaRevisao, true);
  });

  it("corpo, label ou comentário depois do roteamento (updatedAt avança) → precisaPergunta", () => {
    const report = scanDesbloqueioCandidates([input("2026-12-24T09:00:00Z")]);
    assert.deepEqual(report.precisaPergunta.map((c) => c.number), [16400]);
  });

  it("rota de outra rodada (sem origem, ou origem só citada no motivo) segue em precisaPergunta", () => {
    const semOrigem = `${formatRouteIssueMarker("develop")}\n\nRoteado para **develop** — falta a credencial.`;
    for (const body of [semOrigem, `${semOrigem}\n${origem}`]) {
      const report = scanDesbloqueioCandidates([input("2026-12-23T17:00:01Z", body)]);
      assert.deepEqual(report.precisaPergunta.map((c) => c.number), [16400], body);
    }
  });

  it("hasRouteOrigem só aceita a 2ª linha de um roteamento", () => {
    assert.equal(hasRouteOrigem(rota, "desbloqueia"), true);
    assert.equal(hasRouteOrigem(origem, "desbloqueia"), false);
  });

  it("route-issue de autor sem vínculo não conta", () => {
    const report = scanDesbloqueioCandidates([input("2026-12-23T17:00:01Z", rota, false)]);
    assert.deepEqual(report.precisaPergunta.map((c) => c.number), [16400]);
  });

  it("route-issue de outro track, ou marcador citado no meio do texto, não conta", () => {
    for (const body of [`${formatRouteIssueMarker("overnight")}\n${origem}\n\nRoteado.`, `Ver:\n${rota}`]) {
      const report = scanDesbloqueioCandidates([input("2026-12-23T17:00:01Z", body)]);
      assert.deepEqual(report.precisaPergunta.map((c) => c.number), [16400], body);
    }
  });

  it("escopo bloqueada não muda: route-issue por último não vira revisão", () => {
    const report = scanDesbloqueioCandidates([
      { ...input("2026-12-23T17:00:01Z"), labels: ["external-blocker"] },
    ]);
    assert.equal(report.precisaPergunta[0]?.semMudancaDesdeUltimaRevisao, false);
  });
});

describe("#13689 — ja-destravada já roteada depois da decisão", () => {
  const decisao = formatDecisionMarker({
    decided_at: "2026-11-10T10:00:00Z",
    pergunta: "Trocar X por Y?",
    resposta: "Sim",
    sessao: "develop",
  });
  const rota = (track: "bloqueada" | "overnight") => `${formatRouteIssueMarker(track)}\n\nRoteado.`;
  const adiada = (pedido_em: string) =>
    formatAcaoAdiadaMarker({ pedido_em, acao: "fazer algo", motivo: "", sessao: "develop" });

  it("route-issue posterior à decisão com o track atual → jaRoteadaDesdeDecisao", () => {
    const c = classifyDesbloqueioCandidate(baseInput({ comments: [decisao, rota("bloqueada")] }));
    assert.equal(c?.status, "ja-destravada");
    assert.equal(c?.jaRoteadaDesdeDecisao, true);
  });

  it("route-issue anterior à decisão, ausente ou com track diferente → false", () => {
    for (const comments of [[rota("bloqueada"), decisao], [decisao], [decisao, rota("overnight")]]) {
      const c = classifyDesbloqueioCandidate(baseInput({ comments }));
      assert.equal(c?.status, "ja-destravada");
      assert.equal(c?.jaRoteadaDesdeDecisao, false);
    }
  });

  it("acao-adiada ativa e posterior à decisão (já roteada) → status acao-adiada", () => {
    const now = new Date("2026-11-19T00:00:00Z");
    const c = classifyDesbloqueioCandidate(
      baseInput({ comments: [decisao, rota("bloqueada"), adiada("2026-11-18T00:00:00Z")], now }),
    );
    assert.equal(c?.status, "acao-adiada");
    // #13704 — com o status sobreposto, a flag não pode seguir `true`.
    assert.equal(c?.jaRoteadaDesdeDecisao, false);
  });

  it("#13704 — invariante: jaRoteadaDesdeDecisao só é true com status ja-destravada", () => {
    const now = new Date("2026-11-19T00:00:00Z");
    const cenarios = [
      [decisao, rota("bloqueada")],
      [decisao, rota("bloqueada"), adiada("2026-11-18T00:00:00Z")],
      [decisao, adiada("2026-11-18T00:00:00Z"), rota("bloqueada")],
      [rota("bloqueada"), decisao],
    ];
    for (const comments of cenarios) {
      const c = classifyDesbloqueioCandidate(baseInput({ comments, now }));
      if (c?.jaRoteadaDesdeDecisao) assert.equal(c.status, "ja-destravada");
    }
  });

  it("#15898 — sem route-issue posterior, acao-adiada ativa e posterior à decisão → acao-adiada", () => {
    const now = new Date("2026-11-19T00:00:00Z");
    const c = classifyDesbloqueioCandidate(baseInput({ comments: [decisao, adiada("2026-11-18T00:00:00Z")], now }));
    assert.equal(c?.status, "acao-adiada");
    assert.equal(c?.jaRoteadaDesdeDecisao, false);
  });

  it("#15898 — route-issue com track diferente do atual + acao-adiada ativa → acao-adiada", () => {
    const now = new Date("2026-11-19T00:00:00Z");
    // baseInput usa labels que resolvem para `bloqueada`; o route-issue cita `overnight`.
    const c = classifyDesbloqueioCandidate(
      baseInput({ comments: [decisao, rota("overnight"), adiada("2026-11-18T00:00:00Z")], now }),
    );
    assert.equal(c?.status, "acao-adiada");
    assert.equal(c?.jaRoteadaDesdeDecisao, false);
  });

  it("#15898 — acao-adiada anterior à decisão não suprime ja-destravada", () => {
    const now = new Date("2026-11-19T00:00:00Z");
    const c = classifyDesbloqueioCandidate(
      baseInput({ comments: [adiada("2026-11-09T00:00:00Z"), decisao], now }),
    );
    assert.equal(c?.status, "ja-destravada");
  });
});

describe("#15308 — teto de adiamentos: 3+ acao-adiada seguidos viram decisão de destino", () => {
  // Textos reais da #12569 (11/12/2026): a mesma pendência com redação
  // diferente a cada pedido. Igualdade de string contaria 1 e o teto
  // nunca dispararia.
  const adiada = (pedidoEm: string, acao: string) =>
    formatAcaoAdiadaMarker({ pedido_em: pedidoEm, acao, motivo: "editor: agora não", sessao: "develop" });
  const tres = [
    adiada("2026-11-19T12:09:16.577Z", "revisar e aprovar os 4 textos de apoio D+30/90/180/360"),
    adiada("2026-11-27T15:59:39.300Z", "aprovar os 4 textos de apoio D+30/90/180/360"),
    adiada("2026-12-01T00:06:55.725Z", "revisar e aprovar os 4 textos de apoio D+30/90/180/360 (rascunho de 03/12)"),
  ];
  // Cooldown do último já vencido.
  const now = new Date("2026-12-11T00:00:00Z");
  const blocoEm = (dia: string) =>
    formatExecutionBlockMarker({
      recorded_at: dia,
      motivo: "conta de terceiro",
      sessao: "overnight",
      condicao: { tipo: "externo", descricao: "conta de terceiro" },
    });

  it("contarAdiamentosSeguidos conta por issue, não por texto da ação", () => {
    const r = contarAdiamentosSeguidos(tres);
    assert.equal(r.seguidos, 3);
    assert.equal(r.ultimaAcao, "revisar e aprovar os 4 textos de apoio D+30/90/180/360 (rascunho de 03/12)");
    assert.equal(ACAO_ADIADA_TETO, 3);
  });

  it("marcador duplicado (mesmo pedido_em) conta uma vez; pedido_em podre não conta", () => {
    const podre = adiada("não-é-data", "x");
    assert.equal(contarAdiamentosSeguidos([tres[0], tres[0], podre]).seguidos, 1);
  });

  it("decisao-editor posterior zera a contagem (é a decisão de destino 'manter')", () => {
    const decisao = formatDecisionMarker({
      decided_at: "2026-12-02T00:00:00Z",
      pergunta: "destino da issue após 3 adiamentos",
      resposta: "manter em develop: depende da Fulana",
      sessao: "develop",
    });
    assert.equal(contarAdiamentosSeguidos([...tres, decisao]).seguidos, 0);
    const depois = adiada("2026-12-03T00:00:00Z", "aprovar os textos");
    assert.equal(contarAdiamentosSeguidos([...tres, decisao, depois]).seguidos, 1);
  });

  it("bloqueio-execucao num dia posterior (sintoma novo) zera a contagem; no mesmo dia, não", () => {
    assert.equal(contarAdiamentosSeguidos([...tres, blocoEm("2026-12-05")]).seguidos, 0);
    assert.equal(contarAdiamentosSeguidos([...tres, blocoEm("2026-12-01")]).seguidos, 1);
  });

  it("develop com 3 adiamentos e cooldown vencido → decisao-destino, nunca precisa-pergunta", () => {
    const c = classifyDesbloqueioCandidate(baseInput({ labels: ["develop-track"], comments: tres, now }));
    assert.equal(c?.status, "decisao-destino");
    assert.equal(c?.adiamentosSeguidos, 3);
    const report = scanDesbloqueioCandidates([
      baseInput({ number: 12569, labels: ["develop-track"], comments: tres, now }),
    ]);
    assert.deepEqual(report.decisaoDestino.map((x) => x.number), [12569]);
    assert.deepEqual(report.precisaPergunta, []);
  });

  it("2 adiamentos (abaixo do teto) seguem precisa-pergunta", () => {
    const c = classifyDesbloqueioCandidate(
      baseInput({ labels: ["develop-track"], comments: tres.slice(0, 2), now }),
    );
    assert.equal(c?.status, "precisa-pergunta");
    assert.equal(c?.adiamentosSeguidos, 2);
  });

  it("fora-de-rodada (acao-imediata) e bloqueada (bloqueio-confirmado) também convertem", () => {
    const alarme = classifyDesbloqueioCandidate(baseInput({ labels: ["alarm"], comments: tres, now }));
    assert.equal(alarme?.status, "decisao-destino");
    const bloqueada = classifyDesbloqueioCandidate(baseInput({ comments: [blocoEm("2026-11-01"), ...tres], now }));
    assert.equal(bloqueada?.status, "decisao-destino");
  });

  it("cooldown do último ainda ativo → acao-adiada (o teto não fura o cooldown)", () => {
    const c = classifyDesbloqueioCandidate(
      baseInput({ labels: ["develop-track"], comments: tres, now: new Date("2026-12-02T00:00:00Z") }),
    );
    assert.equal(c?.status, "acao-adiada");
  });

  it("escopo sem-sinal não converte: a ação ali é corrigir a label", () => {
    const c = classifyDesbloqueioCandidate(baseInput({ labels: [], comments: [blocoEm("2026-11-01"), ...tres], now }));
    assert.equal(c?.escopo, "sem-sinal");
    assert.equal(c?.status, "bloqueio-confirmado");
  });
});

describe("#15337 — agendar no teto zera a contagem de adiamentos", () => {
  const adiada = (pedidoEm: string) =>
    formatAcaoAdiadaMarker({ pedido_em: pedidoEm, acao: "aprovar os textos", motivo: "agora não", sessao: "develop" });
  const tres = [
    adiada("2026-11-19T12:00:00Z"),
    adiada("2026-11-27T12:00:00Z"),
    adiada("2026-12-01T12:00:00Z"),
  ];
  // Comentário real de `route-issue.ts --track agendada` (`buildCommentBody`).
  const rotaAgendada = `${formatRouteIssueMarker("agendada")}\n\nRoteado para **agendada** — aguardando a Fulana até 05/12.`;
  // A data do agendamento já passou: o marcador no corpo não segura mais a issue.
  const now = new Date("2026-12-11T00:00:00Z");
  const bodyVencido = "<!-- aguardando-ate: 2026-12-05 -->\n\ncorpo";

  it("o literal do marcador bate com formatRouteIssueMarker('agendada')", () => {
    assert.equal(ROUTE_AGENDADA_MARKER, formatRouteIssueMarker("agendada"));
  });

  it("cenário da issue: 3 adiamentos + rota agendada com prazo vencido → precisa-pergunta, não decisao-destino", () => {
    assert.equal(contarAdiamentosSeguidos([...tres, rotaAgendada]).seguidos, 0);
    const c = classifyDesbloqueioCandidate(
      baseInput({ labels: ["develop-track"], body: bodyVencido, comments: [...tres, rotaAgendada], now }),
    );
    assert.equal(c?.track, "develop");
    assert.equal(c?.adiamentosSeguidos, 0);
    assert.equal(c?.status, "precisa-pergunta");
  });

  it("adiamentos depois da rota agendada voltam a contar (e o teto volta a valer)", () => {
    const depois = [adiada("2026-12-06T12:00:00Z"), adiada("2026-12-07T12:00:00Z"), adiada("2026-12-08T12:00:00Z")];
    assert.equal(contarAdiamentosSeguidos([...tres, rotaAgendada, depois[0]]).seguidos, 1);
    const r = contarAdiamentosSeguidos([...tres, rotaAgendada, ...depois]);
    assert.equal(r.seguidos, 3);
    const c = classifyDesbloqueioCandidate(
      baseInput({
        labels: ["develop-track"],
        body: bodyVencido,
        comments: [...tres, rotaAgendada, ...depois],
        // Cooldown do último adiamento (08/12) já vencido.
        now: new Date("2026-12-20T00:00:00Z"),
      }),
    );
    assert.equal(c?.status, "decisao-destino");
  });

  it("rota de outro track e marcador citado no meio do texto não zeram", () => {
    const rotaDevelop = `${formatRouteIssueMarker("develop")}\n\nRoteado para **develop**.`;
    assert.equal(contarAdiamentosSeguidos([...tres, rotaDevelop]).seguidos, 3);
    const citacao = `o marcador ${formatRouteIssueMarker("agendada")} zera a contagem`;
    assert.equal(contarAdiamentosSeguidos([...tres, citacao]).seguidos, 3);
  });
});

describe("#15309 — foraDoEscopoTracks traz o track mecânico das issues fora do escopo", () => {
  const issueList = (entries: Array<{ number: number; labels: string[]; body?: string }>) =>
    JSON.stringify(
      entries.map((e) => ({
        number: e.number,
        title: "issue " + e.number,
        labels: e.labels.map((name) => ({ name })),
        body: e.body ?? null,
        state: "OPEN",
        updatedAt: "2026-12-11T00:00:00Z",
      })),
    );
  const fakeGh =
    (open: Array<{ number: number; labels: string[]; body?: string }>): GhRunFn =>
    (args) => {
      if (args[1] === "list") return { status: 0, stdout: issueList(open), stderr: "" };
      return { status: 0, stdout: JSON.stringify({ comments: [] }), stderr: "" };
    };

  it("cenário da issue: recém-roteadas para overnight (triada) e agendada saem com track e ref", () => {
    const report = runDesbloqueioScan(".", {
      runGh: fakeGh([
        { number: 15243, labels: [], body: "<!-- aguardando-ate: 2099-01-01 -->" },
        { number: 11237, labels: ["triada-overnight"] },
        { number: 900, labels: ["develop-track"] },
      ]),
    });
    assert.deepEqual(report.foraDoEscopo, [11237, 15243]);
    assert.deepEqual(
      report.foraDoEscopoTracks.map((f) => [f.number, f.track, f.ref]),
      [
        [11237, "overnight", "vjpixel/diaria-studio#11237"],
        [15243, "agendada", "vjpixel/diaria-studio#15243"],
      ],
    );
    assert.ok(report.foraDoEscopoTracks.every((f) => typeof f.matched === "string" && f.matched.length > 0));
  });

  it("issue em escopo excluída por --track também sai com o track real", () => {
    const report = runDesbloqueioScan(".", {
      runGh: fakeGh([{ number: 1, labels: ["develop-track"] }]),
      track: "bloqueada",
    });
    assert.deepEqual(report.foraDoEscopoTracks.map((f) => [f.number, f.track]), [[1, "develop"]]);
  });

  it("miolo puro: foraDoEscopoTracks acompanha foraDoEscopo", () => {
    const report = scanDesbloqueioCandidates([baseInput({ number: 6, labels: ["on-hold"] })]);
    assert.deepEqual(report.foraDoEscopo, [6]);
    assert.deepEqual(report.foraDoEscopoTracks.map((f) => [f.number, f.track]), [[6, "fora-de-rodada"]]);
  });
});

describe("#15920 — bloqueio supersedido por route-issue posterior (caso #15048)", () => {
  const bloco = formatExecutionBlockMarker({
    recorded_at: "2026-12-16T10:00:00Z",
    motivo: "depende da sessão entrar no run-log",
    sessao: "overnight",
    condicao: { tipo: "externo", descricao: "sessão no run-log" },
  });

  it("route-issue track=overnight depois do bloqueio, sem label → não é bloqueio-confirmado", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ labels: ["bug"], comments: [bloco, formatRouteIssueMarker("overnight")] }),
    );
    assert.equal(r?.escopo, "sem-sinal");
    assert.equal(r?.status, "sem-sinal-nao-triada");
    assert.equal(r?.executionBlock, null);
  });

  it("controle: sem o route-issue posterior, o mesmo caso segue bloqueio-confirmado", () => {
    const r = classifyDesbloqueioCandidate(baseInput({ labels: ["bug"], comments: [bloco] }));
    assert.equal(r?.status, "bloqueio-confirmado");
  });

  it("route-issue anterior ao bloqueio não o invalida", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ labels: ["bug"], comments: [formatRouteIssueMarker("overnight"), bloco] }),
    );
    assert.equal(r?.status, "bloqueio-confirmado");
  });

  it("route-issue track=bloqueada posterior não supersede", () => {
    const r = classifyDesbloqueioCandidate(
      baseInput({ labels: ["bug"], comments: [bloco, formatRouteIssueMarker("bloqueada")] }),
    );
    assert.equal(r?.status, "bloqueio-confirmado");
  });
});

describe("#16350 — depends-on no corpo sem bloqueio-execucao", () => {
  function scan(states: Record<number, string | null>, labels = ["dependencia-aberta"]) {
    const calls: number[] = [];
    const runGh: GhRunFn = (args) => {
      if (args[1] === "list") return {
        status: 0, stderr: "", stdout: JSON.stringify([{
          number: 16350, title: "Dependências no corpo", state: "OPEN",
          labels: labels.map((name) => ({ name })),
          body: "<!-- depends-on: #13742, #13373 -->", updatedAt: "2026-12-23T00:00:00Z",
        }]),
      };
      if (args.includes("comments")) return { status: 0, stderr: "", stdout: '{"comments":[]}' };
      const n = Number(args[2]);
      calls.push(n);
      return states[n]
        ? { status: 0, stderr: "", stdout: JSON.stringify({ state: states[n] }) }
        : { status: 1, stderr: "falha de leitura", stdout: "" };
    };
    return { report: runDesbloqueioScan(".", { runGh }), calls };
  }

  it("dependência aberta mantém bloqueio confirmado mesmo com outra fechada", () => {
    for (const states of [
      { 13742: "OPEN", 13373: "OPEN" },
      { 13742: "CLOSED", 13373: "OPEN" },
      { 13742: "OPEN", 13373: "CLOSED" },
    ]) {
      const { report, calls } = scan(states);
      assert.deepEqual(calls, [13373, 13742]);
      assert.deepEqual(report.bloqueioConfirmado.map((c) => c.number), [16350]);
      assert.deepEqual(report.precisaPergunta, []);
      assert.deepEqual(report.bloqueioObsoleto, []);
      assert.deepEqual(report.dependenciasNaoResolvidas, []);
    }
  });

  it("todas fechadas tornam o bloqueio obsoleto", () => {
    const { report } = scan({ 13742: "CLOSED", 13373: "CLOSED" });
    assert.deepEqual(report.bloqueioObsoleto.map((c) => c.number), [16350]);
    assert.deepEqual(report.bloqueioConfirmado, []);
    assert.deepEqual(report.precisaPergunta, []);
    assert.deepEqual(report.dependenciasNaoResolvidas, []);
  });

  it("estado não lido é relatado e nunca libera nem gera pergunta", () => {
    const { report } = scan({ 13742: "CLOSED", 13373: null });
    assert.deepEqual(report.dependenciasNaoResolvidas, [13373]);
    assert.deepEqual(report.bloqueioConfirmado.map((c) => c.number), [16350]);
    assert.deepEqual(report.bloqueioObsoleto, []);
    assert.deepEqual(report.precisaPergunta, []);
  });

  it("bloqueios independentes continuam em precisaPergunta, qualquer que seja a dependência", () => {
    for (const label of ["external-blocker", "kit-migration", "beehiiv", "bloqueio-execucao", "not-this-week", "next-month"]) {
      for (const labels of [[label], [label, "dependencia-aberta"]]) {
        for (const state of ["OPEN", "CLOSED", null]) {
          const { report } = scan({ 13742: state, 13373: state }, labels);
          assert.deepEqual(report.precisaPergunta.map((c) => c.number), [16350], `${labels}: ${state}`);
          assert.deepEqual(report.bloqueioObsoleto, []);
          assert.deepEqual(report.bloqueioConfirmado, []);
          assert.deepEqual(report.dependenciasNaoResolvidas, state === null ? [13373, 13742] : []);
        }
      }
    }
  });

  it("adiamento ativo é preservado com dependência aberta, fechada ou não lida", () => {
    const now = new Date("2026-12-23T12:00:00Z");
    const marker = formatAcaoAdiadaMarker({
      pedido_em: "2026-12-22T12:00:00Z", acao: "providenciar acesso",
      motivo: "aguardando editor", sessao: "develop",
    });
    for (const labels of [["dependencia-aberta"], ["dependencia-aberta", "external-blocker"]]) {
      for (const state of ["open", "closed", "missing"] as const) {
        const candidate = classifyDesbloqueioCandidate(baseInput({
          labels, body: "<!-- depends-on: #13742 -->", comments: [marker], now,
          bodyDependencyStates: new Map([[13742, state]]),
        }));
        assert.equal(candidate?.status, "acao-adiada", `${labels}: ${state}`);
        assert.equal(candidate?.acaoAdiada?.acao, "providenciar acesso");
      }
    }
  });

  it("cooldown expirado volta a avaliar o bloqueio independente", () => {
    const candidate = classifyDesbloqueioCandidate(baseInput({
      labels: ["dependencia-aberta", "external-blocker"],
      body: "<!-- depends-on: #13742 -->",
      bodyDependencyStates: new Map([[13742, "closed"]]),
      now: new Date("2026-12-23T12:00:00Z"),
      comments: [formatAcaoAdiadaMarker({
        pedido_em: "2026-10-01T12:00:00Z", acao: "providenciar acesso",
        motivo: "aguardando editor", sessao: "develop",
      })],
    }));
    assert.equal(candidate?.status, "precisa-pergunta");
  });

  it("miolo puro trata estados ausentes como não lidos e não afirma revisão inalterada", () => {
    const candidate = classifyDesbloqueioCandidate(baseInput({
      labels: ["dependencia-aberta"], body: "<!-- depends-on: #13742, #13373 -->",
      ultimoComentario: { body: "Revisado por /diaria-desbloqueia", confiavel: true, createdAt: "2026-08-01T00:00:00Z" },
    }));
    assert.equal(candidate?.status, "bloqueio-confirmado");
    assert.equal(candidate?.semMudancaDesdeUltimaRevisao, false);
  });
});

describe("#17737 — comentário só de 'não trabalhada' não conta como mudança", () => {
  const revisao = "Revisado por /diaria-desbloqueia (29/12): segue esperando #17578. Nada a perguntar.";
  const naoTrabalhada = `${SEM_TRABALHO_MARKER}\nSessão develop de 29/12/2026: não trabalhada. Dependência ainda aberta: #17578.`;
  const tRev = "2026-12-29T00:39:00Z";
  const tNota = "2026-12-29T05:35:00Z";
  const owner = (body: string, createdAt: string) => ({
    body,
    createdAt,
    authorAssociation: "OWNER",
    author: { login: "vjpixel" },
  });
  const no = (body: string, createdAt: string, extra: Record<string, unknown> = {}) => ({
    __typename: "IssueComment",
    createdAt,
    lastEditedAt: null,
    body,
    authorAssociation: "OWNER",
    ...extra,
  });

  function scan(
    opts: {
      ultimo?: string;
      autor?: string;
      eventos?: unknown[];
      lastEditedAt?: string;
      timelineFalha?: boolean;
      revisaoBody?: string;
      janelaCortada?: boolean;
      nodes?: unknown[];
      chamadas?: { timeline: number };
      dep?: { state: string; closedAt?: string };
    } = {},
  ) {
    const ultimo = opts.ultimo ?? naoTrabalhada;
    const autor = opts.autor ?? "OWNER";
    const runGh: GhRunFn = (args) => {
      const ok = (v: unknown) => ({ status: 0, stdout: JSON.stringify(v), stderr: "" });
      if (args[0] === "api") {
        if (opts.chamadas) opts.chamadas.timeline++;
        if (opts.timelineFalha) return { status: 1, stdout: "", stderr: "sem rede" };
        const nodes = opts.nodes ?? [
          no(revisao, tRev),
          { __typename: "CrossReferencedEvent" },
          ...(opts.eventos ?? []),
          no(ultimo, tNota, { authorAssociation: autor }),
        ];
        return ok({ data: { repository: { issue: { lastEditedAt: opts.lastEditedAt ?? null, timelineItems: { pageInfo: { hasPreviousPage: opts.janelaCortada ?? false }, nodes } } } } });
      }
      if (args[1] === "list") {
        return ok([
          {
            number: 17579,
            title: "t",
            labels: [{ name: "dependencia-aberta" }],
            body: "<!-- depends-on: #17578 -->",
            state: "OPEN",
            updatedAt: tNota,
          },
        ]);
      }
      if (args.includes("state,closedAt")) return ok(opts.dep ?? { state: "OPEN" });
      return ok({ comments: [owner(opts.revisaoBody ?? revisao, tRev), { ...owner(ultimo, tNota), authorAssociation: autor }] });
    };
    const r = runDesbloqueioScan(".", { runGh });
    const c = [...r.bloqueioConfirmado, ...r.bloqueioObsoleto][0];
    assert.ok(c, "candidata ausente");
    return c;
  }

  it("revisão + comentário de rodada sem trabalho → sem mudança", () => {
    assert.equal(scan().semMudancaDesdeUltimaRevisao, true);
  });

  it("comentário com conteúdo novo, inclusive curto do editor, ou citando o marcador → mudança", () => {
    for (const ultimo of ["ok", `> ${SEM_TRABALHO_MARKER}\nfaz`, `${naoTrabalhada}\n<!-- outro-marcador -->`]) {
      assert.equal(scan({ ultimo }).semMudancaDesdeUltimaRevisao, false, ultimo);
    }
  });

  it("comentário sem marcador já publicado não é reconhecido por prosa", () => {
    const antigo = "Sessão develop de 29/12/2026: não trabalhada nesta rodada. Dependência ainda aberta: #17578.";
    assert.equal(scan({ ultimo: antigo }).semMudancaDesdeUltimaRevisao, false);
  });

  it("marcador de autor sem vínculo não conta como ruído", () => {
    assert.equal(scan({ autor: "NONE" }).semMudancaDesdeUltimaRevisao, false);
  });

  it("dependência que fechou → mudança", () => {
    const c = scan({ dep: { state: "CLOSED", closedAt: "2026-12-29T04:00:00Z" } });
    assert.equal(c.status, "bloqueio-obsoleto");
    assert.equal(c.semMudancaDesdeUltimaRevisao, false);
  });

  it("label, corpo editado, comentário editado ou timeline ilegível → mudança", () => {
    const depois = "2026-12-29T03:00:00Z";
    for (const o of [
      { eventos: [{ __typename: "LabeledEvent" }] },
      { eventos: [no(naoTrabalhada, depois, { lastEditedAt: "2026-12-29T03:10:00Z" })] },
      { eventos: [no("resposta", depois)] },
      { lastEditedAt: depois },
      { timelineFalha: true },
    ]) {
      assert.equal(scan(o).semMudancaDesdeUltimaRevisao, false, JSON.stringify(o));
    }
  });

  it("uma entre várias dependências fechou depois da revisão → mudança", () => {
    const base = baseInput({
      updatedAt: tRev,
      comments: [revisao],
      ultimoComentario: { body: revisao, createdAt: tRev, confiavel: true },
    });
    const fechada = (dependenciaFechadaEm: string) =>
      classifyDesbloqueioCandidate({ ...base, dependenciaFechadaEm })?.semMudancaDesdeUltimaRevisao;
    assert.equal(fechada("2026-12-29T04:00:00Z"), false);
    assert.equal(fechada("2026-12-28T04:00:00Z"), true);
  });

  it("timeline real da #17584: commit que cita a issue não é mudança", () => {
    const { items } = JSON.parse(
      readFileSync(join(import.meta.dirname, "fixtures", "timeline-17584-17737.json"), "utf8"),
    ) as { items: TimelineDaIssue["items"] };
    // A nota publicada em 29/12 é anterior ao marcador: só ele é acrescentado.
    const comMarcador = items.map((i) =>
      i.body?.startsWith("Sessão develop") ? { ...i, body: `${SEM_TRABALHO_MARKER}\n${i.body}` } : i,
    );
    assert.ok(comMarcador.some((i) => i.__typename === "ReferencedEvent"));
    assert.equal(soSemTrabalhoDesde({ lastEditedAt: null, items: comMarcador }, "2026-12-29T00:38:53Z"), true);
  });

  it("janela de 100 itens que não cobre a thread → mudança", () => {
    assert.equal(scan({ janelaCortada: true }).semMudancaDesdeUltimaRevisao, false);
  });

  it("nó null na timeline não derruba o scan: conta como mudança", () => {
    const nodes = [no(revisao, tRev), null, no(naoTrabalhada, tNota)];
    assert.equal(scan({ nodes }).semMudancaDesdeUltimaRevisao, false);
  });

  it("timeline só é lida quando o último conteúdo pode ser revisão", () => {
    const chamadas = { timeline: 0 };
    scan({ revisaoBody: "resposta do editor", chamadas });
    assert.equal(chamadas.timeline, 0);
    scan({ chamadas });
    assert.equal(chamadas.timeline, 1);
  });

  it("a prosa das rodadas cita o marcador que o código reconhece", () => {
    for (const rel of [
      "context/overnight-coordinator-rules.md",
      ".claude/skills/diaria-overnight/SKILL.md",
      ".claude/skills/diaria-develop/SKILL.md",
      ".claude/skills/diaria-continuo/SKILL.md",
    ]) {
      assert.ok(readFileSync(join(import.meta.dirname, "..", rel), "utf8").includes(SEM_TRABALHO_MARKER), rel);
    }
  });
});

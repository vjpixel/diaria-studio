/**
 * geo-citation-monitor.ts (#4558 Parte C)
 *
 * CLI do "monitor de citação, feito em casa": pra cada provider com API key
 * configurada (Claude/ChatGPT/Gemini — ver `scripts/lib/geo-citation-monitor.ts`),
 * consulta o conjunto fixo de perguntas pt-BR (`GEO_QUESTIONS`) via API
 * oficial e checa se `diar.ia.br` aparece na resposta. Resultado persiste em
 * `data/geo-citations/history.jsonl` (append-only).
 *
 * **Os 3 providers (Claude/ChatGPT/Gemini) rodam quando a MÁQUINA que
 * dispara a task `Diaria-Geo-Citation-Monitor` tem `ANTHROPIC_API_KEY` /
 * `OPENAI_API_KEY` / `GEMINI_API_KEY` no `.env`** — não é um fato fixo por
 * data, é estado por máquina, e pode divergir da máquina do editor (#5316:
 * a Anthropic chegou a ficar ativa em 11/ago/2026, mas ficou muda em
 * `300`, a máquina que roda o timer, porque a key nunca foi reposta
 * ali depois do #5155 — o alarme de staleness #4755 não pegava esse
 * sintoma, o alarme de provider ausente que fecha o #5316 pega). Confira
 * localmente com `--dry-run` (abaixo) ou `npm run sync-env` se a key
 * existir no Doppler mas não no `.env` local (`docs/doppler-env-sync.md`).
 * Histórico: a chave chegou a ficar deliberadamente ausente por decisão do
 * editor (custo/setup de uma key de Console separada da assinatura), mas
 * essa decisão foi revertida no mesmo dia — o editor gerou a key
 * (console.anthropic.com, org própria, US$5 de crédito, teto de gasto
 * mensal US$10) e decidiu incluir a Anthropic na medição. **A Anthropic tem
 * timeout (`GeoProviderDef.timeoutMs`) e `max_uses` de busca próprios,
 * DIFERENTES do resto** — timeout MAIOR (120s vs 25s default) e `max_uses`
 * MENOR (2, sem equivalente em OpenAI/Google). Ver as duas docstrings em
 * `scripts/lib/geo-citation-monitor.ts` pro achado ao vivo de latência
 * variável (mesma pergunta, tentativas isoladas fora do código shipado:
 * 25s, 60s de timeout, 25s, e depois 180s de timeout de novo mesmo com
 * menos buscas por chamada — o 180s veio de um script de teste avulso com
 * timeout maior que o valor shipado, não é algo que o código em produção
 * consegue reproduzir, já que ele aborta em 120s) — falhas ocasionais são
 * esperadas e tratadas fail-soft, não são bug.
 *
 * Uso:
 *   npx tsx scripts/geo-citation-monitor.ts [--dry-run] [--out <path>] [--panel geral|hubs|acervo|entidades]
 *     [--max-monthly-usd <n>] [--history-report] [--with-codex] [--compare-codex]
 *
 * `--with-codex` (#14555): além dos provedores com API key, roda o provedor
 * `codex` (Codex CLI na assinatura ChatGPT, `scripts/lib/geo-codex-provider.ts`)
 * em série, numa série própria do `history.jsonl` (`provider: "codex"`,
 * `model: "codex:<modelo>"`). Modelo/esforço/timeout em `platform.config.json
 * → geo_citation_monitor_codex`. Teste em paralelo ao `openai`, antes de
 * qualquer decisão de desligar a chave. Sem a flag, nada muda.
 *
 * `--compare-codex` (#14555, passo 3): sem rede, lê o `history.jsonl` e
 * imprime, por pergunta, as citações do `openai` e do `codex` nas datas em
 * que os dois rodaram.
 *
 * `--dry-run`: não faz nenhuma chamada de rede nem escreve o log — só
 * imprime quais providers estão configurados (key presente) e as perguntas
 * que seriam consultadas. Útil pra verificar o mecanismo sem gastar tokens.
 *
 * `--history-report` (#8341, itens 1 e 3 da issue): não consulta nenhum
 * provider (sem custo, sem rede) — lê `history.jsonl` inteiro (ou só o
 * `--panel` pedido) e imprime, por provider, `citadas/VÁLIDAS` (não a
 * fração crua sobre o total) com a taxa de erro ao lado, reclassificando
 * `errorKind` NA LEITURA pra 429 histórico que já era cota/crédito esgotado
 * mas ficou gravado como `"http"` (pré-#8061) — nunca reescreve o arquivo.
 * Sai antes de qualquer outra lógica de `main()`, independe de key
 * configurada. Ver `summarizeHistoryByProviderReclassified`/
 * `deriveEffectiveErrorKind` em `scripts/lib/geo-citation-monitor.ts`.
 *
 * `--max-monthly-usd` (#4904): teto de gasto mensal, em USD. Antes de
 * disparar a 1ª chamada da rodada, soma `estimatedCostUsd` de todos os
 * registros do MÊS CORRENTE já em `history.jsonl` (Anthropic via
 * `scripts/lib/pricing.ts`, OpenAI/Google via `GEO_NON_ANTHROPIC_TOKEN_PRICING`
 * — os 3 providers populam o campo desde #4904 item 4, e os 3 rodam de
 * verdade) e aborta (exit 3) se o total já cruzou o teto. **Fail-open explícito quando
 * não há dado de custo** (mês sem nenhum registro com `estimatedCostUsd` —
 * hoje só acontece na 1ª rodada de um mês novo, já que OpenAI/Google rodam
 * toda semana e sempre produzem o campo): a rodada segue, mas com um AVISO
 * (nunca decide silenciosamente "custo é zero"). Sem `--max-monthly-usd`,
 * nenhum teto é aplicado (comportamento inalterado). Decisão pura e
 * testável em `resolveMonthlyCostGuardOutcome` (não embutida no `main()`).
 *
 * `--panel` (#4900 item a, default `geral`): qual conjunto de perguntas
 * rodar — `geral` são as 8 originais (`GEO_QUESTIONS`, posicionamento da
 * diar.ia.br); `hubs` é o painel temático (`GEO_HUB_QUESTIONS`, cobre o que
 * as páginas `arquivo.diar.ia.br/temas/{slug}` respondem); `acervo` (#8334)
 * é o painel de cauda longa sobre o conteúdo do acervo de edições
 * (`GEO_ACERVO_QUESTIONS`, cobre `/p/{slug}`) — a superfície que mais
 * recebe fetch de bot (73-122/dia vs 11-17 dos hubs, medição que motivou a
 * issue) e que nenhum dos 2 painéis anteriores testava; `entidades` (#8344)
 * cobre as 8 páginas internacionais (o lote brasileiro do #8350 fica fora do painel de propósito, reset de baseline) em `especial.diar.ia.br/entidades/{slug}/`
 * (`GEO_ENTITY_QUESTIONS`), a 2ª maior aposta de conteúdo GEO do projeto
 * depois dos hubs e que nenhum dos 3 painéis anteriores testava. **Desde
 * 10/08/2026 os painéis `geral`+`hubs` rodam no cron** da task
 * `Diaria-Geo-Citation-Monitor`, como passos independentes — o duplo
 * escritor que segurava a ativação foi fechado (#4806/#4807) e o arquivo de
 * conflito, investigado e removido (#4900 item c); `acervo` e `entidades`
 * entram como passos independentes adicionais, mesmo molde (task
 * `Diaria-Geo-Citation-Monitor`, `scripts/lib/scheduled-tasks.ts`). Ver
 * docstring de `GEO_HUB_QUESTIONS`/`GEO_ACERVO_QUESTIONS`/`GEO_ENTITY_QUESTIONS`
 * pro porquê de cada lista de perguntas NÃO ser derivada automaticamente do
 * respectivo registry de conteúdo.
 *
 * Exit (invocação manual, default): 0 sempre que rodar sem exceção
 * não-tratada (mesmo se todos os providers estiverem sem key — isso é
 * reportado, não é erro fatal: rodar este script sem NENHUMA key configurada
 * ainda é um estado válido, só sem trabalho a fazer). `--dry-run` também sai 0.
 *
 * `--strict` (#4754): sai != 0 quando NENHUMA medição foi registrada —
 * 2 se nenhum provider está configurado, 1 se 100% das consultas falharam.
 * Falha parcial continua saindo 0 (o fail-soft por provedor é desenhado).
 *
 * `--max-monthly-usd` (#4904): sai 3 se o teto já foi cruzado ANTES desta
 * rodada — independe de `--strict` (é um guard de orçamento, não de saúde
 * da medição; ativo sempre que a flag é passada, com ou sem `--strict`).
 *
 * Por que a rigidez é opcional em vez de virar o default: na mão, "sem key
 * configurada" é mesmo um estado válido e o comportamento acima é deliberado
 * (#4616). Já no caminho AGENDADO o mesmo exit 0 vira mentira — a task
 * reportaria verde para sempre enquanto `history.jsonl` congelava, que é o
 * modo de falha que deixou este monitor inerte por semanas. Quem liga é o
 * step `monitor`/`monitor-hubs` de `Diaria-Geo-Citation-Monitor`
 * (`scripts/lib/scheduled-tasks.ts`, via `scripts/run-task.ts`), e só ele.
 *
 * Argv inválido (flag desconhecida, flag de valor sem valor, valor com cara de
 * flag) sai 2 antes de qualquer chamada paga, o mesmo código do
 * `--max-monthly-usd` inválido; `--help` sai 0 (#12528). Antes, `--dryrun`
 * era ignorado e a rodada saía REAL, gastando as APIs.
 */
import "dotenv/config";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, type CliSpec, parseArgs as parseCliArgs, isMainModule } from "./lib/cli-args.ts";
import {
  GEO_PROVIDERS,
  GEO_QUESTIONS,
  GEO_HUB_QUESTIONS,
  GEO_ACERVO_QUESTIONS,
  GEO_ENTITY_QUESTIONS,
  DEFAULT_GEO_CITATIONS_LOG_PATH,
  appendGeoCitationLog,
  runGeoCitationMonitor,
  summarizeGeoCitationRecords,
  latestRoundProviders,
  detectProviderDrop,
  detectProviderTotalFailure,
  detectPersistentQuotaProviders,
  detectPersistentErrorKindProviders,
  detectSafeBackupConflictFiles,
  detectHighErrorRateProviders,
  errorRatePct,
  summarizeHistoryByProviderReclassified,
  detectModelSeriesBreaks,
  GEO_ERROR_RATE_ALARM_THRESHOLD_PCT,
  GEO_QUOTA_PERSISTENT_ROUNDS,
  type GeoQuestionPanel,
  type HistoryReportInputRecord,
  deriveEffectiveErrorKind,
} from "./lib/geo-citation-monitor.ts";
import type { GeoCitationRecord } from "./lib/geo-citation-monitor.ts";
import {
  classifyCodexFailure,
  compareProvidersByQuestion,
  readCodexGeoConfig,
  runCodexGeoCitations,
  CODEX_GEO_PROVIDER_ID,
  type CodexRunner,
} from "./lib/geo-codex-provider.ts";
import { applyAuthSignal, codexLoginTarget, geoProviderAuthTarget, redactFailureDetail, type AuthDropDeps } from "./lib/codex-login-alarm.ts";
import { normalizeHost } from "./lib/claude-login-expiry.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Runner do Codex injetável em teste (#14555): `main()` nunca recebe
 * argumento, então os testes trocam o runner por aqui em vez de deixar a
 * rodada com `--with-codex` chamar o `codex` real. `undefined` = runner real.
 */
let codexRunnerOverride: CodexRunner | undefined;
export function setCodexRunnerForTest(run: CodexRunner | undefined): void {
  codexRunnerOverride = run;
}

/** Deps do aviso de autenticação injetáveis em teste (#17286); sem elas, só a
 * rodada `--strict` sobre o log padrão avisa. */
let authAlarmOverride: (Partial<AuthDropDeps> & { repoRoot: string; host?: string }) | undefined;
export function setAuthAlarmForTest(deps: typeof authAlarmOverride): void {
  authAlarmOverride = deps;
}

/**
 * #17286: provider com 100% de erro de autenticação nesta rodada avisa já na 1ª
 * (não espera as 2 do `--strict`); qualquer resposta válida desarma. Erro de
 * outra natureza não faz nem um nem outro. Fail-soft: nunca derruba a medição.
 */
export async function raiseProviderAuthAlarms(records: readonly GeoCitationRecord[]): Promise<void> {
  const repoRoot = authAlarmOverride?.repoRoot ?? REPO_ROOT;
  const host = authAlarmOverride?.host ?? normalizeHost();
  for (const provider of new Set(records.map((r) => r.provider))) {
    const own = records.filter((r) => r.provider === provider);
    const signal = !own.every((r) => r.error)
      ? "ok"
      : own.every((r) => isAuthError(r))
        ? "refused"
        : null;
    if (!signal) continue;
    const detail = own.find((r) => r.error)?.error ?? "";
    const target =
      provider === CODEX_GEO_PROVIDER_ID
        ? codexLoginTarget(repoRoot, host, redactFailureDetail(detail))
        : geoProviderAuthTarget(repoRoot, host, provider, detail);
    try {
      const { action } = await applyAuthSignal(signal, target, { ...authAlarmOverride, cwd: repoRoot });
      if (action !== "ok") console.log(`[geo-citation-monitor] aviso de autenticação (${provider}): ${action}`);
    } catch (e) {
      console.error(`[geo-citation-monitor] aviso de autenticação (${provider}) falhou: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** 401 do Perplexity por crédito esgotado é cota (#8341), não autenticação. */
function isAuthError(r: GeoCitationRecord): boolean {
  if (r.errorKind === "auth") return true;
  return r.errorKind === "http" && r.httpStatus === 401 && deriveEffectiveErrorKind(r) === "http";
}

/** Lê os registros crus do `history.jsonl` pra `--compare-codex`. Linha
 * ilegível é pulada; arquivo ausente devolve lista vazia. */
function readHistoryRecordsForCompare(historyPath: string): GeoCitationRecord[] {
  if (!existsSync(historyPath)) return [];
  let raw: string;
  try {
    raw = readFileSync(historyPath, "utf8");
  } catch {
    return [];
  }
  const out: GeoCitationRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<GeoCitationRecord>;
      if (typeof r.provider !== "string" || typeof r.question !== "string" || typeof r.date !== "string") continue;
      out.push({ ...(r as GeoCitationRecord), cited: Boolean(r.cited), panel: normalizeHistoryPanel(r.panel) });
    } catch {
      continue;
    }
  }
  return out;
}

/** Normaliza `panel` (campo cru, possivelmente ausente/legado/desconhecido)
 * pro conjunto atual de painéis válidos — mesma regra de leitura repetida
 * em `readHistoryRecordsForPanel`/`readHistoryRecordsForReport` (#8334,
 * estendida com `"entidades"` no #8344): qualquer valor fora do conjunto
 * conhecido (ausente, legado pré-`"hubs"`, ou um painel futuro ainda não
 * lido por este build) cai em `"geral"` — nunca lança, nunca inventa um
 * painel novo por engano de leitura. Fonte única pra não deixar as 2+
 * cópias divergirem quando um painel novo nascer. */
function normalizeHistoryPanel(rawPanel: unknown): GeoQuestionPanel {
  return rawPanel === "hubs" || rawPanel === "acervo" || rawPanel === "entidades" ? rawPanel : "geral";
}

export interface StrictOutcome {
  code: number;
  /** `null` quando não há nada a dizer (caminho saudável). */
  message: string;
  level: "none" | "warn" | "error";
}

/**
 * Decide o exit code de uma execução JÁ REALIZADA, a partir dos registros.
 *
 * Extraída de `main()` pra ser testável (achado do fleet review da PR #4754):
 * `main()` chama `runGeoCitationMonitor(process.env)` sem ponto de injeção,
 * então a decisão embutida ali só seria exercitável com rede real — mesma
 * armadilha do guard inline apontada no review da #4751.
 *
 * @pure
 */
export function resolveStrictOutcome(
  records: readonly GeoCitationRecord[],
  strict: boolean,
): StrictOutcome {
  const total = records.length;
  const comErro = records.filter((r) => r.error);

  if (!strict || total === 0 || comErro.length !== total) {
    return { code: 0, message: "", level: "none" };
  }

  // Rate limit NÃO reprova a run. As 8 perguntas de um provider saem em
  // sequência com um único retry de 1,5s; num free tier com RPM baixo (o
  // Gemini é o caso concreto hoje) isso pode estourar o limite TODA semana sem
  // nada estar quebrado. Exit != 0 recorrente em cenário benigno treina o
  // editor a ignorar o alarme — o oposto do que a #4558 quer. `errorKind:
  // "quota"` (#8061) NUNCA cai aqui — é classificado ANTES desta checagem,
  // então um 429 de cota/crédito esgotado sempre segue pro branch de erro
  // real abaixo, mesmo sendo 100% do total.
  if (comErro.every((r) => r.errorKind === "http" && r.httpStatus === 429)) {
    return {
      code: 0,
      level: "warn",
      message:
        `[geo-citation-monitor] AVISO: as ${total} consultas retornaram HTTP 429 (rate limit). ` +
        "Provável limite de throughput do provider, não configuração quebrada — costuma normalizar sozinho. " +
        "Se persistir por semanas, revise a cadência ou o plano do provider.",
    };
  }

  // #8061: 429 de COTA/CRÉDITO ESGOTADO é falha PERMANENTE (só volta com
  // ação do editor — recarregar crédito, trocar de plano), diferente do
  // rate-limit transitório acima. Mensagem própria, mais acionável que o
  // "Causas: quota (N)" genérico do branch de baixo — achado ao vivo: o
  // provider OpenAI ficou 2 SEMANAS nesse estado (`insufficient_quota`)
  // sem que a task alarmasse nada, porque a checagem de cima (`errorKind
  // "http" && httpStatus 429`) tratava 100% de 429 igual, sem olhar a
  // causa. Aqui SEMPRE reprova sob --strict (exit 1) — a task
  // `Diaria-Geo-Citation-Monitor` vira systemd unit `failed`, capturada
  // pelo sweep genérico de `scripts/systemd-failed-units-alarm.ts`
  // (e-mail + issue via `scripts/lib/alarm-issues.ts`), sem precisar de
  // lógica de e-mail bespoke aqui.
  if (comErro.every((r) => r.errorKind === "quota")) {
    const porProvider = new Map<string, number>();
    for (const r of comErro) porProvider.set(r.provider, (porProvider.get(r.provider) ?? 0) + 1);
    const resumoProviders = [...porProvider.entries()].map(([p, n]) => `${p} (${n})`).join(", ");
    return {
      code: 1,
      level: "error",
      message:
        `[geo-citation-monitor] ERRO: as ${total} consultas falharam por COTA/CRÉDITO ESGOTADO (permanente, ` +
        `não é rate-limit transitório) — ${resumoProviders}. Recarregue crédito ou revise o plano do provider; ` +
        "não vai normalizar sozinho.",
    };
  }

  // Nomeia as causas em vez de um genérico "verifique as keys": o dado já está
  // em cada registro (`errorKind`/`httpStatus`), e descartá-lo faz 401 (ação
  // necessária) e falha de DNS (esperar) lerem igual.
  const causas = new Map<string, number>();
  for (const r of comErro) {
    const chave =
      r.errorKind === "http"
        ? `HTTP ${r.httpStatus ?? "?"}`
        : r.errorKind === "quota"
          ? "cota/crédito esgotado"
          : (r.errorKind ?? "desconhecido");
    causas.set(chave, (causas.get(chave) ?? 0) + 1);
  }
  const resumo = [...causas.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([causa, n]) => `${causa} (${n})`)
    .join(", ");

  return {
    code: 1,
    level: "error",
    message:
      `[geo-citation-monitor] ERRO: as ${total} consultas falharam — nenhuma medição válida nesta execução. ` +
      `Causas: ${resumo}.`,
  };
}

/**
 * Lê `history.jsonl` e devolve só `{date, provider}` dos registros do painel
 * pedido (#4900 item b) — legado sem `panel` conta como `"geral"`, mesma
 * regra de leitura do resto do módulo. Fail-soft linha a linha (uma linha
 * corrompida não invalida as outras, mesmo espírito de `readLatestGeoCitationTs`
 * em `scripts/geo-citation-staleness-alarm.ts`). Exportada pra teste direto
 * via arquivo temporário real (mesmo padrão de `readLatestGeoCitationTs`).
 */
export function readHistoryRecordsForPanel(
  historyPath: string,
  panel: GeoQuestionPanel,
): Array<Pick<GeoCitationRecord, "date" | "provider">> {
  if (!existsSync(historyPath)) return [];
  let raw: string;
  try {
    raw = readFileSync(historyPath, "utf8");
  } catch {
    return [];
  }
  const out: Array<Pick<GeoCitationRecord, "date" | "provider">> = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<GeoCitationRecord>;
      if (typeof r.date !== "string" || typeof r.provider !== "string") continue;
      // #8334/#8344: normaliza pro conjunto de painéis válidos — mesma
      // regra de leitura do resto do módulo (ver `normalizeHistoryPanel`,
      // docstring de `GeoCitationRecord.panel`). Sem isso, um registro
      // `panel: "acervo"`/`"entidades"` cairia em "geral" aqui e
      // contaminaria a detecção de provider-drop/rodada-anterior dos
      // painéis (#4900 item b depende de comparar só registros do MESMO
      // painel).
      const recordPanel: GeoQuestionPanel = normalizeHistoryPanel(r.panel);
      if (recordPanel !== panel) continue;
      out.push({ date: r.date, provider: r.provider });
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * `errorKind` efetivo de um registro do `codex` lido do histórico (#14555):
 * as falhas gravadas antes de `classifyCodexFailure` conhecer `"auth"` (os
 * domingos 06 e 13/12/2026, 401 em 100% das consultas) ficaram como
 * `"provider"`. Reclassifica só na LEITURA pelo texto do `error`, nunca
 * reescreve o arquivo (mesma regra do #8341); os demais providers e
 * registros passam intactos.
 */
export function effectiveCodexErrorKind(
  r: Pick<GeoCitationRecord, "provider" | "error" | "errorKind">,
): GeoCitationRecord["errorKind"] {
  if (r.provider === CODEX_GEO_PROVIDER_ID && r.errorKind === "provider" && typeof r.error === "string") {
    return classifyCodexFailure(r.error);
  }
  return r.errorKind;
}

/**
 * Lê `history.jsonl` do painel com os campos de erro que
 * `detectPersistentQuotaProviders` precisa (#13634). Mesma disciplina
 * fail-soft de `readHistoryRecordsForPanel`.
 */
export function readHistoryErrorsForPanel(
  historyPath: string,
  panel: GeoQuestionPanel,
): Array<Pick<GeoCitationRecord, "date" | "provider" | "error" | "errorKind">> {
  if (!existsSync(historyPath)) return [];
  let raw: string;
  try {
    raw = readFileSync(historyPath, "utf8");
  } catch {
    return [];
  }
  const out: Array<Pick<GeoCitationRecord, "date" | "provider" | "error" | "errorKind">> = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<GeoCitationRecord>;
      if (typeof r.date !== "string" || typeof r.provider !== "string") continue;
      if (normalizeHistoryPanel(r.panel) !== panel) continue;
      out.push({ date: r.date, provider: r.provider, error: r.error, errorKind: effectiveCodexErrorKind({ provider: r.provider, error: r.error, errorKind: r.errorKind }) });
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * Lê `history.jsonl` e devolve só `{date, estimatedCostUsd}` de TODOS os
 * registros (qualquer provider/painel) — usado só pelo guard de custo
 * mensal (#4904), que soma `estimatedCostUsd` independente de painel (o
 * teto é do PROJETO, não por painel). Mesma disciplina fail-soft de
 * `readHistoryRecordsForPanel`: arquivo ausente ou linha corrompida nunca
 * lançam, só são ignorados.
 */
export function readHistoryRecordsForCostGuard(
  historyPath: string,
): Array<Pick<GeoCitationRecord, "date" | "estimatedCostUsd">> {
  if (!existsSync(historyPath)) return [];
  let raw: string;
  try {
    raw = readFileSync(historyPath, "utf8");
  } catch {
    return [];
  }
  const out: Array<Pick<GeoCitationRecord, "date" | "estimatedCostUsd">> = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<GeoCitationRecord>;
      if (typeof r.date !== "string") continue;
      out.push({ date: r.date, estimatedCostUsd: typeof r.estimatedCostUsd === "number" ? r.estimatedCostUsd : undefined });
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * Lê `history.jsonl` e devolve os campos que `summarizeHistoryByProviderReclassified`
 * precisa (#8341) — provider/cited/errorKind/httpStatus/error, mais
 * model/date desde o #13543 (o relatório separa a série por modelo),
 * opcionalmente
 * filtrado por painel (`panelFilter` ausente = TODOS os painéis, o default
 * do `--history-report` do CLI). Mesma disciplina fail-soft de
 * `readHistoryRecordsForPanel`/`readHistoryRecordsForCostGuard`: arquivo
 * ausente ou linha corrompida nunca lançam, só são ignorados.
 */
export function readHistoryRecordsForReport(
  historyPath: string,
  panelFilter?: GeoQuestionPanel,
): HistoryReportInputRecord[] {
  if (!existsSync(historyPath)) return [];
  let raw: string;
  try {
    raw = readFileSync(historyPath, "utf8");
  } catch {
    return [];
  }
  const out: HistoryReportInputRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<GeoCitationRecord>;
      if (typeof r.provider !== "string") continue;
      // Mesma normalização de `readHistoryRecordsForPanel` acima.
      const recordPanel: GeoQuestionPanel = normalizeHistoryPanel(r.panel);
      if (panelFilter && recordPanel !== panelFilter) continue;
      out.push({
        provider: r.provider,
        cited: Boolean(r.cited),
        errorKind: r.errorKind,
        httpStatus: r.httpStatus,
        error: r.error,
        ...(typeof r.model === "string" ? { model: r.model } : {}),
        ...(typeof r.date === "string" ? { date: r.date } : {}),
      });
    } catch {
      continue;
    }
  }
  return out;
}

export interface MonthToDateCost {
  /** Soma de `estimatedCostUsd` dos registros do mês, 0 se nenhum registro
   * tinha o campo (ver `hasCostData` pra distinguir "gastou 0" de "sem
   * dado"). */
  totalUsd: number;
  /** `true` quando >=1 registro do mês tinha `estimatedCostUsd` presente —
   * `false` quando o mês inteiro não tem NENHUM dado de custo (hoje isso só
   * acontece na 1ª rodada de um mês novo: OpenAI/Google produzem o campo
   * toda vez que rodam, #4904 item 4, e rodam toda semana). `resolveMonthlyCostGuardOutcome`
   * usa isto pra decidir fail-open EXPLÍCITO em vez de silenciosamente
   * tratar ausência de dado como "gastou zero". */
  hasCostData: boolean;
}

/**
 * Pure: soma `estimatedCostUsd` dos registros cujo `date` (YYYY-MM-DD)
 * começa com `monthPrefix` (YYYY-MM). Não distingue provider — o teto de
 * custo é do projeto inteiro (#4904 item 5). Os 3 providers têm tabela de
 * pricing (Anthropic via `scripts/lib/pricing.ts`, OpenAI/Google via
 * `GEO_NON_ANTHROPIC_TOKEN_PRICING` desde #4904 item 4) — a soma cobre os
 * 3 QUANDO os 3 têm key configurada na máquina que rodou cada rodada
 * (#5316: isso não é garantido por data, é estado por `.env` local — ver
 * docstring no topo do arquivo), inclusive as chamadas da Anthropic que
 * falharem em timeout (essas não geram `estimatedCostUsd`, mas foram
 * cobradas mesmo assim — ver a ressalva sobre abort ser só client-side na
 * docstring de `GeoProviderDef.timeoutMs`).
 */
export function sumMonthToDateCostUsd(
  records: readonly Pick<GeoCitationRecord, "date" | "estimatedCostUsd">[],
  monthPrefix: string,
): MonthToDateCost {
  let totalUsd = 0;
  let hasCostData = false;
  for (const r of records) {
    if (!r.date.startsWith(monthPrefix)) continue;
    if (typeof r.estimatedCostUsd === "number") {
      totalUsd += r.estimatedCostUsd;
      hasCostData = true;
    }
  }
  return { totalUsd, hasCostData };
}

export interface MonthlyCostGuardOutcome {
  /** `false` só quando o teto foi CONFIGURADO, HÁ dado de custo, e o total
   * já cruzou o teto — os outros 3 casos sempre permitem a rodada. */
  allowed: boolean;
  reason: "no-limit-configured" | "under-limit" | "over-limit" | "no-cost-data";
  message: string;
}

/**
 * Pure: decide se a rodada pode disparar chamadas de rede, a partir do
 * custo já acumulado no mês corrente vs. `maxMonthlyUsd` (#4904 item 5).
 *
 * 4 caminhos, cobrindo exatamente o que o item 5 da issue pede:
 *   1. `maxMonthlyUsd` ausente (flag não passada) → sempre permite, sem teto.
 *   2. Teto configurado mas SEM dado de custo no mês → permite, mas com
 *      AVISO explícito (fail-open, nunca silencioso — não confundir "não
 *      sei quanto gastei" com "gastei zero").
 *   3. Teto configurado, com dado, total >= teto → BLOQUEIA.
 *   4. Teto configurado, com dado, total < teto → permite, informativo.
 */
export function resolveMonthlyCostGuardOutcome(
  monthToDate: MonthToDateCost,
  maxMonthlyUsd: number | undefined,
): MonthlyCostGuardOutcome {
  if (maxMonthlyUsd === undefined) {
    return {
      allowed: true,
      reason: "no-limit-configured",
      message: "[geo-citation-monitor] --max-monthly-usd não configurado — nenhum teto de custo aplicado.",
    };
  }
  if (!monthToDate.hasCostData) {
    return {
      allowed: true,
      reason: "no-cost-data",
      message:
        `[geo-citation-monitor] AVISO: nenhum registro do mês corrente tem estimatedCostUsd (esperado só na 1ª ` +
        `rodada de um mês novo — OpenAI/Google produzem o campo toda vez que rodam) — seguindo mesmo com ` +
        `--max-monthly-usd ${maxMonthlyUsd} configurado (fail-open explícito: ausência de dado não é o mesmo que custo zero).`,
    };
  }
  if (monthToDate.totalUsd >= maxMonthlyUsd) {
    return {
      allowed: false,
      reason: "over-limit",
      message:
        `[geo-citation-monitor] ERRO: custo estimado do mês corrente (US$ ${monthToDate.totalUsd.toFixed(4)}) já cruzou ` +
        `--max-monthly-usd ${maxMonthlyUsd} — abortando ANTES de disparar a 1ª chamada desta rodada.`,
    };
  }
  return {
    allowed: true,
    reason: "under-limit",
    message: `[geo-citation-monitor] custo estimado do mês corrente: US$ ${monthToDate.totalUsd.toFixed(4)} (teto --max-monthly-usd ${maxMonthlyUsd}).`,
  };
}

/**
 * Lista, no diretório do log, arquivos que batem o padrão de conflito de
 * escrita do cliente OneDrive (#4900 item c) — wrapper de I/O em volta de
 * `detectSafeBackupConflictFiles` (pure). Fail-soft: diretório ausente (ex:
 * sessão cloud sem o junction `data/`) devolve `[]`, nunca lança. Exportada
 * pra teste via diretório temporário real.
 */
export function listSafeBackupConflictFiles(logPath: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dirname(logPath));
  } catch {
    return [];
  }
  return detectSafeBackupConflictFiles(entries);
}

/**
 * Flags aceitas (#12528). `max-monthly-usd` fica fora de `numeric` de
 * propósito: a validação numérica dele é a de `main()` logo abaixo (sai 2).
 */
export const CLI_SPEC: CliSpec = {
  script: "scripts/geo-citation-monitor.ts",
  booleans: ["dry-run", "strict", "history-report", "with-codex", "compare-codex"],
  values: ["out", "panel", "max-monthly-usd"],
  usage: [
    "uso: npx tsx scripts/geo-citation-monitor.ts [--dry-run] [--strict] [--history-report] [--out <path>]",
    "  [--panel geral|hubs|acervo|entidades] [--max-monthly-usd <n>] [--with-codex] [--compare-codex] [--help | -h]",
    "",
    "Sem --dry-run consulta as APIs pagas dos providers com key configurada.",
    "Flag desconhecida, argumento solto ou flag sem o valor esperado sai 2 sem rodar nada (#12528).",
  ].join("\n"),
};

async function main(): Promise<number> {
  const cliExit = applyCliAction(process.argv.slice(2), CLI_SPEC);
  if (cliExit !== null) return cliExit === 0 ? 0 : 2;
  const { flags, values } = parseCliArgs(process.argv.slice(2));
  const dryRun = flags.has("dry-run");
  // Ver docstring do topo: rigidez é opt-in porque na mão "sem key" é estado
  // válido (#4616), mas no caminho agendado exit 0 sem medição é mentira.
  const strict = flags.has("strict");
  // #14555: provedor `codex` (assinatura ChatGPT) só com a flag explícita.
  const withCodex = flags.has("with-codex");
  const outPath = values["out"] ?? DEFAULT_GEO_CITATIONS_LOG_PATH;
  // #4900 item a / #8334 / #8344: painel "geral" (default, GEO_QUESTIONS),
  // "hubs" (GEO_HUB_QUESTIONS), "acervo" (GEO_ACERVO_QUESTIONS) ou
  // "entidades" (GEO_ENTITY_QUESTIONS) — qualquer outro valor cai em "geral".
  const panel: GeoQuestionPanel = normalizeHistoryPanel(values["panel"]);
  const questions =
    panel === "hubs"
      ? GEO_HUB_QUESTIONS
      : panel === "acervo"
        ? GEO_ACERVO_QUESTIONS
        : panel === "entidades"
          ? GEO_ENTITY_QUESTIONS
          : GEO_QUESTIONS;
  // #4904 item 5: teto de gasto mensal — undefined = sem teto (comportamento
  // inalterado). Validado aqui (não em resolveMonthlyCostGuardOutcome, que é
  // pura e recebe um número já válido ou undefined).
  const maxMonthlyUsdRaw = values["max-monthly-usd"];
  let maxMonthlyUsd: number | undefined;
  if (maxMonthlyUsdRaw !== undefined) {
    const n = Number(maxMonthlyUsdRaw);
    if (!Number.isFinite(n) || n < 0) {
      console.error(`[geo-citation-monitor] --max-monthly-usd inválido: "${maxMonthlyUsdRaw}" (esperado número >= 0).`);
      return 2;
    }
    maxMonthlyUsd = n;
  }

  // #8341 (item 1 e 3 da issue): relatório histórico SOBRE O JÁ MEDIDO,
  // sem gastar nenhuma chamada de rede nova — lê `history.jsonl` inteiro
  // (ou só o painel pedido via --panel), reclassifica errorKind na LEITURA
  // (`deriveEffectiveErrorKind`, nunca reescreve o arquivo) e reporta
  // sempre citadas/válidas + taxa de erro, nunca a fração crua "citou/total".
  // Roda ANTES de qualquer outra lógica de main() — não depende de key
  // configurada nem de --dry-run.
  if (flags.has("history-report")) {
    const rawPanel = values["panel"];
    const panelFilter: GeoQuestionPanel | undefined =
      rawPanel === "hubs" || rawPanel === "acervo" || rawPanel === "entidades" || rawPanel === "geral" ? rawPanel : undefined;
    const historyRecords = readHistoryRecordsForReport(outPath, panelFilter);
    const rows = summarizeHistoryByProviderReclassified(historyRecords);
    console.log(
      `[geo-citation-monitor] relatório histórico de ${outPath}` +
        (panelFilter ? ` (painel "${panelFilter}")` : " (todos os painéis)") +
        ` — errorKind reclassificado só na LEITURA (#8341), o arquivo nunca é reescrito:`,
    );
    if (rows.length === 0) {
      console.log("  (nenhum registro legível)");
    }
    for (const row of rows) {
      const modelLabel = row.model ? ` [${row.model}${row.firstDate ? `, ${row.firstDate} a ${row.lastDate}` : ""}]` : "";
      console.log(
        `  - ${row.provider}${modelLabel}: ${row.cited}/${row.valid} citaram (válidas), ${row.validCitationRatePct}% de taxa de citação válida — ` +
          `${row.total} consultas totais, ${row.errorRatePct}% de erro (${row.errors}` +
          (row.quotaErrors > 0 ? `, dos quais ${row.quotaErrors} cota/crédito esgotado` : "") +
          `).`,
      );
    }
    // #13543: troca de modelo quebra a série do provider — a variação entre
    // as linhas de modelos diferentes não é variação de citação.
    for (const brk of detectModelSeriesBreaks(rows)) {
      console.log(
        `  QUEBRA DE SÉRIE em ${brk.provider}: ` +
          brk.models.map((m) => `${m.model}${m.firstDate ? ` (desde ${m.firstDate})` : ""}`).join(" -> ") +
          ` — taxas de modelos diferentes não são comparáveis como série única.`,
      );
    }
    return 0;
  }

  // #14555 (passo 3): comparação openai × codex por pergunta, sem rede.
  if (flags.has("compare-codex")) {
    const { dates, rows } = compareProvidersByQuestion(readHistoryRecordsForCompare(outPath));
    console.log(
      `[geo-citation-monitor] comparação openai × codex por pergunta em ${outPath} — ` +
        (dates.length ? `datas pareadas: ${dates.join(", ")}` : "nenhuma data em que os dois rodaram") +
        ". Erro conta como erro, nunca como \"não citado\".",
    );
    for (const row of rows) {
      console.log(
        `  [${row.panel}] ${row.question}\n` +
          `      openai: ${row.a.cited}/${row.a.valid} citaram (${row.a.errors} erro(s)) | ` +
          `codex: ${row.b.cited}/${row.b.valid} citaram, ${row.b.citedInSources} com o domínio nas buscas (${row.b.errors} erro(s))`,
      );
    }
    return 0;
  }

  const configured = GEO_PROVIDERS.filter((p) => Boolean(process.env[p.envKey]));
  const missing = GEO_PROVIDERS.filter((p) => !process.env[p.envKey]);

  console.log(`[geo-citation-monitor] painel "${panel}": ${questions.length} perguntas fixas configuradas.`);
  console.log(
    `[geo-citation-monitor] providers com API key: ${configured.length ? configured.map((p) => p.label).join(", ") : "nenhum"}.`,
  );
  if (missing.length > 0) {
    console.log(
      `[geo-citation-monitor] providers SEM API key (pulados, fail-soft): ${missing.map((p) => `${p.label} (${p.envKey})`).join(", ")}.`,
    );
  }
  const codexCfg = withCodex ? readCodexGeoConfig() : undefined;
  if (codexCfg) {
    console.log(
      `[geo-citation-monitor] provider codex LIGADO (--with-codex, #14555): assinatura ChatGPT, modelo ${codexCfg.model}, ` +
        `esforço ${codexCfg.reasoningEffort}, timeout ${codexCfg.timeoutSeconds}s por pergunta, em série.`,
    );
  }

  // #4900 item c: aviso (NÃO resolução) de conflito de escrita OneDrive —
  // roda sempre, inclusive em --dry-run, porque é barato e independe de
  // fazer alguma chamada de rede nesta execução.
  const conflictFiles = listSafeBackupConflictFiles(outPath);
  if (conflictFiles.length > 0) {
    console.warn(
      `[geo-citation-monitor] AVISO: arquivo(s) de conflito de escrita OneDrive em ${dirname(outPath)}: ${conflictFiles.join(", ")}. ` +
        "Indica 2+ máquinas escrevendo o log na mesma janela — dado pode estar órfão nesse(s) arquivo(s) (#4900 item c). " +
        "NÃO resolvido automaticamente; reconciliar manualmente antes de confiar na série.",
    );
  }

  if (dryRun) {
    console.log("[geo-citation-monitor] --dry-run: nenhuma chamada de rede, nenhuma escrita. Perguntas:");
    for (const q of questions) console.log(`  - ${q}`);
    return 0;
  }

  // Este caminho não escreve NADA em history.jsonl — nem um marcador de
  // "rodou e pulou tudo". Sob `--strict` (caminho agendado) isso vira exit 2:
  // com 0, a task reportaria verde para sempre enquanto a série congelava, que
  // é o modo de falha que deixou este monitor inerte desde o #4616. Na mão,
  // continua sendo 0 — "sem key configurada" é estado válido, decisão
  // deliberada do #4616 que esta PR não reverte. Achado do fleet review #4754.
  if (configured.length === 0 && !codexCfg) {
    const msg =
      "[geo-citation-monitor] nenhum provider configurado — nenhuma medição foi feita. " +
      "Configure ANTHROPIC_API_KEY/OPENAI_API_KEY/GEMINI_API_KEY/PERPLEXITY_API_KEY (ver .env.example) e rode de novo.";
    if (strict) {
      console.error(`ERRO: ${msg}`);
      return 2;
    }
    console.log(msg);
    return 0;
  }

  // #4904 item 5: teto de gasto mensal — checado ANTES de disparar a 1ª
  // chamada de rede desta rodada (nunca depois, o guard existe justamente
  // pra não gastar). Independe de --strict (é orçamento, não saúde da
  // medição). Lê o mês-corrente em UTC (mesma granularidade `date` de
  // GeoCitationRecord).
  const monthPrefix = new Date().toISOString().slice(0, 7);
  const monthToDate = sumMonthToDateCostUsd(readHistoryRecordsForCostGuard(outPath), monthPrefix);
  const costGuard = resolveMonthlyCostGuardOutcome(monthToDate, maxMonthlyUsd);
  if (costGuard.reason === "over-limit") {
    console.error(costGuard.message);
    return 3;
  }
  if (costGuard.reason !== "no-limit-configured") {
    // "no-cost-data" (aviso) e "under-limit" (informativo) — nenhum dos
    // dois bloqueia, mas ambos merecem aparecer no log da rodada.
    if (costGuard.reason === "no-cost-data") console.warn(costGuard.message);
    else console.log(costGuard.message);
  }

  // #4900 item b: providers da rodada anterior deste MESMO painel, lidos
  // ANTES de anexar os registros desta rodada — senão a rodada atual se
  // compararia contra si mesma.
  const previousRound = latestRoundProviders(readHistoryRecordsForPanel(outPath, panel));

  const priorErrorHistory = readHistoryErrorsForPanel(outPath, panel);
  const records = await runGeoCitationMonitor(process.env, questions, undefined, undefined, undefined, undefined, panel);
  if (codexCfg) {
    const codexStart = Date.now();
    records.push(...(await runCodexGeoCitations(questions, panel, codexCfg, codexRunnerOverride)));
    // Medir a duração é parte do teste (#14555, "Custos e limites conhecidos").
    console.log(`[geo-citation-monitor] codex: ${questions.length} perguntas em ${((Date.now() - codexStart) / 1000).toFixed(0)}s.`);
  }
  appendGeoCitationLog(records, outPath);
  // `--out` alternativo é rodada avulsa: não abre issue nem manda e-mail.
  if (authAlarmOverride || (strict && outPath === DEFAULT_GEO_CITATIONS_LOG_PATH)) await raiseProviderAuthAlarms(records);

  const summary = summarizeGeoCitationRecords(records);
  // #8341 (item 3 da issue): reportar sempre citadas/válidas com a taxa de
  // erro ao lado — nunca a fração crua "citou/total", que mistura "nunca
  // citou" com "nunca chegou a ser perguntado de verdade" (erro) no mesmo
  // número. `validTotal` é o denominador correto pra "quantas vezes este
  // provider de fato respondeu"; `errorRatePct` (`scripts/lib/geo-citation-monitor.ts`)
  // é 0 quando `total` é 0, nunca `NaN`.
  const validTotal = summary.total - summary.errors;
  const overallErrorRatePct = errorRatePct(summary.total, summary.errors);
  console.log(
    `[geo-citation-monitor] ${summary.total} consultas (${validTotal} válidas), ${summary.cited} citaram diar.ia.br, ` +
      `${summary.errors} erro(s) (${overallErrorRatePct}% de taxa de erro). Log: ${outPath}`,
  );
  for (const [providerId, s] of Object.entries(summary.byProvider)) {
    const providerValidTotal = s.total - s.errors;
    const providerErrorRatePct = errorRatePct(s.total, s.errors);
    console.log(
      `  - ${providerId}: ${s.cited}/${providerValidTotal} citaram (válidas)` +
        (s.errors > 0 ? `, ${providerErrorRatePct}% de taxa de erro (${s.errors}/${s.total})` : ""),
    );
  }

  // #8341 (item 4 da issue): alarme de taxa de erro por rodada — a ausência
  // disto foi o que deixou 2 semanas de crédito OpenAI zerado passarem como
  // rate-limit saudável (#8061). WARN, nunca muda o exit code (mesmo nível
  // dos demais avisos desta rodada) — a queda PERMANENTE de cota já reprova
  // sob --strict via `resolveStrictOutcome` mais abaixo; isto cobre a faixa
  // intermediária que não chega a 100% de erro mas já é sintoma real.
  const highErrorRateProviders = detectHighErrorRateProviders(summary.byProvider, GEO_ERROR_RATE_ALARM_THRESHOLD_PCT);
  if (highErrorRateProviders.length > 0) {
    console.warn(
      `[geo-citation-monitor] AVISO: taxa de erro acima de ${GEO_ERROR_RATE_ALARM_THRESHOLD_PCT}% nesta rodada (painel "${panel}"): ` +
        highErrorRateProviders.map((p) => `${p.provider} ${p.errorRatePct}% (${p.errors}/${p.total})`).join(", ") +
        ". Rode --history-report pra ver a série completa reclassificada (#8341).",
    );
  }

  // #4904, achado do silent-failure-hunter desta PR: um provider quebrado
  // 100% (key revogada, timeout persistente, etc.) ficava indistinguível de
  // "rodou certinho, nunca foi citado" — `--strict` só falha quando os 3
  // providers erram 100% juntos, e OpenAI/Google seguem estáveis o
  // bastante pra nunca cruzar esse limiar sozinhos, escondendo uma
  // Anthropic sistemicamente quebrada por meses. Mesmo nível de severidade
  // do alarme de provider drop acima — WARN, não muda o exit code (uma
  // rodada ruim isolada da Anthropic é esperada, ver docstring de
  // GeoProviderDef.timeoutMs; o valor está em NUNCA mais passar em
  // silêncio quando isso persistir).
  const totalFailures = detectProviderTotalFailure(summary.byProvider);
  if (totalFailures.length > 0) {
    console.warn(
      `[geo-citation-monitor] AVISO: provider(s) com 100% de erro nesta rodada (painel "${panel}"): ` +
        `${totalFailures.join(", ")}. Pode ser falha transitória (ver docstring de GeoProviderDef.timeoutMs pra` +
        " Anthropic especificamente) ou algo sistêmico (key revogada, org errada, rate-limit persistente) —" +
        " se persistir rodada após rodada, investigar.",
    );
  }

  // #4900 item b: a rodada atual RODOU (chegou até aqui, então >=1 provider
  // configurado) mas com menos providers que a rodada anterior do mesmo
  // painel — sinal que hoje só era recuperável contando linha por linha em
  // history.jsonl. Não é fatal (nunca muda o exit code) — é um aviso, no
  // molde do aviso de 429 acima, capturado pelo mesmo `.monitor.log`.
  if (previousRound) {
    const currentProviderIds = [...configured.map((p) => p.id), ...(codexCfg ? [CODEX_GEO_PROVIDER_ID] : [])];
    const dropCheck = detectProviderDrop(previousRound.providers, currentProviderIds);
    if (dropCheck.dropped) {
      console.warn(
        `[geo-citation-monitor] AVISO: rodada atual (painel "${panel}") tem MENOS providers que a rodada anterior de ${previousRound.date} ` +
          `(${previousRound.providers.join(", ")}) — faltando: ${dropCheck.droppedProviders.join(", ")}. ` +
          "Verifique as API keys nesta máquina (#4900 item b).",
      );
    }
  }

  // #13634: provider com cota/crédito esgotado em 100% das últimas rodadas
  // seguidas = medição CEGA nele (a série não distingue "não citou" de "não
  // mediu"), e os outros providers gravando escondiam isso. Sob `--strict`
  // reprova (exit 1) → unit systemd `failed` → sweep de
  // `systemd-failed-units-alarm.ts` avisa o editor. Não recarrega conta.
  // Só providers com registro NESTA rodada podem alarmar (#13673): provider
  // removido da config depois de 2 rodadas de cota não pode reprovar o
  // `--strict` para sempre com base só no histórico.
  const persistentQuota = detectPersistentQuotaProviders(
    [
      ...priorErrorHistory,
      ...records.map((r) => ({ date: r.date, provider: r.provider, error: r.error, errorKind: r.errorKind })),
    ],
    GEO_QUOTA_PERSISTENT_ROUNDS,
    records.map((r) => r.provider),
  );
  let quotaAlarmCode = 0;
  if (persistentQuota.length > 0) {
    console.error(
      `[geo-citation-monitor] ERRO: ${persistentQuota.join(", ")} com cota/crédito esgotado em 100% das consultas há ` +
        `${GEO_QUOTA_PERSISTENT_ROUNDS}+ rodadas seguidas (painel "${panel}"). Impacto: MEDIÇÃO CEGA nesse provider — ` +
        "as citações dele não estão sendo medidas e a série não diferencia 'não citou' de 'não mediu'. " +
        "Ação do editor: recarregar crédito/revisar o plano da conta (#13634).",
    );
    if (strict) quotaAlarmCode = 1;
  }

  // #14555: login ChatGPT do `codex` recusado (401/sessão expirada) em 100%
  // das consultas há rodadas seguidas. Mesma classe da cota acima: medição
  // cega que só volta com ação do editor, e o aviso de falha total por rodada
  // deixou o teste em paralelo 2 domingos sem dado (06 e 13/12/2026). O
  // histórico entra com `errorKind` reclassificado na leitura
  // (`readHistoryErrorsForPanel` → `effectiveCodexErrorKind`).
  const persistentAuth = detectPersistentErrorKindProviders(
    [
      ...priorErrorHistory,
      ...records.map((r) => ({ date: r.date, provider: r.provider, error: r.error, errorKind: r.errorKind })),
    ],
    "auth",
    GEO_QUOTA_PERSISTENT_ROUNDS,
    records.map((r) => r.provider),
  );
  if (persistentAuth.length > 0) {
    console.error(
      `[geo-citation-monitor] ERRO: ${persistentAuth.join(", ")} com login recusado (401/sessão expirada) em 100% das consultas há ` +
        `${GEO_QUOTA_PERSISTENT_ROUNDS}+ rodadas seguidas (painel "${panel}"). Impacto: MEDIÇÃO CEGA nesse provider. ` +
        "Ação do editor: rodar `codex login` (conta ChatGPT, nunca API key) na máquina que roda a task (#14555).",
    );
    if (strict) quotaAlarmCode = 1;
  }

  // Falha TOTAL (100% das consultas erraram) sob `--strict`. Key expirada,
  // cartão recusado, DNS/firewall bloqueando — tudo isso produzia o mesmo
  // exit 0 de uma semana saudável. Falha PARCIAL continua saindo 0 de
  // propósito: o fail-soft por provedor é desenhado, e a execução de 07/ago
  // teve 1 erro em 16 e é medição legítima.
  const veredito = resolveStrictOutcome(records, strict);
  if (veredito.level === "error") console.error(veredito.message);
  else if (veredito.level === "warn") console.warn(veredito.message);
  return Math.max(veredito.code, quotaAlarmCode);
}

if (isMainModule(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e) => {
      // Alinha com o padrão dos scripts irmãos agendáveis via Task Scheduler
      // (postmaster-spam-sync.ts, apoios-diff-alarm.ts, cursos-error-alarm.ts,
      // achado #4616): sem isso, uma exceção não tratada vira stack trace cru
      // em vez de log estruturado que o `.ps1` wrapper capturaria.
      console.error("[geo-citation-monitor] erro:", e);
      process.exit(1);
    });
}

export { main };

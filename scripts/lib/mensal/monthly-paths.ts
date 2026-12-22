/**
 * monthly-paths.ts (#1962)
 *
 * Resolução de caminhos do digest mensal, namespaceada por **ciclo**
 * no formato `{conteúdo}-{envio}` (ex: `2605-06` = digest de maio
 * enviado em junho). Análogo ao `clarice-paths.ts` do #1961 para o
 * lado de contatos.
 *
 * Por que `{conteúdo}-{envio}`: o digest mensal é batizado pelo mês
 * do CONTEÚDO ("Diar.ia Mensal 2605"), mas o envio ocorre no mês
 * SEGUINTE. Carregar os dois no nome da pasta elimina a ambiguidade
 * que antes confundia na virada do mês ("esse 2605/ é de maio ou junho?").
 *
 * Estrutura nova:
 *   data/monthly/
 *     {conteúdo}-{envio}/   (ex: 2605-06/)
 *       raw-posts/
 *       prioritized.md
 *       draft.md
 *       _internal/
 *       ...
 *
 * Compat: se a pasta nova `{conteúdo}-{envio}/` não existe mas a pasta
 * legada `{YYMM}/` existe, `monthlyDir()` usa a legada com um `console.warn`
 * (transição suave; escrita sempre usa o formato novo).
 *
 * Worker KV key: `m{YYMM}-{MM}` (ex: `m2605-06`). Retrocompat de leitura:
 * tentar key nova, fallback `m{YYMM}` — lógica implementada **no Worker** (#2046,
 * `workers/draft/src/index.ts` `legacyKeyFromNew`). Callers NÃO precisam fazer
 * fallback — o Worker KV aceita qualquer string ≤512 bytes, hífens são válidos.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getArg, parseArgs } from "../cli-args.ts";
import {
  isValidCycle,
  clariceCycleDir,
  clariceSegmentsDir,
  cycleHasClariceActivity,
  listClariceCycleDirs,
} from "../clarice-paths.ts";

// scripts/lib/mensal/ → raiz do repo são 3 níveis acima (mensal → lib → scripts).
// (#2747 desceu este arquivo de scripts/lib/ pra scripts/lib/mensal/ e o `../..`
// original — correto na origem — passou a apontar pra scripts/; corrigido aqui.)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Raiz dos digests mensais (`data/monthly/`). */
export const MONTHLY_BASE = resolve(REPO_ROOT, "data/monthly");

// ── Validação do ciclo ─────────────────────────────────────────────────────

/**
 * Pure: valida o rótulo de ciclo `{conteúdo}-{envio}` = `YYMM-MM`
 * (ex: `2605-06`).
 *
 * #2048 item 8: alias direto de `isValidCycle` de `clarice-paths.ts` (#1961) —
 * as duas funções tinham implementação idêntica. Ao importar do mesmo helper,
 * a semântica é garantidamente consistente se a regra do ciclo mudar.
 */
export const isValidMonthlyCycle = isValidCycle;

/**
 * Pure: valida o formato legado `YYMM` (ex: `2605`).
 * Útil para a compat path e para scripts que ainda recebem o argumento
 * posicional antigo.
 */
export function isValidYymm(s: string | undefined | null): s is string {
  if (!s || !/^\d{4}$/.test(s)) return false;
  const month = Number(s.slice(2, 4));
  return month >= 1 && month <= 12;
}

/**
 * Deriva o ciclo `{YYMM}-{MM+1}` a partir do formato legado `YYMM`.
 * Ex: `"2605"` → `"2605-06"`, `"2612"` → `"2612-01"`.
 *
 * Nome correto: `yymmToCycle` (dois y). O nome antigo `yyymmToCycle` (três y, typo)
 * foi removido em #2048 item 1 — todos os callers e testes foram atualizados.
 */
export function yymmToCycle(yymm: string): string {
  const contentMonth = Number(yymm.slice(2, 4));
  const sendMonth = (contentMonth % 12) + 1;
  return `${yymm}-${String(sendMonth).padStart(2, "0")}`;
}


/**
 * Extrai o `YYMM` (mês do conteúdo) a partir do rótulo de ciclo.
 * Ex: `"2605-06"` → `"2605"`.
 */
export function cycleToYymm(cycle: string): string {
  return cycle.slice(0, 4);
}

// ── Resolução de diretório ─────────────────────────────────────────────────

/**
 * Retorna o path do diretório do digest mensalpara um dado identificador.
 *
 * Aceita:
 *   - ciclo `{conteúdo}-{envio}` (ex: `2605-06`) — formato NOVO (preferido)
 *   - legado `YYMM` (ex: `2605`) — deriva o ciclo `{YYMM}-{MM+1}` com warning
 *
 * **Fallback de leitura:** se o diretório no formato novo não existe mas o
 * legado `{YYMM}` existe, usa o legado com `console.warn` (transição suave).
 * Escrita sempre usa o formato novo — callers que criam o diretório devem
 * chamar `ensureMonthlyDir` que já escreve no novo formato.
 *
 * @param identifier ciclo `2605-06` ou legado `2605`
 * @param opts.allowLegacyFallback default true — usa pasta legada se nova ausente
 */
export function monthlyDir(
  identifier: string,
  opts: { allowLegacyFallback?: boolean } = {},
): string {
  const allowFallback = opts.allowLegacyFallback !== false;

  // Normaliza para ciclo
  let cycle: string;
  if (isValidMonthlyCycle(identifier)) {
    cycle = identifier;
  } else if (isValidYymm(identifier)) {
    cycle = yymmToCycle(identifier);
    console.warn(
      `[monthly-paths] warn: "${identifier}" é formato legado YYMM — ` +
      `derive automaticamente como ciclo "${cycle}". ` +
      `Use --cycle ${cycle} para suprimir este aviso.`,
    );
  } else {
    throw new Error(
      `identificador de ciclo mensal inválido: "${identifier}" ` +
      `(esperado {conteúdo}-{envio} ex: 2605-06, ou legado YYMM ex: 2605)`,
    );
  }

  const newDir = resolve(MONTHLY_BASE, cycle);

  // Fallback de leitura para pasta legada
  if (allowFallback && !existsSync(newDir)) {
    const yymm = cycleToYymm(cycle);
    const legacyDir = resolve(MONTHLY_BASE, yymm);
    if (existsSync(legacyDir)) {
      console.warn(
        `[monthly-paths] warn: pasta "${cycle}" ausente, usando legada "${yymm}". ` +
        `Rode scripts/migrate-monthly-cycle-dirs.ts para migrar.`,
      );
      return legacyDir;
    }
  }

  return newDir;
}

/**
 * Cria o diretório do ciclo (formato novo, recursivo) e devolve o path.
 * Sempre escreve no formato novo — sem fallback legado.
 */
export function ensureMonthlyDir(cycle: string): string {
  if (!isValidMonthlyCycle(cycle)) {
    throw new Error(
      `ciclo inválido: "${cycle}" (esperado {conteúdo}-{envio} ex: 2605-06)`,
    );
  }
  const dir = resolve(MONTHLY_BASE, cycle);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// ── Key do Worker KV ───────────────────────────────────────────────────────

/**
 * Key do Worker KV para o preview/draft mensal no formato NOVO.
 * Ex: `"2605-06"` → `"m2605-06"`.
 *
 * Hífens são válidos em keys KV do Cloudflare (qualquer string ≤512 bytes).
 * Não colide com diárias (AAMMDD, sem prefixo m) nem com o formato legado
 * `m{YYMM}` (4 dígitos após o m vs `{YYMM}-{MM}` com hífen).
 */
export function monthlyWorkerKey(cycle: string): string {
  if (!isValidMonthlyCycle(cycle)) {
    throw new Error(`ciclo inválido para workerKey: "${cycle}"`);
  }
  return `m${cycle}`;
}

/**
 * Key legada do Worker KV (`m{YYMM}`). Usado para retrocompat de leitura:
 * o caller tenta a key nova primeiro, depois esta como fallback.
 */
export function monthlyWorkerKeyLegacy(yymm: string): string {
  return `m${yymm}`;
}

// ── Parsing de argumentos CLI ──────────────────────────────────────────────

/**
 * Pure (testável): parseia `--cycle {ciclo}` do argv.
 *
 * Aceita o ciclo no formato novo `{YYMM}-{MM}` (ex: `2605-06`) OU o formato
 * legado `YYMM` (ex: `2605`), derivando o ciclo com warning.
 *
 * Retorna `""` se ausente/inválido (caller valida e pode abortar).
 */
export function parseMonthlyCycleArg(argv: string[]): string {
  // Tentar --cycle primeiro (novo)
  const cycleVal = getArg(argv, "cycle");
  if (isValidMonthlyCycle(cycleVal)) return cycleVal;

  // Compat: --cycle com YYMM legado (ex: --cycle 2605 → 2605-06 + warn)
  if (isValidYymm(cycleVal)) {
    const derived = yymmToCycle(cycleVal);
    console.warn(
      `[monthly-paths] warn: --cycle "${cycleVal}" é YYMM legado — ` +
      `derivando ciclo "${derived}". Use --cycle ${derived} para suprimir.`,
    );
    return derived;
  }

  // Compat: argumento posicional YYMM (ex: collect-monthly.ts 2605)
  // Detectado por: nenhum --cycle, mas tem positional[0] com formato YYMM
  // Usa parseArgs para não capturar valores de outras flags (ex: --list-id 2605).
  const pos = parseArgs(argv).positional.find((a) => isValidYymm(a));
  if (pos) {
    const derived = yymmToCycle(pos);
    console.warn(
      `[monthly-paths] warn: argumento posicional "${pos}" é YYMM legado — ` +
      `derivando ciclo "${derived}". Use --cycle ${derived} para suprimir.`,
    );
    return derived;
  }

  return "";
}

/**
 * Extrai `--cycle {ciclo}` do argv. OBRIGATÓRIO: aborta (exit 1) se
 * ausente/inválido. Use no `main()` dos scripts mensais.
 */
export function requireMonthlyCycleArg(argv: string[]): string {
  const v = parseMonthlyCycleArg(argv);
  if (!v) {
    console.error(
      "--cycle {conteúdo}-{envio} é obrigatório (ex: --cycle 2605-06).\n" +
      "Compat: --cycle 2605 (YYMM legado) deriva automaticamente como 2605-06.",
    );
    process.exit(1);
  }
  return v;
}

// ── resolveLatestMonthlyCycle (#4347 Etapa 3a) ─────────────────────────────
//
// A skill `/diaria-clarice-novos` redistribui a edição mensal MAIS RECENTE
// pra quem chegou depois — precisa achar, sem input do editor, qual ciclo
// está pronto pra reenvio: HTML renderizado (com merge tag de descadastro),
// gabarito É IA? gravado, e assunto conhecido (D3: se o ciclo corrente não
// estiver pronto, cai no anterior — nunca aborta por causa disso).

/** Marker do gabarito É IA? — mesmo path que `checkEiaGuard` (clarice-schedule-sends.ts) usa. */
function eiaMarkerPath(cycle: string): string {
  return resolve(monthlyDir(cycle, { allowLegacyFallback: false }), "_internal", ".close-poll-clarice.json");
}

function previewHtmlPath(cycle: string): string {
  return resolve(monthlyDir(cycle, { allowLegacyFallback: false }), "_internal", "cloudflare-preview.html");
}

/**
 * `cloudflare-preview.html` existe, não está vazio, e contém o merge tag de
 * descadastro (`{{ unsubscribe }}`) — mesmo critério de "HTML pronto pra
 * envio" que `clarice-schedule-group.ts`/`clarice-schedule-sends.ts` exigem
 * antes de qualquer `--create`.
 */
export function hasReadyPreviewHtml(cycle: string): boolean {
  const p = previewHtmlPath(cycle);
  if (!existsSync(p)) return false;
  try {
    const html = readFileSync(p, "utf8");
    return html.trim().length > 0 && html.includes("{{ unsubscribe }}");
  } catch {
    return false;
  }
}

/** Gabarito É IA? gravado pro ciclo (mesmo marker de `checkEiaGuard`). */
export function hasEiaGabarito(cycle: string): boolean {
  return existsSync(eiaMarkerPath(cycle));
}

/**
 * Lê e valida um array de entradas de campanha (`{subject?}`) de `path` —
 * base compartilhada por `resolveSubjectFromCampaignsSummary` (lê
 * `campaigns-summary.json`) e `resolveSubjectFromGroupCampaigns` (lê
 * `group-campaigns.json`). Arquivo genuinamente ausente é sinal VÁLIDO
 * ("ainda não tem dado", ex: ciclo novo, ou empate no A/B/C sem vencedor
 * ainda) e devolve `undefined` sem lançar. JSON corrompido/truncado ou
 * shape != array é uma anomalia DIFERENTE (arquivo escrito pela metade,
 * permissão, disco cheio) e LANÇA — mesmo padrão que `clarice-schedule-group.ts`
 * (linha ~880) já aplica ao reler o MESMO arquivo `group-campaigns.json`
 * (`throw new Error(\`group-campaigns.json corrompido...\`)`).
 *
 * #4794 achado 1 (fleet review da #4783): a versão anterior desta função
 * envolvia TUDO — `existsSync`, `readFileSync`, `JSON.parse`, a contagem —
 * num único `try { } catch { return undefined; }`, colapsando "corrompido",
 * "erro de permissão", "shape inesperado" e "arquivo ausente" no MESMO
 * `undefined` que também significa "empate no A/B/C" — 3 sinais bem
 * diferentes indistinguíveis pelo caller, numa pipeline (`/diaria-clarice-novos`)
 * que roda SEM gate humano. Separar aqui permite o caller no boundary
 * (`clarice-novos-resolve-cycle.ts`) decidir se propaga/aborta — a
 * biblioteca não decide isso vários níveis abaixo.
 */
function readCampaignEntriesOrThrow(path: string): Array<{ subject?: unknown }> | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`arquivo de campanhas corrompido (JSON inválido): ${path}\n${String(e)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`arquivo de campanhas com shape inesperado (esperava array): ${path}`);
  }
  return parsed as Array<{ subject?: unknown }>;
}

/**
 * Conta `entries` por `subject` e exige **pluralidade estrita** (o vencedor
 * precisa ter contagem ESTRITAMENTE MAIOR que o 2º colocado) — decisão de
 * design deliberada, não "mais frequente" ingênuo: durante a fase balanceada
 * de um teste A/B/C as células empatam (ex: 5 campanhas por variante em
 * 2607-08 d1–d5) e nesse momento ninguém — automação inclusa — deveria
 * decidir sozinho qual "venceu". Só depois que uma variante abre vantagem
 * clara (rollout solo, ex: A ficou 8×5×5 em d6–d8) é que resolve
 * automaticamente. Sem pluralidade estrita (empate, ou nenhuma entrada com
 * `subject`) -> `undefined`, mesmo resultado de "assunto desconhecido" que
 * o caller já trata (mantém o abort do #4621 pedindo `--subject`).
 *
 * Compartilhada pelas duas funções de leitura abaixo (#4794 achado 4 do
 * fleet review — a versão original de `resolveSubjectFromCampaignsSummary`
 * usava "mais frequente, o primeiro que bater o máximo vence", SEM essa
 * proteção, deixando o mesmo cenário de decidir sozinho num empate A/B/C
 * possível pelo caminho canônico, tentado primeiro por `resolveSubjectForCycle`).
 *
 * Entradas sem `subject` são contadas e reportadas via `console.error` — o
 * schema de escrita (`CampaignEntry.subject: string`, obrigatório) garante
 * que isso não deveria acontecer em dado são, então uma entrada sem
 * `subject` é ela mesma sinal de anomalia; descartá-la em silêncio poderia
 * inflar artificialmente a pluralidade de um vencedor (#4794 achado 2).
 * Não aborta — só torna o descarte visível.
 */
function resolveWinningSubjectByStrictPlurality(entries: Array<{ subject?: unknown }>, path: string): string | undefined {
  const counts = new Map<string, number>();
  let skipped = 0;
  for (const c of entries) {
    const s = typeof c.subject === "string" ? c.subject.trim() : "";
    if (!s) {
      skipped++;
      continue;
    }
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  if (skipped > 0) {
    console.error(`⚠️  ${skipped} entrada(s) sem 'subject' ignorada(s) ao resolver assunto vencedor em ${path}`);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (sorted.length === 0) return undefined;
  const [bestSubject, bestCount] = sorted[0];
  const secondCount = sorted.length > 1 ? sorted[1][1] : 0;
  return bestCount > secondCount ? bestSubject : undefined; // empate (sem pluralidade estrita) — não resolve
}

/**
 * Resolve o assunto vencedor A/B/C já usado nos envios canônicos do ciclo —
 * lê `{ciclo}/sends/cells/campaigns-summary.json` (escrito por
 * `clarice-schedule-sends.ts --create`, ver `CampaignEntry.subject`) e
 * devolve o assunto vencedor por pluralidade estrita (ver
 * `resolveWinningSubjectByStrictPlurality`). `undefined` se o arquivo não
 * existir, estiver vazio, ou não houver vencedor por pluralidade estrita.
 * JSON corrompido/shape inesperado LANÇA — ver `readCampaignEntriesOrThrow`.
 *
 * `baseDir` opcional (default = `CLARICE_BASE` real) — só pra teste apontar
 * pra um tmpdir isolado, mesmo padrão de `clariceCycleDir(cycle, baseDir?)`
 * (#4207).
 */
export function resolveSubjectFromCampaignsSummary(cycle: string, baseDir?: string): string | undefined {
  const path = resolve(clariceCycleDir(cycle, baseDir), "sends", "cells", "campaigns-summary.json");
  const entries = readCampaignEntriesOrThrow(path);
  if (!entries) return undefined;
  return resolveWinningSubjectByStrictPlurality(entries, path);
}

/**
 * Resolve o assunto vencedor a partir de `{ciclo}/segments/group-campaigns.json`
 * (escrito por `clarice-schedule-group.ts --create`, ver `CampaignEntry.subject`
 * em `clarice-schedule-group.ts`) — o fluxo `--group` NUNCA escreve em
 * `campaigns-summary.json` (#4783, achado ao vivo 260808: ciclo `2607-08`
 * montado inteiro via `--group` abortava toda rodada de `/diaria-clarice-novos`
 * pedindo `--subject` explícito). Vencedor por pluralidade estrita — ver
 * `resolveWinningSubjectByStrictPlurality`. JSON corrompido/shape inesperado
 * LANÇA — ver `readCampaignEntriesOrThrow`.
 *
 * `baseDir` opcional — ver docstring de `resolveSubjectFromCampaignsSummary`.
 */
export function resolveSubjectFromGroupCampaigns(cycle: string, baseDir?: string): string | undefined {
  const path = resolve(clariceSegmentsDir(cycle, baseDir), "group-campaigns.json");
  const entries = readCampaignEntriesOrThrow(path);
  if (!entries) return undefined;
  return resolveWinningSubjectByStrictPlurality(entries, path);
}

/**
 * Resolve o assunto do ciclo com a PRECEDÊNCIA correta entre os dois fluxos
 * de envio (#4783): `campaigns-summary.json` (pipeline canônico multi-bloco,
 * `clarice-schedule-sends.ts --create`) vence quando existir e tiver
 * `subject` — o fallback pra `group-campaigns.json` (fluxo `--group`,
 * `clarice-schedule-group.ts --create`) só entra quando o primeiro está
 * ausente/incompleto. Único ponto usado por `resolveLatestMonthlyCycleDeps`
 * (produção) — mantém as duas funções de leitura acima testáveis/chamáveis
 * isoladamente.
 *
 * 1ª onda de ciclo novo (#14732): sem nenhum envio ainda, os dois arquivos
 * acima não existem e o ciclo ficava "assunto desconhecido" — o envio
 * diário pausava como "ciclo ainda não pronto" até alguém semear
 * `campaigns-summary.json` à mão. Último recurso: o assunto escolhido na
 * Etapa 2 do `/diaria-mensal` (`data/monthly/{ciclo}/_internal/02-chosen-subject.txt`,
 * ver `resolveSubjectFromChosenSubject`). Só entra quando o ciclo ainda não
 * tem NENHUMA campanha registrada nos dois arquivos: com campanha registrada,
 * o assunto vem só delas — inclusive o `undefined` do empate A/B/C (#4621),
 * que o fallback não pode desempatar por fora.
 *
 * `baseDir` opcional — ver docstring de `resolveSubjectFromCampaignsSummary`.
 * `opts.monthlyBaseDir` (default `MONTHLY_BASE`) — só pra teste isolar o
 * `data/monthly/` real.
 */
export function resolveSubjectForCycle(
  cycle: string,
  baseDir?: string,
  opts: { monthlyBaseDir?: string } = {},
): string | undefined {
  const summaryPath = resolve(clariceCycleDir(cycle, baseDir), "sends", "cells", "campaigns-summary.json");
  const groupPath = resolve(clariceSegmentsDir(cycle, baseDir), "group-campaigns.json");
  const summary = readCampaignEntriesOrThrow(summaryPath);
  const group = readCampaignEntriesOrThrow(groupPath);
  if ((summary?.length ?? 0) === 0 && (group?.length ?? 0) === 0) {
    return resolveSubjectFromChosenSubject(cycle, opts.monthlyBaseDir);
  }
  return resolveSubjectFromCampaignsSummary(cycle, baseDir) ?? resolveSubjectFromGroupCampaigns(cycle, baseDir);
}

/**
 * Assunto escolhido para o ciclo na Etapa 2 do `/diaria-mensal`
 * (`data/monthly/{ciclo}/_internal/02-chosen-subject.txt`, #14732). É
 * específico do ciclo, ao contrário do `data/clarice-abc-state.json`, que é
 * global e pode carregar o assunto de um ciclo anterior (#14710) — por isso
 * é esta a fonte da 1ª onda, não o estado A/B/C. Arquivo ausente ou vazio →
 * `undefined` (o caller mantém o "assunto desconhecido").
 */
export function resolveSubjectFromChosenSubject(cycle: string, monthlyBaseDir: string = MONTHLY_BASE): string | undefined {
  const path = resolve(monthlyBaseDir, cycle, "_internal", "02-chosen-subject.txt");
  if (!existsSync(path)) return undefined;
  const subject = readFileSync(path, "utf8").trim();
  return subject || undefined;
}

export interface MonthlyCycleReadiness {
  cycle: string;
  ready: boolean;
  hasPreview: boolean;
  hasEiaGabarito: boolean;
  subject: string | undefined;
  reasons: string[];
}

/** Dependências injetáveis (teste sem tocar disco real). Produção usa `resolveLatestMonthlyCycleDeps()`. */
export interface ResolveLatestMonthlyCycleDeps {
  /** Lista TODOS os ciclos candidatos (qualquer ordem — a função ordena desc). */
  listCandidateCycles: () => string[];
  hasPreviewWithUnsubscribe: (cycle: string) => boolean;
  hasEiaGabarito: (cycle: string) => boolean;
  resolveSubject: (cycle: string) => string | undefined;
}

export type ResolveLatestMonthlyCycleResult =
  | { cycle: string; subject: string; fallback: boolean; checked: MonthlyCycleReadiness[] }
  | { cycle: null; subject: null; fallback: false; checked: MonthlyCycleReadiness[] };

/**
 * Núcleo PURO (#4347 Etapa 3a) — testável sem disco real via `deps`
 * injetadas. Percorre os ciclos candidatos do MAIOR pro MENOR (string sort
 * desc — `{YYMM}-{MM}` ordena corretamente como string, mesmo padrão de
 * `cohortSendRank`) e devolve o PRIMEIRO que satisfizer as 3 condições
 * (preview pronto + gabarito É IA? + assunto conhecido). `subjectOverride`
 * (equivalente a `--subject` explícito na CLI) vence a resolução automática
 * via `campaigns-summary.json` quando informado.
 *
 * D3 (decisão do editor, #4347): se o ciclo mais recente não estiver pronto,
 * cai no ANTERIOR — nunca aborta por causa disso. `fallback: true` sinaliza
 * que o ciclo escolhido NÃO é o mais recente da lista (pro caller registrar
 * no relatório da rodada, "por quê" escolheu esse ciclo).
 */
export function resolveLatestMonthlyCycle(
  deps: ResolveLatestMonthlyCycleDeps,
  subjectOverride?: string,
): ResolveLatestMonthlyCycleResult {
  const cycles = [...new Set(deps.listCandidateCycles())]
    .filter((c) => isValidMonthlyCycle(c))
    .sort()
    .reverse(); // desc — mais recente primeiro

  const checked: MonthlyCycleReadiness[] = [];
  for (let i = 0; i < cycles.length; i++) {
    const cycle = cycles[i];
    const hasPreview = deps.hasPreviewWithUnsubscribe(cycle);
    const hasEia = deps.hasEiaGabarito(cycle);
    const subject = (subjectOverride && subjectOverride.trim()) || deps.resolveSubject(cycle);
    const reasons: string[] = [];
    if (!hasPreview) reasons.push("cloudflare-preview.html ausente/vazio/sem {{ unsubscribe }}");
    if (!hasEia) reasons.push("gabarito É IA? não gravado");
    if (!subject) reasons.push("assunto desconhecido (sem --subject, sem campanha prévia em campaigns-summary.json, group-campaigns.json sem vencedor por pluralidade estrita, e — ciclo sem campanha — sem _internal/02-chosen-subject.txt)");
    const ready = hasPreview && hasEia && !!subject;
    checked.push({ cycle, ready, hasPreview, hasEiaGabarito: hasEia, subject, reasons });
    if (ready) {
      return { cycle, subject: subject as string, fallback: i > 0, checked };
    }
  }
  return { cycle: null, subject: null, fallback: false, checked };
}

/** Dependências de PRODUÇÃO (disco real) — lista `data/monthly/*` como candidatos. */
export function resolveLatestMonthlyCycleDeps(): ResolveLatestMonthlyCycleDeps {
  return {
    listCandidateCycles: () => {
      if (!existsSync(MONTHLY_BASE)) return [];
      return readdirSync(MONTHLY_BASE).filter((d) => {
        try {
          return statSync(resolve(MONTHLY_BASE, d)).isDirectory();
        } catch {
          return false;
        }
      });
    },
    hasPreviewWithUnsubscribe: hasReadyPreviewHtml,
    hasEiaGabarito: hasEiaGabarito,
    resolveSubject: resolveSubjectForCycle,
  };
}

/** Atalho de produção — `resolveLatestMonthlyCycle` com as deps reais do disco. */
export function resolveLatestMonthlyCycleFromDisk(subjectOverride?: string): ResolveLatestMonthlyCycleResult {
  return resolveLatestMonthlyCycle(resolveLatestMonthlyCycleDeps(), subjectOverride);
}

// ── Guard de atividade real do ciclo (#4621) ───────────────────────────────
//
// Achado ao vivo 260804: `resolveLatestMonthlyCycle` caiu (D3, fallback
// legítimo por design) do ciclo corrente `2607-08` pro ciclo `2605-06` — o
// digest de MAIO (conteúdo do ciclo `2605-06`), ~2 meses desatualizado — porque `2607-08` não tinha
// entrada em `campaigns-summary.json` (os envios reais daquele ciclo foram
// montados via `clarice-build-segment.ts --group`/`clarice-schedule-group.ts
// --group`, que nunca escrevem nesse arquivo, ver clarice-paths.ts). O
// fallback em si (D3) segue correto quando o ciclo mais recente genuinamente
// não está pronto — o problema é fallback **silencioso** demais pra trás
// quando existe evidência independente (atividade real em
// data/clarice-subscribers/) de que um ciclo mais recente já está em uso.
//
// Defesa em profundidade (#4621, combinação dos itens 2+3 do achado):
//   1. `mostRecentActiveClariceCycle` — sinal independente de "ciclo em uso",
//      via presença de arquivos em data/clarice-subscribers/{cycle}/.
//   2. `evaluateClariceActivityGuard` — compara o fallback escolhido contra
//      esse sinal: diverge (nota auditável sempre) e, se a distância for
//      MAIOR que 1 ciclo mensal, BLOQUEIA (exige --subject explícito) em vez
//      de aceitar silenciosamente.

/**
 * Distância em MESES entre dois ciclos, pelo mês de CONTEÚDO (`{YYMM}` — os
 * 4 primeiros dígitos do rótulo). Ex: `cycleMonthDistance("2605-06",
 * "2607-08")` → 2 (maio → julho). Pure. Assume-se ciclo válido (`isValidCycle`)
 * — caller é responsável por filtrar antes.
 */
export function cycleMonthDistance(cycleA: string, cycleB: string): number {
  const ordinal = (c: string): number => {
    const yymm = cycleToYymm(c);
    const yy = Number(yymm.slice(0, 2));
    const mm = Number(yymm.slice(2, 4));
    return yy * 12 + mm;
  };
  return Math.abs(ordinal(cycleA) - ordinal(cycleB));
}

/** Dependências injetáveis do sinal de atividade Clarice (teste sem tocar disco real). */
export interface ClariceActivityDeps {
  /** Lista TODOS os ciclos com pasta em data/clarice-subscribers/ (qualquer ordem). */
  listCyclesWithClariceDir: () => string[];
  /** Ciclo tem QUALQUER arquivo dentro da pasta (não só criada vazia). */
  cycleHasActivity: (cycle: string) => boolean;
  /**
   * Erros de IO acumulados durante a varredura (EBUSY/EPERM/EACCES do lock
   * do Google Drive, p.ex.) — não-vazio significa que `false`/`[]` retornado
   * pelas duas funções acima pode ser "não consegui ler", não "genuinamente
   * sem atividade" (#4621 follow-up — silent-failure-hunter). Opcional: só
   * as deps de produção (`clariceActivityDepsFromDisk`) e fixtures de teste
   * que queiram exercitar esse caminho precisam prover.
   */
  ioErrors?: () => string[];
}

/** Deps de PRODUÇÃO (disco real) do sinal de atividade Clarice. */
export function clariceActivityDepsFromDisk(): ClariceActivityDeps {
  const errors: string[] = [];
  const collect = (msg: string): void => {
    console.error(`⚠️  ${msg}`);
    errors.push(msg);
  };
  return {
    listCyclesWithClariceDir: () => listClariceCycleDirs(undefined, collect),
    cycleHasActivity: (c) => cycleHasClariceActivity(c, undefined, collect),
    ioErrors: () => errors,
  };
}

/**
 * Ciclo MAIS RECENTE (string sort desc — mesmo critério de
 * `resolveLatestMonthlyCycle`) com atividade real registrada em
 * `data/clarice-subscribers/`. `undefined` se nenhum ciclo tiver atividade.
 */
export function mostRecentActiveClariceCycle(deps: ClariceActivityDeps): string | undefined {
  const active = [...new Set(deps.listCyclesWithClariceDir())]
    .filter((c) => isValidMonthlyCycle(c) && deps.cycleHasActivity(c))
    .sort()
    .reverse();
  return active[0];
}

/** Resultado do guard — sempre computável, mesmo quando nada diverge/bloqueia. */
export interface ActivityGuardResult {
  /** Ciclo mais recente com atividade real (undefined = sem sinal, ou fallback=false — guard não avalia). */
  activeCycle: string | undefined;
  /** `activeCycle` definido e diferente do ciclo resolvido. */
  diverges: boolean;
  /** Distância em meses entre o ciclo resolvido e `activeCycle` (undefined se `activeCycle` indefinido). */
  distance: number | undefined;
  /** `diverges` + distância > 1 ciclo + sem `--subject` explícito — caller deve abortar. */
  blocked: boolean;
  /** Mensagem pronta pra log/alarme quando `diverges` — rastro auditável mesmo sem bloquear (#4621 item 3). */
  note: string | undefined;
  /**
   * Erros de IO acumulados por `activityDeps` durante esta avaliação (via
   * `ClariceActivityDeps.ioErrors`) — `[]` quando a leitura de disco correu
   * limpa OU quando `fallback` é `false` (guard não avalia). Não-vazio
   * significa que `activeCycle`/`diverges` podem estar incompletos — o
   * caller (ver `clarice-novos-resolve-cycle.ts`) deve tratar como sinal de
   * incerteza distinto de "sem atividade" (#4621 follow-up).
   */
  ioErrors: string[];
}

/**
 * Guard de atividade real (#4621) — só avalia quando `fallback` é `true`
 * (é literalmente "o fallback escolhido" que está sendo auditado; se o
 * ciclo resolvido já é o mais recente candidato, não há nada de suspeito
 * pra checar aqui). Quando `fallback` diverge do ciclo mais recente com
 * atividade em `data/clarice-subscribers/` por MAIS de 1 ciclo mensal,
 * `blocked: true` — o caller deve abortar exigindo `--subject` explícito
 * em vez de aceitar o fallback silenciosamente (item 2). `hasExplicitSubject`
 * destrava o bloqueio (o editor já confirmou conscientemente), mas a `note`
 * de divergência é sempre computada quando `diverges`, pra deixar rastro
 * auditável mesmo nesse caso e no caso "diverge só 1 ciclo, fallback
 * legítimo" (item 3).
 */
export function evaluateClariceActivityGuard(
  resolvedCycle: string,
  fallback: boolean,
  hasExplicitSubject: boolean,
  activityDeps: ClariceActivityDeps,
): ActivityGuardResult {
  if (!fallback) {
    return { activeCycle: undefined, diverges: false, distance: undefined, blocked: false, note: undefined, ioErrors: [] };
  }
  const activeCycle = mostRecentActiveClariceCycle(activityDeps);
  const ioErrors = activityDeps.ioErrors?.() ?? [];
  if (!activeCycle) {
    return { activeCycle: undefined, diverges: false, distance: undefined, blocked: false, note: undefined, ioErrors };
  }
  const distance = cycleMonthDistance(resolvedCycle, activeCycle);
  const diverges = activeCycle !== resolvedCycle;
  const blocked = diverges && distance > 1 && !hasExplicitSubject;
  const note = diverges
    ? `ciclo resolvido por fallback (${resolvedCycle}) diverge do ciclo mais recente com atividade real em ` +
      `data/clarice-subscribers/ (${activeCycle}); distância ${distance} ${distance === 1 ? "mês" : "meses"}`
    : undefined;
  return { activeCycle, diverges, distance, blocked, note, ioErrors };
}

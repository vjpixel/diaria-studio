#!/usr/bin/env node
/**
 * scripts/check-brevo-diaria-guardrail.ts (#4476 item 9 — "Circuit breakers
 * de campanha")
 *
 * Avalia a saúde AGREGADA dos envios da campanha `brevo_diaria` (conta Brevo
 * PRÓPRIA do editor — API key `platform.config.json → brevo_diaria.api_key_env`)
 * contra os mesmos limiares do ramp Clarice (abertura <15%, bounce duro ≥2%,
 * bounce total ≥5%, spam ≥0,1%, unsub ≥3% — ver
 * `scripts/lib/brevo-diaria-guardrail.ts` pro racional completo).
 *
 * **#6793 "Faixa B" item 1 (01/09/2026, decisão do editor): o freio
 * automático foi REMOVIDO.** Até então, se algum breaker de bounce/spam/
 * unsub fosse cruzado, o script PAUSAVA o rollout sozinho (latch em
 * `data/brevo-diaria/guardrail-state.json`, lido por `sync-pending-to-brevo.ts`
 * pra zerar o backfill). `shouldPauseRollout` agora retorna sempre `false` —
 * este script continua avaliando/logando os breaches normalmente (nada aqui
 * ficou cego), só não pausa mais nada sozinho. O latch em si (uma vez
 * `rollout_paused: true` por algum motivo legado/manual) continua
 * funcionando — só a transição automática saiu.
 *
 * ## Diferença deliberada do alarme do ramp Clarice (`clarice-guardrail-alarm.ts`)
 *
 * Aquele alarme espera ~10h pós-envio (`GUARDRAIL_EVAL_WINDOW_MS`) antes de
 * avaliar CADA campanha isoladamente. Este script AGREGA todas as campanhas
 * `sent` da conta (soma bruta, sem janela de maturação) e roda toda vez que é
 * invocado — a issue #4476 pede explicitamente "circuit breakers ... checados
 * TODO DIA — não esperam maturação, a Brevo reporta bounce/spam quase em
 * tempo real" (seção "Rollout em canário"). O motivo da diferença: o alarme
 * Clarice decide se SUSPENDE manualmente 1 envio específico já agendado (por
 * isso precisa nomear "qual" e "até quando"); este script decide se PAUSA um
 * processo contínuo (o backfill) — não há "1 envio" pra nomear, e reagir mais
 * rápido a bounce/spam é estritamente mais seguro (nunca menos) que esperar.
 *
 * ## Alarme de campanha suspensa (#6146)

 * Mecanismo SEPARADO do circuit breaker acima, no mesmo script só porque
 * já roda de 4 em 4h contra esta conta. Detecta campanha em
 * `status=suspended` e manda e-mail — uma vez por id (`selectUnalarmedSuspended`).
 *
 * Existe porque `fetchSentCampaigns` só lista `status=sent`: em 25/08/2026
 * este guardrail rodou 6× reportando `rollout OK` enquanto a campanha da
 * edição estava suspensa e o canal, caído. Ele era estruturalmente incapaz
 * de ver o problema.
 *
 * NÃO mexe no latch `rollout_paused`: suspensão é cota/plataforma, não
 * entregabilidade — pausar o backfill não corrige nada e ainda criaria um
 * segundo estado pro editor despausar à mão.
 *
 * ## Guard de seed blacklisted/inexistente (#8436)
 *
 * DEPOIS do alarme de conta suspensa (#6146) acima — nunca antes (#8516,
 * 20/09/2026) — valida via `GET /v3/contacts/{email}` que
 * `brevo_diaria.test_email` e os `EDITOR_SEED_EMAILS`
 * (`scripts/lib/editor-copy.ts`) não estão `emailBlacklisted` nem ausentes
 * da conta — falha ALTO (`exit(2)`, inclusive em `--dry-run`) se algum
 * estiver. Achado ao vivo (17/09/2026): o `test_email` configurado ficou
 * `emailBlacklisted: true`, quebrando `sendTest` e apagando em silêncio a
 * sonda de inbox placement do Gmail pessoal (ver #8436). A decisão de fundo
 * (trocar o seed vs remover o blacklist) fica com o editor — este guard só
 * recusa prosseguir sem alguém decidir. **#8516:** o `exit(2)` deste guard
 * ficava ANTES do alarme de conta suspensa, e com o seed já blacklisted em
 * produção (o próprio estado que #8436 documenta), o alarme de maior blast
 * radius nunca rodava enquanto a decisão do editor ficasse pendente — o
 * guard foi reordenado para depois, preservando o `exit(2)`.
 *
 * ## Guard de custom field inexistente no Kit (#9663)
 *
 * Primeiro passo de `main()` (fora `--unpause`), ANTES das precondições
 * Brevo e do guard de seed — todos podem `exit(2)` e o guard Kit não depende
 * da Brevo (#9757) —, roda `runKitWorkerFieldsGuard`: todo `KIT_*_FIELD` declarado em
 * `workers/*\/wrangler.toml` precisa existir como custom field no Kit, senão o
 * Kit descarta o valor em silêncio (2xx). Alarma via `notifyEditor`
 * (severidade `acao`, P1). Requer `KIT_API_KEY`: key ausente ou rejeitada
 * pelo Kit (401/403) é erro de CONFIG — loga ERRO e alarma o guard desarmado
 * (#9665/#9670); leitura falhando por rede/5xx/429 loga AVISO e segue. Nunca
 * derruba os outros alarmes deste script.
 * Ver `scripts/check-kit-worker-custom-fields.ts`.
 *
 * ## Compras sem o e-mail de boas-vindas (vjpixel/fluxo-criativo#67)
 *
 * Logo depois do guard do Kit, e pelo mesmo motivo antes dos `exit(2)`, roda
 * `avisarBoasVindasPendentes`: cada compra sem boas-vindas vira issue e e-mail.
 * Requer `HOTMART_VENDAS_TOKEN`. Nunca lança.
 *
 * ## Latch — não despausa sozinho
 *
 * Uma vez pausado, o estado permanece pausado até `--unpause` explícito
 * (tipicamente rodado pelo editor depois de investigar e decidir que é
 * seguro continuar) — ver `applyGuardrailCheck`/`unpauseRollout` em
 * `scripts/lib/brevo-diaria-guardrail.ts`.
 *
 * ## Uso
 *
 *   npx tsx scripts/check-brevo-diaria-guardrail.ts               # avalia + persiste + alarma se NOVA pausa
 *   npx tsx scripts/check-brevo-diaria-guardrail.ts --dry-run      # avalia + imprime, NÃO persiste nem alarma
 *   npx tsx scripts/check-brevo-diaria-guardrail.ts --unpause      # limpa o latch (ação explícita do editor)
 *
 * Env: `platform.config.json → brevo_diaria.api_key_env` (BREVO_DIARIA_API_KEY).
 * Requer `~/.config/diaria/.credentials.json` com o scope `gmail.send` pro alarme (mesmo
 * requisito de `clarice-guardrail-alarm.ts`) — falha ao enviar e-mail é
 * best-effort (loga, não aborta o script — o estado já foi persistido, o
 * dado mais importante).
 *
 * Como o resto deste canal (#4266/#4476), `--push` real contra a Brevo nunca
 * rodou ao vivo nesta unidade (guard de publicação, `context/overnight-dispatch-rules.md`
 * #1) — validado só via testes com fetch mockado.
 */
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { hasFlag, isMainModule, applyCliAction, type CliSpec } from "./lib/cli-args.ts";
import { brevoGet } from "./lib/brevo-client.ts";
import { notifyEditor } from "./lib/editor-notify.ts";
import { EDITOR_SEED_EMAILS } from "./lib/editor-copy.ts";
import { runKitWorkerFieldsGuard } from "./lib/kit-worker-custom-fields-guard.ts"; // #9663
import { avisarBoasVindasPendentes } from "./lib/boas-vindas-pendentes.ts";
import { kitWorkerFieldsGuardProdDeps } from "./check-kit-worker-custom-fields.ts"; // #9663
import {
  evaluateBrevoDiariaRolloutGuardrail,
  describeBreaches,
  readRolloutGuardrailState,
  writeRolloutGuardrailState,
  applyGuardrailCheck,
  unpauseRollout,
  selectUnalarmedSuspended,
  checkSeedEmailsBlacklisted,
  describeSeedBlacklistFailures,
  resolveSeedEmailsToCheck,
  type CampaignGuardrailInput,
  type RolloutGuardrailState,
} from "./lib/brevo-diaria-guardrail.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLATFORM_CONFIG_PATH = resolve(ROOT, "platform.config.json");

interface BrevoDiariaConfig {
  api_key_env: string;
  test_email?: string;
  /** #8436: seeds cujo blacklist na conta Brevo da diária é deliberado (ex: Gmail
   * pessoal — o editor já recebe pelo Kit). Isentos da checagem do guard. */
  seed_deliberately_blacklisted?: string[];
}
interface PlatformConfig {
  brevo_diaria?: BrevoDiariaConfig;
}

/** #6799: erro tipado pra config corrompida — permite ao caller (`main()`)
 * tratar como falha controlada (log claro + exit(2)) em vez de deixar o
 * `SyntaxError` cru do `JSON.parse` propagar como exceção não-tratada. */
export class PlatformConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlatformConfigError";
  }
}

/**
 * Pura o suficiente pra testar isoladamente (I/O só de leitura local).
 *
 * #6799: as 3 execuções de 30/08/2026 morreram com um `SyntaxError` não-
 * tratado bem aqui — `JSON.parse(readFileSync(...))` sem try/catch era o
 * único ponto do fluxo principal deste script capaz de crashar até
 * `process.exitCode=1` (linha final do módulo) com um stack trace opaco.
 * `platform.config.json` é config ESSENCIAL (diferente do latch em
 * `guardrail-state.json`, que tem um "estado vazio" seguro pra fail-soft) —
 * não há como continuar sem ela, então a correção não é mascarar o erro,
 * é convertê-lo num diagnóstico claro e catchable.
 */
export function loadPlatformConfig(path: string): PlatformConfig {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PlatformConfig;
  } catch (e) {
    throw new PlatformConfigError(
      `${path} não parseia como JSON válido (${(e as Error).message}) — ` +
        "config corrompida ou escrita parcial (git conflict marker, save interrompido). " +
        "Não é seguro prosseguir sem config válida.",
    );
  }
}

interface BrevoCampaignListItem {
  id: number;
  name: string;
}
interface BrevoCampaignsListResponse {
  campaigns?: BrevoCampaignListItem[];
}
interface BrevoCampaignDetail {
  id: number;
  name: string;
  sentDate?: string | null;
  statistics?: { globalStats?: Record<string, number> };
}

/** I/O — todas as campanhas `sent` da conta (não filtra por lista — a conta
 * inteira é dedicada a `brevo_diaria`, mesma premissa de `clarice-guardrail-alarm.ts`
 * pra `brevo_monthly`). */
async function fetchSentCampaigns(apiKey: string): Promise<BrevoCampaignListItem[]> {
  const { body } = await brevoGet(apiKey, "/emailCampaigns?status=sent&limit=50&sort=desc");
  return (body as BrevoCampaignsListResponse)?.campaigns ?? [];
}

interface SuspendedCampaign {
  id: number;
  name: string;
  scheduledAt?: string | null;
}

/**
 * I/O — campanhas em `suspended` (#6146).
 *
 * `fetchSentCampaigns` acima só enxerga `status=sent`, e é por isso que a
 * suspensão da edição 260825 passou ~12h sem nenhum alarme: uma campanha
 * suspensa NUNCA entra naquela lista, então o guardrail rodou 6 vezes no dia
 * reportando "rollout OK" enquanto o canal estava caído. Uma campanha só vai
 * pra `suspended` por ação da plataforma (falta de cota, revisão antifraude)
 * ou do editor no painel — em nenhum dos casos ela se recupera sozinha.
 */
async function fetchSuspendedCampaigns(
  apiKey: string,
  log: (msg: string) => void,
): Promise<SuspendedCampaign[]> {
  const { body } = await brevoGet(apiKey, "/emailCampaigns?status=suspended&limit=50&sort=desc");
  const campaigns = (body as { campaigns?: SuspendedCampaign[] })?.campaigns;
  // `?? []` aqui seria o bug do #6146 de novo, um nível acima: "não consegui
  // ler" viraria "não há campanha suspensa", e o alarme nunca dispararia.
  // `brevoGet` devolve `{status: 404, body: {}}` SEM lançar, então um 404 ou
  // uma troca de contrato chegariam exatamente assim. Leitura ilegível é
  // erro — mesma regra de `fetchTransactionalRequests`.
  if (!Array.isArray(campaigns)) {
    throw new Error(
      "GET /emailCampaigns?status=suspended não devolveu `campaigns` como array " +
        `(recebido: ${JSON.stringify(campaigns)}) — lista de campanhas suspensas ilegível.`,
    );
  }
  const usable = campaigns.filter((c) => typeof c?.id === "number");
  if (usable.length !== campaigns.length) {
    log(
      `AVISO: ${campaigns.length - usable.length} entrada(s) de campanha suspensa sem \`id\` numérico, ` +
        "ignorada(s) — resposta parcialmente malformada da Brevo.",
    );
  }
  return usable;
}

/**
 * Alarme de campanha suspensa. Separado do alarme de circuit breaker
 * (que reporta entregabilidade) porque a ação do editor é outra: aqui não
 * há o que despausar, há uma campanha que não saiu e uma cota a investigar.
 */
async function alarmSuspendedCampaigns(
  fresh: number[],
  all: SuspendedCampaign[],
  log: (msg: string) => void,
): Promise<void> {
  const byId = new Map(all.map((c) => [c.id, c]));
  const subject = `[diar.ia.br] Campanha Brevo SUSPENSA — ${fresh.length} campanha(s) não enviada(s)`;
  const body = [
    "A Brevo marcou como `suspended` campanha(s) do canal diária que estavam agendadas.",
    "Campanha suspensa NÃO envia e NÃO se recupera sozinha:",
    "",
    ...fresh.map((id) => {
      const c = byId.get(id);
      return `- #${id} "${c?.name ?? "(sem nome)"}" (agendada para: ${c?.scheduledAt ?? "?"})`;
    }),
    "",
    "A Brevo suspende por mais de um motivo — cota da conta esgotada, revisão",
    "antifraude, ou ação manual no painel. Checar o painel se o consumo abaixo",
    "estiver normal.",
    "",
    "Hipótese a descartar primeiro (foi a causa em 260825, #6146): o plano free tem",
    "UM balde de 300 e-mails/dia compartilhado entre transacional e marketing — um",
    "pico de transacional consome a cota e a campanha morre suspensa no horário.",
    "",
    "Investigar o consumo do dia:",
    "",
    "  curl -H \"api-key: $BREVO_DIARIA_API_KEY\" \\",
    "    'https://api.brevo.com/v3/smtp/statistics/aggregatedReport?startDate=AAAA-MM-DD&endDate=AAAA-MM-DD'",
    "",
    `(alarme automático — checagem rodou em ${new Date().toISOString()})`,
  ].join("\n");
  // #7960: migrado de sendGmailMessage direto pro portão notifyEditor —
  // severidade "urgente" (Brevo suspensa, envio em risco): e-mail só na
  // criação da issue, sob `email_policy: "urgent_only"`.
  const result = await notifyEditor(
    { check: "check-brevo-diaria-guardrail-suspended", fingerprint: fresh.join(","), severity: "urgente", subject, body },
    { cwd: ROOT },
  );
  if (result.issue?.action === "failed") {
    throw new Error(`ensureAlarmIssue falhou: ${result.issue.error}`);
  }
  log(`campanha(s) suspensa(s) ${fresh.join(", ")} — alarme registrado (issue #${result.issue?.issueNumber ?? "?"}).`);
}

async function fetchCampaignStats(apiKey: string, id: number): Promise<CampaignGuardrailInput | null> {
  const { status, body } = await brevoGet(apiKey, `/emailCampaigns/${id}?statistics=globalStats`);
  if (status === 404) return null;
  const detail = body as BrevoCampaignDetail;
  const gs = detail.statistics?.globalStats;
  if (!gs || !detail.sentDate) return null;
  return {
    id: detail.id,
    name: detail.name,
    sentDate: detail.sentDate,
    sent: gs.sent ?? 0,
    delivered: gs.delivered ?? 0,
    uniqueViews: gs.uniqueViews ?? 0,
    unsubscriptions: gs.unsubscriptions ?? 0,
    complaints: gs.complaints ?? 0,
    hardBounces: gs.hardBounces ?? 0,
    softBounces: gs.softBounces ?? 0,
  };
}

export interface SuspendedCampaignsDeps {
  fetchSuspended: () => Promise<SuspendedCampaign[]>;
  readState: () => RolloutGuardrailState;
  writeState: (state: RolloutGuardrailState) => void;
  alarm: (fresh: number[], all: SuspendedCampaign[]) => Promise<void>;
  isDryRun: boolean;
  log: (msg: string) => void;
}

/**
 * Detecta e alarma campanhas suspensas (#6146). Extraída de `main()` com
 * deps injetáveis porque a ordem aqui é o comportamento inteiro — e ordem
 * errada custa um alarme perdido, que é o bug original.
 *
 * Regra que não pode mudar: persistir o dedup SÓ depois do e-mail sair.
 * Gravar antes e falhar o envio marcaria o id como "já alarmado" e a
 * campanha suspensa nunca mais geraria alarme. Alarme repetido é barato;
 * alarme engolido é o #6146 se repetindo.
 */
export async function handleSuspendedCampaigns(deps: SuspendedCampaignsDeps): Promise<void> {
  const suspended = await deps.fetchSuspended();
  if (suspended.length === 0) return;

  const { fresh, next } = selectUnalarmedSuspended(
    deps.readState(),
    suspended.map((c) => c.id),
  );
  if (fresh.length === 0) {
    deps.log(`${suspended.length} campanha(s) suspensa(s) na conta — todas já alarmadas, sem novo e-mail.`);
    return;
  }
  if (deps.isDryRun) {
    deps.log(`--dry-run: alarmaria ${fresh.length} campanha(s) suspensa(s) nova(s): ${fresh.join(", ")} — NÃO persiste.`);
    return;
  }
  try {
    await deps.alarm(fresh, suspended);
    deps.writeState(next);
  } catch (e) {
    // Não persiste o dedup — a próxima rodada (4h) tenta de novo.
    deps.log(`AVISO: falha ao alarmar campanha(s) suspensa(s) ${fresh.join(", ")}: ${(e as Error).message}`);
  }
}

const CLI_SPEC: CliSpec = {
  script: "scripts/check-brevo-diaria-guardrail.ts",
  booleans: ["dry-run", "unpause"],
  usage: [
    "uso: npx tsx scripts/check-brevo-diaria-guardrail.ts [--dry-run] [--unpause] [--help | -h]",
    "Sem --dry-run persiste o estado e alarma; --unpause limpa a pausa do rollout.",
  ].join("\n"),
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const exit = applyCliAction(argv, CLI_SPEC);
  if (exit !== null) {
    process.exitCode = exit;
    return;
  }
  loadProjectEnv(ROOT);
  const isDryRun = hasFlag(argv, "dry-run");
  const doUnpause = hasFlag(argv, "unpause");
  const log = (msg: string) => process.stderr.write(`[check-brevo-diaria-guardrail] ${msg}\n`);

  if (doUnpause) {
    if (isDryRun) {
      log("--dry-run + --unpause: imprimiria o unpause, NÃO grava.");
      return;
    }
    const state = readRolloutGuardrailState(undefined, log);
    const next = unpauseRollout(state, new Date());
    writeRolloutGuardrailState(next);
    log(`rollout despausado explicitamente (estava pausado desde: ${state.paused_at ?? "nunca"}).`);
    return;
  }

  // #9663: `KIT_*_FIELD` dos workers apontando pra custom field inexistente no
  // Kit — o Kit descarta a chave em silêncio (2xx sem gravar), então o worker
  // `reativar` passou uma semana sem medir `confirmou_via`. Aqui (e não num
  // script à parte sem agendamento) pra ficar ARMADO na task de 4 em 4h.
  // #9757: ANTES de TODAS as precondições Brevo (config, `brevo_diaria`,
  // `BREVO_DIARIA_API_KEY`) — o guard não depende de nada da Brevo, e cada uma
  // delas faz `exit(2)`; com o guard depois delas, uma key Brevo sumida
  // desligava em silêncio a vigilância do Kit (mesma classe do #8516).
  // Nunca lança: key Kit ausente ou 401/403 viram ERRO + alarme de guard
  // desarmado (#9665/#9670); falha transitória (rede/5xx/429) vira AVISO; em
  // todos os casos o resto segue.
  await runKitWorkerFieldsGuard(kitWorkerFieldsGuardProdDeps(isDryRun, log));

  await avisarBoasVindasPendentes({
    token: process.env.HOTMART_VENDAS_TOKEN,
    baseUrl: process.env.HOTMART_VENDAS_BASE_URL,
    notify: async (achado) => {
      const r = await notifyEditor(achado, { cwd: ROOT });
      if (r.issue?.action === "failed") throw new Error(`ensureAlarmIssue falhou: ${r.issue.error}`);
      if (r.emailError) throw new Error(`e-mail falhou: ${r.emailError}`);
    },
    isDryRun,
    log,
  });

  let platformConfig: PlatformConfig;
  try {
    platformConfig = loadPlatformConfig(PLATFORM_CONFIG_PATH);
  } catch (e) {
    log(`ERRO: ${(e as Error).message}`);
    process.exit(2);
  }
  const brevoDiaria = platformConfig.brevo_diaria;
  if (!brevoDiaria) {
    log("ERRO: brevo_diaria não configurado em platform.config.json.");
    process.exit(2);
  }
  const apiKey = process.env[brevoDiaria!.api_key_env];
  if (!apiKey) {
    log(`ERRO: ${brevoDiaria!.api_key_env} não definido no ambiente.`);
    process.exit(2);
  }

  // #6146: ANTES da avaliação de entregabilidade, e independente dela — o
  // fluxo abaixo tem early-returns (`evaluation === null`) que pulariam esta
  // checagem se ela viesse depois. #8516: também colocado ANTES do guard de
  // seed blacklisted (#8436) abaixo — este é o alarme de maior blast radius
  // (conta inteira suspensa) e não pode ficar mascarado atrás de um
  // `exit(2)` de precondição de seed enquanto a decisão editorial do #8436
  // (trocar o seed vs. remover o blacklist) estiver pendente.
  await handleSuspendedCampaigns({
    fetchSuspended: () => fetchSuspendedCampaigns(apiKey!, log),
    readState: () => readRolloutGuardrailState(undefined, log),
    writeState: (st) => writeRolloutGuardrailState(st),
    alarm: (fresh, all) => alarmSuspendedCampaigns(fresh, all, log),
    isDryRun,
    log,
  });

  // #8436: seed blacklisted/inexistente quebra o caminho de teste
  // (`--send-test`) e a sonda de inbox placement em silêncio, sem nenhum
  // sinal hoje. Falha ALTO (não warning), inclusive em --dry-run: é uma
  // precondição de config/conta, não uma decisão de persistência que o
  // --dry-run deva pular. #8516: posicionado DEPOIS da checagem de conta
  // suspensa acima (nunca antes) — do contrário, enquanto o seed estiver
  // blacklisted (estado real de produção, #8436), o `exit(2)` abaixo
  // impediria o alarme de conta suspensa de rodar a cada execução.
  const { toCheck: seedEmails, exempt: exemptSeeds } = resolveSeedEmailsToCheck(
    brevoDiaria!.test_email,
    EDITOR_SEED_EMAILS,
    Array.isArray(brevoDiaria!.seed_deliberately_blacklisted)
      ? brevoDiaria!.seed_deliberately_blacklisted.filter((e): e is string => typeof e === "string")
      : [],
  );
  if (exemptSeeds.length > 0) {
    log(`seed(s) isento(s) de blacklist por decisão do editor (#8436): ${exemptSeeds.join(", ")} — consequência aceita: a sonda de inbox placement desse(s) endereço(s) fica cega na conta da diária`);
  }
  // Review #8565: seed isento continua consultado — só o estado "blacklisted"
  // é tolerado; contato ausente (404) ou erro seguem acusando.
  const allSeedResults = await checkSeedEmailsBlacklisted([...seedEmails, ...exemptSeeds], (email) =>
    brevoGet(apiKey!, `/contacts/${encodeURIComponent(email)}`),
  );
  const exemptLower = new Set(exemptSeeds.map((e) => e.trim().toLowerCase()));
  const seedResults = allSeedResults.filter(
    (r) => !(exemptLower.has(r.email.trim().toLowerCase()) && r.status === "blacklisted"),
  );
  const seedFailures = describeSeedBlacklistFailures(seedResults);
  if (seedFailures.length > 0) {
    log("ERRO: seed(s) de teste/QA indisponíveis na conta Brevo da diária (#8436):");
    for (const f of seedFailures) log(`  - ${f}`);
    log(
      "Seed indisponível (#8436): trocar o seed afetado em platform.config.json → " +
        "brevo_diaria.test_email/scripts/lib/editor-copy.ts, OU remover o blacklist na Brevo, OU declarar o endereço em brevo_diaria.seed_deliberately_blacklisted se o blacklist for deliberado. " +
        "Este script não decide isso sozinho — só recusa prosseguir com um seed cego.",
    );
    process.exit(2);
  }

  const campaignList = await fetchSentCampaigns(apiKey!);
  const stats: CampaignGuardrailInput[] = [];
  for (const item of campaignList) {
    const s = await fetchCampaignStats(apiKey!, item.id);
    if (s) stats.push(s);
  }
  log(`${stats.length} de ${campaignList.length} campanha(s) enviada(s) com stats disponíveis.`);

  // #4476 self-review: lê o estado ANTES de avaliar, pra passar `unpaused_at`
  // como corte (`sentAfter`) — sem isso, um recheck logo após `--unpause`
  // reavaliava o mesmo agregado que causou a pausa e re-pausava sozinho,
  // sobrepondo a decisão do editor em silêncio (ver "Janela de agregação
  // pós-unpause" em scripts/lib/brevo-diaria-guardrail.ts).
  const stateBefore = readRolloutGuardrailState(undefined, log);
  const evaluation = evaluateBrevoDiariaRolloutGuardrail(stats, undefined, stateBefore.unpaused_at);

  if (evaluation === null) {
    const reason = stateBefore.unpaused_at
      ? `nenhuma campanha enviada desde o unpause em ${stateBefore.unpaused_at} ainda — aguardando dado NOVO pra reavaliar (não re-pausa sobre dado antigo)`
      : "nenhuma campanha com dado suficiente ainda";
    log(`${reason} — sem avaliação possível (nunca pausa/despausa por ausência de dado).`);
    if (!isDryRun) writeRolloutGuardrailState(applyGuardrailCheck(stateBefore, null, new Date()));
    return;
  }

  const { result } = evaluation;
  // #6799 (sinal saturado): `anyBreach` inclui `openBreach`, que
  // `shouldPauseRollout` deliberadamente NUNCA usa pra pausar (cohort fria
  // de reativação — abertura baixa é esperada/informativa, não fracasso,
  // ver docstring de `shouldPauseRollout`). Nas 130 execuções investigadas
  // na issue, `anyBreach=true` em 130/130 mas `rollout OK, sem pausa` em
  // 130/130 também — o log ANTIGO só mostrava `anyBreach`, então parecia
  // (incorretamente) que o guardrail nunca detectava nada real. Não é um
  // limiar mal calibrado: é a abertura (sempre abaixo de 15% numa base fria
  // de 7+ meses, por desenho) dominando um agregado que soma TODAS as
  // campanhas já enviadas desde sempre — o sinal que de fato pausaria
  // (bounce/spam/unsub) segue limpo, só não aparecia destacado no log.
  //
  // #6793 (review PR #6889, achado P1 confiança alta): `pauseWorthyBreach`
  // era `shouldPauseRollout(result)`, mas desde o item 1 dessa issue essa
  // função é sempre `false` — usá-la aqui faria o log rotular QUALQUER
  // breach real (bounce/spam/unsub) como "só abertura — informativo, nunca
  // pausa sozinha", que é falso e contradiz o próprio racional deste
  // arquivo ("nada aqui ficou cego"). `nonOpenBreach` computa a mesma
  // condição ORIGINAL diretamente dos breach flags (independente de
  // shouldPauseRollout, que não serve mais pra essa distinção) — segue
  // sendo o mesmo sinal de sempre ("existe breach de bounce/spam/unsub"),
  // só não é mais chamado de "pause-worthy" porque nada pausa mais.
  const nonOpenBreach = result.bounceBreach || result.spamBreach || result.unsubBreach;
  log(
    `agregado de ${evaluation.campaignCount} campanha(s): anyBreach=${result.anyBreach} ` +
      `nonOpenBreach=${nonOpenBreach}` +
      (result.anyBreach && !nonOpenBreach
        ? " (só abertura — informativo, cohort fria, nunca pausava sozinha mesmo antes do #6793)"
        : "") +
      ` (abertura ${result.openRatePct.toFixed(1)}%, bounce hard ${result.hardBounceRatePct.toFixed(2)}%/total ${result.bounceRatePct.toFixed(2)}%, ` +
      `unsub ${result.unsubRatePct.toFixed(2)}%, spam ${result.spamRatePct.toFixed(3)}%)`,
  );

  const stateAfter = applyGuardrailCheck(stateBefore, evaluation, new Date());
  const newlyPaused = stateAfter.rollout_paused && !stateBefore.rollout_paused;

  if (isDryRun) {
    log(`--dry-run: NÃO persiste. rollout_paused seria=${stateAfter.rollout_paused}` + (newlyPaused ? " (NOVA pausa)" : ""));
    if (result.anyBreach) log(`breaches: ${describeBreaches(result).join("; ")}`);
    return;
  }

  writeRolloutGuardrailState(stateAfter);

  if (newlyPaused) {
    const breaches = describeBreaches(result);
    const subject = "[diar.ia.br] Rollout do canal Brevo Pending PAUSADO — circuit breaker furado";
    const body = [
      "O rollout do canal Brevo (segmento Pending, #4476) foi PAUSADO automaticamente:",
      "",
      ...breaches.map((b) => `- ${b}`),
      "",
      "O backfill contínuo (sync-pending-to-brevo.ts) NÃO vai ingerir novos contatos até você",
      "investigar e rodar:",
      "",
      "  npx tsx scripts/check-brevo-diaria-guardrail.ts --unpause",
      "",
      `(alarme automático — avaliação rodou em ${new Date().toISOString()})`,
    ].join("\n");
    try {
      // #7960: migrado de sendGmailMessage direto pro portão notifyEditor —
      // severidade "urgente" (rollout pausado, envio em risco): e-mail só na
      // criação da issue, sob `email_policy: "urgent_only"`.
      const result = await notifyEditor(
        {
          check: "check-brevo-diaria-guardrail-rollout-paused",
          fingerprint: stateAfter.paused_at ?? "pausado",
          severity: "urgente",
          subject,
          body,
        },
        { cwd: ROOT },
      );
      if (result.issue?.action === "failed") throw new Error(result.issue.error);
      log(`rollout PAUSADO — alarme registrado (issue #${result.issue?.issueNumber ?? "?"}).`);
    } catch (e) {
      // #738-adjacent: falha no alarme nunca deve mascarar que o estado já
      // foi persistido pausado (o dado mais importante já está salvo) —
      // best-effort, loga e segue.
      log(`AVISO: rollout PAUSADO, mas falha ao registrar alarme: ${(e as Error).message}`);
    }
  } else if (stateAfter.rollout_paused) {
    log(`rollout permanece pausado desde ${stateAfter.paused_at} — sem novo alarme (idempotente).`);
  } else {
    log("rollout OK, sem pausa.");
  }
}

if (isMainModule(import.meta.url)) {
  // #4745: process.exitCode em vez de process.exit() — este catch roda DEPOIS
  // de awaits de rede (fetchSentCampaigns/fetchCampaignStats/sendGmailMessage),
  // o cenário exato da classe UV_HANDLE_CLOSING no Windows (#1401/#4638/#4651/
  // #4653): process.exit() força o shutdown do libuv antes dos sockets
  // keep-alive do fetch fecharem. process.exitCode deixa o event loop drenar
  // sozinho. Os guards pré-await (linhas acima) continuam com process.exit(2)
  // de propósito — nenhum fetch rodou ainda nesses pontos.
  main().catch((e) => {
    console.error("[check-brevo-diaria-guardrail] erro:", e);
    process.exitCode = 1;
  });
}

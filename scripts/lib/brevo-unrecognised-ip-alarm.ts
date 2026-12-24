/**
 * scripts/lib/brevo-unrecognised-ip-alarm.ts (#6137)
 *
 * Companion module de `brevo-client.ts` — que se declara PROPOSITALMENTE
 * "sem estado" na própria docstring — pra detectar o 401 "unrecognised IP"
 * da Brevo (bloqueio de allowlist de IP por CONTA) e emitir um achado
 * estruturado via `alarm-issues.ts` (mesmo padrão do #5339,
 * `clarice-guardrail-alarm.ts`).
 *
 * Origem: incidente #6124/#6132 (24-25/08/2026) — a Brevo passou a rejeitar
 * o IP do `300` na conta Clarice, e ninguém percebeu por ~26h porque o
 * sinal (401 com mensagem autoexplicativa, incluindo o próprio IP bloqueado
 * e a URL da allowlist) nunca virou um achado nomeado — só 4 units systemd
 * falhando em silêncio, e `Diaria-Systemd-Failed-Units-Alarm` reportando a
 * causa de uma falha ANTERIOR já superada (estado observado na criação da
 * issue, nunca recapturado — #6034).
 *
 * ─── Ponto de instrumentação ────────────────────────────────────────────────
 *
 * `brevo-client.ts` tem DOIS caminhos de `fetch` reais: `brevoRawFetch`
 * (usado por `brevoPost`/`brevoPut`/`brevoGetCampaign`/`brevoGetList`/
 * `brevoListAllLists`/`brevoListAllFolders`/`brevoSendNow`) e `brevoGet`
 * (usado por `fetchCampaignsByStatus`/`fetchDraftCampaigns`/
 * `fetchQueuedCampaignListIds`/`fetchSentCampaignListIds` — E diretamente
 * por `clarice-guardrail-alarm.ts`, um dos 4 units afetados pelo incidente
 * de origem). A issue #6137 nomeia só `brevoRawFetch` como ponto único, mas
 * isso deixaria `brevoGet` — e o próprio guardrail-alarm — fora de
 * cobertura; os dois pontos chamam `maybeReportUnrecognisedIp` abaixo.
 *
 * ─── Dedup (#6137 "não alarma em loop") ─────────────────────────────────────
 *
 *  - EM PROCESSO: `reportedInProcess` (Set module-level) evita re-acionar a
 *    reconciliação (que spawna `gh`, um processo real) mais de 1x por
 *    fingerprint (conta+IP) na mesma execução — sem isto, um script que
 *    repete N chamadas Brevo até esgotar retries dispararia N round-trips a
 *    `gh` pro MESMO achado.
 *  - ENTRE EXECUÇÕES: `alarm-issues.ts` já garante 1 issue por fingerprint
 *    (reusa via cache local + marcador no corpo, nunca duplica — ver
 *    docstring de `ensureAlarmIssue` lá).
 *
 * `family: "estado"` (não "evento"): a condição É re-checável — quando o
 * editor autoriza o IP na Brevo, o 401 para de reproduzir e o mecanismo de
 * streak de `alarm-issues.ts` fecha a issue sozinho (diferente de um
 * achado ancorado a um ID imutável que nunca é reavaliado, como campanha
 * enviada em `clarice-guardrail-alarm.ts`).
 *
 * ─── IP nunca vai à issue (#16482) ─────────────────────────────────────────
 *
 * O repositório é público: título, corpo e fingerprint levam só a quantidade e
 * o HMAC com chave (`privateHmac`, `POLL_SECRET`; hash simples de IPv4 se
 * reverte por força bruta). Sem a chave, só a quantidade, e o fingerprint vira
 * `conta:ip`: 1 issue aberta por conta, reusando a que já houver (inclusive uma
 * criada com a chave, #16599). Os valores saem no log local. Entrada antiga
 * (`conta:{IP}`) é reconhecida por `legacyFingerprints`.
 *
 * Limite aceito (#16599): o marcador `conta:ip` fica no corpo da issue para
 * sempre e não diz qual endereço a abriu. Com a chave de volta, todo endereço
 * sem entrada própria no estado local o reconhece (`legacyFingerprints`) e cai
 * nela, mesmo depois de outro já a ter reusado; se estiver fechada e for a que
 * a busca acha, é reaberta. A ação do editor (autorizar os IPs do log) é a
 * mesma.
 *
 * Relatar um bloqueio reconcilia só a entrada do próprio achado (#16697): as
 * outras, da mesma conta ou não, ficam intactas, e só a resposta normal da
 * conta (`maybeReconcileResolvedFindings`) as avança. Pelo marcador antigo, duas
 * entradas podem apontar para a mesma issue: a resposta normal avança as duas, e
 * a de streak mais antigo pode fechar a issue antes (o bloqueio seguinte
 * reabre).
 *
 * ─── Seam de teste ───────────────────────────────────────────────────────
 *
 * `brevoRawFetch`/`brevoGet` chamam `maybeReportUnrecognisedIp` sem thread
 * de opções (mantendo `brevo-client.ts` "sem estado" — a config de I/O vive
 * só aqui). Um teste que exercite o caminho via `brevoPost`/`brevoGet`
 * precisa: (a) nunca deixar `gh` real ser spawnado, (b) nunca deixar
 * `resolveHostOutboundIps` bater na rede real (ipify) durante `npm test`.
 * `__setUnrecognisedIpAlarmTestOverrides`/`__resetUnrecognisedIpAlarmTestOverrides`
 * resolvem os dois — NUNCA usados em produção (sem override, os defaults
 * reais valem fora de contexto de teste).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./atomic-write.ts";
import { spawnGhSync } from "./shared/gh-run.ts";
import { privateHmac } from "./shared/email-mask.ts";
import { isTestSuite, testSuiteRefusalMessage } from "./test-context-guard.ts";
import {
  alarmIssueStateKey,
  applyAlarmReconciliation,
  emptyAlarmIssuesState,
  type AlarmFinding,
  type AlarmIssuesState,
  type GhRunFn,
} from "./alarm-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** `data/` é gitignored (junction do Google Drive) — mesma convenção do resto do
 * projeto (ex: `clarice-guardrail-alarm-issues.json`). */
export const DEFAULT_ALARM_ISSUES_STATE_PATH = resolve(ROOT, "data/brevo-unrecognised-ip-alarm-issues.json");

/** URL citada na mensagem da issue — "prontos pra colar" (critério da #6137). */
export const AUTHORISED_IPS_URL = "https://app.brevo.com/security/authorised_ips";

export const CHECK = "brevo-unrecognised-ip";

/** Igual ao usado por `clarice-guardrail-alarm.ts` — 2 execuções consecutivas
 * sem o achado fecha a issue sozinha. */
const CLOSE_ALARM_ISSUE_AFTER_RUNS = 2;

/**
 * #6156 (fleet review do #6137) — P1: `spawnSync("gh", ...)` é bloqueante e
 * `brevo-client.ts` roda dentro do `Diaria-Studio-Server`, um processo Node
 * de vida longa; `GH_SPAWN_TIMEOUT_MS` (10s, default do resto do projeto,
 * `shared/gh-run.ts`) por chamada — e uma reconciliação pode disparar mais
 * de uma chamada `gh` (`issue list`/`create`/`comment`/`close`) — travaria
 * TODAS as rotas HTTP concorrentes do Studio por até ~10-40s.
 *
 * Não existe hoje no repo uma variante assíncrona de `gh` (grep por
 * `execFile`/`promisify(exec)`/`spawn(` não plantonou nenhuma) e
 * `applyAlarmReconciliation`/`GhRunFn` são inteiramente síncronos — usados
 * por 9+ outros alarmes (`alarm-issues.ts`). Reescrever essa cadeia pra
 * assíncrona é um refactor de escopo muito maior (afeta todo consumidor de
 * `alarm-issues.ts`) — fora do escopo desta correção pontual.
 *
 * Mitigação de menor escopo adotada aqui (documentada, não elimina o stall
 * por completo): (1) teto de spawn REDUZIDO só pra este caminho — 3s em vez
 * de 10s, ainda generoso pra latência normal do `gh` mas limita o pior caso
 * por chamada; (2) do lado de `brevo-client.ts`, as duas chamadas viram
 * fire-and-forget/`setImmediate` (nunca `await`ada nem executada inline no
 * meio do fetch) — não atrasa o caller original nem sua propagação de erro,
 * e dá ao event loop uma chance de processar I/O pendente antes do
 * `spawnSync` rodar. O bloqueio em si (spawnSync é síncrono por natureza)
 * só desaparece de fato com um `child_process.spawn` assíncrono — trade-off
 * aceito nesta correção porque o achado só dispara numa condição RARA (401
 * de allowlist), não em tráfego de rotina, e o teto reduzido bound o pior
 * caso a uma janela bem menor.
 */
const BREVO_ALARM_GH_TIMEOUT_MS = 3_000;
const scopedGhRun: GhRunFn = (args, cwd) => {
  // #16711: gh não é Node; a barreira de rede da suíte não o alcança.
  if (isTestSuite()) {
    const message = testSuiteRefusalMessage(`gh ${args.join(" ")}`);
    console.error(`[brevo-unrecognised-ip-alarm] ${message}`);
    return { status: 1, stdout: "", stderr: message };
  }
  return spawnGhSync(args, cwd, BREVO_ALARM_GH_TIMEOUT_MS);
};

// ─── Detecção (pura) ────────────────────────────────────────────────────────

/** Formato observado ao vivo (#6124): "...using an unrecognised IP address
 * 2001:db8:aaaa:bbbb:cccc:dddd:eeee:1111. If you performed..." — casa IPv4 e
 * IPv6 (dígitos hex + ':' + '.'). */
const UNRECOGNISED_IP_RE = /unrecognised IP address\s+([0-9a-fA-F:.]+)/i;

/** Pura — extrai o IP citado no corpo do 401, `null` se o corpo não for
 * dessa classe de erro (qualquer outro 401 — key inválida/revogada — não
 * deve virar este achado). */
export function parseUnrecognisedIpBody(bodyText: string | null | undefined): string | null {
  if (!bodyText) return null;
  const match = bodyText.match(UNRECOGNISED_IP_RE);
  if (!match) return null;
  // A classe de caracteres do regex inclui '.' (necessário pra IPv4) e por
  // isso também casa o ponto final da frase da Brevo ("...1111. If you
  // performed...") quando o IP é o último token antes da pontuação — um
  // IPv4/IPv6 nunca termina com '.', então remover 1 trailing '.' é sempre
  // seguro (nunca corta um octeto de verdade).
  return match[1].replace(/\.$/, "");
}

/** #6156 (fleet review do #6137) P3 — union literal das 3 únicas saídas de
 * `resolveBrevoAccountLabel`, em vez de `string` livre. Fecha a lacuna que
 * deixava `buildUnrecognisedIpFinding` montar `BREVO_DESCONHECIDA_API_KEY`
 * (env var que nunca existe) pro caso `"desconhecida"` — ver
 * `ACCOUNT_API_KEY_ENV_VAR` abaixo, que agora amarra cada valor conhecido ao
 * seu env var (ou `null` quando não há um). */
export type BrevoAccountLabel = "clarice" | "diaria" | "desconhecida";

/**
 * Pura — #6156 P2: só respostas que genuinamente PROVAM que a conta+IP
 * atual passaram pela allowlist da Brevo devem avançar o "tick" de
 * auto-close (`maybeReconcileResolvedFindings`). 401 nunca (é o próprio
 * bloqueio, tratado à parte). 429 (rate limit) e 5xx (erro do servidor)
 * NÃO provam nada sobre a allowlist — só que a chamada não foi rejeitada
 * POR ESSA razão específica; um IP ainda bloqueado pode perfeitamente
 * receber 429/500 em vez de 401 (proxy/CDN na frente, downtime parcial),
 * e tratar isso como "resolvido" fecharia prematuramente uma issue que
 * documenta um incidente em andamento.
 */
export function provesIpAllowlisted(status: number): boolean {
  return status !== 401 && status !== 429 && status < 500;
}

/** Pura — resolve qual conta Brevo (`clarice`/`diaria`) corresponde à
 * `apiKey` usada na chamada, comparando contra as duas envs conhecidas do
 * projeto. `"desconhecida"` se nenhuma bater (key custom/futura conta) —
 * nunca lança, o achado ainda é útil sem o rótulo de conta certeiro. */
export function resolveBrevoAccountLabel(
  apiKey: string,
  env: NodeJS.ProcessEnv = process.env,
): BrevoAccountLabel {
  if (apiKey && env.BREVO_CLARICE_API_KEY && apiKey === env.BREVO_CLARICE_API_KEY) return "clarice";
  if (apiKey && env.BREVO_DIARIA_API_KEY && apiKey === env.BREVO_DIARIA_API_KEY) return "diaria";
  return "desconhecida";
}

/** #6156 P3 — lookup explícito por `BrevoAccountLabel`, exaustivo por
 * construção (TS recusa um valor que não bata com a union). `null` pra
 * `"desconhecida"`: não há env var pra citar nesse caso, então o comando
 * "pronto pra colar" da issue omite essa linha em vez de interpolar um nome
 * de env var que nunca existe (`BREVO_DESCONHECIDA_API_KEY`). */
const ACCOUNT_API_KEY_ENV_VAR: Record<BrevoAccountLabel, string | null> = {
  clarice: "BREVO_CLARICE_API_KEY",
  diaria: "BREVO_DIARIA_API_KEY",
  desconhecida: null,
};

export interface UnrecognisedIpFindingParams {
  account: BrevoAccountLabel;
  ip: string;
  endpoint: string;
  timestamp: Date;
  hostIPv4: string | null;
  hostIPv6: string | null;
  env?: NodeJS.ProcessEnv;
}

/** Referência do IP que pode ir à issue: HMAC com chave, `null` sem a chave. */
function ipRef(ip: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return privateHmac("brevo-ip", ip.toLowerCase(), env)?.slice(0, 16) ?? null;
}

export function unrecognisedIpFingerprint(account: BrevoAccountLabel, ip: string, env: NodeJS.ProcessEnv = process.env): string {
  const ref = ipRef(ip, env);
  return ref ? `${account}:ip-${ref}` : `${account}:ip`;
}

/** Pura — monta o `AlarmFinding` completo. `fingerprint` é conta + HMAC do IP
 * (critério explícito da #6137: "dedup por fingerprint (conta + IP)") —
 * então um MESMO IP bloqueado gera 1 issue só, não importa quantas chamadas
 * falharam nem de qual script/unit vieram. */
export function buildUnrecognisedIpFinding(params: UnrecognisedIpFindingParams): AlarmFinding {
  const { account, ip, endpoint, timestamp, hostIPv4, hostIPv6 } = params;
  const env = params.env ?? process.env;
  const fingerprint = unrecognisedIpFingerprint(account, ip, env);
  const comRef = (ips: readonly string[]) => {
    const refs = ips.map((i) => ipRef(i, env)).filter((r) => r !== null);
    return `${ips.length}${refs.length ? ` (HMAC: ${refs.join(", ")})` : ""}`;
  };
  const tsIso = timestamp.toISOString();
  const envVar = ACCOUNT_API_KEY_ENV_VAR[account];
  // #6156 P3 — só monta o comando "pronto pra colar" quando a conta foi
  // resolvida pra um env var real; pra "desconhecida" (key custom/futura
  // conta) não há env var pra citar, então a linha vira instrução manual em
  // vez de interpolar `BREVO_DESCONHECIDA_API_KEY` (nunca existe).
  const confirmLine = envVar
    ? "     `npx tsx -e 'const r=await fetch(\"https://api.brevo.com/v3/account\"," +
      `{headers:{"api-key":process.env.${envVar}!}}); console.log(r.status)'\``
    : "     (conta não identificada — confirme manualmente com a key certa antes de fechar)";
  const body = [
    "Achado automático de `scripts/lib/brevo-client.ts` (#6137) — 401 da Brevo",
    'com corpo "unrecognised IP" (bloqueio de allowlist de IP por CONTA).',
    "",
    `Conta Brevo: ${account}`,
    `IPs citados pela própria resposta: ${comRef([ip])}`,
    `Endpoint: ${endpoint}`,
    `Timestamp: ${tsIso}`,
    "",
    `IPs de saída do host resolvidos: ${comRef([hostIPv4, hostIPv6].filter((i) => i !== null))}`,
    "",
    "Os endereços não entram nesta issue (repositório público, #16482). Estão no",
    "log local da máquina que rodou a chamada: procure por",
    "`[brevo-unrecognised-ip-alarm] IP bloqueado` (journal da unit ou terminal).",
    ...(ipRef(ip, env) === null
      ? [
          "",
          "Sem `POLL_SECRET` não há como distinguir endereços: esta issue vale para a",
          "conta inteira, e outro endereço bloqueado pode cair nela, inclusive depois",
          "que a chave voltar. Confira no log local todos os IPs antes de fechar.",
        ]
      : []),
    "",
    "Ação (só o editor pode — exige navegador logado na conta Brevo correta,",
    "não há endpoint de API pra gerenciar a allowlist):",
    "",
    `  1. Abrir ${AUTHORISED_IPS_URL} logado na conta ${account}.`,
    "  2. Autorizar o IP bloqueado e os de saída (IPv4 e IPv6) do log local:",
    "     uma chamada seguinte pode sair pelo outro protocolo.",
    "  3. Confirmar com uma leitura real antes de fechar:",
    confirmLine,
    "",
    "Esta issue é criada automaticamente pelo alarme #6137 — achado de ESTADO",
    "(re-checável, #5553): quando o IP for autorizado, o 401 para de reproduzir",
    "e a issue se auto-fecha sozinha em execuções consecutivas sem o achado.",
  ].join("\n");
  return {
    check: CHECK,
    fingerprint,
    legacyFingerprints: [...new Set([`${account}:${ip}`, `${account}:ip`])].filter((f) => f !== fingerprint),
    family: "estado",
    ...(ipRef(ip, env) === null ? { openFingerprintPrefix: `${account}:` } : {}),
    title: `[diar.ia.br] Brevo bloqueou 1 IP da conta ${account} (401 unrecognised IP)`,
    body,
    labels: ["bug"],
    // #6124 (causa original) foi P1 — bloqueio de allowlist paralisa TODA
    // chamada de API da conta afetada, não é degradação parcial.
    priority: "P1",
  };
}

// ─── Resolução dos IPs de saída do host (best-effort, fail-soft) ───────────

/**
 * Consulta ipify (free tier, sem key — zero custo recorrente) pra descobrir
 * os IPs de saída do host — IPv4 via `api.ipify.org`, IPv6 via
 * `api6.ipify.org` (só responde se o host tiver rota IPv6 de fato; sem ela,
 * timeout/erro -> `null`, nunca lançado). As duas chamadas rodam em
 * paralelo com timeout curto (`timeoutMs`, default 5s) — este é um extra
 * best-effort pro corpo da issue, nunca deve atrasar a chamada Brevo real
 * que originou a detecção por mais que o necessário.
 */
export async function resolveHostOutboundIps(
  fetchFn: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<{ ipv4: string | null; ipv6: string | null }> {
  const fetchOne = async (url: string): Promise<string | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, { signal: controller.signal });
      if (!res.ok) return null;
      const text = (await res.text()).trim();
      return text.length > 0 ? text : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const [ipv4, ipv6] = await Promise.all([
    fetchOne("https://api.ipify.org"),
    fetchOne("https://api6.ipify.org"),
  ]);
  return { ipv4, ipv6 };
}

// ─── Estado local (cache do mecanismo genérico de alarm-issues.ts) ─────────

export function loadUnrecognisedIpAlarmState(
  path: string = DEFAULT_ALARM_ISSUES_STATE_PATH,
): AlarmIssuesState {
  if (!existsSync(path)) return emptyAlarmIssuesState();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as AlarmIssuesState;
    return emptyAlarmIssuesState();
  } catch {
    return emptyAlarmIssuesState();
  }
}

export function saveUnrecognisedIpAlarmState(
  state: AlarmIssuesState,
  path: string = DEFAULT_ALARM_ISSUES_STATE_PATH,
): void {
  writeFileAtomic(path, JSON.stringify(state, null, 2) + "\n");
}

export interface ReportUnrecognisedIpOptions {
  cwd?: string;
  run?: GhRunFn;
  statePath?: string;
  closeAfterRuns?: number;
}

/** #16599 — sem a chave, passa o achado para o fingerprint da entrada ABERTA da
 * mesma conta no estado local, se houver (senão vale o marcador, ver
 * `openFingerprintPrefix`). */
function adoptOpenEntry(finding: AlarmFinding, state: AlarmIssuesState): AlarmFinding {
  if (!finding.openFingerprintPrefix) return finding;
  const prefix = `${CHECK}:${finding.openFingerprintPrefix}`;
  const open = Object.keys(state).filter((key) => key.startsWith(prefix) && !state[key].closedAt);
  if (open.length === 0 || open.includes(`${CHECK}:${finding.fingerprint}`)) return finding;
  return { ...finding, fingerprint: open[open.length - 1].slice(CHECK.length + 1) };
}

/** #16697 — a entrada do estado que é do próprio achado (o fingerprint, senão o
 * 1º antigo presente, na ordem de `migrateLegacyStateKeys`). Só ela vai para a
 * reconciliação: o que fica de fora de `pending` contaria como resolvido. */
function ownEntryKey(finding: AlarmFinding, state: AlarmIssuesState): string | undefined {
  return [finding.fingerprint, ...(finding.legacyFingerprints ?? [])]
    .map((fp) => alarmIssueStateKey(finding.check, fp))
    .find((key) => state[key]);
}

/**
 * Reconcilia `finding` contra o estado local (cria/reusa issue via
 * `alarm-issues.ts`) e persiste o próximo estado. Fail-soft (mesma
 * disciplina do resto deste módulo e de `brevo-rate-state.ts`): qualquer
 * erro (disco cheio, `data/` ausente numa sessão cloud, `gh` indisponível) é
 * engolido e logado — nunca deve propagar pra quem chamou (a chamada Brevo
 * real que originou a detecção já aconteceu e não deve ser afetada por uma
 * falha no rastreio do achado).
 */
/**
 * Retorna `true` só se TODO outcome desta chamada teve sucesso (nenhum
 * `action === "failed"`) — #6156 P2: o caller (`maybeReportUnrecognisedIp`)
 * usa este retorno pra só marcar o dedup em-processo APÓS confirmar sucesso
 * (nunca antes, senão uma falha transitória de `gh` no 1º achado silenciaria
 * o fingerprint pro resto da vida do processo — ver `reportedInProcess`).
 */
export function reportUnrecognisedIpFinding(
  finding: AlarmFinding,
  opts: ReportUnrecognisedIpOptions = {},
): boolean {
  const cwd = opts.cwd ?? testOverrides.cwd ?? ROOT;
  const run = opts.run ?? testOverrides.run ?? scopedGhRun;
  const statePath = opts.statePath ?? testOverrides.statePath ?? DEFAULT_ALARM_ISSUES_STATE_PATH;
  const closeAfterRuns = opts.closeAfterRuns ?? CLOSE_ALARM_ISSUE_AFTER_RUNS;
  try {
    const state = loadUnrecognisedIpAlarmState(statePath);
    const adopted = adoptOpenEntry(finding, state);
    const ownKey = ownEntryKey(adopted, state);
    const { [ownKey ?? ""]: own, ...others } = state;
    const { nextState, findingOutcomes } = applyAlarmReconciliation([adopted], ownKey ? { [ownKey]: own } : {}, {
      cwd,
      closeAfterRuns,
      run,
    });
    saveUnrecognisedIpAlarmState({ ...others, ...nextState }, statePath);
    let success = true;
    for (const outcome of findingOutcomes) {
      if (outcome.action === "failed") {
        success = false;
        console.error(
          `[brevo-unrecognised-ip-alarm] issue não criada/reusada (${outcome.fingerprint}): ${outcome.error}`,
        );
      } else {
        console.error(
          `[brevo-unrecognised-ip-alarm] issue #${outcome.issueNumber} (${outcome.action}): ${outcome.url}`,
        );
      }
    }
    return success;
  } catch (e) {
    console.error("[brevo-unrecognised-ip-alarm] reconciliação falhou (fail-soft):", e);
    return false;
  }
}

/**
 * #6137 (auto-close) — chamada pra QUALQUER resposta da `conta` que NÃO seja
 * o 401 "unrecognised IP" (`brevo-client.ts` chama isto no ramo contrário do
 * `maybeReportUnrecognisedIp`). Sem periodicidade própria (este alarme não
 * roda via systemd timer, ao contrário da maioria dos outros alarmes do projeto — a
 * detecção é embutida na chamada real), o mecanismo de streak de
 * `alarm-issues.ts` só reconcilia quando ALGUÉM chama `applyAlarmReconciliation`
 * de novo com o achado ausente de `pending` — sem este complemento, uma
 * issue criada por um bloqueio já corrigido nunca se fecharia sozinha
 * (nenhuma chamada volta a produzir um `AlarmFinding` pra essa conta depois
 * do IP autorizado). Esta função é esse "tick": toda resposta que NÃO é
 * 401-unrecognised-IP prova que a conta+IP atual passaram a allowlist —
 * reconcilia (`pending: []`) só as entries JÁ rastreadas desta `account`
 * (nunca toca entries de outra conta, mesmo que compartilhem o mesmo
 * `check`), avançando o streak/fechando quando aplicável.
 *
 * Fast path sem I/O que EVITE tocar disco/gh não existe mais a partir daqui:
 * `loadUnrecognisedIpAlarmState` já lê o disco (`existsSync`+`readFileSync`)
 * ANTES do check `scopedEntries.length === 0` abaixo — o que o early-return
 * evita é só o I/O EXTRA (`gh`, escrita) quando não há achado rastreado pra
 * esta conta (o caso comum, 99%+ das chamadas). Fail-soft, mesma disciplina
 * do resto do módulo.
 *
 * #6156 P2 — quando um fingerprint desta conta FECHA (streak esgotado),
 * limpa a entrada correspondente de `reportedInProcess` (dedup em-processo):
 * sem isso, se o MESMO IP for bloqueado de novo mais tarde no mesmo
 * processo (padrão do incidente de origem #6124/#6132), `maybeReportUnrecognisedIp`
 * veria o fingerprint ainda marcado como "reportado" e nunca reabriria o
 * alarme — silêncio total apesar do `state.json` estar limpo.
 */
export function maybeReconcileResolvedFindings(
  account: BrevoAccountLabel,
  opts: ReportUnrecognisedIpOptions = {},
): void {
  const cwd = opts.cwd ?? testOverrides.cwd ?? ROOT;
  const run = opts.run ?? testOverrides.run ?? scopedGhRun;
  const statePath = opts.statePath ?? testOverrides.statePath ?? DEFAULT_ALARM_ISSUES_STATE_PATH;
  const closeAfterRuns = opts.closeAfterRuns ?? CLOSE_ALARM_ISSUE_AFTER_RUNS;
  try {
    const state = loadUnrecognisedIpAlarmState(statePath);
    const prefix = `${CHECK}:${account}:`;
    const scopedEntries = Object.entries(state).filter(([key, entry]) => key.startsWith(prefix) && !entry.closedAt);
    if (scopedEntries.length === 0) return; // fast path — nada rastreado pra esta conta, sem I/O extra

    const scopedState: AlarmIssuesState = Object.fromEntries(scopedEntries);
    const { nextState: scopedNext } = applyAlarmReconciliation([], scopedState, { cwd, closeAfterRuns, run });
    saveUnrecognisedIpAlarmState({ ...state, ...scopedNext }, statePath);

    for (const [key, entry] of Object.entries(scopedNext)) {
      if (entry.closedAt && !scopedState[key]?.closedAt) {
        // #16599: sem a chave, o achado foi relatado como `conta:ip` e rastreado
        // sob outro fingerprint. Limpa o dedup da conta inteira.
        for (const fp of reportedInProcess) if (fp.startsWith(`${account}:`)) reportedInProcess.delete(fp);
      }
    }
  } catch (e) {
    console.error("[brevo-unrecognised-ip-alarm] reconciliação de sucesso falhou (fail-soft):", e);
  }
}

// ─── Glue chamado por brevo-client.ts (brevoRawFetch e brevoGet) ──────────

/** Dedup EM PROCESSO — ver docstring do módulo. Marcado só APÓS
 * `reportUnrecognisedIpFinding` confirmar sucesso (#6156 P2 — nunca antes:
 * uma falha transitória de `gh` não deve silenciar o fingerprint pra
 * sempre) e limpo automaticamente por `maybeReconcileResolvedFindings`
 * quando o achado correspondente fecha (reabre a possibilidade de reportar
 * de novo se o MESMO IP for bloqueado outra vez neste mesmo processo).
 * Resetável também via `__resetUnrecognisedIpAlarmTestOverrides` (teste). */
const reportedInProcess = new Set<string>();

/**
 * Chamada por `brevoRawFetch`/`brevoGet` em TODA resposta 401 (o caller
 * decide se o status é 401 antes de chamar — esta função não re-checa).
 * `res` deve ser um `res.clone()` — lê o body via `.text()`, o que consome o
 * stream; o caller precisa do body original intacto pra sua própria
 * mensagem de erro. Nunca lança — qualquer falha (parse, rede do ipify,
 * `gh`) é fail-soft, só loga.
 */
export async function maybeReportUnrecognisedIp(
  url: string,
  apiKey: string,
  res: Response,
): Promise<void> {
  try {
    if (res.status !== 401) return;
    const bodyText = await res.text();
    const ip = parseUnrecognisedIpBody(bodyText);
    if (!ip) return; // 401 de outra causa (key inválida/revogada) — fora de escopo

    const account = resolveBrevoAccountLabel(apiKey);
    const fingerprint = unrecognisedIpFingerprint(account, ip);
    if (reportedInProcess.has(fingerprint)) return;

    const hostIps = testOverrides.hostIps ?? (await resolveHostOutboundIps());
    // Único lugar com os valores: a issue leva só quantidade e HMAC (#16482).
    console.error(
      `[brevo-unrecognised-ip-alarm] IP bloqueado na conta ${account}: ${ip}; ` +
        `saída do host: IPv4 ${hostIps.ipv4 ?? "não resolvido"}, IPv6 ${hostIps.ipv6 ?? "não resolvido"}`,
    );
    const finding = buildUnrecognisedIpFinding({
      account,
      ip,
      endpoint: url,
      timestamp: new Date(),
      hostIPv4: hostIps.ipv4,
      hostIPv6: hostIps.ipv6,
    });
    // #6156 P2 — só marca o dedup em-processo APÓS confirmar sucesso (nunca
    // antes): uma falha transitória de `gh` aqui não deve silenciar
    // permanentemente este fingerprint pro resto da vida do processo (ver
    // docstring de `reportedInProcess` abaixo).
    const reported = reportUnrecognisedIpFinding(finding);
    if (reported) reportedInProcess.add(fingerprint);
  } catch (e) {
    console.error(
      "[brevo-unrecognised-ip-alarm] detecção/relato falhou (fail-soft, chamada Brevo real não afetada):",
      e,
    );
  }
}

// ─── Seam de teste (NUNCA usado em produção) ───────────────────────────────

interface UnrecognisedIpAlarmTestOverrides {
  run?: GhRunFn;
  statePath?: string;
  cwd?: string;
  hostIps?: { ipv4: string | null; ipv6: string | null };
}

let testOverrides: UnrecognisedIpAlarmTestOverrides = {};

/** Só pra teste — injeta `GhRunFn`/statePath/cwd/IPs fixos pra que
 * `maybeReportUnrecognisedIp` (chamado internamente por `brevoRawFetch`/
 * `brevoGet`, sem thread de opções) nunca bata em `gh`/rede reais durante
 * `npm test`. */
export function __setUnrecognisedIpAlarmTestOverrides(overrides: UnrecognisedIpAlarmTestOverrides): void {
  testOverrides = overrides;
}

/** Limpa os overrides de teste E o dedup em-processo (senão um teste
 * seguinte que reuse o mesmo fingerprint veria a chamada pulada por engano). */
export function __resetUnrecognisedIpAlarmTestOverrides(): void {
  testOverrides = {};
  reportedInProcess.clear();
}

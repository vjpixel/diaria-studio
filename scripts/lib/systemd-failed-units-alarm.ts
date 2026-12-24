/**
 * scripts/lib/systemd-failed-units-alarm.ts (#5563 follow-up)
 *
 * Lógica PURA do sweep genérico de units systemd `--user` `diaria-*.service`
 * em estado `failed` — cobre de graça as ~34 tasks do registro
 * (`scripts/lib/scheduled-tasks.ts`), em vez de um alarme artesanal por
 * task (padrão que a própria #5563 identificou como não escalável: o
 * `diaria-edicao-diaria.service` falhou 4x em silêncio porque
 * `systemctl --user list-timers` continua mostrando o timer como saudável
 * mesmo com o service morto — o estado de falha só aparece em
 * `systemctl status <service>`, que ninguém consulta por rotina).
 *
 * **O que cobre nativamente:** qualquer unit `diaria-*.service` cujo último
 * `ExecStart=` saiu com exit != 0 e systemd o marcou `failed` — inclui o
 * caso concreto do #5563 (`spawnSync claude ENOENT`), e generaliza pra
 * qualquer uma das outras ~33 tasks sem precisar de alarme dedicado por
 * task.
 *
 * **O que NÃO cobre (documentado, não é lacuna desta unidade):** um service
 * que nunca chegou a ser DISPARADO pelo timer (ex: timer nunca armado,
 * `systemctl --user enable --now` nunca rodado, ou máquina desligada na
 * hora do disparo) não aparece como `failed` — não há nada pra falhar. Esse
 * caso ("nunca disparou") é estruturalmente diferente de "disparou e
 * falhou" e não dá pra detectar via `--state=failed`; é o motivo de
 * `edicao-diaria-staleness-alarm.ts` (companheiro desta unidade, #5563)
 * continuar existindo como check ESPECÍFICO da task `diaria-edicao-diaria`
 * — o sweep genérico aqui cobre "falhou", o check específico cobre "nunca
 * disparou" via `data/editions/{AAMMDD}/` + `overnight-schedule.log`.
 *
 * **Units fora do prefixo (#14475):** `SYSTEMD_ALARM_EXTRA_UNITS` lista, por
 * nome (exceção: glob estreito `{prefixo}-*`, #16565), as units do `300` que não são deste repo mas que ninguém mais
 * vigia (o `backup-fluxo-criativo.service` ficou `failed` 15 noites seguidas
 * sem alarme). Lista explícita, nunca um glob amplo: um `*.service` pegaria
 * units do sistema/desktop que não são problema do editor.
 *
 * I/O (`systemctl --user list-units <SYSTEMD_ALARM_UNIT_PATTERNS> --state=failed`,
 * SÓ LEITURA — nunca `start`/`stop`/`restart`) fica em
 * `scripts/systemd-failed-units-alarm.ts`.
 */

/** Prioridade da issue aberta pelo alarme para uma unit. */
export type SystemdAlarmUnitPriority = "P1" | "P2" | "P3";

export interface SystemdAlarmExtraUnit {
  /** Nome exato da unit, ou glob estreito `{prefixo}-*.service` (ver `extraAlarmUnit`). */
  unit: string;
  /** Prioridade da issue: units de outro projeto não são P1 da diária. */
  priority: SystemdAlarmUnitPriority;
  /** Por que esta unit é vigiada aqui (vai no corpo da issue). */
  reason: string;
}

/** #14475, #15181 — units fora de `diaria-*` que o sweep também cobre. */
export const SYSTEMD_ALARM_EXTRA_UNITS: readonly SystemdAlarmExtraUnit[] = [
  {
    unit: "backup-fluxo-criativo.service",
    priority: "P3",
    reason:
      "backup do Fluxo Criativo (Neo) para o Google Drive, timer 21:00 BRT no 300; " +
      "projeto externo, sem outro alarme (#14475)",
  },
  {
    unit: "fluxo-anuncios-email.service",
    priority: "P3",
    reason:
      "e-mail diário dos anúncios ativos da Meta (fluxo-criativo, scripts/email-anuncios-ativos.mts), " +
      "timer 11:00 UTC no 300, roda a partir de ~/diaria-studio com o .env e o OAuth do Gmail daqui; " +
      "falha por token da Meta vencido, Hotmart fora ou OAuth revogado ficava sem aviso (#15181)",
  },
  {
    // #16565: glob para o nome da unit no 300 não entrar no repo (e sobreviver a renomeá-la lá).
    unit: "cobranca-*.service",
    priority: "P3",
    reason:
      "cobrança por e-mail a cada 3 dias (script em ~/bin, fora do repo), timer 10:00 BRT no 300; " +
      "falha do OAuth do Gmail ou do gh parava a cobrança sem aviso. Temporária: sai daqui junto com as " +
      "units quando a #13742 e a #13373 fecharem (#16252)",
  },
  // #16569: tarefas únicas do 300, scripts fora do repo. Saem daqui junto com
  // as units depois que a de 05/02/2027 rodar.
  {
    unit: "leitura-anuncios-aula.service",
    priority: "P2",
    reason:
      "leitura única em 01/01/2027 do teste dos anúncios da aula (fluxo-criativo#68); orienta a verba " +
      "a partir de 04/01 e o único aviso de falha é um comentário do próprio editor, sem notificação (#16569)",
  },
  {
    unit: "lembrete-entrevistas.service",
    priority: "P2",
    reason:
      "envio único em 04/01/2027 do último lembrete de entrevista aos leitores (#15700); falha calada " +
      "deixaria o lembrete sem sair (#16569)",
  },
  {
    unit: "leitura-conteudo-autentico.service",
    priority: "P2",
    reason:
      "leitura única em 05/02/2027 do teste de venda do Conteúdo Autêntico (fluxo-criativo#69); " +
      "falha calada deixaria o resultado sem registro (#16569)",
  },
];

/** Padrão das units deste repo. */
export const SYSTEMD_ALARM_DIARIA_PATTERN = "diaria-*.service";

/** Padrões passados ao `systemctl --user list-units` (o glob deste repo + as extras por nome). */
export const SYSTEMD_ALARM_UNIT_PATTERNS: readonly string[] = [
  SYSTEMD_ALARM_DIARIA_PATTERN,
  ...SYSTEMD_ALARM_EXTRA_UNITS.map((u) => u.unit),
];

/** Pure — a entrada de `SYSTEMD_ALARM_EXTRA_UNITS` da unit, ou `null` (unit `diaria-*`). */
export function extraAlarmUnit(
  unitName: string,
  extras: readonly SystemdAlarmExtraUnit[] = SYSTEMD_ALARM_EXTRA_UNITS,
): SystemdAlarmExtraUnit | null {
  return (
    extras.find((u) => {
      const [prefix, suffix] = u.unit.split("*");
      if (suffix === undefined) return u.unit === unitName;
      return unitName.length >= prefix.length + suffix.length && unitName.startsWith(prefix) && unitName.endsWith(suffix);
    }) ?? null
  );
}

/** Pure — prioridade da issue: P1 para `diaria-*` (pipeline), a da lista para as extras. */
export function alarmPriorityForUnit(
  unitName: string,
  extras: readonly SystemdAlarmExtraUnit[] = SYSTEMD_ALARM_EXTRA_UNITS,
): SystemdAlarmUnitPriority {
  return extraAlarmUnit(unitName, extras)?.priority ?? "P1";
}

/** Pure — extrai os nomes de unit da saída de
 * `systemctl --user list-units 'diaria-*.service' --state=failed --plain --no-legend`.
 * Formato de cada linha: `UNIT LOAD ACTIVE SUB DESCRIPTION...` (colunas
 * separadas por espaço/tab) — só a 1ª coluna importa. `--no-legend` remove
 * header/footer ("N loaded units listed."); `--plain` remove os glyphs de
 * árvore (`●`) que às vezes prefixam a linha — mas o parser não assume
 * nenhuma das duas flags, ele tolera glyphs residuais ignorando qualquer
 * token inicial que não termine em `.service`. */
export function parseSystemctlListUnitsFailedOutput(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const tokens = line.split(/\s+/);
      // Tolera um glyph de árvore residual (`●`) como 1º token quando
      // `--plain` não foi honrado por alguma versão do systemd — pega o
      // primeiro token que efetivamente termina em `.service`.
      return tokens.find((t) => t.endsWith(".service")) ?? "";
    })
    .filter((name) => name.length > 0);
}

export type SystemdFailedUnitsVerdict = "ok" | "alarm-failed-units";

export interface SystemdFailedUnitsEvaluation {
  verdict: SystemdFailedUnitsVerdict;
  /** Sempre ordenado — estabiliza comparação de estado (idempotência) e
   * output do e-mail/issue independente da ordem retornada pelo systemctl. */
  failedUnits: string[];
}

/** Pure — `failedUnits` já vem parseado (I/O feito pelo caller). */
export function evaluateSystemdFailedUnits(failedUnits: string[]): SystemdFailedUnitsEvaluation {
  const sorted = [...failedUnits].sort();
  return { verdict: sorted.length > 0 ? "alarm-failed-units" : "ok", failedUnits: sorted };
}

export function isAlarmingVerdict(verdict: SystemdFailedUnitsVerdict): boolean {
  return verdict === "alarm-failed-units";
}

// ---------------------------------------------------------------------------
// Ausência indeterminada (#10062 item 2, ciclo da #9310)
// ---------------------------------------------------------------------------

/**
 * `ActiveState`s em que a unit está EXECUTANDO agora: o timer disparou e
 * limpou o `failed` da execução anterior, mas a execução nova ainda não
 * terminou — sumir da lista `--state=failed` neste instante não diz nada
 * sobre o resultado. Achado ao vivo na #9310: o sweep e a unit
 * `diaria-microsoft-ads-editorial-reasons` rodam no mesmo minuto (13:00Z),
 * o sweep via a unit `activating`, registrava "não reproduz mais", a unit
 * falhava de novo segundos depois e o sweep seguinte a achava `failed` — o
 * ciclo comentar/reabrir nunca fechava. Resolve checando o estado da
 * execução, sem mexer no horário de nenhuma das duas tasks.
 *
 * **`active` fica de FORA de propósito (#10066 review):** as units de task
 * são `Type=oneshot` (`scripts/lib/systemd-units.ts`), e uma oneshot
 * executando fica em `activating`, nunca em `active`. Uma unit `active` é
 * serviço contínuo (Type=simple) que voltou a rodar depois de falhar — isso
 * É a ausência real da falha. Contar `active` como "executando" congelaria
 * a entry pra sempre e a issue de alarme nunca fecharia.
 */
export const RUNNING_ACTIVE_STATES: ReadonlySet<string> = new Set([
  "activating",
  "deactivating",
  "reloading",
]);

/** Extrai `ActiveState` de `systemctl show --property=ActiveState` (`null`
 * se ausente). @pure */
export function parseActiveStateShowOutput(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const m = /^ActiveState=([a-z-]+)\s*$/.exec(line.trim());
    if (m) return m[1]!;
  }
  return null;
}

/**
 * Entre as units RASTREADAS (issue aberta, `closedAt === null`) que sumiram
 * da lista de failed nesta execução, quais estão executando agora — ausência
 * INDETERMINADA, que não pode avançar o streak de fechamento nem gerar o
 * comentário "não reproduz mais". `readActiveState` devolve `null` quando
 * não conseguiu consultar: aí também não conta como ausência (fail-soft na
 * direção de não fechar issue com base em leitura que falhou). @pure
 */
export function indeterminateTrackedUnits(
  trackedOpenUnits: readonly string[],
  failedUnits: readonly string[],
  readActiveState: (unit: string) => string | null,
): string[] {
  const failed = new Set(failedUnits);
  return trackedOpenUnits.filter((unit) => {
    if (failed.has(unit)) return false;
    const active = readActiveState(unit);
    return active === null || RUNNING_ACTIVE_STATES.has(active);
  });
}

// ---------------------------------------------------------------------------
// Campos diagnósticos (#5963) — allowlist FECHADA de `systemctl --user show`
// ---------------------------------------------------------------------------

/**
 * Allowlist FECHADA (#5963) — só estes 6 nomes de propriedade são elegíveis
 * a aparecer no corpo da issue. Todos são enum, inteiro, timestamp ou UUID —
 * nenhum campo de texto livre (nunca `ExecMainStatusText`, stdout/stderr,
 * nem qualquer outra propriedade que `systemctl show` exponha). Repositório
 * é PÚBLICO — a allowlist é a barreira contra vazar dado sensível (resposta
 * de API, e-mail de assinante, token em mensagem de erro) que um texto livre
 * carregaria.
 */
export const UNIT_DIAGNOSTIC_PROPERTIES = [
  "Result",
  "ExecMainStatus",
  "NRestarts",
  "ActiveEnterTimestamp",
  "InactiveEnterTimestamp",
  "InvocationID",
] as const;

export type UnitDiagnosticProperty = (typeof UNIT_DIAGNOSTIC_PROPERTIES)[number];

/** Campos capturados de uma unit — só os que existiam na saída E passaram na
 * validação de forma (2ª barreira). Chave ausente = descartada, nunca
 * incluída com valor vazio/placeholder. */
export type UnitDiagnosticFields = Partial<Record<UnitDiagnosticProperty, string>>;

/** Result= é sempre um destes tokens systemd conhecidos (enum fechado do
 * próprio systemd — `man systemd.exec` §Result). Qualquer outra coisa é
 * saída inesperada e é descartada. */
const KNOWN_RESULT_VALUES = new Set([
  "success",
  "protocol",
  "timeout",
  "exit-code",
  "signal",
  "core-dump",
  "watchdog",
  "start-limit-hit",
  "resources",
  "oom-kill",
]);

/** Formato systemd timestamp — ex: `Sat 2026-08-23 09:00:12 UTC` (ou vazio
 * quando a unit nunca entrou/saiu desse estado). String vazia é uma forma
 * VÁLIDA (systemd usa `""` pra "nunca aconteceu", não omite a chave) — só
 * texto com conteúdo inesperado (não-timestamp) é descartado. */
const SYSTEMD_TIMESTAMP_RE = /^[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)? [A-Za-z0-9+\-:]+$/;

/** UUID v4-ish sem hífen — formato de `InvocationID=` (32 hex chars). */
const INVOCATION_ID_RE = /^[0-9a-f]{32}$/i;

/** Valida a FORMA de um valor contra o que a propriedade permite — 2ª
 * barreira (#5963): mesmo vindo de uma propriedade da allowlist, um valor
 * que não bate o formato esperado é descartado em vez de repassado cego.
 * Protege contra uma versão futura do systemd mudando o formato ou
 * populando a propriedade com algo inesperado. @pure */
export function isValidUnitDiagnosticValue(property: UnitDiagnosticProperty, value: string): boolean {
  switch (property) {
    case "Result":
      return KNOWN_RESULT_VALUES.has(value);
    case "ExecMainStatus":
    case "NRestarts":
      return /^-?\d+$/.test(value);
    case "ActiveEnterTimestamp":
    case "InactiveEnterTimestamp":
      return value === "" || value === "n/a" || SYSTEMD_TIMESTAMP_RE.test(value);
    case "InvocationID":
      // string vazia é válida — unit nunca invocada (ex: carregada mas nunca
      // disparada) não tem invocation id ainda.
      return value === "" || INVOCATION_ID_RE.test(value);
    default:
      return false;
  }
}

/**
 * Parseia a saída de `systemctl --user show <unit> --property={allowlist}`
 * — N linhas `Chave=Valor`. Só chaves na allowlist E com valor validado
 * (`isValidUnitDiagnosticValue`) entram no resultado; tudo mais é
 * descartado silenciosamente (nunca lança — saída inesperada do systemd é
 * esperado ser tolerada, não travar o alarme). @pure
 */
export function parseUnitDiagnosticShowOutput(output: string): UnitDiagnosticFields {
  const result: UnitDiagnosticFields = {};
  const allowlist = new Set<string>(UNIT_DIAGNOSTIC_PROPERTIES);
  for (const line of output.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!allowlist.has(key)) continue;
    const property = key as UnitDiagnosticProperty;
    if (!isValidUnitDiagnosticValue(property, value)) continue;
    result[property] = value;
  }
  return result;
}

/** Formata os campos capturados como tabela markdown — vazio se nenhum
 * campo sobreviveu à validação (caller decide se omite a seção inteira).
 * @pure */
export function formatUnitDiagnosticFieldsTable(fields: UnitDiagnosticFields): string {
  const rows = UNIT_DIAGNOSTIC_PROPERTIES.filter((p) => fields[p] !== undefined).map(
    (p) => `| ${p} | \`${fields[p]}\` |`,
  );
  if (rows.length === 0) return "";
  return ["| Campo | Valor |", "| --- | --- |", ...rows].join("\n");
}

/** Instrução de investigação — usa `InvocationID` quando disponível (journal
 * da execução ESPECÍFICA que falhou, recuperável mesmo depois de outras
 * rodadas); cai pro comando genérico (última execução, pode não ser a que
 * falhou) quando ausente/descartado. @pure */
export function buildUnitInvestigationCommand(unitName: string, fields: UnitDiagnosticFields): string {
  const invocationId = fields.InvocationID;
  if (invocationId) {
    return `journalctl --user _SYSTEMD_INVOCATION_ID=${invocationId}`;
  }
  return `journalctl --user -u ${unitName} -n 50`;
}

// ---------------------------------------------------------------------------
// Correlação de achados simultâneos (#6788) — direção (1) da issue: quando
// múltiplos units falham na MESMA execução do sweep, cada issue individual
// (fingerprint continua sendo por unit — não muda dedup/auto-close) ganha
// uma referência às OUTRAS units falhas naquele momento. Não infere causa
// comum; só torna visível que os achados são simultâneos, pro investigador
// da 1ª issue enxergar as demais sem depender de acaso (achado do #6788: 5
// serviços caídos pela mesma causa viraram issues que nunca se referenciam).
// ---------------------------------------------------------------------------

/**
 * Pure — nota de correlação a incluir no CORPO do finding de `unitName`,
 * listando as OUTRAS units que estavam `failed` na mesma execução do sweep
 * (`allFailedUnits` já inclui `unitName`, filtrado aqui). String vazia
 * quando `unitName` foi a única unit failed (nada a correlacionar) — caller
 * decide se omite a seção inteira, mesmo padrão de
 * `formatUnitDiagnosticFieldsTable`.
 */
export function buildSimultaneousFailuresNote(unitName: string, allFailedUnits: readonly string[]): string {
  const others = allFailedUnits.filter((u) => u !== unitName);
  if (others.length === 0) return "";
  return (
    `**Falhas simultâneas nesta execução:** ${others.length} outra(s) unit(s) também estavam ` +
    "`failed` no mesmo sweep — provável causa comum, investigar em conjunto:\n" +
    others.map((u) => `  - \`${u}\``).join("\n")
  );
}

/**
 * Pure — texto do comentário de cross-link postado em CADA issue já criada
 * pra um achado com siblings simultâneos, uma vez que os números das outras
 * issues são conhecidos (só depois que `ensureAlarmIssue` roda pra todas —
 * a nota em `buildSimultaneousFailuresNote` acima só lista NOMES porque roda
 * antes disso). `siblingIssues` já vem sem a própria unit/issue. String
 * vazia quando não há siblings (caller decide se pula o `gh issue comment`).
 */
export function buildCorrelationComment(
  siblingIssues: readonly { unit: string; issueNumber: number }[],
): string {
  if (siblingIssues.length === 0) return "";
  const lines = siblingIssues.map((s) => `  - #${s.issueNumber} (\`${s.unit}\`)`);
  return (
    "Falhas simultâneas nesta execução do alarme (#6788) — outra(s) unit(s) também " +
    "estavam `failed` no mesmo sweep, provável causa comum:\n" +
    lines.join("\n")
  );
}

// ---------------------------------------------------------------------------
// Idempotência do e-mail — 1 alarme por CONJUNTO de units falhas (reenvia se
// o conjunto mudar: unit nova falhou, ou uma unit saiu do conjunto e outra
// permanece — estado por conjunto em vez de um
// único verdict).
//
// #5978 — dedup por conjunto sozinho NUNCA expirava: enquanto o mesmo
// conjunto de units seguisse `failed`, o e-mail nunca era reenviado, por
// dias (achado ao vivo: rampa Clarice parada ~2 dias com o alarme
// "funcionando" e em silêncio). `ALARM_DEDUP_EXPIRY_MS` adiciona um teto de
// tempo — mesmo com o conjunto IDÊNTICO, decorrida a janela o alarme
// reenvia, pra "parado há N dias" nunca ficar invisível.
// ---------------------------------------------------------------------------

/** Janela de expiração do dedup por conjunto (#5978) — sugestão da issue
 * (6h). Decorrido esse tempo desde o último e-mail enviado pro MESMO
 * conjunto, `shouldSendSystemdFailedUnitsAlarm` reenvia mesmo sem o
 * conjunto ter mudado. */
export const ALARM_DEDUP_EXPIRY_MS = 6 * 60 * 60 * 1000;

export interface SystemdFailedUnitsAlarmState {
  /** `null` = nunca alarmado ainda. Lista SEMPRE ordenada (ver `evaluateSystemdFailedUnits`). */
  lastAlarmedUnits: string[] | null;
  /** ISO timestamp do último e-mail enviado — `null` = nunca alarmado ainda,
   * OU entry persistida antes do #5978 (sem o campo). Em ambos os casos
   * `shouldSendSystemdFailedUnitsAlarm` trata como "expirado" (reenvia),
   * nunca como "recém-alarmado" — mais seguro sub-supressão do que
   * super-supressão pra um alarme de última linha. */
  lastAlarmedAt: string | null;
}

export function emptySystemdFailedUnitsAlarmState(): SystemdFailedUnitsAlarmState {
  return { lastAlarmedUnits: null, lastAlarmedAt: null };
}

function sameUnitSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

/** Pure — `true` se o dedup por conjunto expirou (#5978): `lastAlarmedAt`
 * ausente (nunca gravado, ou state pré-#5978) OU decorrido
 * `ALARM_DEDUP_EXPIRY_MS` desde então. */
function isDedupExpired(lastAlarmedAt: string | null, now: Date): boolean {
  if (lastAlarmedAt === null) return true;
  const elapsedMs = now.getTime() - new Date(lastAlarmedAt).getTime();
  return elapsedMs >= ALARM_DEDUP_EXPIRY_MS;
}

export function shouldSendSystemdFailedUnitsAlarm(
  evaluation: SystemdFailedUnitsEvaluation,
  state: SystemdFailedUnitsAlarmState,
  now: Date = new Date(),
): boolean {
  if (!isAlarmingVerdict(evaluation.verdict)) return false;
  if (state.lastAlarmedUnits === null) return true;
  if (!sameUnitSet(state.lastAlarmedUnits, evaluation.failedUnits)) return true;
  // Conjunto idêntico — só reenvia se a janela de dedup já expirou (#5978).
  return isDedupExpired(state.lastAlarmedAt, now);
}

export function markSystemdFailedUnitsAlarmed(
  failedUnits: string[],
  now: Date = new Date(),
): SystemdFailedUnitsAlarmState {
  return { lastAlarmedUnits: [...failedUnits].sort(), lastAlarmedAt: now.toISOString() };
}

// ---------------------------------------------------------------------------
// E-mail
// ---------------------------------------------------------------------------

export function buildSystemdFailedUnitsAlarmEmail(
  evaluation: SystemdFailedUnitsEvaluation,
  issueLines: string,
): { subject: string; body: string } {
  const list = evaluation.failedUnits.map((u) => `  - ${u}`).join("\n");
  return {
    subject: `⚠️ ${evaluation.failedUnits.length} unit(s) systemd falhando: ${evaluation.failedUnits.join(", ")}`,
    body:
      `${evaluation.failedUnits.length} unit(s) systemd --user vigiadas (${SYSTEMD_ALARM_UNIT_PATTERNS.join(", ")}) estão em estado ` +
      `"failed":\n\n${list}\n\n` +
      `Investigar com \`journalctl --user -u <unit> -n 50\` e \`systemctl --user status <unit>\`. ` +
      `Religar/reiniciar é comando que a sessão com acesso ao \`300\` roda, confere e comenta (#16208); ` +
      `este alarme nunca muta o serviço.\n\n` +
      `Exceção: se a unit envia ou publica (ex.: \`diaria-clarice-novos\` dispara campanha), religar conta ` +
      `como envio: perguntar ao editor antes.\n\n` +
      `Achado automático de \`Diaria-Systemd-Failed-Units-Alarm\` ` +
      `(\`scripts/systemd-failed-units-alarm.ts\`, #5563 follow-up).${issueLines}`,
  };
}

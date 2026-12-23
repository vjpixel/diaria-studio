/**
 * scripts/lib/apoio-overrides.ts (#8820, mecanismo — falta o e-mail real p/
 * ativar a entrada da Fulana Exemplo, ver issue)
 *
 * Override manual de nível de apoio, lido de `data/apoio-overrides.json`
 * (`[{ email, nivel, motivo, desde }]`, #8820/#8863 — movido de
 * `context/apoio-overrides.json` porque a lista contém e-mail de apoiador,
 * dado pessoal que não pode ficar versionado no git; `data/` é gitignored e
 * sincroniza entre máquinas via Google Drive, mesmo padrão do #5227 pras caixas
 * de divulgação em `data/snippets/`), consumido por
 * `resolveDesiredApoioLevels` (`scripts/lib/apoio-nivel-sync.ts`), usado pelo sync
 * do Kit e pelo alarme diário —
 * mesmo shape genérico plataforma-agnóstico que o resto do módulo de apoio
 * (`ApoioNivel` de `./shared/apoio-nivel-types.ts`). Formato/exemplo (sem
 * dado real) continua versionado em `context/apoio-overrides.example.json`.
 *
 * ## Por que existe
 *
 * Hoje `apoio_nivel` no Kit é derivado 100% da base do apoia.se
 * (`computeDesiredApoioLevels` em `lib/apoio-nivel-sync.ts`) — não existe
 * camada de override, então um valor editado à mão direto no Kit é
 * sobrescrito no próximo `--push`. O pedido original (#8820): fixar
 * manualmente que uma pessoa específica (ex: Fulana Exemplo) é de um
 * determinado nível, independente do que o apoia.se reporta — porque o
 * apoio dela não passa (ou não passa ainda) pelo apoia.se.
 *
 * ## Onde plugar (nos dois sync scripts)
 *
 * Aplicar **depois** de `computeDesiredApoioLevels` e **antes** de
 * `diffApoioTags` — override vence o valor derivado do apoia.se:
 *
 *   const desired = computeDesiredApoioLevels(data.contacts, pastSnapshots, currentMonth);
 *   const overrides = loadApoioOverrides(ROOT);
 *   const desiredWithOverrides = applyApoioOverrides(desired, overrides);
 *   const diff = diffApoioTags(desiredWithOverrides, current);
 *
 * ## Guard de blast radius — por que override nunca conta como remoção
 *
 * `evaluateBlastRadiusGuard`/`shouldBlockRemovals` (em
 * `lib/apoio-nivel-sync.ts`) operam sobre `diff.toRemove` — entradas cujo
 * `toLevel` é `null`. Um override sempre atribui um `ApoioNivel` concreto
 * (o schema não aceita `nivel: null`), então `applyApoioOverrides` nunca
 * produz uma entrada com `level: null` — logo nunca entra em `toRemove`, e
 * os dois guards de remoção seguem intocados. Isso vale mesmo quando o
 * override REBAIXA um nível já calculado pelo apoia.se (ex: apoia.se calcula
 * `patrono`, override fixa `apoiador`): ainda é uma troca de faixa
 * (`toApply`), não uma remoção.
 *
 * ## Semântica de "adiciona pra quem não está no apoia.se" (caso a)
 *
 * Se o e-mail do override não casa com nenhum contato em `desired` (pessoa
 * fora da base do apoia.se), `applyApoioOverrides` cria uma entrada
 * SINTÉTICA (`contactId: "override:{email}"`) — ela segue o pipeline normal
 * daí em diante (`diffApoioTags` tenta casar por e-mail contra o estado
 * atual da plataforma, igual a qualquer outro contato).
 *
 * ## Sobrevivência a sync onde a pessoa some do apoia.se (caso b)
 *
 * Como o override é relido do arquivo em TODA execução (nunca depende de um
 * estado anterior persistido), ele se reafirma a cada `--push` — não importa
 * se `data.contacts` (a base do apoia.se) parou de incluir aquele e-mail.
 * Só some se alguém remover a entrada do `data/apoio-overrides.json` ou se a
 * entrada tiver `ate` e a data passar (ver abaixo).
 *
 * ## Expiração opcional: campo `ate` (#16018)
 *
 * `ate` (AAAA-MM-DD) é opcional. Semântica de borda (premissa registrada na PR):
 * `ate` é INCLUSIVO — o override vale durante todo o dia `ate` e está vencido
 * quando a data de hoje em BRT (America/Sao_Paulo) é POSTERIOR a `ate`.
 * `loadApoioOverrides` descarta a entrada vencida e loga um aviso; como o sync e
 * o alarme diário relêem o arquivo em toda execução, a expiração entra sozinha
 * no próximo `--push`. Sem `ate`, o override segue valendo até alguém apagá-lo.
 *
 * ### Quem está fora do apoia.se (#16044)
 *
 * Para quem também é contato do apoia.se, a entrada continua em `desired` com o
 * nível calculado e o `diffApoioTags` troca/remove normalmente. Para quem só
 * existe como entrada sintética, descartar o override fazia a pessoa SUMIR de
 * `desired`, e o diff (que percorre só `desired`) nunca gerava a remoção: o
 * `apoio_nivel` ficava no Kit sem prazo. Por isso `loadApoioOverridesDetailed`
 * devolve também os vencidos, e `diffApoioTags(desired, current, expired)` emite
 * `toRemove` para o e-mail que ainda carrega o nível do override vencido e não
 * está em `desired` por outra via (apoia.se ou outro override vigente).
 * `ate` que não seja uma data AAAA-MM-DD real falha ALTO (nunca ignora o
 * override em silêncio, nem o trata como "sem prazo"): um prazo mal digitado
 * que expirasse errado ou nunca expirasse seria pior que a falha.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type ApoioNivel, isApoioNivel } from "./shared/apoio-nivel-types.ts";

export interface ApoioOverrideEntry {
  /** Normalizado (lowercase/trim) por `loadApoioOverrides`. */
  email: string;
  nivel: ApoioNivel;
  /** Justificativa — nunca vazia (exigido no parse, vira nome de fallback
   *  quando a entrada não casa com nenhum contato conhecido). */
  motivo: string;
  /** Data (livre, ex: "2026-09-25") — registro de auditoria, não usada em
   *  nenhum cálculo (override não expira sozinho). */
  desde: string;
  /** Último dia de vigência, inclusivo (AAAA-MM-DD, validado no parse, #16018).
   *  Ausente = sem prazo. Entrada vencida fica fora de `active`; só aparece em
   *  `expired` de `loadApoioOverridesDetailed`, para o diff gerar a remoção (#16044). */
  ate?: string;
}

/** Shape mínimo que `applyApoioOverrides` precisa de uma entrada "desejada" —
 *  casa estruturalmente com `DesiredApoioLevel` de `lib/apoio-nivel-sync.ts`
 *  sem importar de lá (evita ciclo de módulos ES; ver o mesmo padrão de
 *  reexport documentado naquele arquivo). */
export interface DesiredLevelLike {
  contactId: string;
  contactName: string;
  emails: string[];
  level: ApoioNivel | null;
  unresolved: boolean;
}

export const DEFAULT_APOIO_OVERRIDES_PATH = "data/apoio-overrides.json";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Data de hoje em BRT (AAAA-MM-DD). `Date` de um instante, nunca da string UTC
 *  crua: entre 21h e 00h BRT a data UTC já é a do dia seguinte. */
export function todayBrtIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** true se `ate` é AAAA-MM-DD e um dia de calendário real (2026-02-30 não é). */
function isRealIsoDate(value: string): boolean {
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/**
 * I/O: lê + valida `data/apoio-overrides.json`. Fail-soft na AUSÊNCIA do
 * arquivo (clone fresco, `data/` não montado — devolve `[]`); fail-LOUD em
 * conteúdo malformado (JSON inválido, não-array, entrada sem `email`/`nivel`
 * válido, `ate` que não é data AAAA-MM-DD real) — um override mal escrito que
 * falhasse em silêncio deixaria a pessoa sem a recompensa fixada sem ninguém
 * perceber. Entradas com `ate` vencido (hoje BRT > `ate`) são descartadas com
 * aviso (#16018); `now` existe para o teste fixar o relógio.
 */
export function loadApoioOverrides(
  root: string,
  relativePath: string = DEFAULT_APOIO_OVERRIDES_PATH,
  now: Date = new Date(),
): ApoioOverrideEntry[] {
  return loadApoioOverridesDetailed(root, relativePath, now).active;
}

/** Overrides vigentes + os vencidos (`ate` < hoje BRT), estes só para o sync
 *  poder removê-los do Kit (#16044). Mesmas regras de parse/validação de
 *  `loadApoioOverrides`, que delega aqui. */
export interface LoadedApoioOverrides {
  active: ApoioOverrideEntry[];
  expired: ApoioOverrideEntry[];
}

export function loadApoioOverridesDetailed(
  root: string,
  relativePath: string = DEFAULT_APOIO_OVERRIDES_PATH,
  now: Date = new Date(),
): LoadedApoioOverrides {
  const fullPath = resolve(root, relativePath);
  if (!existsSync(fullPath)) return { active: [], expired: [] };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(fullPath, "utf8"));
  } catch (e) {
    throw new Error(`${relativePath} malformado — não foi possível fazer parse do JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(raw)) {
    throw new Error(`${relativePath} deve ser um array — formato esperado: [{ email, nivel, motivo, desde, ate? }]`);
  }

  const today = todayBrtIso(now);
  const out: ApoioOverrideEntry[] = [];
  const expired: ApoioOverrideEntry[] = [];
  for (const [i, entry] of raw.entries()) {
    if (!entry || typeof entry !== "object") {
      throw new Error(`${relativePath}[${i}] inválida — esperado objeto { email, nivel, motivo, desde }`);
    }
    const rec = entry as Record<string, unknown>;
    const email = typeof rec.email === "string" ? rec.email.trim().toLowerCase() : "";
    const nivel = typeof rec.nivel === "string" ? rec.nivel : "";
    if (!email || !isApoioNivel(nivel)) {
      throw new Error(
        `${relativePath}[${i}] inválida — email não-vazio + nivel válido (amigo|apoiador|mantenedor|patrono) ` +
          `são obrigatórios; recebido: ${JSON.stringify(entry)}`,
      );
    }
    let ate: string | undefined;
    if (rec.ate !== undefined && rec.ate !== null) {
      if (typeof rec.ate !== "string" || !isRealIsoDate(rec.ate)) {
        throw new Error(
          `${relativePath}[${i}] inválida — ate deve ser uma data AAAA-MM-DD real (último dia de vigência, inclusivo); ` +
            `recebido: ${JSON.stringify(rec.ate)}`,
        );
      }
      ate = rec.ate;
    }
    const parsed: ApoioOverrideEntry = {
      email,
      nivel,
      motivo: typeof rec.motivo === "string" ? rec.motivo : "",
      desde: typeof rec.desde === "string" ? rec.desde : "",
      ...(ate !== undefined ? { ate } : {}),
    };
    if (ate !== undefined && today > ate) {
      console.warn(
        `[apoio-overrides] override de ${email} (${nivel}) venceu em ${ate} (hoje ${today} BRT) — ignorado; ` +
          `remova a entrada de ${relativePath}.`,
      );
      expired.push(parsed);
      continue;
    }
    out.push(parsed);
  }
  return { active: out, expired };
}

/**
 * Pure: aplica os overrides sobre o estado DESEJADO calculado do apoia.se —
 * override sempre vence o valor derivado. Duas ações possíveis por entrada
 * de override:
 *
 *   - **Casa** com um contato existente em `desired` (por e-mail, mesma
 *     regra de casamento do resto do módulo): substitui `level` pelo nível
 *     do override, e força `unresolved: false` (um override explícito
 *     resolve qualquer "sem_dados" pendente daquele contato — é justamente
 *     pra isso que ele existe).
 *   - **Não casa** com nenhum contato (pessoa fora da base do apoia.se,
 *     caso (a) do #8820): cria uma entrada sintética
 *     (`contactId: "override:{email}"`), que segue pro diff normalmente.
 *
 * Nunca produz `level: null` — ver docblock do módulo, seção "Guard de
 * blast radius", pro porquê disso importar.
 */
export function applyApoioOverrides<T extends DesiredLevelLike>(
  desired: readonly T[],
  overrides: readonly ApoioOverrideEntry[],
): T[] {
  if (overrides.length === 0) return [...desired];

  const overrideByEmail = new Map(overrides.map((o) => [o.email, o]));
  const matchedEmails = new Set<string>();

  const applied = desired.map((d) => {
    const hitEmail = d.emails.find((e) => overrideByEmail.has(e));
    if (!hitEmail) return d;
    const override = overrideByEmail.get(hitEmail)!;
    matchedEmails.add(hitEmail);
    if (d.level === override.nivel && d.unresolved === false) return d;
    return { ...d, level: override.nivel, unresolved: false };
  });

  const synthetic: T[] = [];
  for (const override of overrides) {
    if (matchedEmails.has(override.email)) continue;
    synthetic.push({
      contactId: `override:${override.email}`,
      contactName: override.motivo || override.email,
      emails: [override.email],
      level: override.nivel,
      unresolved: false,
    } as T);
  }

  return [...applied, ...synthetic];
}

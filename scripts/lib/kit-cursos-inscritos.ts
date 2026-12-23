/**
 * kit-cursos-inscritos.ts (#15273)
 *
 * Lista os inscritos de um form da conta Kit dos CURSOS (account 3035159)
 * pela API v4 (`GET /v4/forms/{id}/subscribers`, chave `KIT_CURSOS_API_KEY`),
 * nunca pelo conector MCP do Kit: o acesso por IA via MCP exige plano pago e
 * recusa (11/12/2026, página de inscritos da aula de 17/12 sem atualizar).
 *
 * Gera o JSON que a página de inscritos consome: nome, e-mail, WhatsApp,
 * data de inscrição no form, origem (UTM + referrer) e estado. A saída tem
 * dado pessoal: vai para o stdout ou para `data/` (fora do git), nunca para
 * arquivo versionado — `resolveInscritosOutPath` recusa caminho dentro do
 * repo fora de `data/`.
 *
 * Campos do form da aula (`workers/site/public/evento/delegueclaude/index.html`):
 * `fields[first_name]`, `email_address`, `fields[whatsapp]` (gravado como
 * `55DDXXXXXXXXX`), `fields[aula]` (turma, #16356) e `referrer` (URL da
 * página, com as UTMs).
 *
 * Consumido por `scripts/list-kit-cursos-inscritos.ts`.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";

import {
  AVISO_TURMA,
  TURMA_SEM_CAMPO,
  extractFormSubscriberUtm,
  loadKitCursosConfig,
  resolveKitCursosApiKey,
  turmaDoInscrito,
  type FormSubscriberUtm,
  type KitCursosConfig,
} from "./kit-cursos-utm.ts";
import { listAllFormSubscribers, type KitSubscriberSummary } from "./kit-subscribers.ts";

/** O que o endpoint de form devolve por inscrito e este módulo lê. */
export type KitFormSubscriber = Pick<KitSubscriberSummary, "email_address" | "state" | "created_at"> & {
  id?: number;
  first_name?: string | null;
  /** Data em que a pessoa entrou NESTE form (o `created_at` é da conta). */
  added_at?: string | null;
  fields?: Record<string, string | null> | null;
  referrer?: string | null;
  referrer_utm_parameters?: KitSubscriberSummary["referrer_utm_parameters"];
};

export interface Inscrito {
  /** Id do inscrito no Kit: chave do mapa do grupo do WhatsApp da aula (#15346). */
  kit_id: number | null;
  nome: string | null;
  email: string;
  whatsapp: string | null;
  /** ISO 8601: `added_at` do form, ou `created_at` quando o Kit não manda. */
  inscrito_em: string | null;
  origem: FormSubscriberUtm & { referrer: string | null };
  /** `active`, `inactive`, `bounced`, `complained`, `cancelled`. */
  estado: string;
  /** Turma: valor de `fields.aula`, ou `sem-campo` (#16356). Ausente em snapshot anterior. */
  turma?: string;
}

export interface InscritosPayload {
  account: "kit-cursos";
  form_id: number;
  label: string;
  fetched_at: string;
  total: number;
  por_estado: Record<string, number>;
  /** Filtro aplicado; `null` = o form inteiro. `total`, `por_estado` e `inscritos` seguem o filtro. */
  turma?: string | null;
  /** Sempre o form inteiro, mesmo com filtro: o que ficou de fora aparece aqui. */
  por_turma?: Record<string, number>;
  aviso_turma?: string;
  inscritos: Inscrito[];
}

function nonEmpty(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s === "" ? null : s;
}

/**
 * Converte um inscrito cru do Kit no formato da página.
 *
 * @pure
 */
export function toInscrito(sub: KitFormSubscriber): Inscrito {
  const fields = sub.fields ?? {};
  return {
    kit_id: typeof sub.id === "number" ? sub.id : null,
    nome: nonEmpty(sub.first_name) ?? nonEmpty(fields.first_name),
    email: sub.email_address,
    whatsapp: nonEmpty(fields.whatsapp),
    inscrito_em: nonEmpty(sub.added_at) ?? nonEmpty(sub.created_at),
    origem: { ...extractFormSubscriberUtm(sub), referrer: nonEmpty(sub.referrer) },
    estado: nonEmpty(sub.state) ?? "unknown",
    turma: turmaDoInscrito(sub),
  };
}

function contar<T>(itens: readonly T[], chave: (i: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of itens) out[chave(i)] = (out[chave(i)] ?? 0) + 1;
  return out;
}

/**
 * Restringe o payload a uma turma, recalculando `total` e `por_estado`;
 * `por_turma` continua o do form inteiro. Item sem `turma` (snapshot anterior
 * ao #16356) é `sem-campo`.
 *
 * @pure
 */
export function filtrarTurma(payload: InscritosPayload, turma: string): InscritosPayload {
  const de = (i: Inscrito): string => i.turma ?? TURMA_SEM_CAMPO;
  const inscritos = payload.inscritos.filter((i) => de(i) === turma);
  return {
    ...payload,
    turma,
    por_turma: payload.por_turma ?? contar(payload.inscritos, de),
    aviso_turma: AVISO_TURMA,
    total: inscritos.length,
    por_estado: contar(inscritos, (i) => i.estado),
    inscritos,
  };
}

/**
 * Monta o payload da página: inscritos em ordem de inscrição (mais antigo
 * primeiro; sem data vai para o fim) e a contagem por estado.
 *
 * @pure dado `fetchedAt`
 */
export function buildInscritosPayload(
  form: { id: number; label: string },
  subs: KitFormSubscriber[],
  fetchedAt: string = new Date().toISOString(),
): InscritosPayload {
  const inscritos = subs.map(toInscrito).sort((a, b) => {
    if (a.inscrito_em === b.inscrito_em) return a.email.localeCompare(b.email);
    if (a.inscrito_em === null) return 1;
    if (b.inscrito_em === null) return -1;
    return a.inscrito_em < b.inscrito_em ? -1 : 1;
  });
  return {
    account: "kit-cursos",
    form_id: form.id,
    label: form.label,
    fetched_at: fetchedAt,
    total: inscritos.length,
    por_estado: contar(inscritos, (i) => i.estado),
    turma: null,
    por_turma: contar(inscritos, (i) => i.turma ?? TURMA_SEM_CAMPO),
    aviso_turma: AVISO_TURMA,
    inscritos,
  };
}

/**
 * Escolhe o form: `--form` explícito (rótulo da config quando ele está em
 * `utm_forms`, senão `form {id}`) ou, sem `--form`, o único form da config.
 * Mais de um form na config sem `--form` é ambíguo e lança.
 *
 * @pure
 */
export function pickForm(cfg: KitCursosConfig, formId?: number): { id: number; label: string } {
  if (formId !== undefined) {
    return cfg.forms.find((f) => f.id === formId) ?? { id: formId, label: `form ${formId}` };
  }
  if (cfg.forms.length === 1) return cfg.forms[0];
  throw new Error(
    `kit_cursos.utm_forms tem ${cfg.forms.length} forms: passe --form ID (${cfg.forms.map((f) => `${f.id} = ${f.label}`).join("; ")})`,
  );
}

/**
 * Valida o destino do `--out`. Dentro do repo, só aceita `data/` (que o
 * `.gitignore` deixa fora do git): a lista tem nome, e-mail e WhatsApp.
 * Fora do repo (scratchpad, /tmp) aceita. Devolve o caminho absoluto.
 *
 * @pure dado `root`
 */
export function resolveInscritosOutPath(out: string, root: string): string {
  const abs = isAbsolute(out) ? out : resolve(root, out);
  const rel = relative(root, abs);
  const dentroDoRepo = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  if (rel === "" || (dentroDoRepo && rel.split(sep)[0] !== "data")) {
    throw new Error(
      `--out ${out}: a lista tem dado pessoal e não pode ir para arquivo versionado. Use um caminho em data/ ou fora do repo.`,
    );
  }
  return abs;
}

/**
 * Lê o form pela API v4 e monta o payload. Lança com mensagem acionável
 * (config inválida, key ausente, erro de API): quem pediu a lista precisa
 * saber que ela não veio, não receber uma lista vazia. Dependências
 * injetáveis para teste.
 */
export async function fetchKitCursosInscritos(
  opts: {
    formId?: number;
    /** `AAAA-MM-DD` ou `sem-campo` (#16356). Omitido: o form inteiro. */
    turma?: string;
    loadConfig?: () => KitCursosConfig;
    env?: Record<string, string | undefined>;
    listForm?: (formId: number, apiKey: string) => Promise<KitFormSubscriber[]>;
    now?: () => string;
  } = {},
): Promise<InscritosPayload> {
  const cfg = (opts.loadConfig ?? loadKitCursosConfig)();
  const form = pickForm(cfg, opts.formId);
  const key = resolveKitCursosApiKey(cfg, opts.env ?? process.env);
  if (!key.ok) throw new Error(key.reason);
  const listForm =
    opts.listForm ??
    ((id: number, apiKey: string) =>
      listAllFormSubscribers(id, { apiKey }, { status: "all" }) as Promise<KitFormSubscriber[]>);
  const subs = await listForm(form.id, key.apiKey);
  const payload = buildInscritosPayload(form, subs, (opts.now ?? (() => new Date().toISOString()))());
  return opts.turma === undefined ? payload : filtrarTurma(payload, opts.turma);
}

/**
 * kit-cursos-utm.ts (#15012)
 *
 * Parte pura da contagem por UTM na conta Kit dos CURSOS (account 3035159),
 * separada da conta da diária (`KIT_API_KEY`, account 2873431). A inscrição
 * na aula (`/evento/delegueclaude`) posta direto no form público
 * `app.kit.com/forms/{id}/subscriptions` dessa conta, com a URL da página
 * (UTMs incluídas) no campo `referrer`. O Kit grava o `referrer` cru e a
 * UTM derivada dele em `referrer_utm_parameters` (`source`, `medium`,
 * `campaign`, `term`, `content`; string vazia quando ausente), devolvidos
 * por assinante em `GET /v4/forms/{id}/subscribers` (conferido ao vivo em
 * 09/12/2026).
 *
 * Config: `platform.config.json` → `kit_cursos` (`api_key_env` e a lista
 * `utm_forms` de forms lidos). Consumido por
 * `scripts/count-subscriptions-by-utm.ts`.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_CONFIG_PATH = resolve(ROOT, "platform.config.json");

/** Um form da conta dos cursos cuja inscrição entra na contagem. */
export interface KitCursosForm {
  id: number;
  label: string;
}

/** `platform.config.json` → `kit_cursos`, já validado. */
export interface KitCursosConfig {
  apiKeyEnv: string;
  forms: KitCursosForm[];
}

/**
 * Valida o bloco `kit_cursos`. Lança com mensagem que nomeia o campo
 * inválido: config quebrada é erro de quem editou, não "conta sem dado".
 *
 * @pure
 */
export function parseKitCursosConfig(raw: unknown): KitCursosConfig {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("platform.config.json → kit_cursos ausente ou não é objeto");
  }
  const o = raw as Record<string, unknown>;
  const apiKeyEnv = o.api_key_env;
  if (typeof apiKeyEnv !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(apiKeyEnv)) {
    throw new Error("platform.config.json → kit_cursos.api_key_env deve ser nome de variável de ambiente (ex.: KIT_CURSOS_API_KEY)");
  }
  if (!Array.isArray(o.utm_forms) || o.utm_forms.length === 0) {
    throw new Error("platform.config.json → kit_cursos.utm_forms deve ser lista não vazia de { id, label }");
  }
  const forms = o.utm_forms.map((f, i): KitCursosForm => {
    const e = (f ?? {}) as Record<string, unknown>;
    if (typeof e.id !== "number" || !Number.isInteger(e.id) || e.id <= 0) {
      throw new Error(`platform.config.json → kit_cursos.utm_forms[${i}].id deve ser inteiro positivo`);
    }
    if (typeof e.label !== "string" || e.label.trim() === "") {
      throw new Error(`platform.config.json → kit_cursos.utm_forms[${i}].label deve ser texto não vazio`);
    }
    return { id: e.id, label: e.label.trim() };
  });
  return { apiKeyEnv, forms };
}

/** Lê e valida `kit_cursos` do `platform.config.json` (lança se inválido). */
export function loadKitCursosConfig(configPath: string = DEFAULT_CONFIG_PATH): KitCursosConfig {
  const cfg = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  return parseKitCursosConfig(cfg.kit_cursos);
}

/**
 * Resolve a API key da conta dos cursos pelo nome configurado. Nunca lança:
 * ausência é o caso fail-soft (o CLI avisa e segue só com a diária).
 *
 * @pure dado o `env`
 */
export function resolveKitCursosApiKey(
  cfg: KitCursosConfig,
  env: Record<string, string | undefined> = process.env,
): { ok: true; apiKey: string } | { ok: false; reason: string } {
  const apiKey = env[cfg.apiKeyEnv]?.trim();
  if (!apiKey) {
    return {
      ok: false,
      reason: `${cfg.apiKeyEnv} não definida: a conta Kit dos cursos (inscrições da aula) ficou fora da contagem. Grave a key no Doppler e rode \`npm run sync-env\`.`,
    };
  }
  return { ok: true, apiKey };
}

// ── turma (#16356) ───────────────────────────────────────────────────────

/**
 * O mesmo form (10285964) recebe mais de uma aula, separadas pelo campo
 * personalizado `aula` (data AAAA-MM-DD). Quem se inscreveu só na aula de
 * 17/12 não tem valor no campo: é a turma `sem-campo`, contada à parte e
 * nunca descartada em silêncio. Na resposta real (23/12/2026) o campo vem
 * como chave presente com `null`; ausente e vazio contam igual.
 */
export const TURMA_SEM_CAMPO = "sem-campo";

export const AVISO_TURMA =
  "O campo aula guarda só o último valor: quem se inscreveu em mais de uma aula aparece só na mais nova. " +
  `"${TURMA_SEM_CAMPO}" = inscrições sem o campo (aula de 17/12).`;

/** @pure */
export function turmaDoInscrito(sub: { fields?: Record<string, string | null> | null }): string {
  return sub.fields?.aula?.trim() || TURMA_SEM_CAMPO;
}

/** Valida `--turma`/`kit.turma`: erro de digitação viraria contagem zero. @pure */
export function ehTurmaValida(v: string): boolean {
  return v === TURMA_SEM_CAMPO || /^\d{4}-\d{2}-\d{2}$/.test(v);
}

/** Os campos de atribuição que o form endpoint devolve por assinante. */
export interface KitFormSubscriberReferrer {
  /** Campos personalizados (só `aula` é lido aqui). */
  fields?: Record<string, string | null> | null;
  referrer?: string | null;
  referrer_utm_parameters?: Partial<Record<"source" | "medium" | "campaign" | "term" | "content", string | null>> | null;
}

export interface FormSubscriberUtm {
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
}

const UTM_KEYS = ["source", "medium", "campaign", "content"] as const;

function nonEmpty(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s === "" ? null : s;
}

/**
 * Extrai a UTM de um inscrito do form: `referrer_utm_parameters` primeiro
 * (o que o Kit derivou) e, campo a campo, a query string do `referrer` como
 * reserva (assinante antigo ou Kit que não derivou). Sem nenhum dos dois, o
 * campo sai `null`, que a agregação normaliza para `__none__`.
 *
 * @pure
 */
export function extractFormSubscriberUtm(sub: KitFormSubscriberReferrer): FormSubscriberUtm {
  const params = sub.referrer_utm_parameters ?? {};
  let fromUrl: URLSearchParams | null = null;
  const ref = nonEmpty(sub.referrer);
  if (ref) {
    try {
      fromUrl = new URL(ref).searchParams;
    } catch {
      fromUrl = null; // referrer que não é URL absoluta: sem reserva, não é erro
    }
  }
  const out = {} as Record<(typeof UTM_KEYS)[number], string | null>;
  for (const k of UTM_KEYS) {
    out[k] = nonEmpty(params[k]) ?? nonEmpty(fromUrl?.get(`utm_${k}`));
  }
  return {
    utm_source: out.source,
    utm_medium: out.medium,
    utm_campaign: out.campaign,
    utm_content: out.content,
  };
}

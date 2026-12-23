/**
 * apoiador-credenciais.ts (#16386) — o que os scripts de token de apoiador têm
 * em comum: segredo, época de revogação por pessoa, validade das entradas
 * reversas e o registro da última renovação. Os Workers não calculam token
 * (resolvem pela entrada reversa no KV), então nada disto exige deploy.
 *
 * Nada aqui muda um link já enviado: sem `APOIADOR_TOKEN_SECRET` o segredo é o
 * `POLL_SECRET` de sempre, e sem registro de época o material assinado é o de
 * sempre, byte a byte (`test/apoiador-token-revogacao-16386.test.ts`).
 */
import { createHmac } from "node:crypto";
import { getTextFromWorkerKV, listWorkerKVKeys, putTextToWorkerKV } from "./cloudflare-kv-upload.ts";
import { resolveApoioPrefKvConfig } from "./apoio-preferencias-store.ts";
import { prefEmailHash } from "./shared/apoio-preferencias.ts";

export class ApoiadorCredenciaisError extends Error {}

/** As três chaves deste módulo moram no KV `POLL`, sem TTL. */
export interface CredenciaisKv {
  get: (key: string) => Promise<string | null>;
  put: (key: string, value: string) => Promise<void>;
  list: (prefix: string) => Promise<string[]>;
}

export function defaultCredenciaisKv(): CredenciaisKv {
  const cfg = resolveApoioPrefKvConfig();
  return {
    get: (key) => getTextFromWorkerKV(key, cfg),
    put: (key, value) => putTextToWorkerKV(key, value, cfg),
    list: (prefix) => listWorkerKVKeys(prefix, cfg),
  };
}

// ── segredo ───────────────────────────────────────────────────────────────

/** Segredo próprio dos usos de apoiador (opcional). O `voto_token` fica no
 *  `POLL_SECRET`: tem o mesmo formato do token do É IA?. */
export const APOIADOR_SECRET_ENV = "APOIADOR_TOKEN_SECRET";
const SEGREDO_MIN_CHARS = 32;

export interface ApoiadorSecrets {
  /** O que assina os tokens novos. */
  atual: string | undefined;
  /** Todos os que podem ter assinado um token ainda no KV (revogar, excluir). */
  todos: string[];
  proprio: boolean;
}

export function resolveApoiadorSecrets(env: NodeJS.ProcessEnv = process.env): ApoiadorSecrets {
  const proprio = env[APOIADOR_SECRET_ENV]?.trim() ?? "";
  const legado = env.POLL_SECRET;
  if (!proprio) return { atual: legado, todos: legado ? [legado] : [], proprio: false };
  if (proprio.length < SEGREDO_MIN_CHARS) {
    throw new ApoiadorCredenciaisError(`${APOIADOR_SECRET_ENV} tem menos de ${SEGREDO_MIN_CHARS} caracteres.`);
  }
  return { atual: proprio, todos: legado ? [proprio, legado] : [proprio], proprio: true };
}

/** Impressão do segredo próprio em uso, para uma máquina sem ele não desfazer a troca. */
export const SEGREDO_MARCA_KV_KEY = "apoiadortokens:segredo";

const marcaDoSegredo = (secret: string) =>
  createHmac("sha256", secret).update("apoiador-segredo:v1").digest("hex").slice(0, 16);

/**
 * Lança quando o KV diz que um segredo próprio já está em uso e esta máquina não
 * o tem (ou tem outro). `registrar` grava a marca na 1ª escrita com ele.
 */
export async function assertSegredoCoerente(
  secrets: ApoiadorSecrets,
  opts: { registrar?: boolean; kv?: CredenciaisKv } = {},
): Promise<void> {
  const kv = opts.kv ?? defaultCredenciaisKv();
  const marca = (await kv.get(SEGREDO_MARCA_KV_KEY))?.trim() ?? "";
  const minha = secrets.proprio && secrets.atual ? marcaDoSegredo(secrets.atual) : "";
  if (marca && marca !== minha) {
    throw new ApoiadorCredenciaisError(
      `os tokens de apoiador já são assinados com um ${APOIADOR_SECRET_ENV} que esta máquina ${minha ? "não tem igual" : "não tem"}. ` +
        "Copiar o valor para o .env daqui (docs/runbooks/poll-secret-rotation.md).",
    );
  }
  if (!marca && minha && opts.registrar) await kv.put(SEGREDO_MARCA_KV_KEY, minha);
}

// ── época de revogação ────────────────────────────────────────────────────

/** `apoiadorepoca:{sha256(email)}` → inteiro ≥ 1. Ausente = 0. Sem TTL. */
export const APOIADOR_EPOCA_KV_PREFIX = "apoiadorepoca:";

export async function apoiadorEpocaKvKey(email: string): Promise<string> {
  return `${APOIADOR_EPOCA_KV_PREFIX}${await prefEmailHash(email)}`;
}

/** Valor ilegível LANÇA: ler como 0 devolveria a vida ao token revogado. */
export function parseEpoca(raw: string | null): number {
  if (raw === null) return 0;
  if (!/^[1-9]\d{0,2}$/.test(raw.trim())) throw new ApoiadorCredenciaisError("registro de época ilegível no KV POLL.");
  return Number(raw.trim());
}

export type EpocaDe = (email: string) => Promise<number>;

/** Lê a chave direta de quem vai ser gravado, nunca a listagem (que pode estar
 *  defasada logo depois de uma revogação). Falha de leitura LANÇA. */
export function makeEpocaReader(kv?: Pick<CredenciaisKv, "get">): EpocaDe {
  let store: Pick<CredenciaisKv, "get"> | undefined;
  return async (email) => {
    store ??= kv ?? defaultCredenciaisKv();
    return parseEpoca(await store.get(await apoiadorEpocaKvKey(email)));
  };
}

/** `null` = época desconhecida: o chamador mantém o que já está gravado. */
export type EpocaDoEnvio = (email: string) => Promise<number | null>;

/**
 * Para o caminho de ENVIO (injetores de `voto_token`): uma listagem por rodada e
 * leitura só de quem tem registro. Nunca lança nem passa de `limiteMs`: época
 * ilegível vira `null` para a pessoa; listagem falha, para todos.
 */
export async function carregarEpocasDoEnvio(
  kv: Pick<CredenciaisKv, "get" | "list">,
  opts: { limiteMs?: number; warn?: (line: string) => void } = {},
): Promise<EpocaDoEnvio> {
  const warn = opts.warn ?? ((line: string) => console.error(line));
  let timer: NodeJS.Timeout | undefined;
  try {
    const epocas = await Promise.race([
      (async () => {
        const lidas = new Map<string, number | null>();
        for (const key of await kv.list(APOIADOR_EPOCA_KV_PREFIX)) {
          try {
            const raw = await kv.get(key);
            lidas.set(key, raw === null ? null : parseEpoca(raw));
          } catch (e) {
            warn(`aviso: uma época de revogação não foi lida (${(e as Error).message}); o token gravado dessa pessoa fica.`);
            lidas.set(key, null);
          }
        }
        return lidas;
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("tempo esgotado")), opts.limiteMs ?? 10_000);
      }),
    ]);
    return async (email) => {
      const key = await apoiadorEpocaKvKey(email);
      return epocas.has(key) ? (epocas.get(key) ?? null) : 0;
    };
  } catch (e) {
    warn(`aviso: épocas de revogação não lidas (${(e as Error).message}); quem já tem token gravado fica com ele.`);
    return async () => null;
  } finally {
    clearTimeout(timer);
  }
}

// ── validade das entradas reversas ────────────────────────────────────────

export const APOIADOR_KV_TTL_DIAS = 730;
/**
 * `expirationTtl` das entradas token → e-mail, renovado a cada `--push` dos
 * geradores. Longo de propósito: o `/diaria-apoios-sync` é manual, e prazo
 * curto derrubaria link válido. Quem corta acesso é a revogação; o prazo só
 * limpa o que ninguém mais renova. Mínimo do KV: 60 s
 * (https://developers.cloudflare.com/kv/api/write-key-value-pairs/).
 */
export const APOIADOR_KV_TTL_SEGUNDOS = APOIADOR_KV_TTL_DIAS * 24 * 60 * 60;
/** O alarme diário avisa quando faltar menos que isto. */
export const APOIADOR_KV_AVISO_DIAS = 180;

export const GERADORES = ["apoiador", "gate", "preferencias"] as const;
export type Gerador = (typeof GERADORES)[number];
export const renovacaoKvKey = (g: Gerador) => `apoiadortokens:renovado:${g}`;

/** Data da última renovação completa. Com falha parcial só grava a 1ª marca
 *  (as entradas escritas já têm prazo), sem avançar uma que exista. Falha aqui
 *  só avisa: os tokens já foram gravados. */
export async function registrarRenovacao(
  gerador: Gerador,
  falhas: number,
  kv?: CredenciaisKv,
  now: Date = new Date(),
): Promise<void> {
  try {
    const store = kv ?? defaultCredenciaisKv();
    if (falhas > 0 && (await store.get(renovacaoKvKey(gerador))) !== null) return;
    await store.put(renovacaoKvKey(gerador), now.toISOString());
  } catch (e) {
    console.error(`aviso: data de renovação (${gerador}) não registrada: ${(e as Error).message}`);
  }
}

export interface RenovacaoVencendo {
  gerador: Gerador;
  renovadoEm: string;
  diasRestantes: number;
}

/** Geradores cujas entradas vencem em menos de `APOIADOR_KV_AVISO_DIAS`. Sem
 *  marca não há entrada com prazo, então nada a avisar. */
export async function renovacoesVencendo(kv?: CredenciaisKv, now: Date = new Date()): Promise<RenovacaoVencendo[]> {
  const store = kv ?? defaultCredenciaisKv();
  const out: RenovacaoVencendo[] = [];
  for (const gerador of GERADORES) {
    const raw = await store.get(renovacaoKvKey(gerador));
    if (raw === null) continue;
    const at = Date.parse(raw);
    if (Number.isNaN(at)) throw new ApoiadorCredenciaisError(`data de renovação ilegível (${gerador}).`);
    const diasRestantes = Math.floor(APOIADOR_KV_TTL_DIAS - (now.getTime() - at) / 86_400_000);
    if (diasRestantes < APOIADOR_KV_AVISO_DIAS) out.push({ gerador, renovadoEm: raw, diasRestantes });
  }
  return out;
}

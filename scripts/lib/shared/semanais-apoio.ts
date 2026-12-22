/**
 * scripts/lib/shared/semanais-apoio.ts (#16298)
 *
 * Arquivo na web dos dois e-mails semanais do apoio, que antes só existiam na
 * caixa de entrada: **Atualiza AI** e **Claude em Dia**. Mesmo molde do Manual
 * de Bolso (`manual-de-bolso.ts`): páginas em `retrospectiva.diar.ia.br`, atrás
 * do gate de apoio, com o HTML pronto no KV `ARTICLES`.
 *
 *   | path                    | KV ARTICLES                    | quem abre        |
 *   |-------------------------|--------------------------------|------------------|
 *   | `/atualiza-ai/AAMMDD`   | `semanal:atualiza-ai:AAMMDD`   | Clube para cima  |
 *   | `/claude-em-dia/AAMMDD` | `semanal:claude-em-dia:AAMMDD` | Conselho e Núcleo|
 *
 * AAMMDD é a data de ENVIO em Brasília. A lista de edições fica em
 * `semanal:{produto}:index`: saem toda semana, e a página do apoiador não pode
 * depender de um PR por edição. Quem grava é `scripts/sync-semanais-apoio.ts`.
 *
 * Módulo PURO e worker-safe: publisher e Workers derivam chave e path daqui.
 */
import type { ApoioNivel } from "./apoio-nivel-types.ts";
import { KIT_CLAUDE_SEMANAL_DESCRIPTION_PREFIX, KIT_STACK_DESCRIPTION_PREFIX } from "./kit-extra-send.ts";
import { MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY, MANUAL_DE_BOLSO_NIVEIS } from "./manual-de-bolso.ts";

export type SemanalProduto = "atualiza-ai" | "claude-em-dia";

export interface SemanalInfo {
  nome: string;
  /** Chave da allowlist no KV `ALLOWLIST`: a da Retrospectiva (Clube+) ou a do Manual de Bolso (Conselho+). */
  allowlistKey: string;
  niveis: readonly ApoioNivel[];
  /** Quem tem direito, na copy do gate. */
  quem: string;
  /** Prefixo da `description` do broadcast no Kit, que identifica os envios. */
  descriptionPrefix: string;
  /** Prefixos do assunto que não fazem parte do título da edição. */
  assuntoPrefixos: readonly string[];
  /** O e-mail não traz o nome do produto no corpo: a página acrescenta. */
  rotularPagina: boolean;
}

export const SEMANAIS: Readonly<Record<SemanalProduto, SemanalInfo>> = {
  "atualiza-ai": {
    nome: "Atualiza AI",
    allowlistKey: "emails",
    niveis: ["apoiador", "mantenedor", "patrono"],
    quem: "no Clube, no Conselho e no Núcleo, a partir de R$ 10/mês",
    descriptionPrefix: KIT_STACK_DESCRIPTION_PREFIX,
    assuntoPrefixos: ["Atualiza AI: ", "Stack da semana: "],
    rotularPagina: true,
  },
  "claude-em-dia": {
    nome: "Claude em Dia",
    allowlistKey: MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY,
    niveis: MANUAL_DE_BOLSO_NIVEIS,
    quem: "no Conselho e no Núcleo, a partir de R$ 25/mês",
    descriptionPrefix: KIT_CLAUDE_SEMANAL_DESCRIPTION_PREFIX,
    assuntoPrefixos: ["Claude em Dia: ", "Claude na semana: "],
    rotularPagina: false,
  },
};

export const SEMANAL_PRODUTOS = Object.keys(SEMANAIS) as SemanalProduto[];

const HOST = "https://retrospectiva.diar.ia.br";

/** Pure: AAMMDD de calendário válido? */
export function isSemanalData(s: string): boolean {
  if (!/^\d{6}$/.test(s)) return false;
  const [a, m, d] = [2000 + Number(s.slice(0, 2)), Number(s.slice(2, 4)), Number(s.slice(4))];
  const dt = new Date(Date.UTC(a, m - 1, d));
  return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Pure: `261219` vira `19/12/2026`. */
export function semanalDataBr(data: string): string {
  return `${data.slice(4)}/${data.slice(2, 4)}/20${data.slice(0, 2)}`;
}

export function semanalKvKey(produto: SemanalProduto, data: string): string {
  return `semanal:${produto}:${data}`;
}

export function semanalIndexKvKey(produto: SemanalProduto): string {
  return `semanal:${produto}:index`;
}

export function semanalUrl(produto: SemanalProduto, data: string): string {
  return `${HOST}/${produto}/${data}`;
}

/** Pure: o produto do primeiro segmento do path, ou `null` se não é de um semanal. */
export function semanalProdutoDoPath(pathname: string): SemanalProduto | null {
  const seg = pathname.split("/")[1] ?? "";
  return SEMANAL_PRODUTOS.find((p) => p === seg) ?? null;
}

/** Pure: a data de `/{produto}/AAMMDD` (barra final tolerada), ou `null` se malformado. */
export function semanalDataDoPath(pathname: string): string | null {
  const m = /^\/[^/]+\/(\d{6})\/?$/.exec(pathname);
  return m && isSemanalData(m[1]) ? m[1] : null;
}

export interface SemanalEdicao {
  data: string;
  titulo: string;
  /** Ciclo na `description` do broadcast (`26w51`, `261220`): um reenvio substitui, não duplica. */
  ciclo: string;
  broadcastId: number;
}

/**
 * Pure: índice do KV, da edição mais recente para a mais antiga. `null` = ausente
 * ou ilegível (o chamador mostra a página sem a lista). Item malformado é
 * descartado sozinho, para uma edição ruim não esconder as outras, e contado em
 * `descartados`: a página só avisa no log, o sync se recusa a regravar.
 */
export function parseSemanalIndex(
  raw: string | null | undefined,
  descartados: (n: number) => void = () => {},
): SemanalEdicao[] | null {
  if (!raw) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(v)) return null;
  const ok = v.filter(
      (e): e is SemanalEdicao =>
        !!e &&
        typeof e.data === "string" &&
        isSemanalData(e.data) &&
        typeof e.titulo === "string" &&
        e.titulo.trim() !== "" &&
        typeof e.ciclo === "string" &&
        typeof e.broadcastId === "number",
    );
  if (ok.length < v.length) descartados(v.length - ok.length);
  return ok.sort((a, b) => b.data.localeCompare(a.data));
}

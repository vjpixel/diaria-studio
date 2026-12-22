/**
 * scripts/lib/shared/manual-de-bolso.ts (#14545)
 *
 * Paths e chaves do **Manual de Bolso** — o guia mensal (prompts, fluxos e
 * modelos) que é recompensa de Conselho e Núcleo (R$ 25+) desde o redesenho
 * dos níveis de apoio (#12613).
 *
 * Decisão do editor de 01/12/2026 (#14545): o guia fica atrás do gate de apoio
 * R$ 25+, no mesmo molde da Retrospectiva do Mês, em vez de PDF no Drive com
 * "qualquer pessoa com o link". Por isso ele mora no MESMO Worker
 * (`workers/retrospectiva`, `retrospectiva.diar.ia.br`) e reusa o MESMO gate de
 * apoio (allowlist de e-mails no KV `ALLOWLIST`, `gate-apoio.ts`), com uma
 * chave própria de allowlist: a da Retrospectiva é Clube+ (R$ 10+) e serviria o
 * guia a quem não paga por ele.
 *
 *   | path                          | conteúdo            | KV ARTICLES                 |
 *   |-------------------------------|---------------------|-----------------------------|
 *   | `/manual-de-bolso/AAMM`       | guia em HTML        | `manual-de-bolso:AAMM`      |
 *   | `/manual-de-bolso/AAMM.pdf`   | guia em PDF         | `manual-de-bolso:AAMM:pdf`  |
 *
 * AAMM é o mês de ENTREGA do guia (o de dezembro de 2026 é `2612`), que é como
 * a pasta de produção já é nomeada (`data/manual-de-bolso/2612-guia-de-prompts/`).
 * O PDF fica no KV em base64 (o KV guarda texto pelo helper de upload do repo);
 * o Worker decodifica antes de servir.
 *
 * Módulo PURO e worker-safe (sem I/O, sem import de Node): o Worker usa a
 * classificação para rotear, o publisher (`scripts/publish-manual-de-bolso.ts`)
 * usa as mesmas funções para derivar a chave do KV. Mesma disciplina de
 * `retrospectiva-path.ts`: se as duas divergirem, o publisher grava numa chave
 * que o Worker nunca lê.
 */
import type { ApoioNivel } from "./apoio-nivel-types.ts";

/**
 * Níveis com direito ao Manual de Bolso: Conselho (`mantenedor`, R$ 25) e Núcleo
 * (`patrono`, R$ 50), a recompensa que o redesenho dos níveis (#12613) deu ao
 * Conselho. Fonte única: a allowlist do gate web (`build-apoiador-allowlist.ts
 * --manual-de-bolso`) e a tag Kit do aviso (`manual-de-bolso-channel.ts`) derivam
 * daqui, e a copy do gate (`render-manual.ts`) cita R$ 25 — mudar o limiar é
 * mudar esta lista e a copy, travadas juntas em `test/manual-de-bolso-14545.test.ts`.
 */
export const MANUAL_DE_BOLSO_NIVEIS: readonly ApoioNivel[] = ["mantenedor", "patrono"];

/** Primeiro segmento do path no host da Retrospectiva. */
export const MANUAL_DE_BOLSO_PATH_PREFIX = "manual-de-bolso";

/** Host canônico (o mesmo da Retrospectiva, `RETROSPECTIVA_HOST` no Worker). */
export const MANUAL_DE_BOLSO_HOST = "https://retrospectiva.diar.ia.br";

/**
 * Chave do KV `ALLOWLIST` com os e-mails de Conselho e Núcleo (R$ 25+). A chave
 * `emails` é a da Retrospectiva (Clube+, R$ 10+) e não serve aqui.
 * Gravada por `scripts/build-apoiador-allowlist.ts --manual-de-bolso --push`.
 */
export const MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY = "emails-manual-de-bolso";

/**
 * Guias já publicados (AAMM de entrega), do mais recente para o mais antigo.
 * A página do apoiador (#15950) lista o arquivo a partir daqui; o Worker não
 * tem como listar o KV `ARTICLES` sem custo, e uma lista explícita é o mesmo
 * racional de `RETROSPECTIVAS_PUBLICADAS`. Cada guia novo entra aqui no passo de
 * publicação da `/diaria-manual-bolso`. Guia ausente da lista segue abrindo pelo
 * link do e-mail, só não aparece no arquivo da página.
 */
export const MANUAL_DE_BOLSO_PUBLICADOS: readonly string[] = ["2612"];

/** Título de cada guia publicado (o `# título` do `.md`), para a página do
 *  apoiador dizer o tema em vez de só o mês (#16286). Um por item da lista acima. */
export const MANUAL_DE_BOLSO_TITULOS: Readonly<Record<string, string>> = {
  "2612": "As 6 partes de um bom prompt",
};

/**
 * Aviso quando um guia publicado não está em `MANUAL_DE_BOLSO_PUBLICADOS` ou está
 * sem título (#16286). `null` = tudo certo.
 *
 * @pure
 */
export function avisoManualForaDaLista(
  aamm: string,
  publicados: readonly string[] = MANUAL_DE_BOLSO_PUBLICADOS,
  titulos: Readonly<Record<string, string>> = MANUAL_DE_BOLSO_TITULOS,
): string | null {
  const faltas = [
    publicados.includes(aamm) ? "" : "MANUAL_DE_BOLSO_PUBLICADOS",
    titulos[aamm] ? "" : "MANUAL_DE_BOLSO_TITULOS",
  ].filter(Boolean);
  if (faltas.length === 0) return null;
  return (
    `o guia ${aamm} falta em ${faltas.join(" e ")} (scripts/lib/shared/manual-de-bolso.ts): ` +
    (publicados.includes(aamm)
      ? "aparece na página do apoiador só com o mês, sem o tema. "
      : "não aparece na página do apoiador. ") +
    "Acrescente por PR."
  );
}

export type ManualDeBolsoFormato = "html" | "pdf";

export interface ManualDeBolsoPath {
  /** `AAMM`, ex: `2612`. */
  aamm: string;
  ano: number;
  mes: number;
  formato: ManualDeBolsoFormato;
}

/**
 * `true` quando o path pertence ao Manual de Bolso (1º segmento
 * `manual-de-bolso`), válido ou não. O Worker usa isto para nunca mandar um
 * path malformado do guia para o classificador das retrospectivas.
 *
 * @pure
 */
export function isManualDeBolsoPath(pathname: string): boolean {
  const first = pathname.replace(/^\/+/, "").split("/")[0]?.toLowerCase();
  return first === MANUAL_DE_BOLSO_PATH_PREFIX;
}

/**
 * Valida `AAMM` (2 dígitos de ano + mês 01–12). `null` se inválido.
 *
 * @pure
 */
export function parseManualDeBolsoAamm(aamm: string): { aamm: string; ano: number; mes: number } | null {
  const m = /^(\d{2})(\d{2})$/.exec(aamm.trim());
  if (!m) return null;
  const mes = Number(m[2]);
  if (mes < 1 || mes > 12) return null;
  return { aamm: `${m[1]}${m[2]}`, ano: 2000 + Number(m[1]), mes };
}

/**
 * Classifica `/manual-de-bolso/AAMM` (HTML) e `/manual-de-bolso/AAMM.pdf`.
 * Aceita barra final. `null` para qualquer outra coisa, inclusive mês fora de
 * 01–12 e segmentos a mais: o caller responde 400, nunca chuta um mês.
 *
 * @pure
 */
export function classifyManualDeBolsoPath(pathname: string): ManualDeBolsoPath | null {
  const parts = pathname.replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase().split("/");
  if (parts.length !== 2 || parts[0] !== MANUAL_DE_BOLSO_PATH_PREFIX) return null;
  const m = /^(\d{4})(\.pdf)?$/.exec(parts[1]);
  if (!m) return null;
  const parsed = parseManualDeBolsoAamm(m[1]);
  if (!parsed) return null;
  return { ...parsed, formato: m[2] ? "pdf" : "html" };
}

/**
 * Chave no KV `ARTICLES`. Lança em AAMM inválido: gravar sob uma chave que o
 * Worker nunca lê é falha silenciosa.
 *
 * @pure
 */
export function manualDeBolsoKvKey(aamm: string, formato: ManualDeBolsoFormato): string {
  const parsed = parseManualDeBolsoAamm(aamm);
  if (!parsed) throw new Error(`AAMM inválido para o Manual de Bolso: "${aamm}" (esperado ex. 2612)`);
  return formato === "pdf" ? `manual-de-bolso:${parsed.aamm}:pdf` : `manual-de-bolso:${parsed.aamm}`;
}

/**
 * URL pública do guia (a que vai no apoia.se, no e-mail e no convite).
 *
 * @pure
 */
export function manualDeBolsoUrl(aamm: string, formato: ManualDeBolsoFormato = "html"): string {
  const parsed = parseManualDeBolsoAamm(aamm);
  if (!parsed) throw new Error(`AAMM inválido para o Manual de Bolso: "${aamm}" (esperado ex. 2612)`);
  const suffix = formato === "pdf" ? ".pdf" : "";
  return `${MANUAL_DE_BOLSO_HOST}/${MANUAL_DE_BOLSO_PATH_PREFIX}/${parsed.aamm}${suffix}`;
}

/**
 * Decodifica o PDF gravado em base64. `null` se o valor não for base64 válido
 * ou não começar com a assinatura `%PDF-` — o Worker trata como "não
 * encontrado", nunca serve bytes quebrados como PDF.
 *
 * @pure
 */
export function decodeManualDeBolsoPdf(base64: string): Uint8Array | null {
  const clean = base64.replace(/\s+/g, "");
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  let bin: string;
  try {
    bin = atob(clean);
  } catch {
    return null;
  }
  if (!bin.startsWith("%PDF-")) return null;
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * #14596: o PDF do KV tem dois formatos durante a transição: base64 em texto
 * (o antigo, gravado por `publish-manual-de-bolso.ts` até 15/12/2026) e os
 * bytes do PDF direto (o novo, `--pdf-binario`). O Worker lê sempre como
 * `arrayBuffer` e este resolve o formato pela assinatura `%PDF-`: bytes que
 * começam com ela são o PDF binário e saem como estão, sem decodificar; o
 * resto é tratado como o base64 antigo. `null` quando nenhum dos dois é um PDF.
 *
 * @pure
 */
export function resolveManualDeBolsoPdfBytes(raw: ArrayBuffer | Uint8Array): Uint8Array | null {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength === 0) return null;
  const isPdf =
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
  if (isPdf) return bytes;
  return decodeManualDeBolsoPdf(new TextDecoder().decode(bytes));
}

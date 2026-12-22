/**
 * ctr-rebuild-guard.ts (#4836)
 *
 * Guarda contra o único passo com dano IRREVERSÍVEL do pipeline de CTR: a
 * reescrita completa de `data/link-ctr-table.csv` a partir do cache local
 * (`data/beehiiv-cache/posts/*.json`). Se o cache tiver degradado desde o
 * último build, a reescrita propaga a degradação pro CSV — e o CSV é a ÚNICA
 * cópia local desse dado (`data/` é gitignored por blanket; a recuperação via
 * histórico do Google Drive é rota plausível mas sem registro de uso no repo, não
 * conte com ela).
 *
 * Incidente que motivou (auditoria 260810, issue #4836): em 2026-08-05, entre
 * 18:19:29 e 18:19:53, 22 posts tiveram `stats.clicks` sobrescrito com `[]`
 * mantendo `stats.email.unique_verified_clicks` entre 6 e 23 (soma 297 no
 * cache; 109 cliques correspondentes no CSV). Uma reescrita nesse estado
 * apagaria os 109 sem erro e sem aviso — o script reportaria sucesso e um total
 * de linhas plausível. (Varrendo o cache inteiro, e não só a janela de 24s,
 * hoje há 27 posts com essa assinatura, faixa 6–28: os 22 do incidente mais 5
 * de origem não investigada.)
 *
 * DESENHO: a guarda não sabe nada sobre o incidente de 05/ago. Compara o que a
 * reescrita PRODUZIRIA contra o que já está no CSV e recusa se o resultado
 * perder cliques. Cobre a causa conhecida e qualquer causa futura (falha de
 * enriquecimento, timeout de paginação, mudança de shape da API do Beehiiv) sem
 * manter lista de posts sabidamente ruins.
 *
 * A comparação é POR EDIÇÃO, não só pelo total: uma reescrita pode ganhar
 * cliques numa edição e perder em outra, fechando positivo no agregado enquanto
 * destrói dado. Medido no caso real: -109 em 22 edições e +27 em outras 3,
 * fechando -82 no total. Um guard de total leria isso como perda pequena.
 *
 * QUANDO ELA RODA (#4836, review do PR #4850): NÃO basta olhar a flag `--full`.
 * `build-link-ctr.ts` tem um segundo caminho que reescreve tudo — quando o
 * cabeçalho do CSV em disco difere do cabeçalho atual, ele loga "CSV schema
 * changed — re-bootstrapping" e descarta as linhas existentes. Esse caminho é
 * alcançável SEM `--full`, inclusive pelo passo 0h do Stage 0 que roda em toda
 * edição, e o gatilho não precisa ser mudança de coluna: `split('\n')` deixa o
 * `\r` grudado no cabeçalho, então CRLF sozinho basta (e `data/` sincroniza
 * entre Windows/macOS/Linux pelo Google Drive). O call site deve acionar a guarda
 * em AMBOS os caminhos — ver `willRewriteFromScratch` em `build-link-ctr.ts`.
 *
 * LIMITE CONHECIDO — falso positivo por renomeação: a identidade de edição é
 * `date|post_title` (o CSV não persiste post id). Se um post for retitulado no
 * Beehiiv entre builds (correção de typo pós-publicação), a guarda vê a edição
 * antiga sumindo e bloqueia uma reescrita legítima. Falha no sentido SEGURO
 * (recusa, não destrói) e o operador segue com `--allow-click-loss` depois de
 * conferir. Agrupar só por `date` seria pior: duas edições podem compartilhar
 * data (há teste pra isso), e aí a perda de uma seria mascarada pela outra.
 * Pelo mesmo motivo, duas edições distintas de mesma data com `post_title`
 * VAZIO colapsam numa chave só — não ocorre no CSV real, mas é o mesmo limite.
 *
 * Módulo puro: sem I/O, sem `process.exit`, sem `dotenv`. O call site decide o
 * que fazer com o veredicto.
 */

import Papa from "papaparse";

/** Flag de override. Fonte única — o call site lê `process.argv` com esta constante. */
export const ALLOW_CLICK_LOSS_FLAG = "--allow-click-loss";

/** Colunas sem as quais a contagem de cliques do CSV é indistinguível de zero. */
const REQUIRED_COLUMNS = ["date", "unique_verified_clicks"] as const;

/** Quantas edições no máximo a mensagem de abort lista antes de resumir. */
const MAX_LISTED_EDITIONS = 10;
/** Corte do título na listagem do abort (o resto vira reticências). */
const MAX_TITLE_CHARS = 44;

/** Subconjunto de uma row do CSV/rebuild que a guarda precisa ver. */
export interface ClickCountRow {
  date: string;
  post_title: string;
  unique_verified_clicks: number;
}

/**
 * Resultado da leitura do CSV existente.
 *
 * `trusted: false` significa "não consegui ler este CSV com confiança" — que é
 * CATEGORICAMENTE diferente de "o CSV está vazio". Os dois produziam `[]` na
 * primeira versão deste módulo, e o call site tratava ambos como "nada a
 * perder" → autorizava a escrita destrutiva. Era o próprio modo de falha que a
 * guarda existe pra impedir, dentro da guarda (review do PR #4850).
 */
export interface ParsedClickCounts {
  rows: ClickCountRow[];
  trusted: boolean;
  /** Por que não dá pra confiar — só preenchido quando `trusted` é false. */
  reason?: string;
}

export interface EditionLoss {
  /** Identidade da edição neste módulo: `date|post_title`. */
  key: string;
  date: string;
  post_title: string;
  before: number;
  after: number;
  /** Negativo — quantos cliques a edição perderia. */
  delta: number;
}

export interface ClickLossReport {
  /** `true` quando nenhuma edição perde cliques. Só isto autoriza a escrita. */
  safe: boolean;
  totalBefore: number;
  totalAfter: number;
  /** `totalAfter - totalBefore`. Positivo = a reescrita recupera cliques. */
  totalDelta: number;
  /** Edições que perderiam cliques, da maior perda para a menor. */
  editionsLosing: EditionLoss[];
  /** Edições presentes no CSV que sumiriam por completo da reescrita. */
  editionsVanishing: string[];
}

/**
 * Identidade de edição DESTE módulo. Note que `postKey` (`build-link-ctr.ts`)
 * resolve o mesmo conceito com separador ESPAÇO — as duas não são
 * intercambiáveis e nunca devem ser comparadas entre si.
 */
export function editionKey(date: string, postTitle: string): string {
  return `${date}|${postTitle}`;
}

function tally(rows: ClickCountRow[]): Map<string, { date: string; post_title: string; clicks: number }> {
  const byEdition = new Map<string, { date: string; post_title: string; clicks: number }>();
  for (const r of rows) {
    if (!r.date) continue;
    const key = editionKey(r.date, r.post_title ?? "");
    const prev = byEdition.get(key);
    const clicks = Number.isFinite(r.unique_verified_clicks) ? r.unique_verified_clicks : 0;
    if (prev) prev.clicks += clicks;
    else byEdition.set(key, { date: r.date, post_title: r.post_title ?? "", clicks });
  }
  return byEdition;
}

/**
 * Lê as contagens de clique de um CSV já gravado.
 *
 * Devolve `trusted: false` — e o call site DEVE abortar nesse caso — quando:
 *   - o CSV tem conteúdo mas nenhuma linha produziu `date` (truncado, encoding
 *     errado; UTF-16LE é o caso real, porque o `readFileSync(..., 'utf8')` do
 *     call site entrega bytes com NUL intercalado e todo `rec.date` falha);
 *   - o cabeçalho não traz `date` ou `unique_verified_clicks` (coluna renomeada
 *     ou removida). Aqui as linhas até parseiam, mas TODO clique antigo lê como
 *     0, e uma comparação contra zero nunca acusa perda.
 *
 * CSV genuinamente vazio (string vazia, ou só cabeçalho válido) é `trusted:
 * true` com `rows: []` — é o bootstrap legítimo, em que não há o que perder.
 */
export function parseClickCountsFromCsv(csv: string): ParsedClickCounts {
  if (!csv.trim()) return { rows: [], trusted: true };

  // Encoding errado ANTES da checagem de coluna: um CSV UTF-16LE lido como utf8
  // chega com NUL intercalado, e aí `fields` não bate com nada. Diagnosticar
  // isso como "coluna renomeada" mandaria o operador conferir o schema quando o
  // problema é o arquivo — por isso o NUL é testado primeiro.
  if (csv.includes("\0")) {
    return {
      rows: [],
      trusted: false,
      reason: "CSV contém bytes NUL — encoding diferente de UTF-8 (UTF-16?); o arquivo não é legível como está",
    };
  }

  const parsed = Papa.parse<Record<string, string>>(csv, { header: true, skipEmptyLines: true });
  const fields = parsed.meta?.fields ?? [];
  const missing = REQUIRED_COLUMNS.filter((c) => !fields.includes(c));
  if (missing.length > 0) {
    return {
      rows: [],
      trusted: false,
      reason: `cabeçalho do CSV não tem ${missing.map((c) => `\`${c}\``).join(" nem ")} — ` +
        `todo clique existente seria lido como zero (colunas vistas: ${fields.length > 0 ? fields.join(", ") : "nenhuma"})`,
    };
  }

  const rows: ClickCountRow[] = [];
  for (const rec of parsed.data) {
    if (!rec?.date) continue;
    rows.push({
      date: rec.date,
      post_title: rec.post_title ?? "",
      unique_verified_clicks: Number.parseInt(rec.unique_verified_clicks ?? "0", 10) || 0,
    });
  }

  // Cabeçalho válido e ZERO linhas de dado é vazio legítimo (CSV recém-criado),
  // não ilegível. O que é ilegível: Papa produziu registros e nenhum deles tinha
  // `date` — sinal de arquivo truncado no meio ou de linhas corrompidas.
  if (rows.length === 0 && parsed.data.length > 0) {
    return {
      rows: [],
      trusted: false,
      reason: `CSV tem ${parsed.data.length} linha(s) mas nenhuma legível (arquivo truncado ou corrompido)`,
    };
  }

  return { rows, trusted: true };
}

/**
 * Compara o que a reescrita produziria contra o que já está no CSV.
 *
 * Uma edição que some por completo conta como perda — mesmo que o total feche
 * positivo — porque some junto com todos os cliques dela.
 */
export function assessClickLoss(existingRows: ClickCountRow[], newRows: ClickCountRow[]): ClickLossReport {
  const before = tally(existingRows);
  const after = tally(newRows);

  let totalBefore = 0;
  for (const v of before.values()) totalBefore += v.clicks;
  let totalAfter = 0;
  for (const v of after.values()) totalAfter += v.clicks;

  const editionsLosing: EditionLoss[] = [];
  const editionsVanishing: string[] = [];

  for (const [key, prev] of before) {
    const next = after.get(key);
    if (!next) {
      if (prev.clicks > 0) {
        editionsVanishing.push(key);
        editionsLosing.push({
          key, date: prev.date, post_title: prev.post_title,
          before: prev.clicks, after: 0, delta: -prev.clicks,
        });
      }
      continue;
    }
    if (next.clicks < prev.clicks) {
      editionsLosing.push({
        key, date: prev.date, post_title: prev.post_title,
        before: prev.clicks, after: next.clicks, delta: next.clicks - prev.clicks,
      });
    }
  }

  editionsLosing.sort((a, b) => a.delta - b.delta);

  return {
    safe: editionsLosing.length === 0,
    totalBefore,
    totalAfter,
    totalDelta: totalAfter - totalBefore,
    editionsLosing,
    editionsVanishing,
  };
}

/**
 * Mensagem de abort para CSV ilegível (`trusted: false`). Caso distinto do de
 * perda medida: aqui não sabemos quanto se perderia, e é justamente por isso
 * que não dá pra autorizar.
 */
export function formatUntrustedCsvAbort(reason: string): string {
  return [
    "",
    "╔══════════════════════════════════════════════════════════════════════════╗",
    "║  REBUILD ABORTADO — não foi possível ler o CSV atual com confiança        ║",
    "╚══════════════════════════════════════════════════════════════════════════╝",
    "",
    `  Motivo: ${reason}`,
    "",
    "  Sem conseguir contar os cliques que já estão no CSV, não dá pra saber se a",
    "  reescrita perderia dado — e o CSV é a ÚNICA cópia local (data/ é gitignored).",
    "  Tratar 'não consegui ler' como 'não há nada a perder' seria exatamente a",
    "  falha silenciosa que esta guarda existe pra impedir.",
    "",
    "  O que fazer: inspecione data/link-ctr-table.csv à mão (encoding, cabeçalho,",
    "  truncamento). Se o arquivo estiver mesmo irrecuperável e a perda for",
    `  aceitável, ${ALLOW_CLICK_LOSS_FLAG} força a reescrita — com backup antes.`,
    "",
  ].join("\n");
}

/**
 * Mensagem de abort por perda medida. Nomeia o que seria perdido, a causa
 * provável e a saída — um abort que só diz "recusado" empurra o operador direto
 * pro `--force`.
 */
export function formatClickLossAbort(report: ClickLossReport, flagName: string = ALLOW_CLICK_LOSS_FLAG): string {
  const perdidos = -report.editionsLosing.reduce((s, e) => s + e.delta, 0);
  const linhas = [
    "",
    "╔══════════════════════════════════════════════════════════════════════════╗",
    "║  REBUILD ABORTADO — destruiria cliques já registrados                     ║",
    "╚══════════════════════════════════════════════════════════════════════════╝",
    "",
    `  Cliques no CSV atual ....... ${report.totalBefore}`,
    `  Cliques após o rebuild ..... ${report.totalAfter}  (${report.totalDelta >= 0 ? "+" : ""}${report.totalDelta})`,
    `  Edições que perderiam ...... ${report.editionsLosing.length}  (${perdidos} cliques)`,
  ];

  if (report.editionsVanishing.length > 0) {
    linhas.push(`  Edições que sumiriam ....... ${report.editionsVanishing.length}`);
  }

  linhas.push("", "  Maiores perdas:");
  for (const e of report.editionsLosing.slice(0, MAX_LISTED_EDITIONS)) {
    const titulo = e.post_title.length > MAX_TITLE_CHARS
      ? `${e.post_title.slice(0, MAX_TITLE_CHARS - 3)}...`
      : e.post_title;
    linhas.push(`    ${e.date}  ${String(e.before).padStart(4)} → ${String(e.after).padStart(4)}  ${titulo}`);
  }
  if (report.editionsLosing.length > MAX_LISTED_EDITIONS) {
    linhas.push(`    ... e mais ${report.editionsLosing.length - MAX_LISTED_EDITIONS} edições`);
  }

  linhas.push(
    "",
    "  CAUSA PROVÁVEL: o cache local (data/beehiiv-cache/posts/*.json) degradou",
    "  desde o último build — `stats.clicks` vazio em post que tem",
    "  `stats.email.unique_verified_clicks > 0`. Ver #4836 (incidente de 05/ago,",
    "  22 posts, 109 cliques) para o procedimento de restauração.",
    "",
    "  Se um post foi RETITULADO no Beehiiv, isto pode ser falso positivo: a",
    "  identidade de edição é data+título (o CSV não guarda post id).",
    "",
    "  O CSV é a ÚNICA cópia local desse dado. Não force sem restaurar o cache.",
    "",
    "  Ordem correta: (1) backup  (2) endurecer apply-mcp-clicks.ts",
    "  (3) beehiiv-sync → enricher  (4) só então rebuild.",
    "",
    `  Se a perda for INTENCIONAL (ex: filtro de host mais estrito), passe ${flagName}.`,
    "",
  );

  return linhas.join("\n");
}

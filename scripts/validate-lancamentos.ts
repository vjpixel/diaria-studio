/**
 * validate-lancamentos.ts (#160, #876)
 *
 * Garante que a seção LANÇAMENTOS de um `02-reviewed.md` só contém
 * URLs de domínio oficial (whitelist em `categorize.ts`). Cobertura
 * de imprensa, blogs pessoais, agregadores e análise de terceiros vão
 * pra NOTÍCIAS — não pra LANÇAMENTOS, mesmo quando o tema é o
 * lançamento.
 *
 * Modo MD (#160, #902):
 *   npx tsx scripts/validate-lancamentos.ts <md-path>
 *   npx tsx scripts/validate-lancamentos.ts --in <md-path>
 *
 *   Output JSON: { lancamento_count, invalid_urls[], status }
 *
 * Modo approved-json (#876, usado em §2a do orchestrator-stage-2-fallback):
 *   npx tsx scripts/validate-lancamentos.ts \
 *     --approved <01-approved.json> \
 *     [--write-removed <_internal/02-lancamentos-removed.json>]
 *
 *   Valida cada URL em `approved.lancamento[]`. Quando `--write-removed`
 *   é passado, grava o resumo `{ removed[], original_count, final_count }`
 *   no path indicado para que `sync-intro-count.ts` ajuste menções
 *   narrativas a "X lançamentos" no intro pós-Clarice.
 *
 *   #4339: SIDE EFFECT — se algum item de `lancamento[]` for `not_a_tool`
 *   (ver abaixo), o modo `--approved` REESCREVE o arquivo apontado por
 *   `--approved` IN-PLACE, movendo esse item pra `radar[]` (via
 *   `demoteNotATool`). Isso significa que este modo não é mais só leitura —
 *   ele muta `01-approved.json` como efeito colateral da validação. Idempotente
 *   (rodar de novo não re-move nada, pois o item já não está mais em
 *   `lancamento[]`).
 *
 * #1968: verificação POSITIVA de ferramenta. Além do filtro de domínio oficial
 * (#160) e do filtro NEGATIVO de governança (#1799), cada item precisa de um
 * sinal POSITIVO de produto (software/hardware) no slug/título. Item oficial sem
 * sinal → `not_a_tool`. No modo MD (`validateLancamentos`), isso é hard-block
 * (exit 1) — o MD final não deveria conter esse item. No modo approved-json
 * (`mainApproved`, #4339), não é mais hard-block-e-espera: o item é auto-movido
 * pra RADAR (ver acima) — o hard-block do modo MD continua como defesa-em-
 * profundidade caso algo escape a auto-demoção. Override pra slug atípico
 * legítimo: `seed/lancamentos-tool-allowlist.txt`.
 *
 * Exit codes (modo MD):
 *   0  Todas as URLs em LANÇAMENTOS são oficiais E ferramentas (ou seção vazia)
 *   1  Pelo menos 1 URL não-oficial (#160) OU 1 item sem sinal de produto (#1968)
 *   2  Erro de leitura/uso
 *
 * Exit codes (modo approved-json, #4339): 1 só se houver URL não-oficial
 * (`removed`); not_a_tool não bloqueia mais (é auto-resolvido).
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { isOfficialLancamentoUrl } from "./categorize.ts";
import { parseArgs as parseCliArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { VERSION_SIGNAL_RE } from "./lib/version-signal-detect.ts"; // #4337: extraído (fonte única)
// #4386: reusa o MESMO dedup intra-bucket já usado no Stage 1 (#4360, nome
// generalizado pelo #4667) pra checar o radar[] contra o item recém-demovido
// (ver `demoteNotATool` abaixo).
import { dedupSecondaryIntraBucket } from "./dedup-intra-edition.ts";
refuseDryRunEntrypoint(import.meta.url, "validate-lancamentos.ts"); // #17821

/**
 * #1968: allowlist de override pra a verificação positiva de ferramenta. Arquivo
 * `seed/lancamentos-tool-allowlist.txt` — 1 substring de URL por linha (`#` =
 * comentário). Um item de LANÇAMENTOS cuja URL contém qualquer entrada é tratado
 * como ferramenta verificada mesmo sem sinal positivo de produto no slug/título
 * (slug atípico legítimo). Ausente / vazio → allowlist vazia (sem override).
 *
 * #12442: com `editionDir`, soma as entradas PENDENTES da edição
 * (`{editionDir}/_internal/lancamentos-tool-allowlist-pending.txt`, mesmo
 * formato), gravadas por `scripts/add-lancamentos-allowlist-entry.ts` junto
 * com o PR que leva a linha ao master. Assim a edição corrente já vê o
 * override sem que o `seed/` do checkout compartilhado seja modificado.
 */
export const PENDING_ALLOWLIST_REL = ["_internal", "lancamentos-tool-allowlist-pending.txt"] as const;

function readAllowlistFile(p: string): string[] {
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, "").trim())
    .filter((l) => l.length > 0);
}

export function loadToolAllowlist(root: string, editionDir?: string): string[] {
  const base = readAllowlistFile(resolve(root, "seed", "lancamentos-tool-allowlist.txt"));
  if (!editionDir) return base;
  const pending = readAllowlistFile(resolve(editionDir, ...PENDING_ALLOWLIST_REL));
  return [...base, ...pending.filter((e) => !base.includes(e))];
}

/**
 * #12442: diretório da edição a partir do arquivo validado — `02-reviewed.md`
 * mora na raiz da edição; `01-approved.json`, em `_internal/`.
 */
export function editionDirFromInputPath(inputPath: string): string {
  const dir = dirname(inputPath);
  return basename(dir) === "_internal" ? dirname(dir) : dir;
}

/**
 * #11554: lista SEPARADA da allowlist de ferramenta. Responde só "o editor
 * confirmou título e escopo deste item extraído de newsletter?" (escape-hatch
 * do #9292 contra a demoção do #9250). Arquivo
 * `seed/lancamentos-extract-confirmed.txt`, mesmo formato da allowlist (1
 * substring de URL por linha, `#` = comentário). Só URL ESPECÍFICA vale:
 * padrão de caminho (`exemplo.com/blog/`) é ignorado, porque confirmar título
 * é sobre uma página que o editor olhou, nunca sobre um domínio inteiro.
 * Ausente / vazio → lista vazia (nenhum extrato sem verificação escapa).
 */
export function loadExtractConfirmedList(root: string): string[] {
  const p = resolve(root, "seed", "lancamentos-extract-confirmed.txt");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, "").trim())
    .filter((l) => l.length > 0 && !isAllowlistPathPattern(l));
}

/**
 * #11554: entrada que é PADRÃO de caminho (domínio inteiro ou seção, ex.
 * `replit.com/blog/`), e não uma URL específica. Convenção: termina em `/` ou
 * não tem caminho nenhum. Na allowlist de ferramenta, padrão e URL específica
 * valem igual (os dois respondem "é ferramenta?"); na lista de extrato
 * confirmado (`loadExtractConfirmedList`), padrão é descartado.
 */
export function isAllowlistPathPattern(entry: string): boolean {
  if (entry.endsWith("/")) return true;
  return !entry.replace(/^https?:\/\//, "").includes("/");
}

function matchesAllowlist(url: string, allowlist: string[]): boolean {
  return allowlist.some((a) => a && url.includes(a));
}

export interface ValidationResult {
  lancamento_count: number;
  invalid_urls: Array<{ url: string; line: number }>;
  /** #1799: itens que não são software/hardware (governança/política/análise). */
  non_product: Array<{ url: string; line: number }>;
  /** #1968: itens com sinal POSITIVO de ferramenta (software/hardware). */
  verified_product: Array<{ url: string; line: number }>;
  /** #1968: itens SEM sinal positivo de produto (verificação positiva falhou) —
   * mesmo que não batam em keyword de governança. Hard-block (exit 1). */
  not_a_tool: Array<{ url: string; line: number }>;
  status: "ok" | "error";
}

// #1799: casa os 3 formatos de header: `LANÇAMENTOS` solo (Stage 2 antigo),
// `## Lançamentos` (Stage 1 categorized), e `**🚀 LANÇAMENTOS**` (Stage 2
// reviewed.md — antes não casava, então o validador era no-op ali).
// #3942: `s?` no final torna o header agnóstico a singular/plural —
// `singularize-md-sections.ts` reescreve pra `LANÇAMENTO` (singular) quando a
// seção tem N=1 item, e sem o `?` esse header nunca entrava em `inSection`,
// fazendo o validador reportar `lancamento_count: 0, status: ok` (falso-negativo)
// com 1 lançamento de fato presente.
const SECTION_LANCAMENTOS_RE =
  /^(?:\*\*)?\s*(?:##\s+)?(?:🚀\s*)?lan[çc]amentos?\s*(?:\*\*)?\s*$/im;
const SECTION_BREAK_RE = /^---\s*$/m;
const URL_RE = /https?:\/\/\S+/g;

/**
 * #1799: LANÇAMENTOS só lista software/hardware (modelo, app, API, ferramenta,
 * chip, dispositivo). Documento de governança/política/manifesto/essay/relatório
 * de segurança NÃO é lançamento de produto. Sinais (no slug ou título): termos
 * de governança/política. Slug é mais confiável que o título (que pode estar
 * traduzido). Caso 260604: openai.com/index/public-policy-agenda.
 */
// Só termos de ALTA precisão de governança — `framework`/`agenda`/`blueprint`/
// `guidelines` foram removidos (review #1817): são comuns em produto real
// (LangGraph framework, app de agenda, ...). Single-words porque o slug é
// normalizado (`[-_/]→ espaço`): "public-policy-agenda" → "public policy
// agenda" casa via `policy`. O título (testado as-is) casa via `política`.
const NON_PRODUCT_RE =
  /\b(policy|policies|governance|manifesto|principles|white\s?paper|commitment|charter|testimony|pol[íi]tica|governan[çc]a|diretrizes)\b/i;

/**
 * #2277: sinais de PROGRAMA / PARCERIA / BOLSA no slug ou título.
 * Programas filantrópicos, redes de parceiros e bolsas de pesquisa NÃO são
 * lançamentos de produto — passavam no #1968 quando o slug tinha "introducing"
 * (ex: openai.com/index/introducing-openai-partner-network → "partner network"
 * vence "introducing") ou nome de empresa de IA (ex: anthropic.com/news/
 * claude-corps → "claude" casava PRODUCT_SIGNAL_RE).
 *
 * HARD-BLOCK (alta precisão — via isNonProductLancamento → isVerifiedTool):
 *   - "partner[ -]network" (programa de parceiros, não "partner API")
 *   - "corps" (programa filantrópico — sem ambiguidade com produto)
 *   - "fellowships?" (bolsa — alta precisão, cobre plural)
 *
 * Excluídos do hard-block (movidos para PROGRAM_WARN_RE abaixo):
 *   - "grants?" — aparece em "compute-grants" que pode ser produto/acesso;
 *     "Army Corps" → coberto por \bcorps\b se for programa, mas "compute grant"
 *     slug é warn-only para evitar over-block.
 *   - "partnership" — aparece em API/product slugs ("openai-google-partnership-api");
 *     warn-only até haver co-ocorrência de contexto mais forte.
 *
 * Excluídos de propósito (ambíguos):
 *   - "partner" standalone: aparece em "partner API", "partner integrations"
 *   - "program" standalone: aparece em "program synthesis", "AI program"
 *   - "initiative" standalone: muito genérico
 *   - "academy": já coberto por `isCoursePage` em categorize.ts
 */
const PROGRAM_SIGNAL_RE =
  /\bpartner[\s-]?network\b|\bcorps\b|\bfellowships?\b/i;

/**
 * #2277 (warn-only): termos de programa de MÉDIA precisão que NÃO hard-blockam
 * mas surfaçam como aviso no gate. Aplicados ao slug E título, mas NÃO entram
 * em isNonProductLancamento (não afetam isVerifiedTool → sem hard-block).
 *   - "grants?" — bolsa/grant de pesquisa; também aparece em "compute grants"
 *     legítimos → warn para o editor decidir.
 *   - "partnership" — acordo bilateral; comum em slugs de produto de parceria
 *     ("openai-google-partnership-api") → warn, não hard-block.
 */
const PROGRAM_WARN_RE = /\bgrants?\b|\bpartnership\b/i;

/**
 * #2493 (warn-only): roundup de software de conferência — post oficial que anuncia
 * vários softwares/produtos novos num mesmo artigo, em vez de página oficial de 1
 * produto específico. Warn informativo (não bloqueia o gate), pra o editor decidir
 * se é lançamento ou notícia. Aplicado SOMENTE no título (o slug raramente expõe
 * "conference roundup" de forma legível).
 *
 * Padrão detectado: "[New|Latest] … Software[s] …" com complemento vago
 * (Unlocks/Powers/Advances/Drives/Enables/Fuels + substantivo científico/plural).
 * Exemplo real 260623: "New NVIDIA AI Software Unlocks Scientific Discoveries" (ISC).
 *
 * NÃO bloqueia e NÃO entra em isNonProductLancamento — é warn-only (análogo a
 * PROGRAM_WARN_RE). Itens com sinal positivo de produto (versão/família) passam
 * mesmo que o título seja amplo.
 */
// Gaps são `[^.]{0,40}` (não `.{0,80}`) — limitados e parando no primeiro ponto
// final pra não atravessar 2 frases. Verbos são prefixos intencionais (sem `\b`
// final): `power`→powers/powering, `advanc`→advances/advancing, `driv`→drives.
// `transform` foi REMOVIDO (review #2512): casava "Transformers" (linha de modelo
// real), rebaixando hard-block legítimo a warn.
const CONFERENCE_ROUNDUP_TITLE_RE =
  /\b(?:new|latest|all\s+(?:the\s+)?news\s+from|everything\s+(?:announced|from))\b[^.]{0,40}\bsoftware(?:s)?\b[^.]{0,40}\b(?:unlock|power|advanc|driv|enabl|fuel|revolutioniz|accelerat)\w*/i;

/**
 * #2493: `true` quando o título tem sinal de roundup de software de conferência
 * (warn-only — não alimenta isNonProductLancamento nem isVerifiedTool).
 */
export function isConferenceRoundupWarn(title?: string): boolean {
  return !!title && CONFERENCE_ROUNDUP_TITLE_RE.test(title);
}

/**
 * #1852: defesa-em-profundidade pra LANÇAMENTOS que escaparam o categorize via
 * `type_hint=lancamento` (agent vence as heurísticas). Sinais no SLUG de que a
 * URL é pesquisa/case-study, não a página oficial do produto:
 *   - conferência/pesquisa (cvpr/neurips/.../arxiv/preprint)
 *   - case study / customer story
 * Match SÓ no slug (não no título): o título de um lançamento real pode citar
 * "research" sem que a URL seja um paper. Warn-only no gate, não bloqueia.
 *
 * `cli`/`sdk` ficaram de FORA (review #1875): um CLI/SDK É software/produto, e
 * flagá-los com a mensagem "não software/hardware" seria errado + ruidoso (todo
 * lançamento de CLI/SDK cairia). O caso HF CLI já é tratado no categorize
 * (`isFirstPartyToolingBlog`, host-scoped a huggingface.co/blog/).
 */
const NON_PRODUCT_SLUG_RE =
  /\b(cvpr|neurips|iclr|icml|iccv|eccv|aaai|emnlp|naacl|siggraph|arxiv|preprint|case stud(y|ies)|customer stor(y|ies))\b/i;

/**
 * #4336: título de CRONOLOGIA DE INCIDENTE DE SEGURANÇA em domínio oficial.
 * `PRODUCT_SIGNAL_RE` casa substantivo genérico (`agent`) em cobertura desse
 * tipo — não é lançamento de produto, é relato de incidente.
 *
 * Exige CO-OCORRÊNCIA de um termo de incidente (incident/intrusion/breach)
 * com "timeline" na mesma vizinhança (gap curto, sem atravessar frase) — alta
 * precisão: um lançamento real raramente combina esses dois termos.
 *
 * Caso real (#4336, 260730): "Anatomy of a Frontier Lab Agent Intrusion: A
 * Technical Timeline of the July 2026 Incident" (huggingface.co/blog/...) —
 * casava `\bagent\b` em PRODUCT_SIGNAL_RE, mas é cronologia de incidente.
 */
const INCIDENT_HINTS_RE =
  /\b(incident|intrusion|breach)\b[^.\n]{0,80}\btimeline\b|\btimeline\b[^.\n]{0,80}\b(incident|intrusion|breach)\b/i;

/**
 * #4336: título de CASE STUDY de cliente ("X helping a Y", "customer story",
 * "case study") em domínio oficial. `PRODUCT_SIGNAL_RE` casa família de marca
 * (`gemini`) + substantivo genérico (`agents`) em cobertura desse tipo.
 *
 * "helping a" é o padrão de alta precisão observado no caso real — narrativa
 * de benefício pra um terceiro, não anúncio de produto. Conservador de
 * propósito: NÃO inclui "how {X} is/are" genérico (colidiria com título de
 * explainer/tutorial legítimo — ver aviso em `isExplainerByTitle`).
 *
 * Caso real (#4336, 260730): "How Gemini Flash agents are helping a Michigan
 * dairy farmer" (blog.google/...) — casava gemini+agents em PRODUCT_SIGNAL_RE,
 * mas é case study de cliente.
 */
const CASE_STUDY_HINTS_RE = /\bhelping\s+a\b|\bcustomer\s+stor(y|ies)\b|\bcase\s+stud(y|ies)\b/i;

/**
 * #4714: título de ENSAIO DE POSICIONAMENTO ("How X Push/Advance/Shape/Drive
 * the Frontier of Y") em domínio oficial. `PRODUCT_SIGNAL_RE` casa substantivo
 * genérico plural (`models`) nesse tipo de texto — não é o lançamento de um
 * produto específico nomeado, é reflexão editorial sobre uma categoria/tema.
 *
 * "push/advance/shape/drive the frontier" é o padrão de alta precisão
 * observado no caso real — vocabulário de ensaio/thought-leadership que
 * praticamente não aparece em título de anúncio real ("Introducing X",
 * "X is now available"). Mesma classe de bug do #4336 (INCIDENT_HINTS_RE /
 * CASE_STUDY_HINTS_RE): termo genérico de alta frequência (model/models/
 * agent/platform) casando PRODUCT_SIGNAL_RE fora de contexto de anúncio.
 *
 * Caso real (#4714, 260807): "Into the Omniverse: How Open World Models
 * Push the Frontier of Physical AI" (blogs.nvidia.com/blog/open-world-models-
 * physical-ai/) — casava `\bmodels\b` em PRODUCT_SIGNAL_RE, mas é ensaio de
 * posicionamento, sem "estamos lançando X" nenhum.
 */
const POSITIONING_ESSAY_HINTS_RE =
  /\b(?:push|advanc|shap|driv|expand)\w*\s+the\s+frontier\b/i;

/**
 * #4336/#4714: `true` se o título bate em vocabulário de ALTA precisão de
 * incidente de segurança, case study de cliente, ou ensaio de posicionamento
 * — usado como negative hint que anula o sinal positivo genérico de
 * `PRODUCT_SIGNAL_RE` (agent/model/gemini/gpt sozinhos não bastam quando o
 * resto do título é claramente incidente, case study, ou ensaio).
 */
export function hasNonProductHints(title?: string): boolean {
  if (!title) return false;
  return (
    INCIDENT_HINTS_RE.test(title) ||
    CASE_STUDY_HINTS_RE.test(title) ||
    POSITIONING_ESSAY_HINTS_RE.test(title)
  );
}

/** Slug normalizado (`[-_/]→ espaço`) pra match de palavras; url crua no catch. */
function normalizedSlug(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname).replace(/[-_/]+/g, " ");
  } catch {
    return url;
  }
}

/** Slug cru (path decodificado, dashes preservados) pra match de versão (`gpt-4`, `4.5`). */
function rawSlug(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return url;
  }
}

/**
 * #12432: hífens tipográficos (U+2010–U+2015: hífen, hífen não separável,
 * figure dash, en/em dash, horizontal bar) viram `-` antes de avaliar os sinais.
 * Títulos oficiais usam U+2011 em nomes de modelo ("GPT‑6") e o `\b`/`-` dos
 * regexes de versão não casam esse caractere.
 */
function normalizeDashes(s: string): string {
  return s.replace(/[‐-―]/g, "-");
}

/**
 * #12432: slug `introducing-{nome}` com nome de modelo versionado
 * (`introducing-gpt-6-cyber`, `introducing-claude-opus-4-5`) em domínio
 * OFICIAL (#160) é o padrão de post de lançamento de modelo da OpenAI/afins.
 * Exige as duas coisas no mesmo segmento do slug: o verbo `introducing` no
 * início E um sinal de versão depois dele — `introducing-openai-partner-network`
 * não tem versão e continua caindo no hard-block de programa.
 *
 * Só o slug conta (o título é texto de marketing e é justamente o que gerou o
 * falso positivo: "Advancing the frontier of ..." casava
 * `POSITIONING_ESSAY_HINTS_RE`). Cobertura de imprensa/agregador/blog pessoal
 * nunca entra: a checagem de domínio oficial roda aqui dentro, não só no
 * chamador.
 */
const INTRODUCING_SLUG_SEGMENT_RE = /^introduc(?:e|es|ing|ed)-(.+)$/i;

export function isOfficialModelIntroducingSlug(url: string): boolean {
  if (!isOfficialLancamentoUrl(url)) return false;
  const segs = normalizeDashes(rawSlug(url)).split("/").filter(Boolean);
  return segs.some((seg) => {
    const m = INTRODUCING_SLUG_SEGMENT_RE.exec(seg);
    return !!m && VERSION_SIGNAL_RE.test(m[1]);
  });
}

export function isNonProductLancamento(url: string, rawTitle?: string): boolean {
  const slug = normalizedSlug(url);
  const title = rawTitle === undefined ? undefined : normalizeDashes(rawTitle);
  // #12432: lançamento oficial de modelo nomeado no slug — as dicas só-de-título
  // (ensaio/incidente/case study, `hasNonProductHints`) não anulam o slug. Os
  // checks de SLUG (governança, pesquisa, programa) continuam valendo abaixo.
  const titleHintsApply = !isOfficialModelIntroducingSlug(url);
  return (
    NON_PRODUCT_RE.test(slug) ||
    NON_PRODUCT_SLUG_RE.test(slug) ||
    PROGRAM_SIGNAL_RE.test(slug) ||
    // #2277: para o título, só os termos de ALTA precisão (PROGRAM_SIGNAL_RE);
    // grants?/partnership ficam em PROGRAM_WARN_RE (warn-only) e NÃO hard-blockam
    // via título — evita over-block de títulos editoriais com essas palavras.
    (!!title && (NON_PRODUCT_RE.test(title) || PROGRAM_SIGNAL_RE.test(title))) ||
    // #4336: incidente de segurança / case study de cliente — hard-block mesmo
    // quando PRODUCT_SIGNAL_RE casou um substantivo genérico (agent/gemini/etc).
    (titleHintsApply && hasNonProductHints(title))
  );
}

/**
 * #2277: verifica se a URL/título tem sinal de programa de MÉDIA precisão
 * (grants?/partnership). Warn-only — NÃO alimenta isNonProductLancamento nem
 * isVerifiedTool; surfaça no gate para decisão editorial.
 */
export function isProgramWarn(url: string, title?: string): boolean {
  const slug = normalizedSlug(url);
  return (
    PROGRAM_WARN_RE.test(slug) ||
    (!!title && PROGRAM_WARN_RE.test(title))
  );
}

/**
 * #1968: verificação POSITIVA de que o item é uma FERRAMENTA (software/hardware).
 * Inverte o ônus do #1799: em vez de só flagar governança (filtro negativo),
 * exige um sinal positivo de produto. Sem sinal → `not_a_tool` (hard-block),
 * mesmo que não bata em keyword de governança — pega parceria/evento/programa/
 * relatório que passariam no filtro negativo (ex: nvidia-and-lg-group-ai-factory,
 * openai.com/index/economic-research-exchange).
 *
 * Sinais (slug normalizado + título):
 *  - verbos de lançamento (introducing/launch/announcing/released/ships/…, PT lança/disponível/…);
 *  - substantivos de produto (model/app/api/sdk/cli/chip/gpu/device/tool/platform/agent/…);
 *  - famílias de produto de IA de alta frequência (gpt/claude/gemini/llama/… —
 *    pragmático: esta é uma newsletter de IA; o allowlist cobre o resto).
 *  - número de versão no slug CRU (`gpt-4`, `4.5`, `v2`, `claude-opus-4-5`).
 */
// Nota (#1968 code-review): `update`/`feature` foram REMOVIDOS — genéricos demais
// (`company-update`, `policy-update` furavam o gate como "produto"). Lançamentos
// reais de update/feature quase sempre co-ocorrem com model/launch/família.
const PRODUCT_SIGNAL_RE =
  /\b(introduc(?:e|es|ing|ed)|launch(?:es|ing|ed)?|announc(?:e|es|ing|ed)|unveil(?:s|ing|ed)?|releas(?:e|es|ed|ing)|ship(?:s|ping|ped)?|debut(?:s|ing|ed)?|now\s?available|available\s?now|generally\s?available|general\s?availability|early\s?access|preview|beta|model|models|app|apps|api|apis|sdk|cli|chip|chips|gpu|gpus|tpu|device|devices|hardware|wearable|robot|robots|bot|bots|tool|tools|toolkit|framework|library|runtime|platform|plugin|extension|agent|agents|assistant|copilot|version|product|products|lan[çc]a(?:mos|mento|r|ou)?|dispon[íi]vel|apresenta(?:ndo|m)?|estreia|atualiza[çc][ãa]o|gpt|claude|gemini|llama|mistral|grok|sora|dall\s?e|whisper|qwen|phi|flux|imagen|veo|copilot)\b/iu;

// #4337: VERSION_SIGNAL_RE (versão de produto no slug CRU — `gpt-4`,
// `claude-opus-4-5`, `4.5`, `v2`, `7b`, `o3`) foi extraído pra
// `lib/version-signal-detect.ts` (fonte única — `launch-heuristics.ts`
// também precisa do sinal). Ver docstring lá para o racional completo do
// regex (major restrito a 1-2 dígitos pra não casar anos, etc).

// Path segment `/product(s)/` — página oficial de produto (ex: blog.google/.../
// products/notebooklm/...). Sinal estrutural, mais forte que keyword no slug.
const PRODUCT_PATH_RE = /\/products?\//i;

/**
 * #2493: `true` para `huggingface.co/blog/{org}/{model-slug}` — post de org
 * publicado no blog da HuggingFace com 3+ segmentos de path após o host
 * (blog + org + slug). Sinal estrutural de model release / lançamento de produto
 * publicado na plataforma da HF por uma org terceira.
 *
 * Distingue de `huggingface.co/blog/{slug}` (post HF próprio — 2 segmentos)
 * e de `huggingface.co/{model-card}` (model card — sem "blog"). Não coincide
 * com `isFirstPartyToolingBlog` (CLI/SDK post em huggingface.co/blog/ com
 * 2 segmentos — ferramenta da própria HF, → noticias).
 */
function isHuggingFaceOrgBlogPost(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.hostname.replace(/^www\./, "") !== "huggingface.co") return false;
    const segs = u.pathname.split("/").filter(Boolean);
    // /blog/{org}/{slug} → exatamente 3 segmentos; /blog/{slug} → 2 (HF próprio).
    // Exato (não `>= 3`, review #2512): paths mais fundos (/blog/org/slug/about,
    // releases/notes) não são páginas de release de modelo.
    return segs.length === 3 && segs[0].toLowerCase() === "blog";
  } catch {
    return false;
  }
}

/**
 * #11530: post de blog/changelog/news do próprio fornecedor cujo slug não traz
 * nome de produto (caso real 261029: `replit.com/blog/anyone-can-bring-ideas-
 * to-company-codebase`, anúncio de disponibilidade dos Cloud Agents). O slug
 * sozinho não dá sinal, mas o caminho é de canal oficial de anúncio e o TÍTULO
 * traz verbo de lançamento/disponibilidade. Só o título conta aqui: "now" no
 * slug é comum demais (`how-we-now-think-about-x`). Os chamadores só aplicam
 * isto a URL de domínio oficial (#160), e governança/pesquisa continua
 * vencendo antes (`isNonProductLancamento` em `isVerifiedTool`).
 */
const ANNOUNCEMENT_PATH_RE =
  /\/(?:blog|changelog|news|newsroom|updates|releases?|release-notes)(?:\/|$)/i;
const AVAILABILITY_TITLE_RE =
  /\b(?:now|available|availability|introduc(?:e|es|ing|ed)|rolling\s+out|agora|dispon[íi]ve(?:l|is)|chega(?:m)?)\b/iu;

function isAnnouncementPostWithAvailabilityTitle(raw: string, title: string): boolean {
  return !!title && ANNOUNCEMENT_PATH_RE.test(raw) && AVAILABILITY_TITLE_RE.test(title);
}

export function hasProductSignal(url: string, title?: string): boolean {
  const norm = normalizedSlug(url);
  const raw = normalizeDashes(rawSlug(url));
  const t = normalizeDashes(title ?? "");
  return (
    PRODUCT_PATH_RE.test(raw) ||
    isOfficialModelIntroducingSlug(url) ||
    isAnnouncementPostWithAvailabilityTitle(raw, t) ||
    // #2493: huggingface.co/blog/{org}/{slug} = org released model/tool on HF
    isHuggingFaceOrgBlogPost(url) ||
    PRODUCT_SIGNAL_RE.test(norm) ||
    PRODUCT_SIGNAL_RE.test(t) ||
    VERSION_SIGNAL_RE.test(raw) ||
    VERSION_SIGNAL_RE.test(t)
  );
}

/**
 * #1968: `true` se o item é uma ferramenta verificada. Allowlist (override pro
 * editor, slug atípico legítimo) vence tudo. Senão: governança/pesquisa/programa
 * (termos de alta precisão) → não é ferramenta (reforço #1799/#2277);
 * senão exige sinal positivo.
 *
 * Nota: grants?/partnership ficam em PROGRAM_WARN_RE (warn-only) e NÃO entram
 * em isNonProductLancamento — portanto não afetam isVerifiedTool. Isso evita
 * hard-block de lançamentos de produto que mencionem parceria no slug/título.
 */
export function isVerifiedTool(url: string, title?: string, allowlist: string[] = []): boolean {
  if (matchesAllowlist(url, allowlist)) return true;
  if (isNonProductLancamento(url, title)) return false;
  return hasProductSignal(url, title);
}

/**
 * Extrai todas as URLs da seção LANÇAMENTOS do MD. Retorna array
 * de { url, line } onde line é 1-indexed.
 */
export function extractLancamentoUrls(
  text: string,
): Array<{ url: string; line: number; title?: string }> {
  const lines = text.split("\n");
  let inSection = false;
  const out: Array<{ url: string; line: number; title?: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (SECTION_LANCAMENTOS_RE.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection && SECTION_BREAK_RE.test(line)) {
      // --- termina a seção
      inSection = false;
      continue;
    }
    if (inSection) {
      // Outro header de seção (ex: PESQUISAS, ## Pesquisas) também encerra.
      // #587: aceita formato Stage 1 (`## Header`) além de Stage 2 (`HEADER` solo).
      const trimmed = line.trim();
      const isPlainCaps = /^[A-ZÇÃÕÁÉÍÓÚÊÔ ]+$/.test(trimmed) && trimmed.length > 5;
      const isMdHeader = /^##\s+\S/.test(trimmed);
      // #1799: header bold do reviewed.md (ex `**📡 RADAR**`) também encerra —
      // senão a seção bold de LANÇAMENTOS vazaria pros próximos blocos. Exige:
      // (a) bold sem url/link (não confundir com item `**[Título](url)**`), e
      // (b) conteúdo UPPERCASE — section headers são caixa-alta (`RADAR`,
      // `USE MELHOR`), itens não (`**Produto v2**` tem minúscula → não encerra,
      // não trunca a seção). Review #1817.
      const boldInner = trimmed.replace(/^\*\*|\*\*$/g, "").trim();
      const isBoldHeader =
        /^\*\*[^*]+\*\*$/.test(trimmed) &&
        !/https?:\/\//.test(trimmed) &&
        !trimmed.includes("[") &&
        /\p{L}/u.test(boldInner) &&
        !/[a-zà-ÿ]/.test(boldInner);
      if (isPlainCaps || isMdHeader || isBoldHeader) {
        inSection = false;
        continue;
      }
      // #1978: captura o TÍTULO do formato canônico `**[Título](url)**` (ou
      // `[Título](url)`) — pra o MD-mode passar o título a isVerifiedTool igual
      // ao approved-mode (simetria: sinal de produto que vive no título não é
      // mais perdido no gate do §2).
      const mdLinkRe = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
      let md: RegExpExecArray | null;
      while ((md = mdLinkRe.exec(line)) !== null) {
        const title = md[1].trim();
        const url = md[2].replace(/[).,;]+$/, "");
        out.push({ url, line: i + 1, title });
      }
      // URLs nuas (sem título): remove primeiro os links markdown da linha pra
      // não recapturar a URL do `[t](url)` (nem a URL-âncora `[url](url)` com `]`
      // sobrando — caso contrived de teste). Linhas legacy (URL solta) seguem
      // capturadas sem título.
      const lineNoMdLinks = line.replace(/\[[^\]]+\]\(https?:\/\/[^)\s]+\)/g, "");
      for (const m of lineNoMdLinks.matchAll(URL_RE)) {
        const url = m[0].replace(/[).,;]+$/, "");
        out.push({ url, line: i + 1 });
      }
    }
  }

  return out;
}

export function validateLancamentos(text: string, allowlist: string[] = []): ValidationResult {
  const urls = extractLancamentoUrls(text);
  // Markdown links [url](url) duplicate the URL — dedup by url string.
  const seen = new Set<string>();
  const unique = urls.filter((u) => {
    if (seen.has(u.url)) return false;
    seen.add(u.url);
    return true;
  });

  const invalid = unique.filter((u) => !isOfficialLancamentoUrl(u.url));
  // #1968: verificação POSITIVA — só URLs oficiais entram na conta (não-oficial
  // já é error por #160; não dupla-flagar). Sem sinal de produto → not_a_tool.
  // #1978: passa o título (capturado de `[Título](url)`) — simetria com approved-mode.
  const official = unique.filter((u) => isOfficialLancamentoUrl(u.url));
  const verified_product = official.filter((u) => isVerifiedTool(u.url, u.title, allowlist));
  // #2493: roundup de conferência → rebaixar de hard-block (not_a_tool) para
  // warn informativo (non_product). Item sem sinal de produto E com sinal de
  // roundup não bloqueia o gate — editor decide no resumo.
  const not_a_tool = official.filter(
    (u) => !isVerifiedTool(u.url, u.title, allowlist) && !isConferenceRoundupWarn(u.title),
  );
  // #1799/#2277/#2493: itens de governança/política/análise/roundup — warn (não muda
  // o status, que segue regido pela regra de domínio oficial #160 + not_a_tool #1968).
  // Inclui: (a) isNonProductLancamento (hard-block terms), (b) isProgramWarn
  // (grants?/partnership), (c) #2493 isConferenceRoundupWarn (roundup de software de
  // conferência — warn, não erro). Exclui itens já em not_a_tool para evitar
  // double-reporting do mesmo item com mensagens conflitantes (#2277).
  const not_a_tool_urls = new Set(not_a_tool.map((u) => u.url));
  // #2512: roundup-warn só se aplica a item NÃO verificado como produto. Um
  // produto real com título "roundup-like" (ex: "New PyTorch Software Powers...")
  // já está em verified_product — não duplicar como warn de non_product.
  const verified_urls = new Set(verified_product.map((u) => u.url));
  const non_product = unique.filter(
    (u) =>
      !not_a_tool_urls.has(u.url) &&
      (isNonProductLancamento(u.url, u.title) ||
        isProgramWarn(u.url, u.title) ||
        (isConferenceRoundupWarn(u.title) && !verified_urls.has(u.url))),
  );
  return {
    lancamento_count: unique.length,
    invalid_urls: invalid,
    non_product,
    verified_product,
    not_a_tool,
    // #1968: status error se URL não-oficial (#160) OU item sem sinal de produto.
    status: invalid.length === 0 && not_a_tool.length === 0 ? "ok" : "error",
  };
}

// ---------------------------------------------------------------------------
// Modo approved-json (#876) — valida `lancamento[]` no 01-approved.json
// e devolve a lista de URLs removidas para que `sync-intro-count.ts` ajuste
// menções narrativas a "X lançamentos" no intro.
// ---------------------------------------------------------------------------

export interface LancamentoRemoved {
  url: string;
  title?: string;
  reason: string;
}

export interface LancamentosRemovedSummary {
  removed: LancamentoRemoved[];
  /** #1799: itens que parecem governança/política/análise (warn, não removidos
   * automaticamente — decisão editorial no gate). */
  flagged_non_product: Array<{ url: string; title?: string }>;
  /** #1968: itens oficiais SEM sinal positivo de produto (verificação positiva
   * falhou). #4339: não é mais warning-only — `mainApproved` (CLI) auto-move
   * esses itens de `lancamento[]` pra `radar[]` via `demoteNotATool` (allowlist
   * continua sendo o escape-hatch pra falso-positivo de slug atípico). */
  not_a_tool: Array<{ url: string; title?: string }>;
  /** #9250: newsletter_extracted sem summary verificado — auto-demovido pra radar[]. */
  unverified_extract: Array<{ url: string; title?: string }>;
  original_count: number;
  /** #4339: reflete a composição de LANÇAMENTOS APÓS a auto-demoção de
   * not_a_tool (não só a remoção de URL não-oficial). */
  final_count: number;
}

/**
 * #9250: item extraído de newsletter capturada (`flag: newsletter_extracted`)
 * só entra em LANÇAMENTOS com summary real E `verify_verdict` `accessible`/`anti_bot`
 * (#9292; verdict ausente segue rebaixado). Escape-hatch do editor: a URL em
 * `seed/lancamentos-extract-confirmed.txt` (#11554), nunca a allowlist de
 * ferramenta — "é ferramenta" e "título confirmado" são perguntas diferentes.
 * Sem isso o título/escopo do item nunca foi confirmado contra a página de
 * destino (caso real 261001: título = assunto do e-mail da 7min.ai, sem
 * summary, `verify_verdict: uncertain`). Demovido pra radar[] junto com os
 * `not_a_tool` (mesmo mecanismo do #4339).
 */
export function isUnverifiedNewsletterExtract(
  item: { [k: string]: unknown },
  confirmedExtracts: string[] = [],
): boolean {
  if (item.flag !== "newsletter_extracted") return false;
  // #9292: URL confirmada pelo editor nunca é rebaixada. #11554: a confirmação
  // vem da lista própria (`loadExtractConfirmedList`), não da allowlist de
  // ferramenta; padrão de caminho é ignorado mesmo se chegar aqui por chamada
  // direta.
  const url = typeof item.url === "string" ? item.url : "";
  const specific = confirmedExtracts.filter((a) => a && !isAllowlistPathPattern(a));
  if (url && matchesAllowlist(url, specific)) return false;
  const summary = typeof item.summary === "string" ? item.summary.trim() : "";
  // #9292: `anti_bot` (Cloudflare em site oficial, ex. openai.com) conta como
  // verificado — a página existe, só bloqueou o fetch automatizado.
  const verified = item.verify_verdict === "accessible" || item.verify_verdict === "anti_bot";
  return !summary || !verified;
}

interface ApprovedShape {
  lancamento?: Array<{ url?: string; title?: string; [k: string]: unknown }>;
  /** #4339: destino da auto-demoção de itens not_a_tool. */
  radar?: Array<{ url?: string; title?: string; [k: string]: unknown }>;
  [k: string]: unknown;
}

/**
 * Valida o array `lancamento[]` do 01-approved.json. URLs não-oficiais
 * vão para `removed` com a razão `non_official_domain`. URLs vazias são
 * ignoradas (não contam como original nem como removido).
 */
export function validateLancamentosFromApproved(
  approved: ApprovedShape,
  allowlist: string[] = [],
  confirmedExtracts: string[] = [],
): LancamentosRemovedSummary {
  const list = Array.isArray(approved.lancamento) ? approved.lancamento : [];
  const removed: LancamentoRemoved[] = [];
  const flagged_non_product: Array<{ url: string; title?: string }> = [];
  const not_a_tool: Array<{ url: string; title?: string }> = [];
  const unverified_extract: Array<{ url: string; title?: string }> = [];
  let kept = 0;
  // #4339: contagem PÓS auto-demoção de not_a_tool (ver `demoteNotATool`) —
  // diferente de `kept` (que só desconta não-oficiais, usado no cálculo de
  // `original_count`). `final_count` precisa refletir a composição REAL de
  // LANÇAMENTOS depois que `mainApproved` move os itens not_a_tool pra
  // radar — senão `sync-intro-count.ts` (que usa `final_count` pra ajustar
  // "X lançamentos" no intro) subcontaria a demoção e a narrativa ficaria
  // inflada em relação ao que de fato aparece na seção.
  let keptAfterDemotion = 0;

  for (const item of list) {
    const url = typeof item.url === "string" ? item.url : "";
    if (!url) continue;
    const title = typeof item.title === "string" ? item.title : undefined;
    const official = isOfficialLancamentoUrl(url);
    if (official) {
      kept++;
    } else {
      removed.push({ url, title, reason: "non_official_domain" });
    }
    // #1968/#2493: verificação positiva só nos itens oficiais (não-oficial já é
    // removido por #160; não dupla-flagar). Sem sinal de produto → not_a_tool
    // (hard-block), EXCETO roundup de conferência (#2493) → flagged_non_product
    // (warn-only, não bloqueia o gate).
    const isNatool =
      official &&
      !isVerifiedTool(url, title, allowlist) &&
      !isConferenceRoundupWarn(title);
    if (isNatool) {
      not_a_tool.push({ url, title });
    } else if (isUnverifiedNewsletterExtract(item, confirmedExtracts)) {
      // #9292: sem condicionar a `official` — `demoteNotATool` rebaixa
      // independentemente do domínio, e o resumo tem de contar o que move.
      unverified_extract.push({ url, title });
    } else if (official) {
      keptAfterDemotion++;
    }
    // #1799/#2277/#2493: classificação produto-vs-governança é independente do domínio —
    // openai.com/index/public-policy-agenda é oficial mas NÃO é produto. Inclui
    // também isProgramWarn (grants?/partnership) e isConferenceRoundupWarn (#2493)
    // — warn-only. Exclui itens já em not_a_tool para evitar double-reporting (#2277).
    // #2512: roundup-warn só pra item NÃO verificado como produto — um produto real
    // com título "roundup-like" não deve gerar warn espúrio de non-product.
    const roundupWarn =
      official && isConferenceRoundupWarn(title) && !isVerifiedTool(url, title, allowlist);
    if (!isNatool && (isNonProductLancamento(url, title) || isProgramWarn(url, title) || roundupWarn)) {
      flagged_non_product.push({ url, title });
    }
  }

  const original_count = kept + removed.length;
  return {
    removed,
    flagged_non_product,
    not_a_tool,
    unverified_extract,
    original_count,
    final_count: keptAfterDemotion,
  };
}

export interface DemoteNotAToolResult {
  /** Cópia de `approved` com itens not_a_tool movidos de `lancamento[]` para `radar[]`. */
  approved: ApprovedShape;
  /** Itens efetivamente movidos (mesma forma de `not_a_tool` do summary). */
  demoted: Array<{ url: string; title?: string }>;
  /** #4386: itens demovidos que colidiram (mesmo lançamento) com um item já
   *  presente em `radar[]` — consolidados via `dedupSecondaryIntraBucket`
   *  em vez de duplicados. `url` é o item descartado; `consolidated_into` é
   *  o item de `radar[]` mantido. */
  consolidated: Array<{ url: string; title?: string; consolidated_into: string }>;
}

/**
 * #4339: `not_a_tool` era warning-only — o sinal já era correto (item
 * corretamente flagado gate após gate), mas nada agia sobre ele, e o item
 * sobrevivia até o editor mover manualmente (caso real: mesmo item
 * sinalizado em 2 gates seguidos da mesma edição, 260730, sem correção).
 *
 * Esta função move automaticamente todo item `not_a_tool` de `lancamento[]`
 * para `radar[]` — sem esperar decisão do editor. Não é "aposta arriscada":
 * `isVerifiedTool` já é a verificação de ALTA precisão do #1968 (allowlist
 * cobre o escape-hatch de falso-positivo — slug atípico legítimo vai pra
 * `seed/lancamentos-tool-allowlist.txt`, e a partir daí nunca mais aparece
 * como not_a_tool). Reservar confirmação manual só faria sentido se
 * houvesse uma categoria de "not_a_tool ambíguo" — não há: pós-allowlist,
 * not_a_tool já É o sinal de alta confiança que a issue pede.
 *
 * #4386: um item demovido pra `radar[]` pode ser a MESMA matéria que um item
 * já presente em `radar[]` vindo da Etapa 1 (ex: model-card oficial demovido
 * duplicando uma cobertura de imprensa do mesmo lançamento que a categorização
 * já tinha posto em radar — nenhum dos 2 mecanismos sabia do timing do
 * outro). `dedupSecondaryIntraBucket` (#4360) já resolve exatamente esse
 * tipo de colisão dentro de um bucket — reusada aqui contra o `radar[]` CHEIO
 * (pré-existente + recém-demovido), não só os itens demovidos entre si, pra
 * pegar a colisão que o Stage 1 (que só rodou sobre `lancamento[]`) não podia
 * ver.
 *
 * Pure function — não muta `approved` (retorna cópia nova).
 */
export function demoteNotATool(
  approved: ApprovedShape,
  allowlist: string[] = [],
  confirmedExtracts: string[] = [],
): DemoteNotAToolResult {
  const list = Array.isArray(approved.lancamento) ? approved.lancamento : [];
  const radar = Array.isArray(approved.radar) ? [...approved.radar] : [];
  const kept: typeof list = [];
  const demoted: Array<{ url: string; title?: string }> = [];

  for (const item of list) {
    const url = typeof item.url === "string" ? item.url : "";
    const title = typeof item.title === "string" ? item.title : undefined;
    const official = !!url && isOfficialLancamentoUrl(url);
    const isNatool =
      official && !isVerifiedTool(url, title, allowlist) && !isConferenceRoundupWarn(title);
    if (isNatool) {
      demoted.push({ url, title });
      radar.push({ ...item, demoted_from: "lancamento", demoted_reason: "not_a_tool" });
    } else if (isUnverifiedNewsletterExtract(item, confirmedExtracts)) {
      // #9250: newsletter_extracted sem summary verificado nunca fica em LANÇAMENTOS.
      demoted.push({ url, title });
      radar.push({ ...item, demoted_from: "lancamento", demoted_reason: "unverified_newsletter_extract" });
    } else {
      kept.push(item);
    }
  }

  // #4386: só vale rodar o dedup extra se algo foi de fato demovido nesta
  // chamada (senão radar[] não mudou aqui — nada novo pra consolidar) e se há
  // pelo menos 2 itens com URL pra comparar entre si.
  let finalRadar = radar;
  const consolidated: Array<{ url: string; title?: string; consolidated_into: string }> = [];
  if (demoted.length > 0) {
    const withUrl = radar.filter(
      (r): r is typeof r & { url: string } => typeof r.url === "string" && r.url.length > 0,
    );
    const withoutUrl = radar.filter((r) => !(typeof r.url === "string" && r.url.length > 0));
    if (withUrl.length > 1) {
      const { kept: dedupedRadar, removed } = dedupSecondaryIntraBucket(withUrl);
      if (removed.length > 0) {
        // Ordem: itens deduped primeiro, depois os (raros) sem URL, que não
        // participam do dedup por URL e ficam intocados.
        finalRadar = [...dedupedRadar, ...withoutUrl];
        for (const r of removed) {
          consolidated.push({ url: r.url, title: r.title, consolidated_into: r.consolidated_into });
        }
      }
    }
  }

  return {
    approved: { ...approved, lancamento: kept, radar: finalRadar },
    demoted,
    consolidated,
  };
}

function mainApproved(args: Record<string, string>, ROOT: string): void {
  const approvedPath = resolve(ROOT, args.approved);
  if (!existsSync(approvedPath)) {
    console.error(`Arquivo não existe: ${approvedPath}`);
    process.exit(2);
  }
  let approved: ApprovedShape;
  try {
    approved = JSON.parse(readFileSync(approvedPath, "utf8")) as ApprovedShape;
  } catch (err) {
    console.error(`Falha ao parsear ${approvedPath}: ${(err as Error).message}`);
    process.exit(2);
  }
  // #12442: entradas pendentes da edição (PR da allowlist ainda não mergeado).
  const allowlist = loadToolAllowlist(ROOT, args["edition-dir"] ? resolve(ROOT, args["edition-dir"]) : editionDirFromInputPath(approvedPath));
  const confirmedExtracts = loadExtractConfirmedList(ROOT);
  const summary = validateLancamentosFromApproved(approved, allowlist, confirmedExtracts);
  console.log(JSON.stringify(summary, null, 2));

  if (args["write-removed"]) {
    const outPath = resolve(ROOT, args["write-removed"]);
    writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
  }

  // #1799/#2277: warn de não-produto (governança/política/programa/parceria) —
  // surfaça no gate, não bloqueia (decisão editorial; pode ser oficial mas
  // não-produto, ou parceria ambígua com grants?/partnership).
  if (summary.flagged_non_product.length > 0) {
    console.error(
      `\n⚠️ ${summary.flagged_non_product.length} item(ns) de LANÇAMENTOS parece(m) governança/política/pesquisa/programa/parceria, não página oficial de produto (#1799/#1852/#2277):`,
    );
    for (const f of summary.flagged_non_product) {
      const titleHint = f.title ? ` ("${f.title.slice(0, 60)}")` : "";
      console.error(`  ${f.url}${titleHint}`);
    }
    console.error(
      "Revise no gate: LANÇAMENTOS só lista produto (modelo/app/API/ferramenta/chip/dispositivo).",
    );
  }

  if (summary.removed.length > 0) {
    console.error(
      `\n⚠️ ${summary.removed.length} de ${summary.original_count} lançamento(s) removido(s) (URL não-oficial):`,
    );
    for (const r of summary.removed) {
      const titleHint = r.title ? ` ("${r.title.slice(0, 60)}")` : "";
      console.error(`  ${r.url}${titleHint}`);
    }
  }

  // #4339: not_a_tool não é mais warning-only — auto-demove pra RADAR (o sinal
  // já é #1968 de alta precisão; allowlist cobre o escape-hatch de FP). Reescreve
  // `01-approved.json` (mesmo path de `--approved`) com o item já movido, ANTES
  // do writer rodar — o item nunca chega a aparecer em LANÇAMENTOS na newsletter.
  if (summary.not_a_tool.length > 0 || summary.unverified_extract.length > 0) {
    const { approved: demotedApproved, demoted, consolidated } = demoteNotATool(approved, allowlist, confirmedExtracts);
    writeFileSync(approvedPath, JSON.stringify(demotedApproved, null, 2) + "\n", "utf8");
    console.error(
      `\n➡️  [aviso, não bloqueia] ${demoted.length} item(ns) de LANÇAMENTOS sem sinal POSITIVO de produto (não parece ferramenta — parceria/evento/programa/relatório?) ou extraído(s) de newsletter sem summary verificado (#9250) foram movidos automaticamente para RADAR (#4339):`,
    );
    for (const n of demoted) {
      const titleHint = n.title ? ` ("${n.title.slice(0, 60)}")` : "";
      console.error(`  ${n.url}${titleHint}`);
    }
    console.error(
      "Se algum destes for ferramenta legítima de slug atípico, rode scripts/add-lancamentos-allowlist-entry.ts --entry <url> --edition-dir <edição> (abre PR com a linha da seed/lancamentos-tool-allowlist.txt, #12442) e rode novamente. " +
        "Se for extrato de newsletter cujo título e escopo você conferiu na página, adicione a URL a seed/lancamentos-extract-confirmed.txt (#11554).",
    );
    // #4386: item demovido colidiu com um item JÁ presente em radar[] — foram
    // consolidados (não duplicados) via o mesmo dedup intra-bucket do #4360.
    if (consolidated.length > 0) {
      console.error(
        `\n🔗 ${consolidated.length} item(ns) demovido(s) consolidado(s) com item já existente em RADAR (mesmo lançamento, #4386):`,
      );
      for (const c of consolidated) {
        const titleHint = c.title ? ` ("${c.title.slice(0, 60)}")` : "";
        console.error(`  ${c.url}${titleHint} → mantido: ${c.consolidated_into}`);
      }
    }
  }

  if (summary.removed.length > 0) {
    process.exit(1);
  }
}

/** CLI exportada para os runners (#14599, `scripts/lib/cli-in-process.ts`); `argv` default = `process.argv.slice(2)`. */
export function main(argv: string[] = process.argv.slice(2)): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  // #926: usar parser compartilhado. Adiciona suporte a --md/--in (#902) sem
  // quebrar compatibilidade com posicional `<md-path>`.
  const { values: flagArgs, positional } = parseCliArgs(argv);

  // Modo approved-json (#876)
  if (flagArgs.approved) {
    mainApproved(flagArgs, ROOT);
    return;
  }

  // #902: aceita --md ou --in como alias para o posicional. Posicional ainda
  // funciona para retrocompatibilidade.
  const arg = flagArgs["md"] ?? flagArgs["in"] ?? positional[0];
  if (!arg) {
    console.error(
      "Uso: validate-lancamentos.ts <md-path>\n" +
        "  ou: validate-lancamentos.ts --md <md-path>\n" +
        "  ou: validate-lancamentos.ts --in <md-path>\n" +
        "  ou: validate-lancamentos.ts --approved <01-approved.json> [--write-removed <path>]",
    );
    process.exit(2);
  }
  const path = resolve(ROOT, arg);
  if (!existsSync(path)) {
    console.error(`Arquivo não existe: ${path}`);
    process.exit(2);
  }
  const text = readFileSync(path, "utf8");
  // #12442: entradas pendentes da edição (PR da allowlist ainda não mergeado).
  const allowlist = loadToolAllowlist(ROOT, flagArgs["edition-dir"] ? resolve(ROOT, flagArgs["edition-dir"]) : editionDirFromInputPath(path));
  const result = validateLancamentos(text, allowlist);
  console.log(JSON.stringify(result, null, 2));
  // #1799/#2277: warn de não-produto (governança/política/programa/parceria) —
  // informativo (o gate forte do #1968 é via not_a_tool; not_a_tool já excluído
  // de non_product para evitar double-reporting).
  if (result.non_product.length > 0) {
    console.error(
      `\n⚠️ ${result.non_product.length} item(ns) de LANÇAMENTOS parece(m) governança/política/pesquisa/programa/parceria, não página oficial de produto (#1799/#1852/#2277):`,
    );
    for (const u of result.non_product) {
      console.error(`  linha ${u.line}: ${u.url}`);
    }
  }
  if (result.invalid_urls.length > 0) {
    console.error(
      `\n❌ [BLOQUEIA o gate da Etapa 4, exit 1] ${result.invalid_urls.length} URL(s) em LANÇAMENTOS não bate(m) com whitelist oficial:`,
    );
    for (const u of result.invalid_urls) {
      console.error(`  linha ${u.line}: ${u.url}`);
    }
    console.error(
      "\nReclassifique como NOTÍCIAS ou substitua por link de domínio oficial. Veja editorial-rules.md → 'Lançamentos só com link oficial'.",
    );
  }
  // #1968: verificação POSITIVA — item oficial sem sinal de produto = not_a_tool.
  if (result.not_a_tool.length > 0) {
    console.error(
      `\n❌ [BLOQUEIA o gate da Etapa 4, exit 1] ${result.not_a_tool.length} item(ns) de LANÇAMENTOS sem sinal POSITIVO de produto (não parece ferramenta — parceria/evento/programa/relatório?) (#1968):`,
    );
    for (const u of result.not_a_tool) {
      console.error(`  linha ${u.line}: ${u.url}`);
    }
    console.error(
      "\nMova pra NOTÍCIAS, ou — se for ferramenta legítima de slug atípico — adicione a URL (ou o padrão de caminho, ex. `exemplo.com/blog/`) a seed/lancamentos-tool-allowlist.txt.",
    );
  }
  if (result.status === "error") {
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}

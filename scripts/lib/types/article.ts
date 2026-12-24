/**
 * article.ts (#650 Tier C) — tipos compartilhados de artigos editoriais.
 *
 * Antes deste módulo, `Article` estava definido em pelo menos 2 lugares com
 * shapes ligeiramente diferentes:
 * - `scripts/categorize.ts` (campos básicos)
 * - `scripts/render-categorized-md.ts` (mais campos: score, rank, highlight…)
 *
 * Esta é a definição canônica unificada. Outros scripts que precisarem de
 * subset específico podem usar `Pick<Article, ...>` ou criar alias local.
 */

/**
 * Estrutura canônica de artigo na pipeline editorial. Inclui todos os campos
 * potencialmente populados ao longo do pipeline (post-categorize, post-scorer,
 * post-enrichment).
 *
 * O escape hatch `[key: string]: unknown` é mantido por compatibilidade —
 * caller pode receber JSON com campos não-mapeados (debugging, novos hooks
 * sendo testados). Eliminar quando todos os usos forem migrados pra Zod
 * schemas estritos.
 */
import type { ClusterSource } from "../cluster-sources.ts";

export interface Article {
  /** URL canônico (já dedupado, normalizado) */
  url: string;

  // ---- Identificação básica ------------------------------------------------
  title?: string;
  summary?: string;
  /** Tipo declarado pela fonte (lançamento/pesquisa/notícia) — pista pra
   *  categorize.ts decidir bucket quando o domínio é ambíguo. */
  type_hint?: string;
  /**
   * #6647: ID da regra/sinal que decidiu `category` (ex:
   * `tutorial-domain`, `lancamento-type-hint`) — ou um dos dois defaults
   * silenciosos do motor (`lancamento-default`/`noticias-default`), ver
   * `isFallbackCategorizationRule` em `scripts/lib/launch-heuristics.ts`.
   * Setado por `categorizeArticles()` (scripts/categorize.ts) a partir de
   * `categorizeWithRule()`; puramente aditivo — nunca influencia `category`.
   *
   * Opcional (não obrigatório) porque toda edição gerada ANTES do #6647
   * não tem este campo — `01-categorized.json` de edições antigas persiste
   * artigos sem `category_rule`, e isso é esperado, não um dado faltando por
   * erro. `scripts/analyze-bucket-overrides.ts --rules` trata a ausência
   * como "sem dado" (exclui do denominador), nunca como fallback.
   */
  category_rule?: string;

  /** #16640: seção declarada pela própria página ("Tutoriais" → "tutorial"),
   *  extraída do HTML pelo verify-accessibility. Ausente = não declarada ou
   *  página não lida. */
  page_section?: "tutorial";

  // ---- Datas (#496, #649) --------------------------------------------------
  /** Data de publicação no formato ISO 8601. */
  date?: string;
  /** Algumas pipelines gravam `published_at` em vez de `date`. */
  published_at?: string;
  /** True quando a data não pôde ser verificada via verify-dates (timeout, 403). */
  date_unverified?: boolean;

  // ---- Scoring (set pelo scorer) -------------------------------------------
  /** Score 0-100 atribuído pelo scorer. */
  score?: number;
  /**
   * #4842 (generaliza #3920): score antes de QUALQUER bônus/penalidade
   * itemizado (relevância + atualidade só). Sempre presente pós merge-scored-chunks.
   */
  score_base?: number;
  /** #3920: bônus de cobertura aplicado (= +5 × cluster_sources.length, sem teto). */
  score_bonus_coverage?: number;
  /** #9365: bônus de menção em newsletter recebida (+5 por newsletter distinta, teto +15). */
  score_bonus_newsletter?: number;
  /** #9365: remetentes das newsletters distintas que citaram o item (capture-newsletter-urls.ts). */
  newsletter_mentions?: string[];
  /**
   * #4842: decomposição auditável de `score - score_base`, uma entrada
   * "<slug>:+N"/"<slug>:-N" por bônus/penalidade aplicado (scorer-chunk LLM +
   * bônus determinístico de cobertura). Ausente/omitido quando nenhum se aplicou.
   */
  bonuses_applied?: string[];
  /** Marcador inline de destaque (formato legado pré-#229). */
  highlight?: boolean;
  /** Rank 1..6 do scorer (formato inline). */
  rank?: number;

  // ---- Origem do artigo ----------------------------------------------------
  /** True para artigos vindos de submissões do editor (inject-inbox-urls.ts). */
  editor_submitted?: boolean;
  /** True para artigos vindos de discovery-searcher (queries abertas). */
  discovered_source?: boolean;
  /** Veículo/fonte do artigo (nome legível, ex: "TechCrunch"). Usado no bloco
   *  "Aprofunde:" (#3920) e por vários pontos do pipeline. */
  source?: string;

  // ---- Cluster same-story (#3920) ------------------------------------------
  /** Fontes extras que cobrem a MESMA história (perdedores do cluster no
   *  dedup), preservadas no vencedor. Alimenta o bloco "Aprofunde:", o bônus
   *  de cobertura (`coverage-bonus.ts`) e o dedup de edições futuras. */
  cluster_sources?: ClusterSource[];

  // ---- Enrichment (#487 — fonte primária) ----------------------------------
  /** Notícia que provavelmente cobre um lançamento e merece busca por fonte
   *  primária oficial. Setado por `enrich-primary-source.ts`. */
  launch_candidate?: boolean;
  /** Domínio sugerido pra buscar a fonte primária do lançamento. */
  suggested_primary_domain?: string;

  // ---- Acessibilidade (#778) -----------------------------------------------
  /** Veredito de `verify-accessibility.ts` (link-verify-all.json). Para artigos
   *  editor_submitted, mantemos no artigo mesmo quando != "accessible" pra
   *  marcar visualmente no gate (#778) em vez de dropar silenciosamente. */
  verify_verdict?:
    | "accessible"
    | "paywall"
    | "anti_bot"
    | "blocked"
    | "uncertain"
    | "video"
    | "aggregator"
    | "error";
  /** Nota textual do verify (motivo do verdict, ex: "HTTP 403", "soft 404"). */
  verify_note?: string;

  /** Escape hatch — campos não mapeados (debugging, hooks experimentais). */
  [key: string]: unknown;
}

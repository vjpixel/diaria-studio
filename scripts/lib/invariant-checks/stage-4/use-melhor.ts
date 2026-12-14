/**
 * Invariantes do Stage 4 — Use Melhor (isca, sentinel, tempo, carrossel, post) (#14057).
 *
 * Família extraída de `../stage-4.ts` (divisão sem mudança de lógica). O
 * registro `STAGE_4_RULES` e o reexport público continuam em `../stage-4.ts`:
 * importe sempre de lá.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve, basename } from "node:path";
import type { InvariantViolation } from "../types.ts";
import { extractSection, extractDestaqueBlock } from "../../extract-section.ts"; // #6064, #12094
import {
  normalizeUseMelhorUrl,
  USE_MELHOR_POST_ID,
  checkUseMelhorItemInFinal,
  loadUseMelhorPostConfigState,
  readApprovedForUseMelhor,
  readUseMelhorPostState,
  resolveUseMelhorCoverTitle,
  useMelhorPostStatePath,
  useMelhorUmFormat,
  type UseMelhorPostConfigState,
} from "../../use-melhor-post.ts"; // #9568
import { findOverflowingUseMelhorSlides, lintUseMelhorPostShape } from "../../use-melhor-carousel.ts"; // #9568, #9789/#9791, #10246
import { readUseMelhorCarouselStamp, staleUseMelhorImageKeys } from "../../use-melhor-slide-files.ts"; // #9795
import { lintUseMelhorIsca } from "../../use-melhor-isca.ts"; // #11667
import { gatherUseMelhorStatusInput } from "../../use-melhor-status.ts"; // #10879
import { type CarouselCtaOverride } from "../../instagram-test-override.ts"; // #8681
import { checkUseMelhorSemTempo } from "../../lint-checks/use-melhor-tempo.ts";
import { looksEnglishTitle } from "../../circle-stack-select.ts"; // #14720
import { isNonEditorialHost } from "../../ctr-utils.ts"; // #8993
import { detectSponsoredMarkers } from "../../lint-checks/sponsored-source-markers.ts"; // #10169
import { loadCachedBody } from "../../url-body-cache.ts"; // #10169
import { ROOT } from "./_shared.ts";

/**
 * #11667: WARN-only — o 4º post (`## um`, item USE MELHOR) é a isca da
 * edição: mostra parte dos itens, nunca diz quantos faltam, nunca promete a
 * lista inteira e fecha com a chamada DATADA ("na edição de DD/MM"; no texto
 * corrido, no fim do 3º parágrafo, com uma única frase antes). Regras em
 * `context/editorial-rules.md` §"USE MELHOR no social"; lógica pura em
 * `scripts/lib/use-melhor-isca.ts`. Também avisa quando o item vem marcado
 * como possível publieditorial (#10169): só vira isca se o editor confirmar
 * no gate que não é anúncio. Inerte com o 4º post desligado ou sem item.
 */
export function checkUseMelhorIsca(
  editionDir: string,
  /** Injetável pra teste; default = `platform.config.json` do repo. */
  useMelhorConfig?: UseMelhorPostConfigState,
): InvariantViolation[] {
  const config = useMelhorConfig ?? loadUseMelhorPostConfigState(ROOT);
  if (!config.enabled) return [];
  const state = readUseMelhorPostState(editionDir);
  if (!state?.item) return [];
  const socialPath = resolve(editionDir, "03-social.md");
  if (!existsSync(socialPath)) return [];
  const section = extractSection(readFileSync(socialPath, "utf8"), "Social");
  const umText = section ? extractDestaqueBlock(section, USE_MELHOR_POST_ID) : null;
  const out: InvariantViolation[] = [];
  if (umText && umText.trim()) {
    const problems = lintUseMelhorIsca(umText.trim(), {
      format: useMelhorUmFormat(state.item),
      editionId: basename(editionDir),
    });
    if (problems.length > 0) {
      out.push({
        rule: "use-melhor-um-isca",
        message:
          `'## ${USE_MELHOR_POST_ID}' (4º post, USE MELHOR) fora do padrão de isca da edição (#11667): ` +
          problems.join("; ") +
          `. Ajustar em 03-social.md (edição cirúrgica, #495); o 4º post é fail-soft, não bloqueia a edição.`,
        source_issue: "#11667",
        severity: "warning",
        file: socialPath,
      });
    }
  }
  const url = state.item.url;
  if (url) {
    let host: string | null = null;
    try {
      host = new URL(url).hostname;
    } catch {
      host = null;
    }
    if (host && !isNonEditorialHost(host)) {
      const bodiesDir = resolve(editionDir, "_internal", "_forensic", "link-verify-bodies");
      const markers = detectSponsoredMarkers(url, loadCachedBody(bodiesDir, url));
      if (markers.length > 0) {
        out.push({
          rule: "use-melhor-um-isca",
          message:
            `item do 4º post (USE MELHOR) com marcador de publieditorial (${markers.join(", ")}) em ${url} — ` +
            `só pode ser a isca principal do dia se o editor confirmar no gate que NÃO é anúncio; ` +
            `senão, trocar o item do 4º post (#11667, #10169).`,
          source_issue: "#11667",
          severity: "warning",
          file: useMelhorPostStatePath(editionDir),
        });
      }
    }
  }
  return out;
}

/**
 * #2464 finding 2: rejeita items de USE MELHOR contendo o sentinel
 * `[DESCRIÇÃO PENDENTE]` — injetado pelo stitch quando não há `summary`.
 *
 * O sentinel satisfaz o check de tempo (o stitch já appenda `(5 min)` a ele),
 * então sem este guard poderia chegar ao leitor se o editor não notar.
 *
 * `[DESCRIÇÃO PENDENTE]` é escrito EXCLUSIVAMENTE por `renderUseMelhorSection`
 * (stitch-newsletter.ts) — não aparece em nenhuma outra seção. Portanto a busca
 * simples por substring no documento é suficiente e precisa, sem precisar escopar
 * ao bloco USE MELHOR linha a linha.
 *
 * severity: "error" (gate-blocking) — o editor DEVE preencher a descrição antes
 * da publicação. Um link sem descrição não agrega valor editorial.
 */
export function checkUseMelhorSentinel(editionDir: string): InvariantViolation[] {
  const path = resolve(editionDir, "02-reviewed.md");
  if (!existsSync(path)) return [];
  const md = readFileSync(path, "utf8");
  if (!md.includes("[DESCRIÇÃO PENDENTE]")) return [];

  // Contar ocorrências do sentinel para mensagem diagnóstica.
  const matches = md.match(/\[DESCRIÇÃO PENDENTE\]/g);
  const count = matches?.length ?? 1;

  return [
    {
      rule: "use-melhor-sentinel",
      message:
        `${count} item(ns) de USE MELHOR com descrição placeholder "[DESCRIÇÃO PENDENTE]" ` +
        `em ${path}. ` +
        `Fix: substituir "[DESCRIÇÃO PENDENTE]" pela descrição real de cada item antes de publicar ` +
        `(stitch injeta esse placeholder quando approved.json não tem "summary"; ` +
        `preencha o summary no JSON ou edite diretamente no 02-reviewed.md).`,
      source_issue: "#2464",
      severity: "error",
      file: path,
    },
  ];
}

/**
 * #14718 (antes #2372/#2447): o USE MELHOR NÃO mostra mais o tempo estimado
 * (pedido do editor, edição 261204). O stitch e os scripts de pool já tiram o
 * "(N min)"; isto acusa o item que ainda o traz (editado à mão, re-stitch
 * antigo). Warning: não bloqueia o gate. Id `use-melhor-sem-tempo` desde o
 * #14777 (era `use-melhor-tempo`, nome de quando o invariante exigia o tempo).
 */
export function checkUseMelhorSemTempoConsistent(editionDir: string): InvariantViolation[] {
  const path = resolve(editionDir, "02-reviewed.md");
  if (!existsSync(path)) return [];
  const md = readFileSync(path, "utf8");
  const result = checkUseMelhorSemTempo(md);
  if (result.ok) return [];
  const items = result.errors
    .map((e) => `item ${e.item} (linha ${e.titleLine}): "${e.excerpt}"`)
    .join("; ");
  return [
    {
      rule: "use-melhor-sem-tempo",
      message:
        `${result.errors.length} item(ns) de USE MELHOR ainda mostram o tempo estimado: ${items}. ` +
        `Fix: tirar o "(N min)" do fim da descrição em ${path} (#14718).`,
      source_issue: "#14718",
      severity: "warning",
      file: path,
    },
  ];
}

/**
 * (#9568) Mesma checagem de overflow, pro carrossel de N slides do 4º post
 * (`## um`). Inerte enquanto `publishing.social.use_melhor_time` não estiver
 * definido. Severity "warning", nunca "error": o 4º post é fail-soft por
 * decisão do editor — texto que não cabe faz o Stage 3 PULAR o carrossel
 * (`gen-carousel-cards.ts`), nunca bloqueia a edição.
 */
export function checkUseMelhorCarouselOverflow(
  editionDir: string,
  section: string,
  socialPath: string,
  useMelhorConfig?: UseMelhorPostConfigState,
  ctaOverride?: CarouselCtaOverride | null,
): InvariantViolation[] {
  const config = useMelhorConfig ?? loadUseMelhorPostConfigState(ROOT);
  if (!config.enabled) return [];
  const state = readUseMelhorPostState(editionDir);
  if (!state?.item) return [];
  const umText = extractDestaqueBlock(section, USE_MELHOR_POST_ID);
  if (!umText || !umText.trim()) return [];
  const violations: InvariantViolation[] = [];
  // Self-review #9572 (finding 6): os lints sociais só enumeram `## d{N}` — a
  // forma do `## um` é checada aqui (Stages 2 e 4), warning-only como o resto.
  // #9789/#9791: + lista numerada direto ao ponto, até 2 itens por card.
  // #10246: item sem `steps` (não é tutorial) aceita texto corrido de 3 parágrafos.
  const shape = lintUseMelhorPostShape(umText.trim(), useMelhorUmFormat(state.item));
  if (shape.length > 0) {
    violations.push({
      rule: "use-melhor-um-shape",
      message:
        `'## ${USE_MELHOR_POST_ID}' (4º post, USE MELHOR) fora do formato do §3c do social-writer: ` +
        shape.join("; ") +
        `. Reescrever em 03-social.md (o 4º post é fail-soft, #9568 — não bloqueia a edição).`,
      source_issue: "#9568",
      severity: "warning",
      file: socialPath,
    });
  }
  const reviewedPath = resolve(editionDir, "02-reviewed.md");
  const coverTitle = resolveUseMelhorCoverTitle(state.item, {
    reviewedMd: existsSync(reviewedPath) ? readFileSync(reviewedPath, "utf8") : null,
    approved: readApprovedForUseMelhor(editionDir),
  }); // #9600 — mesmo título que o Stage 3 renderiza
  const overflow = findOverflowingUseMelhorSlides(umText.trim(), coverTitle, ctaOverride);
  if (overflow.length === 0) return violations;
  violations.push(
    {
      rule: "carousel-text-overflow",
      message:
        `'## ${USE_MELHOR_POST_ID}' (4º post, USE MELHOR) tem ${overflow.length} slide(s) que não cabem no card: ` +
        overflow.map((o) => `${o.slot} (${o.chars} chars, ${o.excessPx}px além)`).join("; ") +
        `. Reescrever o parágrafo (ou encurtar o título da capa) e rodar ` +
        `"npx tsx scripts/gen-carousel-cards.ts --edition-dir ${editionDir}". Enquanto isso o ` +
        `carrossel do 4º post é PULADO (fail-soft, #9568) — não bloqueia a edição.`,
      source_issue: "#9568",
      severity: "warning",
      file: socialPath,
    },
  );
  return violations;
}

/**
 * (#9795) `06-public-images.json` com chave de slide do 4º post
 * (`um_carousel_*`) cujo arquivo local não existe — sobra de um render com
 * mais slides (`## um` reescrito mais curto, edição 261007). O publish montaria
 * o carrossel com URL de slide que não faz mais parte dele, e o preview social
 * listava o slide fantasma. Não depende do config do 4º post: chave órfã é
 * lixo mesmo com a feature desligada. Warning (o 4º post é fail-soft, #9568);
 * `upload-images-public.ts` e `gen-carousel-cards.ts` já podam sozinhos —
 * isto acusa o estado quando nenhum dos dois rodou depois da sobra.
 */
export function checkUseMelhorPublicImageKeysHaveFiles(editionDir: string): InvariantViolation[] {
  const p = resolve(editionDir, "06-public-images.json");
  if (!existsSync(p)) return [];
  let images: Record<string, unknown>;
  try {
    const data = JSON.parse(readFileSync(p, "utf8")) as { images?: Record<string, unknown> };
    if (!data?.images || typeof data.images !== "object") return [];
    images = data.images;
  } catch {
    return [];
  }
  const keep = readUseMelhorCarouselStamp(editionDir)?.slots ?? [];
  const stale = staleUseMelhorImageKeys(images, editionDir, keep);
  if (stale.length === 0) return [];
  return [
    {
      rule: "use-melhor-image-key-without-file",
      message:
        `06-public-images.json tem ${stale.length} chave(s) de slide do 4º post sem arquivo local: ` +
        `${stale.join(", ")} (sobra de um carrossel com mais slides). Re-rodar ` +
        `"npx tsx scripts/upload-images-public.ts --edition-dir ${editionDir}" — ele remove as chaves órfãs.`,
      source_issue: "#9795",
      severity: "warning",
      file: p,
    },
  ];
}

/**
 * (#10879) Carrossel do 4º post (`04-um-carousel-*`) defasado em relação ao
 * `## um` atual NO GATE. #15556: também acusa o `## um` editado DENTRO do gate
 * (receita J) sem regerar os cards — a mensagem nomeia as duas causas e o
 * re-render; a receita M passou a rodar gen + upload antes do render social.
 * O pré-render do Stage 4 (`upload-images-public.ts
 * --mode social`) já regera o carrossel defasado sozinho (#10834); se ele
 * continua defasado aqui, a regeração falhou — caso típico: a máquina não tem
 * a fonte Georgia (servidor 300) — e o Stage 5 vai pular o 4º post no
 * LinkedIn/Instagram/Facebook. Antes deste check isso só aparecia como warning
 * no stderr do upload, sem nada no gate. Warning, nunca error: o 4º post é
 * fail-soft (#9568) e a edição não bloqueia por ele.
 */
export function checkUseMelhorCarouselStaleAtGate(
  editionDir: string,
  /** Injetável pra teste; default = `platform.config.json` do repo. */
  useMelhorConfig?: UseMelhorPostConfigState,
): InvariantViolation[] {
  const config = useMelhorConfig ?? loadUseMelhorPostConfigState(ROOT);
  if (!config.enabled) return [];
  let stale: boolean;
  try {
    stale = gatherUseMelhorStatusInput(editionDir, config).carouselStale === true;
  } catch {
    return []; // arquivo ilegível já é coberto pelos checks de estrutura
  }
  if (!stale) return [];
  return [
    {
      rule: "use-melhor-carousel-stale",
      message:
        `carrossel do 4º post (USE MELHOR) está DEFASADO em relação ao '## ${USE_MELHOR_POST_ID}' atual de 03-social.md: ` +
        `os cards que o editor vê no preview têm o texto ANTERIOR. Causas: o '## ${USE_MELHOR_POST_ID}' foi editado no gate ` +
        `sem regerar os cards (#15556), ou o pré-render não conseguiu regerar (fonte Georgia ausente nesta máquina, #10879). ` +
        `Sem conserto, o Stage 5 PULA o 4º post no LinkedIn/Instagram/Facebook. Conserto: numa máquina com Georgia, ` +
        `"npx tsx scripts/gen-carousel-cards.ts --edition-dir ${editionDir}" + ` +
        `"npx tsx scripts/upload-images-public.ts --edition-dir ${editionDir} --mode social" ` +
        `+ re-render do preview social (receita M de context/stage-4-gate-receitas.md; o motivo exato sai no stderr do upload).`,
      source_issue: "#10879",
      severity: "warning",
      file: resolve(editionDir, "03-social.md"),
    },
  ];
}

/** #13927: URLs explícitas permitem detectar troca sem inferir o assunto do texto. */
export function checkUseMelhorSocialSource(
  editionDir: string,
  config = loadUseMelhorPostConfigState(ROOT),
): InvariantViolation[] {
  if (!config.enabled) return [];
  const state = readUseMelhorPostState(editionDir);
  const file = resolve(editionDir, "03-social.md");
  if (!state?.item || !existsSync(file)) return [];
  const section = extractSection(readFileSync(file, "utf8"), "Social");
  const block = section ? extractDestaqueBlock(section, "um") : null;
  if (!block) return [];
  const urls = block.match(/https?:\/\/[^\s<>)\]]+/g) ?? [];
  if (!urls.length || urls.some(url => normalizeUseMelhorUrl(url) === normalizeUseMelhorUrl(state.item!.url))) return [];
  return [{ rule: "use-melhor-social-source", source_issue: "#13927", severity: "warning", file,
    message: `## um cita outra fonte: esperado ${state.item.url}. Rode swap-use-melhor-post.ts --edition-dir ${editionDir} --url <item do USE MELHOR> e reescreva # Social ## um e # Curto ## um.` }];
}

/**
 * (#9592) O 4º post (USE MELHOR) só sai se o item ESCOLHIDO — o de
 * `_internal/use-melhor-post.json`, pro qual o `## um` foi escrito — seguir
 * renderizado no USE MELHOR do `02-reviewed.md` final. Edição 261005: os 5
 * canais pularam o 4º post no Stage 5 sem que nada no gate deixasse claro que
 * ele não ia sair. Este check acusa ANTES do gate quando o item saiu da edição
 * (editor tirou/trocou no painel), com o comando que realinha. Desde #12898,
 * bloqueia o gate: um warning permitia perder o post nos cinco canais.
 * Item de score maior na edição final NÃO é violação — a escolha gravada vale.
 */
/**
 * #14720: a capa do carrossel do 4º post (e a 1ª linha da legenda) sai sempre
 * em português. O Stage 3 traduz o título automático em inglês
 * (`ensureUseMelhorCoverTitlePt`); isto acusa a capa que ainda parece inglês
 * (tradução falhou, ou o editor trocou o título no gate). Warning: o 4º post é
 * fail-soft (#9568), nunca bloqueia a edição.
 */
export function checkUseMelhorCoverTitlePt(
  editionDir: string,
  /** Injetável pra teste; default = `platform.config.json` do repo. */
  useMelhorConfig?: UseMelhorPostConfigState,
): InvariantViolation[] {
  const config = useMelhorConfig ?? loadUseMelhorPostConfigState(ROOT);
  if (!config.enabled) return [];
  const state = readUseMelhorPostState(editionDir);
  if (!state?.item) return [];
  const reviewedPath = resolve(editionDir, "02-reviewed.md");
  const title = resolveUseMelhorCoverTitle(state.item, {
    reviewedMd: existsSync(reviewedPath) ? readFileSync(reviewedPath, "utf8") : null,
    approved: readApprovedForUseMelhor(editionDir),
  });
  if (!looksEnglishTitle(title)) return [];
  return [
    {
      rule: "use-melhor-cover-title-en",
      message:
        `capa do 4º post (USE MELHOR) com título em inglês: "${title}". Gravar "cover_title" em português no item de ` +
        `${useMelhorPostStatePath(editionDir)} e regerar o carrossel ` +
        `("npx tsx scripts/gen-carousel-cards.ts --edition-dir ${editionDir}"). Não bloqueia a edição (#14720).`,
      source_issue: "#14720",
      severity: "warning",
      file: useMelhorPostStatePath(editionDir),
    },
  ];
}

export function checkUseMelhorPostItemRendered(
  editionDir: string,
  /** Injetável pra teste; default = `platform.config.json` do repo. */
  useMelhorConfig?: UseMelhorPostConfigState,
): InvariantViolation[] {
  const config = useMelhorConfig ?? loadUseMelhorPostConfigState(ROOT);
  if (!config.enabled) return [];
  const state = readUseMelhorPostState(editionDir);
  if (!state?.item) return []; // ausência já aparece no resumo do gate ({use_melhor_post_block})
  const reviewedPath = resolve(editionDir, "02-reviewed.md");
  if (!existsSync(reviewedPath)) return [];
  const final = checkUseMelhorItemInFinal(state.item, readFileSync(reviewedPath, "utf8"));
  const pendingPath = resolve(editionDir, "_internal/use-melhor-refresh-pending.json");
  const pending = existsSync(pendingPath);
  if (final.ok && !pending) return [];
  return [
    {
      rule: "use-melhor-post-item-rendered",
      message:
        `4º post (USE MELHOR) bloqueia o gate: ${final.ok ? "re-seleção com reescrita pendente do ## um" : final.reason}. Para manter o 4º post: ` +
        `"npx tsx scripts/select-use-melhor-post.ts --edition-dir ${editionDir} --reviewed" e re-rodar ` +
        `social-writer/social-curto só pro '## ${USE_MELHOR_POST_ID}' (ou gravar à mão em ` +
        `_internal/use-melhor-post.json o item que ficou na edição, junto com o texto de '## ${USE_MELHOR_POST_ID}'). ` +
        `Refazer humanização, carrossel e preview; só após concluir, limpar a pendência com ` +
        `"npx tsx scripts/refresh-use-melhor-post.ts --edition-dir ${editionDir} --done".`,
      source_issue: "#12898",
      severity: "error",
      file: useMelhorPostStatePath(editionDir),
    },
  ];
}

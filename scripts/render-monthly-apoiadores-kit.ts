#!/usr/bin/env node
/**
 * scripts/render-monthly-apoiadores-kit.ts (#7633)
 *
 * Renderiza a variante KIT do envio extra pra apoiadores Clube/Conselho/Núcleo (#12613) —
 * sucessor de `scripts/render-monthly-apoiadores-brevo.ts` (#4593, apagado no #14049), que por
 * sua vez sucedeu o render Beehiiv (#4482, removido em #7121). Reusa o MESMO
 * `draft.md` e as MESMAS imagens já publicadas pro envio Clarice: não faz
 * upload novo, lê os URLs de `_internal/public-images.json`.
 *
 * ## Imagens do ciclo
 *
 * `readPublicImages`/`EXPECTED_IMAGE_KEYS`/`missingImageKeys` são
 * canal-agnósticas (leem o manifest de imagens do ciclo, o mesmo pros três
 * canais). Viveram no render Beehiiv e depois no render Brevo; com o canal
 * Brevo apagado (#14049) desceram pra `lib/mensal/monthly-public-images.ts`,
 * módulo de ciclo sem nome de ESP.
 *
 * O perfil de UTM é próprio do Kit: `APOIADORES_KIT_UTM_PROFILE`
 * (`lib/mensal/monthly-apoiadores-kit-render.ts`) troca merge tag do voto,
 * `utm_source` e `pollBrand` — ver a docstring de lá.
 *
 * Este script NUNCA chama a API do Kit — produz só o HTML local. Quem cria o
 * broadcast é `scripts/publish-monthly-apoiadores-kit.ts` (Passo 2 da skill
 * `/diaria-mensal-apoiadores`), que chama `renderMonthlyApoiadoresKitEmail`
 * internamente.
 *
 * ## Subject próprio, não herdado (#7867 item 3)
 *
 * Este canal NÃO lê mais `_internal/02-chosen-subject.txt` (compartilhado
 * com o envio Clarice, formato `diar.ia.br | {ângulo}`, sem mês nem ano desde
 * o #14709).
 * `deriveApoiadoresKitSubject` (`lib/mensal/monthly-apoiadores-kit-render.ts`)
 * gera `"Retrospectiva de {mês}: {título do Destaque 1}"` a partir do próprio
 * `draft.md` — reflete o nome do produto pago ("Retrospectiva do Mês"), não
 * o canal Clarice. `02-chosen-subject.txt` continua servindo o Clarice sem
 * mudança.
 *
 * Uso:
 *   npx tsx scripts/render-monthly-apoiadores-kit.ts --cycle 2607-08
 *
 * Pré-requisito: `_internal/public-images.json` do ciclo já existe — rodar a
 * Etapa 3/4 do `/diaria-mensal` (`monthly-preview-cloudflare.ts`) nesse ciclo
 * antes, mesmo que o envio Clarice ainda não tenha acontecido.
 *
 * Output: data/monthly/{cycle}/_internal/apoiadores-kit-preview.html
 * Stdout: JSON { cycle, yymm, subject, preview_text, html_path }
 */
import { resolveEditionImageGenerator } from "./lib/shared/image-generator-sidecar.ts"; // #9095
import { resolveImageGenerator } from "./lib/image-backends.ts"; // #16125
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  draftToEmailApoiadoresKit,
  deriveApoiadoresKitSubject,
  APOIADORES_KIT_UTM_PROFILE,
} from "./lib/mensal/monthly-apoiadores-kit-render.ts";
import { parseEiaLegend, captionForGenerator } from "./lib/mensal/monthly-render.ts";
import { relinkMonthlyEditionHtml, relinkHealthWarning } from "./monthly-relink-to-diaria.ts"; // #4048 (mesmo relink dos demais canais), #16198
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { parseMonthlyCycleArg, cycleToYymm, monthlyDir as resolveMonthlyDir } from "./lib/mensal/monthly-paths.ts";
import { readPublicImages, missingImageKeys } from "./lib/mensal/monthly-public-images.ts"; // #14049
import { monthlyDraftIntentionalErrors } from "./lint-monthly-draft.ts"; // #13105 item 3
import { formatIntentionalErrorAdvisory, formatIntentionalErrorLeaks } from "./lib/intentional-error-scrub.ts";
import { withApoioPrefFooter } from "./lib/apoio-preferencias-store.ts"; // #14537
refuseDryRunEntrypoint(import.meta.url, "render-monthly-apoiadores-kit.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface RenderedMonthlyApoiadoresKitEmail {
  cycle: string;
  yymm: string;
  subject: string;
  previewText: string;
  html: string;
  htmlPath: string;
}

/**
 * Legenda do É IA? do ciclo (`01-eia.md`), que substitui o corpo do bloco
 * É IA? do draft. Exportada para a página web (`build-article-page.ts`,
 * #9496) ler o MESMO insumo do e-mail. `undefined` sem o arquivo.
 */
export function readApoiadoresEiaCredit(monthlyDir: string): string | undefined {
  const eiaMdPath = resolve(monthlyDir, "01-eia.md");
  return existsSync(eiaMdPath) ? parseEiaLegend(readFileSync(eiaMdPath, "utf8")) : undefined;
}

/** #16198: `monthlyDir`s cujo aviso de relink zerado já saiu neste processo (dedupe artigo/trecho). */
const relinkHealthEmitted = new Set<string>();

/**
 * #4048: mesmo pós-processo dos demais canais — reescreve destaques pra
 * apontar pra edição diária de origem, com sourceOverride pra não vazar
 * utm_source=clarice nesta variante. Fail-soft: sem raw-destaques.json, o
 * HTML original segue intacto. Exportada para a página web (#9496).
 */
export function relinkApoiadoresKitHtml(html: string, monthlyDir: string, logLabel = "", root: string = ROOT): string {
  try {
    const relinked = relinkMonthlyEditionHtml(html, monthlyDir, root, undefined, APOIADORES_KIT_UTM_PROFILE.source);
    console.error(
      `${logLabel}Relink pra edição diária (#4048): ${relinked.relinked} reescritos, ${relinked.servico} mantidos (serviço), ${relinked.naoMapeado} sem mapeamento`,
    );
    // #16198: relink zerado (ou quase) com destaque mapeável. Só stderr: quem lê o
    // stdout do render não muda. Dedupe só por diretório (#16206): a página web
    // monta artigo e trecho (duas chamadas, mesmo ciclo), com contagens que podem
    // diferir na mensagem, e o aviso sai uma vez só (o da 1ª chamada com aviso).
    const health = relinkHealthWarning(relinked, relinked.resolverNotes ?? []);
    if (health && !relinkHealthEmitted.has(monthlyDir)) {
      relinkHealthEmitted.add(monthlyDir);
      console.error(`${logLabel}aviso: ${health}`);
    }
    if (relinked.ambiguous.length) {
      console.error(
        `${logLabel}aviso: ${relinked.ambiguous.length} URL(s) de destaque aparecem em MAIS DE UMA edição — o relink usou a primeira; confira se é a citada no texto:`,
      );
      for (const a of relinked.ambiguous) {
        console.error(`  ${a.url.slice(0, 80)}  → edições ${a.editions.join(", ")} (usada: ${a.editions[0]})`);
      }
    }
    return relinked.html;
  } catch (e) {
    console.error(`${logLabel}warn: relink pra edição diária (#4048) falhou — ${(e as Error).message}`);
    return html;
  }
}

/**
 * Núcleo de render, reusado por `scripts/publish-monthly-apoiadores-kit.ts`
 * sem duplicar montagem/relink/escrita. Aborta (`process.exit`) se `draft.md`
 * ou `public-images.json` estiverem ausentes — mesmo contrato do render
 * Brevo.
 */
export function renderMonthlyApoiadoresKitEmail(cycle: string): RenderedMonthlyApoiadoresKitEmail {
  const yymm = cycleToYymm(cycle);
  const monthlyDir = resolveMonthlyDir(cycle);
  const draftPath = resolve(monthlyDir, "draft.md");
  if (!existsSync(draftPath)) {
    console.error(`draft.md não encontrado: ${draftPath}. Rode a Etapa 2 do /diaria-mensal primeiro.`);
    process.exit(1);
  }
  const draft = readFileSync(draftPath, "utf8");

  // #13105 item 3: o erro intencional de uma edição do mês nunca sai dela
  // (#13051) — recusa o render se a grafia errada de um nome reapareceu no
  // texto final; valor ambíguo (número, palavra curta) só avisa.
  const intentional = monthlyDraftIntentionalErrors(draft, monthlyDir);
  if (intentional.note) console.error(`[render-monthly-apoiadores-kit] aviso: ${intentional.note}`);
  if (intentional.leaks.advisory.length > 0) {
    console.error(
      `[render-monthly-apoiadores-kit] aviso: ${formatIntentionalErrorAdvisory(intentional.leaks.advisory, "draft.md")}`,
    );
  }
  if (intentional.leaks.blocking.length > 0) {
    console.error(`[render-monthly-apoiadores-kit] ${formatIntentionalErrorLeaks(intentional.leaks.blocking, "draft.md")}`);
    process.exit(1);
  }

  const images = readPublicImages(monthlyDir);
  const missingImages = missingImageKeys(images);
  if (missingImages.length) {
    console.error(
      `[render-monthly-apoiadores-kit] aviso: public-images.json sem URL para: ${missingImages.join(", ")} — ` +
        "essa(s) imagem(ns) sai(em) como placeholder cinza no HTML final.",
    );
  }
  const destaqueImageUrls: Record<number, string> = {};
  for (const n of [1, 2, 3]) {
    const img = images[`d${n}`];
    if (img?.url) destaqueImageUrls[n] = img.url;
  }
  const eiaImageUrlA = images.eia_a?.url;
  const eiaImageUrlB = images.eia_b?.url;
  const livrosImageUrl = images.livros_promo?.url;

  const eiaCredit = readApoiadoresEiaCredit(monthlyDir);

  const platformConfigPath = resolve(ROOT, "platform.config.json");
  const imageGenerator: string = existsSync(platformConfigPath)
    ? resolveImageGenerator(JSON.parse(readFileSync(platformConfigPath, "utf8")), "2x1") // #16125
    : "codex"; // #16277
  const destaqueImageCaption = captionForGenerator(resolveEditionImageGenerator(monthlyDir, imageGenerator)) /* #9095 */;

  let { subject, previewText, html } = draftToEmailApoiadoresKit(
    draft,
    null, // #7867 item 3: nunca mais 02-chosen-subject.txt — subject é sobrescrito abaixo com o formato próprio do canal.
    yymm,
    eiaImageUrlA,
    eiaImageUrlB,
    eiaCredit,
    destaqueImageUrls,
    destaqueImageCaption,
    livrosImageUrl,
    null, // eiaPrevResultLine: opt-in, não plugado nesta variante (mesmo estado do render Brevo)
  );

  // #7867 item 3: subject GERADO por este canal — "Retrospectiva de {mês}:
  // {título do D1}" — não herdado de `_internal/02-chosen-subject.txt`
  // (compartilhado com o envio Clarice, formato "diar.ia.br | {ângulo}",
  // #14709). Lança se o D1 não puder ser localizado — subject vazio/genérico
  // num canal pago não é caso pra fallback silencioso.
  subject = deriveApoiadoresKitSubject(draft, yymm);

  html = relinkApoiadoresKitHtml(html, monthlyDir);
  // #14537: link da central de preferências no rodapé (só com o piloto ligado).
  html = withApoioPrefFooter(ROOT, html, (msg) => console.error(`[render-monthly-apoiadores-kit] ${msg}`));

  const internalDir = resolve(monthlyDir, "_internal");
  mkdirSync(internalDir, { recursive: true });
  const htmlPath = resolve(internalDir, "apoiadores-kit-preview.html");
  writeFileSync(htmlPath, html);

  return { cycle, yymm, subject, previewText, html, htmlPath };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cycle = parseMonthlyCycleArg(argv);
  if (!cycle) {
    console.error("Uso: render-monthly-apoiadores-kit.ts --cycle YYMM-MM");
    process.exit(2);
    return;
  }

  const rendered = renderMonthlyApoiadoresKitEmail(cycle);
  console.log(
    JSON.stringify(
      { cycle, yymm: rendered.yymm, subject: rendered.subject, preview_text: rendered.previewText, html_path: rendered.htmlPath },
      null,
      2,
    ),
  );
  console.log("\nPróximo passo: npx tsx scripts/publish-monthly-apoiadores-kit.ts --cycle " + cycle + " --dry-run");
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[render-monthly-apoiadores-kit] ${(e as Error).message}`);
    process.exit(1);
  });
}

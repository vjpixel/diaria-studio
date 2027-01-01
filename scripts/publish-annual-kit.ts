#!/usr/bin/env npx tsx
/**
 * publish-annual-kit.ts (#7569) — Etapa 5 da `/diaria-anual`.
 *
 * Cria o broadcast da edição ANUAL na base própria (Kit), **sempre como
 * rascunho**. Nada aqui envia nem agenda: o disparo continua sendo ação
 * humana, mesma disciplina do Stage 5/6 do diário.
 *
 * ## Por que não reusa `publish-newsletter-kit.ts`
 *
 * Aquele script deriva subject, preview e HTML do `02-reviewed.md` de uma
 * edição DIÁRIA, via `newsletter-parse.ts` — um formato que a anual não tem
 * (nem destaques D1/D2/D3, nem seções de lista, nem "É IA?"). O que os dois
 * compartilham é a camada Kit, e é ela que este script reusa
 * (`lib/kit-broadcasts.ts`): mesma criação de broadcast, mesmo test-send por
 * broadcast descartável, mesma idempotência por arquivo de estado.
 *
 * ## Envio EXTRA, não substituto
 *
 * A anual sai ao lado da edição diária do dia (decisão do editor,
 * 07/09/2026) — dois e-mails para a mesma base no mesmo dia. Este script não
 * toca em nada do fluxo diário.
 *
 * Uso:
 *   npx tsx scripts/publish-annual-kit.ts --slug 2026-aniversario --dry-run
 *   npx tsx scripts/publish-annual-kit.ts --slug 2026-aniversario
 *   npx tsx scripts/publish-annual-kit.ts --slug 2026-aniversario --send-test
 *   npx tsx scripts/publish-annual-kit.ts --slug 2026-aniversario --atualizar-agendado
 *
 * Broadcast já existente (#18197): o script lê o estado no Kit antes de
 * escrever, porque o PATCH zera o agendamento (#6181). Agendado: recusa, salvo
 * `--atualizar-agendado` (reagendar depois, no Kit); com `--send-test` só o
 * teste sai, sem tocar o agendado. Já enviado, em envio, abortado ou estado
 * ilegível: recusa sempre.
 *
 * Modo curto (#18120): `--curto` manda abertura, temas com a data de cada
 * episódio (série `retrospectiva-{ano}`), redes e a linha de apoio, sem o corpo
 * do `draft.md` e com `public: false`. O texto vem de `email-curto.json`; sem
 * `"aprovado": true` só o `--dry-run` roda.
 *
 * Página que exige apoio (#18171): o e-mail completo é recusado (use `--curto`);
 * só o `--dry-run` roda, com aviso.
 *
 * Exit codes: 0 ok · 1 uso/erro · 3 lint crítico · 4 página só para apoiadores ·
 * 5 broadcast agendado, enviado ou estado ilegível no Kit · 7 assunto vazio.
 */

import "dotenv/config";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs, hasFlag, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import {
  createBroadcast,
  updateBroadcast,
  buildAllSubscribersFilter,
  buildTestSendFilter,
  resolveTestSendTagId,
} from "./lib/kit-broadcasts.ts";
import { getBroadcast } from "./lib/kit-client.ts";
import { annualPaths, themeIndexFromImageFilename } from "./lib/anual/annual-paths.ts";
import { parseAnnualDraft } from "./lib/anual/annual-parse.ts";
import { renderAnnualEmail } from "./lib/anual/annual-render.ts";
import {
  formatUndecidedDates,
  linksNaFonteForaDoDraft,
  loadLinksNaFonte,
  relinkAnnualEditionHtml,
} from "./lib/anual/annual-relink.ts";
import { filterPublicEditionsWithWarning, loadUnifiedEditionCache } from "./lib/shared/edition-cache-reader.ts";
import { makeSitePageUrlResolver } from "./lib/edition-page-url.ts";
import { lintAnnualDraft } from "./lint-annual-draft.ts";
import { lintEmailCurto, parseEmailCurtoTexto, renderEmailCurto } from "./lib/anual/annual-email-curto.ts";
import { serieAgenda } from "./lib/diaria/serie-vertical.ts";
import { buildRetrospectivaAnualCampaign } from "./lib/shared/utm-registry.ts";
import { tipoFromSlug, type AnnualTipo } from "./lib/anual/annual-window.ts";
import { anualPathFromSlug, classifyRetrospectivaPath } from "./lib/shared/retrospectiva-path.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * `_internal/02-chosen-subject.txt` guarda a linha INTEIRA do bloco ASSUNTO
 * escolhida (#7587 item 6) — inclusive o prefixo numérico do markdown
 * (`1. Manchete do ano`), porque quem grava o arquivo copia a linha como
 * está. Ler cru manda o prefixo pro assunto real do e-mail. Defesa no
 * CONSUMIDOR (preferível a mudar quem grava, por decisão do editor na
 * issue): normaliza aqui, tirando `N. ` do início se presente.
 */
export function normalizeChosenSubject(raw: string): string {
  return raw.trim().replace(/^\d+\.\s*/, "").trim();
}

export interface AnnualPublishedState {
  slug: string;
  broadcast_id: number;
  public_url?: string;
  subject: string;
  status: "draft" | "test_sent";
  /** #18120: ausente em estado antigo = "completo". */
  modo?: "completo" | "curto";
  test_broadcast_ids: number[];
  created_at: string;
  updated_at: string;
}

/**
 * Lê o estado do broadcast já criado.
 *
 * **Arquivo ausente e arquivo ilegível NÃO são a mesma coisa.** Ausente é o
 * primeiro run (devolve `null`, e o fluxo cria o rascunho). Ilegível é
 * corrupção — escrita truncada por processo morto no meio, conflito de sync
 * do Google Drive, encoding — e tratá-la como "ainda não existe" faz o script
 * criar um SEGUNDO rascunho da mesma edição no Kit, quebrando em silêncio a
 * idempotência que a skill promete. Por isso corrupção lança: é melhor o
 * editor olhar o arquivo do que descobrir dois broadcasts depois.
 */
export function readState(path: string): AnnualPublishedState | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf8");
  try {
    const parsed = JSON.parse(raw) as Partial<AnnualPublishedState>;
    // JSON válido não basta: um arquivo truncado para `{}` passaria no parse
    // e levaria `updateBroadcast(undefined, ...)` adiante. O `broadcast_id` é
    // o único campo sem o qual o estado não serve pra nada.
    if (typeof parsed?.broadcast_id !== "number") {
      throw new Error("sem `broadcast_id` numérico");
    }
    return parsed as AnnualPublishedState;
  } catch (err) {
    throw new Error(
      `${path} existe mas não é JSON válido (${(err as Error).message}). ` +
        `Seguir daqui criaria um 2º rascunho da mesma edição no Kit. ` +
        `Verifique o arquivo — se o broadcast não existe mesmo, apague-o e rode de novo.`,
    );
  }
}

export type BroadcastParaEscrita =
  | { estado: "rascunho" }
  | { estado: "agendado"; quando: string }
  | { estado: "fechado"; motivo: string; abortado?: true }
  | { estado: "ilegivel"; motivo: string };

/**
 * #18197: o que o broadcast lido no Kit permite. O horário de envio decide; o
 * `status` é opcional e sem enum na resposta de GET /v4/broadcasts/{id}
 * (https://developers.kit.com/api-reference/broadcasts/get-a-broadcast), então
 * só reforça. Campo de horário ausente ou inválido não é rascunho (fail-closed).
 */
export function classificarBroadcast(
  b: { status?: unknown; send_at?: unknown },
  agora: Date = new Date(),
): BroadcastParaEscrita {
  const status = b.status;
  const quando = b.send_at;
  if (status === "completed" || status === "sending" || status === "aborted") {
    return { estado: "fechado", motivo: `status ${status}`, ...(status === "aborted" ? { abortado: true as const } : {}) };
  }
  if (quando === null) {
    return status === "scheduled" ? { estado: "agendado", quando: "horário não informado" } : { estado: "rascunho" };
  }
  const instante = typeof quando === "string" ? Date.parse(quando) : NaN;
  if (Number.isNaN(instante)) {
    return { estado: "ilegivel", motivo: `horário de envio ausente ou inválido (${JSON.stringify(quando)})` };
  }
  return instante > agora.getTime()
    ? { estado: "agendado", quando: quando as string }
    : { estado: "fechado", motivo: `horário de envio ${quando} já passou` };
}

export async function main(argv: string[] = process.argv.slice(2), rootDir: string = ROOT): Promise<void> {
  if (refuseDryRunValue(argv, "publish-annual-kit")) { process.exitCode = 1; return; }
  const args = parseCliArgs(argv);
  const log = (m: string) => process.stderr.write(`[publish-annual-kit] ${m}\n`);
  const slug = args.values.slug;
  const dryRun = hasFlag(argv, "dry-run");
  const sendTest = hasFlag(argv, "send-test");
  const curto = hasFlag(argv, "curto");
  const updateScheduled = hasFlag(argv, "atualizar-agendado");
  // `--curto true` não conta como flag e cairia no modo completo, que leva o texto inteiro.
  if (args.values.curto !== undefined || argv.some((a) => a.startsWith("--curto="))) {
    log("`--curto` não recebe valor.");
    process.exitCode = 1;
    return;
  }

  if (!slug) {
    log("uso: --slug 2026-aniversario [--curto] [--dry-run] [--send-test] [--atualizar-agendado]");
    process.exitCode = 1;
    return;
  }

  if (curto) {
    await publishCurto({ slug, dryRun, sendTest, updateScheduled, rootDir, log });
    return;
  }

  // #18171: o e-mail leva o texto inteiro à base toda, com página pública no
  // Kit. Vem antes de qualquer chamada de rede.
  if (classifyRetrospectivaPath(`/${anualPathFromSlug(slug)}`)?.gate === "apoio-mantenedor") {
    const motivo =
      `a página de ${slug} é só para apoiadores, e o e-mail completo entregaria o texto a toda a base ` +
      "(use --curto, #18120)";
    if (!dryRun) {
      log(`recusado, nada foi enviado ao Kit: ${motivo}.`);
      process.exitCode = 4;
      return;
    }
    log(`aviso: ${motivo}; o dry-run só grava o preview local.`);
  }

  const platformConfig = JSON.parse(readFileSync(resolve(rootDir, "platform.config.json"), "utf8"));

  const paths = annualPaths(slug, resolve(rootDir, "data/annual"));
  if (!existsSync(paths.draft)) {
    log(`draft não encontrado: ${paths.draft}`);
    process.exitCode = 1;
    return;
  }

  const tipo = tipoFromSlug(slug);
  const md = readFileSync(paths.draft, "utf8");

  // O lint roda de novo AQUI, não só na Etapa 2/4: o draft pode ter sido
  // editado depois do gate (pelo editor, no Studio ou local), e este é o
  // último ponto antes de o conteúdo virar um broadcast real.
  const lint = lintAnnualDraft(md, tipo);
  if (!lint.ok) {
    for (const e of lint.errors) log(`ERRO de lint: ${e}`);
    log("recusando publicar — corrija o draft e rode de novo.");
    process.exitCode = 3;
    return;
  }
  // #18179/#18188: lista malformada ou com URL ausente do draft recusa o broadcast, antes de qualquer chamada ao Kit.
  let linksNaFonte: string[] = [];
  try {
    linksNaFonte = loadLinksNaFonte(paths.linksNaFonte);
  } catch (e) {
    log(`ERRO: ${(e as Error).message}`);
    if (!dryRun) {
      log("recusando publicar, nada foi enviado ao Kit.");
      process.exitCode = 1;
      return;
    }
  }
  const foraDoDraft = linksNaFonteForaDoDraft(linksNaFonte, md);
  for (const u of foraDoDraft) log(`aviso: links-na-fonte.json: ${u} não aparece no draft.md`);
  if (foraDoDraft.length > 0 && !dryRun) {
    log("recusando publicar, nada foi enviado ao Kit: corrija links-na-fonte.json (#18188).");
    process.exitCode = 1;
    return;
  }

  const draft = parseAnnualDraft(md);
  const subject = normalizeChosenSubject(
    existsSync(paths.chosenSubject) ? readFileSync(paths.chosenSubject, "utf8") : (draft.subjects[0] ?? ""),
  );
  if (!subject) {
    log("assunto vazio — nem 02-chosen-subject.txt nem opções no bloco ASSUNTO.");
    process.exitCode = 7;
    return;
  }

  const publicImages: Record<string, string> = existsSync(paths.publicImages)
    ? JSON.parse(readFileSync(paths.publicImages, "utf8"))
    : {};
  // `public-images.json` mapeia URL pública → nome do arquivo local; aqui
  // precisamos do inverso, por índice de tema (`04-d{N}-2x1.jpg`).
  const images: Record<number, string> = {};
  for (const [url, filename] of Object.entries(publicImages)) {
    const n = themeIndexFromImageFilename(String(filename));
    if (n !== null) images[n] = url;
  }

  const windowLabel = args.values["window-label"] ?? slug;
  const rendered = renderAnnualEmail(draft, { windowLabel, tipo, images });
  for (const w of rendered.warnings) log(`aviso: ${w}`);
  if (rendered.missingImages.length > 0) {
    log(`aviso: temas sem imagem pública: ${rendered.missingImages.join(", ")}`);
  }

  // #7587 item 2: relink pras edições diárias de origem — mesmo ponto em que
  // `monthly-preview-cloudflare.ts` chama `relinkMonthlyEditionHtml`, logo
  // após o render. Escopo diferente do mensal: sem Use Melhor/Radar na
  // anual, o relink vale pra TODOS os links, não só os destaques.
  let html = rendered.html;
  if (existsSync(paths.rawDestaques)) {
    try {
      const raw = JSON.parse(readFileSync(paths.rawDestaques, "utf8")) as {
        destaques?: { url?: string; edition?: string }[];
      };
      // Superfície PÚBLICA (#8233): filtra por `isPublicEdition`
      // (`filterPublicEditionsWithWarning` — mesmo predicado + aviso
      // agregado no stderr se algo for excluído, mesma proteção contra
      // falso positivo de `generate-hub-sources.ts::collectHubSources`).
      // `makeAnnualEditionUrlResolver` (`annual-relink.ts`) indexa AAMMDD →
      // URL por ORDEM DE CHEGADA no array ("1ª ocorrência vence") — sem
      // este filtro, um envio de teste do Stage 5 (`teste-*`) ou a variante
      // Patronos (`*-patronos`) com a MESMA data editorial da edição
      // canônica poderia vencer a corrida e virar o link publicado no
      // documento ANUAL, que é público de verdade (vai pros leitores via
      // Kit). `*-patronos` também nunca deveria ganhar aqui mesmo sem
      // colisão de data: é a mesma matéria já representada pelo slug
      // canônico, então o link correto é sempre o canônico.
      const posts = filterPublicEditionsWithWarning(
        loadUnifiedEditionCache({
          beehiivPostsDir: resolve(rootDir, "data/beehiiv-cache/posts"),
          kitBroadcastsDir: resolve(rootDir, "data/kit-cache/broadcasts"),
        }),
        "publish-annual-kit",
      );
      // #7613 (achado do self-review da #7587 item 2): sem sourceOverride,
      // buildRelink cai no default "clarice" — errado aqui, o canal da anual
      // é Kit (único backend de envio desde o #11225), não Clarice.
      const relinked = relinkAnnualEditionHtml(
        html,
        raw.destaques ?? [],
        posts,
        `anual-${slug}`,
        "kit",
        { linksNaFonte },
        makeSitePageUrlResolver(rootDir, (m) => log(`aviso: registro da página ${m}`)), // 2ª fonte
      );
      html = relinked.html;
      if (relinked.semUrlEdicao > 0) {
        log(
          `aviso: ${relinked.semUrlEdicao} link(s) de destaque ficam na fonte, edição sem URL pública ` +
            `(${relinked.edicoesSemUrl.join(", ")}).`,
        );
      }
      log(
        `relink: ${relinked.relinked} link(s) reescrito(s) pra edição diária, ` +
          `${relinked.naoMapeado} sem mapeamento.`,
      );
      if (relinked.mantidos.length > 0) {
        log(
          `relink: ${relinked.mantidos.length} link(s) mantido(s) na fonte (links-na-fonte.json): ` +
            relinked.mantidos.join(" ; "),
        );
      }
      if (relinked.retagged > 0) {
        log(`relink: UTM do canal aplicado a ${relinked.retagged} link(s) de edição já prontos no draft.`);
      }
      const undecided = formatUndecidedDates(relinked.undecided);
      if (undecided) log(undecided);
      if (relinked.ambiguous.length > 0) {
        log(
          `aviso: ${relinked.ambiguous.length} URL(s) aparecem em mais de uma edição — usada a 1ª: ` +
            relinked.ambiguous.map((a) => `${a.url} → ${a.editions.join(",")}`).join("; "),
        );
      }
    } catch (err) {
      log(`aviso: relink pulado (${(err as Error).message})`);
    }
  } else {
    log(`aviso: relink pulado — ${paths.rawDestaques} não encontrado.`);
  }
  rendered.html = html;

  if (dryRun) {
    log(`[dry-run] assunto: ${subject}`);
    log(`[dry-run] preview: ${draft.preview}`);
    log(`[dry-run] temas: ${draft.themes.length} · imagens: ${rendered.imageCount} · html: ${rendered.html.length} bytes`);
    writeFileSync(paths.previewHtml, rendered.html);
    log(`[dry-run] html gravado em ${paths.previewHtml}`);
    return;
  }

  await publishToKit({
    slug, paths, subject, previewText: draft.preview, html: rendered.html,
    modo: "completo", isPublic: true, sendTest, updateScheduled, log,
  });
}

/** #18120: e-mail curto. Não lê o draft e nunca cria página pública no Kit. */
async function publishCurto(o: {
  slug: string;
  dryRun: boolean;
  sendTest: boolean;
  updateScheduled: boolean;
  rootDir: string;
  log: (m: string) => void;
}): Promise<void> {
  const { slug, dryRun, sendTest, updateScheduled, rootDir, log } = o;
  const paths = annualPaths(slug, resolve(rootDir, "data/annual"));
  if (tipoFromSlug(slug) !== "janeiro") {
    log("o modo curto é só da rodada de janeiro: a série de episódios é a do ano coberto.");
    process.exitCode = 1;
    return;
  }
  if (!existsSync(paths.emailCurto)) {
    log(`texto do e-mail curto não encontrado: ${paths.emailCurto}`);
    process.exitCode = 1;
    return;
  }
  const texto = parseEmailCurtoTexto(readFileSync(paths.emailCurto, "utf8"));
  const config = JSON.parse(readFileSync(resolve(rootDir, "platform.config.json"), "utf8"));
  const agenda = serieAgenda(config, `retrospectiva-${slug.slice(0, 4)}`);
  const errors = lintEmailCurto(texto, agenda);
  if (errors.length > 0) {
    for (const e of errors) log(`ERRO de lint: ${e}`);
    process.exitCode = 3;
    return;
  }
  const html = renderEmailCurto(texto, agenda, {
    apoioCampaign: buildRetrospectivaAnualCampaign(anualPathFromSlug(slug)!),
  });

  if (dryRun) {
    mkdirSync(paths.internal, { recursive: true });
    writeFileSync(paths.previewCurtoHtml, html);
    log(`[dry-run] assunto: ${texto.assunto}`);
    log(`[dry-run] preview: ${texto.preview}`);
    if (!texto.aprovado) log("aviso: texto ainda não aprovado; fora do dry-run o rascunho é recusado.");
    log(`[dry-run] temas: ${agenda.length} · html gravado em ${paths.previewCurtoHtml}`);
    return;
  }
  if (!texto.aprovado) {
    log(`recusado, nada foi enviado ao Kit: o texto não está aprovado ("aprovado": true em ${paths.emailCurto}).`);
    process.exitCode = 1;
    return;
  }
  await publishToKit({
    slug, paths, subject: texto.assunto, previewText: texto.preview, html,
    modo: "curto", isPublic: false, sendTest, updateScheduled, log,
  });
}

async function publishToKit(o: {
  slug: string;
  paths: ReturnType<typeof annualPaths>;
  subject: string;
  previewText: string;
  html: string;
  modo: "completo" | "curto";
  isPublic: boolean;
  sendTest: boolean;
  updateScheduled: boolean;
  log: (m: string) => void;
}): Promise<void> {
  const { slug, paths, subject, previewText, html, modo, isPublic, sendTest, updateScheduled, log } = o;
  const existing = readState(paths.published);
  if (existing && (existing.modo ?? "completo") !== modo) {
    log(
      `recusado: o rascunho ${existing.broadcast_id} é do modo ${existing.modo ?? "completo"}, não ${modo}. ` +
        `Apague-o no Kit e apague ${paths.published} antes de rodar de novo.`,
    );
    process.exitCode = 1;
    return;
  }
  // #18197: lê o Kit antes de qualquer escrita, porque o PATCH desagenda (#6181).
  let keepScheduled = false;
  let previousSchedule: string | undefined;
  if (existing) {
    const id = existing.broadcast_id;
    let live: BroadcastParaEscrita;
    try {
      live = classificarBroadcast(await getBroadcast(id));
    } catch (e) {
      live = { estado: "ilegivel", motivo: (e as Error).message };
    }
    const refuse = (m: string) => {
      log(`recusado, nada foi escrito no Kit: ${m}`);
      process.exitCode = 5;
    };
    if (live.estado === "ilegivel") {
      refuse(
        `não deu para ler o estado do broadcast ${id} (${live.motivo}). Confira no Kit; ` +
          `se o broadcast foi apagado lá, apague ${paths.published} e rode de novo.`,
      );
      return;
    }
    if (live.estado === "fechado") {
      // Envio abortado pode ter saído em parte: recomeçar é decisão de quem confere no Kit.
      refuse(
        live.abortado
          ? `o broadcast ${id} foi abortado (${live.motivo}). Confira no Kit se parte da base já recebeu; ` +
              `para recomeçar, apague ${paths.published} e rode de novo.`
          : `o broadcast ${id} já foi enviado ou está em envio (${live.motivo}).`,
      );
      return;
    }
    if (live.estado === "agendado") {
      if (updateScheduled) {
        previousSchedule = live.quando;
        log(`aviso: o broadcast ${id} está agendado (${live.quando}); atualizando por --atualizar-agendado.`);
      } else if (sendTest) {
        keepScheduled = true;
        log(
          `aviso: o broadcast ${id} está agendado (${live.quando}) e NÃO foi atualizado. ` +
            "O teste leva o conteúdo local, que pode diferir do agendado.",
        );
      } else {
        refuse(
          `o broadcast ${id} está agendado (${live.quando}) e atualizar apaga o agendamento. ` +
            "Para atualizar mesmo assim, use --atualizar-agendado e reagende no Kit.",
        );
        return;
      }
    }
  }
  mkdirSync(paths.internal, { recursive: true });
  writeFileSync(modo === "curto" ? paths.previewCurtoHtml : paths.previewHtml, html);
  let broadcastId: number;
  let publicUrl: string | undefined;

  if (existing && keepScheduled) {
    broadcastId = existing.broadcast_id;
    publicUrl = existing.public_url;
  } else if (existing) {
    log(`broadcast já existe (id=${existing.broadcast_id}) — atualizando em vez de criar um 2º.`);
    let updated: Awaited<ReturnType<typeof updateBroadcast>>;
    try {
      updated = await updateBroadcast(existing.broadcast_id, {
        subject,
        preview_text: previewText,
        content: html,
        public: isPublic,
      });
    } catch (e) {
      // Erro (timeout, por ex.) não prova que o PATCH ficou de fora.
      if (previousSchedule) {
        log(
          `ATENÇÃO: REAGENDE o broadcast ${existing.broadcast_id} no Kit (estava em ${previousSchedule}); ` +
            "o PATCH falhou, mas pode ter sido aplicado e zerado o agendamento. Confira no Kit.",
        );
      }
      throw e;
    }
    broadcastId = updated.id;
    publicUrl = updated.public_url;
    if (previousSchedule) {
      log(`ATENÇÃO: REAGENDE o broadcast ${broadcastId} no Kit (estava em ${previousSchedule}); o PATCH zera o agendamento.`);
    }
  } else {
    const created = await createBroadcast({
      subject,
      content: html,
      preview_text: previewText,
      send_at: null, // rascunho — o disparo é sempre ação humana
      subscriber_filter: buildAllSubscribersFilter(),
      public: isPublic, // completo: sem `true` o Kit não gera public_url (#6323)
    });
    broadcastId = created.id;
    publicUrl = created.public_url;
    log(`rascunho criado: broadcast_id=${broadcastId}`);
  }

  const now = new Date().toISOString();
  const state: AnnualPublishedState = {
    slug,
    broadcast_id: broadcastId,
    public_url: publicUrl,
    subject: existing && keepScheduled ? existing.subject : subject,
    modo,
    status: existing?.status ?? "draft",
    test_broadcast_ids: existing?.test_broadcast_ids ?? [],
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
  writeFileSync(paths.published, JSON.stringify(state, null, 2));

  if (sendTest) {
    // Broadcast SEPARADO e descartável, escopado à tag de teste — o Kit não
    // tem endpoint de test-send, e trocar o filtro do broadcast real seria
    // arriscar mandar a edição inteira pra base (mesmo desenho do #464).
    const tagId = await resolveTestSendTagId();
    const testBroadcast = await createBroadcast({
      subject: `[TESTE] ${subject}`,
      content: html,
      preview_text: previewText,
      send_at: new Date().toISOString(),
      subscriber_filter: buildTestSendFilter(tagId),
      public: false,
    });
    state.test_broadcast_ids = [...state.test_broadcast_ids, testBroadcast.id];
    state.status = "test_sent";
    state.updated_at = new Date().toISOString();
    writeFileSync(paths.published, JSON.stringify(state, null, 2));
    log(`test email disparado (broadcast descartável id=${testBroadcast.id}).`);
  }

  process.stdout.write(JSON.stringify(state, null, 2) + "\n");
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[publish-annual-kit] ERRO: ${(err as Error).message}\n`);
    process.exitCode = 1;
  });
}

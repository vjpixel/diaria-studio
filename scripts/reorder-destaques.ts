#!/usr/bin/env tsx
/**
 * reorder-destaques.ts (#1585)
 *
 * Reordena destaques mid-Stage atomicamente. Propaga reorder pra:
 *   - `_internal/01-approved.json` (highlights[])
 *   - `_internal/01-approved-capped.json` (highlights[])
 *   - `02-reviewed.md` (blocos DESTAQUE 1/2/3 + o "destaque N" da linha
 *     "Nessa edição, …" do bloco ERRO INTENCIONAL, #10098)
 *   - `_internal/intentional-error.json` (campo `location`, #3222 — não mora
 *     mais no frontmatter de `02-reviewed.md`; e o "destaque N" em prosa de
 *     `description`/`reveal`, #10098)
 *   - `_internal/02-d{N}-prompt.md` (rename files)
 *   - `04-d{N}-sd-prompt.json` (raiz ou `_internal/`) e
 *     `_internal/04-d{N}-generator.json` (#9679) — o prompt SD e o sidecar do
 *     gerador descrevem a IMAGEM, então seguem o rename dela. Conteúdo intacto:
 *     `destaque_url` continua certo (é a URL do artigo, que se moveu junto) e
 *     `position_at_write` é histórico por definição ("posição quando escrito").
 *   - `04-d{N}-*.jpg` (rename files — 2x1, 1x1, 4x5, 4x5-nativo, master; #5085
 *     cobriu 4x5-nativo, que o regex antigo excluía por causa do hífen no
 *     sufixo; #5564 trocou o mecanismo de rename-em-2-passos por staging
 *     local + escrita direta no destino — ver `stageAndWriteVerified`).
 *     Exceção: `04-d1-2x1-play.jpg` (só o D1 tem) nunca é renomeado — com
 *     outro destaque no D1 ele é apagado e o upload `--mode newsletter`
 *     regera (#12692, `removeStaleD1PlayImages`)
 *   - `03-social.md` (sections `## d{N}` em cada plataforma)
 *   - `_internal/.social-source-hash.json` (recomputado quando o
 *     `03-social.md` foi de fato reordenado — #6062)
 *   - `_internal/.card-title-hash.json` (`hashes`/`font_sizes` reindexados, #16260)
 *   - `_internal/.carousel-source-hash.json` (chaves REINDEXADAS conforme
 *     newOrder — #6068; os slides do carrossel são renomeados pelo mesmo
 *     regex de imagem acima, então o carimbo precisa seguir junto)
 *   - `_internal/carousel-keep-art.json` (exceção "manter a arte" do editor,
 *     chaveada por posição — reindexada junto com os slides, #11213)
 *
 * Outputs a JSON com lista de arquivos modificados. NÃO re-uploada imagens
 * pro Drive/Cloudflare (editor roda upload-images-public manualmente após
 * checagem visual).
 *
 * (#8679, 260922) Também cobre 3 arquivos que o reorder deixava
 * inconsistentes sem aviso:
 *   - `_internal/fact-check-sources/manifest.json` + `_internal/fact-check-
 *     sources/d{N}.txt` — remapeados por posição (`reorderFactCheckSources`).
 *     Idem `extras.json` + `d{N}-extra-{k}.txt` (fontes adicionais, #11531).
 *   - `_internal/04-crop-review.json` — `results[].destaque` remapeado
 *     (`reorderCropReviewJson`); desde o #9679 também as menções `D{N}` no
 *     texto livre (`motivo`/`sugestao`), senão o gate mandava regenerar o
 *     destaque errado.
 *
 * (#9679) `_internal/.humanizer-social-done.json` é re-selado quando o social
 * batia com o selo antes do reorder (só headers renumerados e seções reordenadas, #9796) — ver
 * `lib/humanizer-social-seal.ts`. O que o script não resolve sozinho sai em
 * `next_steps` no JSON.
 *   - `06-public-images.json` — chaves (`cover`, `d{N}_2x1`, `d{N}_4x5`,
 *     `d{N}_carousel_{p1,p2,p3,cta}`) das posições afetadas são REMOVIDAS
 *     (`invalidatePublicImagesForReorder`), com warning pedindo re-upload —
 *     as URLs públicas continuam apontando pra arte antiga até o editor
 *     rodar `upload-images-public.ts` de novo.
 *   - `_internal/04-estilo-regen.json` (#10335) — estado do plano de
 *     regeneração por Noite Estrelada remapeado por posição
 *     (`reorderEstiloRegenState`): segue a imagem, senão o `pending` da
 *     posição antiga julga a imagem que chegou como regenerada.
 *
 * Uso:
 *   # D2 vira D1, D1 vira D2, D3 stay:
 *   npx tsx scripts/reorder-destaques.ts --edition 260529 --new-order 2,1,3
 *
 *   # Dry-run:
 *   npx tsx scripts/reorder-destaques.ts --edition 260529 --new-order 2,1,3 --dry-run
 *
 *   # Custom edition-dir (sobrescreve default data/editions/{AAMMDD}):
 *   npx tsx scripts/reorder-destaques.ts --edition 260529 --new-order 3,1,2 --edition-dir /tmp/test
 *
 *   # --editions-dir <path>: override do editions ROOT — só para testes (#3491)
 *
 * Validação:
 *   - --new-order DEVE ser permutação de [1,2,3]
 *   - Idempotente: reorder 1,2,3 = no-op (saída zero-changes)
 *   - Reorder + inverso = identity (#1606 review fix: 2× só identity em 2-cycles
 *     como [2,1,3]; 3-cycles como [3,1,2] precisam 3 aplicações pra fechar).
 *     Editor que quer desfazer reorder anterior deve usar o inverso explícito.
 *
 * BOXES DE DIVULGAÇÃO SÃO POSICIONAIS (#9596, revisa o #5585).
 *   Os slots pertencem às LACUNAS (slot 1 = entre D1 e D2; slot 2 = entre D2
 *   e D3), não ao destaque. O parser de `02-reviewed.md` (`blockRe` em
 *   `reorderDestaquesInMd`) captura cada chunk do header `**DESTAQUE N |...**`
 *   até o próximo header reconhecido, o que inclui a lacuna seguinte; desde o
 *   #9596 `splitDestaqueAndGap` corta o chunk no primeiro `---` e só o
 *   destaque permuta — a lacuna (box, Retrospectiva, etc) fica na posição.
 *   Até o #9596 o box viajava junto com o destaque anterior (edição 261005:
 *   `--new-order 3,2,1` levou o box do slot 1 pra depois do D3).
 *
 *   Resíduo: conteúdo COLADO no destaque sem `---` isolando (formato que
 *   `stitch-newsletter.ts` não produz, só edição manual) ainda viaja junto;
 *   `reorderDestaquesInMd` emite um `console.warn` best-effort
 *   (`detectTrailingNonDestaqueContent`) quando encontra conteúdo sobrando
 *   após o parágrafo do "Por que isso importa:" (ou após a seção "Aprofunde:",
 *   em edição anterior ao #14529; #14657) — heurística estrutural, não garantia.
 */

import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  copyFileSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { resolve, dirname, basename, join } from "node:path";
import {
  annotateRenamesNotReverted,
  writeFilesVerified,
  type VerifiedWrite,
  type WriteFilesVerifiedDeps,
} from "./lib/write-files-verified.ts"; // #9188, #9320, #9461
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { readDestaqueCount } from "./lib/invariant-checks/stage-3.ts";
import { parseArgsSimple, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { recordUndoOnExit } from "./lib/destaque-undo-journal.ts"; // #17637
import { resolveEditionDir } from "./lib/find-current-edition.ts"; // #3491: layout flat+nested
import {
  loadIntentionalErrorJson,
  writeIntentionalErrorJson,
  intentionalErrorJsonPath,
  type IntentionalErrorJson,
} from "./lib/intentional-errors.ts";
import {
  extractTitlesFromMd,
  insertOrUpdateTituloSubtitulo,
} from "./insert-titulo-subtitulo.ts"; // #3980
import { checkDestaqueMaxChars } from "./lib/lint-checks/destaque-chars.ts"; // #3982
import { hashFromApprovedFile, writeSocialSourceHash } from "./lib/social-source-hash.ts"; // #6062, #8596
import { planHumanizerReseal } from "./lib/humanizer-social-seal.ts"; // #9679
import { reorderEstiloRegenState, updateEstiloRegenStateFile } from "./lib/estilo-regen-state.ts"; // #10335
import { publicImageKeysForPosition, uploadImagesNextSteps } from "./lib/public-images-invalidate.ts"; // #11252, #12692
import { d1NoVideoSwapStep } from "./lib/diaria/d1-video-invite-status.ts"; // #12946
import { EXTRAS_MANIFEST, extraSourceFileName } from "./lib/fact-check-extra-sources.ts"; // #11531
import { describeCarouselKeepArtRemap, remapCarouselKeepArt, updateCarouselKeepArtFile } from "./lib/carousel-keep-art.ts"; // #11213
import { invalidateStage4D1Capture } from "./lib/stage4-capture-state.ts"; // #12589
import {
  readCarouselSourceHashes,
  writeCarouselSourceHashes,
  carouselSourceHashPath,
  type CarouselSourceHashes,
  type DailyDestaqueId,
} from "./lib/daily-carousel-card.ts"; // #6068
import { cardTitleStampPath, readCardFontSizes, readCardTitleHashes, writeCardTitleStamp } from "./lib/card-title-stamp.ts"; // #16260
import {
  tituloPendingPath,
  parsePendingTitulos,
  serializePendingTitulos,
  remapPendingTitulosForReorder,
} from "./lib/titulo-provisional.ts"; // #9669

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Funções de fs injetáveis pra teste (#5085, mesmo padrão de
 * `PlanFileReaders` em `overnight-statusline.ts`).
 */
export interface RenameFileDeps {
  renameSync: typeof renameSync;
  existsSync: typeof existsSync;
  copyFileSync: typeof copyFileSync;
  readFileSync: typeof readFileSync;
  // Opcional (#5581): deps existentes em testes/callers não precisam ser
  // atualizadas para continuar válidas — `stageAndWriteVerified` cai no
  // `unlinkSync` real via `defaultRenameFileDeps` quando omitido.
  unlinkSync?: typeof unlinkSync;
}

const defaultRenameFileDeps: RenameFileDeps = {
  renameSync,
  existsSync,
  copyFileSync,
  readFileSync,
  unlinkSync,
};

/**
 * Rename com verificação pós-rename (#5085 — achado ao vivo edição 260812).
 * MANTIDA como utilitário standalone (usada só em teste hoje) — mas
 * `renameDestaqueImages`/`renameDestaquePrompts` não a usam mais desde #5564
 * (ver `stageAndWriteVerified` abaixo): `renameSync` em sequência DENTRO do
 * diretório sincronizado é exatamente o padrão que causava a "reversão
 * pós-hoc" que este guard não conseguia pegar (a checagem `existsSync`
 * acontece um instante depois do rename, mas o provedor de sync pode
 * reverter o arquivo minutos depois — janela menor, não eliminada).
 *
 * `renameSync` retornar sem lançar NÃO garante que o arquivo de destino
 * ainda existe momentos depois: numa pasta sincronizada por um provedor tipo
 * Google Drive (`data/` é uma directory junction), uma sequência de vários
 * renames rápidos em 1-2s pode disparar resolução de conflito do provedor de
 * sync que descarta uma das versões "perdedoras" DEPOIS que a chamada já
 * retornou com sucesso do ponto de vista do Node — não há como detectar isso
 * na própria chamada de `renameSync`.
 *
 * Verificar `existsSync(to)` logo em seguida fecha essa lacuna: se o destino
 * não existe, abortamos com erro claro em vez de prosseguir silenciosamente
 * pro próximo rename da sequência. O bug real: o grupo inteiro de
 * `04-d2-*.jpg` sumiu do disco (e do OneDrive) sem nenhum sinal de erro no
 * pipeline — pior que um placeholder óbvio, porque a publicação teria saído
 * com a imagem de uma edição antiga, não uma imagem ausente.
 */
export function renameSyncVerified(
  from: string,
  to: string,
  deps: RenameFileDeps = defaultRenameFileDeps,
): void {
  deps.renameSync(from, to);
  if (!deps.existsSync(to)) {
    throw new Error(
      `reorder-destaques: rename ${from} → ${to} retornou sem erro mas o arquivo de destino ` +
        `não existe no disco logo depois. Provável conflito de sync do Drive (bisync do 300 / Drive for desktop) descartando uma ` +
        `versão "perdedora" durante a sequência de renames. Abortando para evitar publicação ` +
        `com imagem ausente/errada — reexecute reorder-destaques.ts depois de confirmar que o ` +
        `sync terminou (ou restaure os arquivos a partir do Drive antes de retentar).`,
    );
  }
}

/**
 * Uma reordenação de arquivo pendente: nome original → nome final, ambos
 * relativos ao diretório-alvo (editionDir ou internalDir).
 */
interface PendingFileRename {
  originalName: string;
  finalName: string;
}

/**
 * Aplica um conjunto de renomeações de arquivo (#5564 — substitui a dança de
 * rename-em-2-passos original→TMP→final que rodava inteiramente DENTRO do
 * diretório sincronizado pelo Google Drive).
 *
 * Causa raiz do #5564: mesmo com `renameSyncVerified` (#5085), um reorder
 * real perdeu conteúdo — a issue documentou uma "reversão pós-hoc":
 * `existsSync` passava um instante depois do rename, mas o provedor de sync
 * revertia o arquivo (voltava pra versão antiga) minutos depois, sem
 * qualquer sinal de erro visível ao script. A causa é estrutural: uma
 * sequência de 6+ renames rápidos (create+delete pairs, já que rename =
 * delete-antigo + create-novo do ponto de vista do provedor de sync) dentro
 * da pasta sincronizada dá ao Google Drive múltiplas oportunidades de resolução
 * de conflito, cada uma podendo descartar a versão "perdedora" de forma
 * assíncrona — nenhum delay de verificação pós-rename elimina essa janela,
 * só encolhe.
 *
 * Fix estrutural (não só detecção): a reordenação em si roda FORA do
 * diretório sincronizado.
 *   1. Cada arquivo que muda de nome é COPIADO (não movido) pro um diretório
 *      de staging local via `mkdtempSync(os.tmpdir())` — genuinamente fora
 *      da junction do Google Drive, nunca sincronizado.
 *   2. Só depois de TODOS os arquivos afetados terem sido capturados com
 *      sucesso no staging, cada um é escrito (via `copyFileSync`, não
 *      `renameSync`) DIRETO no path final dentro do diretório sincronizado —
 *      zero nomes `TMP{N}` aparecem na pasta sincronizada, então não há
 *      dança de rename pro provedor de sync confundir.
 *   3. Verificação em 2 camadas: (a) checagem imediata pós-escrita
 *      (`existsSync`, mesmo padrão do #5085), e (b) uma PASSADA FINAL, depois
 *      que TODAS as escritas terminaram, relendo cada arquivo final e
 *      comparando byte-a-byte contra o conteúdo staged — pega justamente a
 *      classe "reversão pós-hoc" do #5564, que só se manifesta um pouco
 *      DEPOIS da escrita individual reportar sucesso.
 *   4. Se qualquer etapa falhar, rollback: para CADA arquivo afetado
 *      (independente de sua escrita ter chegado a rodar), regrava o
 *      conteúdo staged de volta no path ORIGINAL. Como o conteúdo original
 *      já está capturado no staging desde o passo 1, isso é robusto a
 *      qualquer ordem de falha — não depende de reconstruir uma pilha de
 *      operações cronológicas como o rollback antigo (`rollbackAppliedRenames`,
 *      #5087) precisava.
 *   5. (#5581) Só DEPOIS que TODO o lote foi escrito e verificado com
 *      sucesso — nunca dentro do try/catch de escrita, e nunca antes de
 *      todas as escritas terem terminado — apaga (`unlinkSync`) cada
 *      `originalName` que NÃO é `finalName` de nenhuma entrada do MESMO
 *      lote. Corrige a regressão do #5564: trocar `renameSync` (move, o
 *      nome antigo deixa de existir) por `copyFileSync` (copy, o nome
 *      antigo nunca é removido) resolveu a corrida de sync do #5564, mas só
 *      não deixa arquivo órfão quando o conjunto de nomes finais é uma
 *      PERMUTAÇÃO FECHADA do conjunto de nomes originais — ex: swap D1↔D2
 *      quando os dois têm exatamente os mesmos sufixos. Quando os
 *      destaques têm conjuntos de arquivo ASSIMÉTRICOS (`4x5-nativo.jpg`
 *      só existe pro destaque que teve imagem gerada nativamente), o
 *      arquivo antigo sobrevivia intocado sob o slot ERRADO, sem nenhum
 *      sinal de erro. Comparar contra o `finalName` de TODO o lote (não só
 *      da própria entrada) evita apagar um arquivo que ainda serve de
 *      destino final de OUTRA entrada do mesmo lote (ex: rotação de 3 onde
 *      `originalName` de uma entrada é `finalName` de outra) — o staging já
 *      capturou o conteúdo de cada `originalName` ANTES de qualquer escrita
 *      (passo 1), então apagar depois de tudo verificado não reintroduz a
 *      corrida original do #5564.
 *
 * Residual: o processo ainda não pode detectar uma reversão que aconteça
 * DEPOIS que ele já terminou e saiu — mas a superfície de risco caiu de "N
 * renames intercalados na pasta sincronizada, ao longo de toda a execução"
 * pra "1 escrita por arquivo final, todas verificadas antes do processo
 * retornar sucesso".
 *
 * Residual adicional, específico do Passo 4 (#5583, achado do review
 * consolidado sobre o #5581): a deleção do órfão (`unlinkSync`) só tem
 * verificação SÍNCRONA — se `unlinkSync` lança, o catch ali embaixo já
 * trata isso como best-effort (warn + segue). O que ela NÃO tem é o
 * equivalente da passada de verificação com delay do Passo 3: se o
 * provedor de sync reverter a deleção de forma assíncrona (a mesma classe
 * "reversão pós-hoc" da causa raiz do #5564 — rename/delete é
 * delete-antigo+create-novo do ponto de vista do sync client, então nada
 * impede o create de voltar minutos depois), o órfão pode reaparecer
 * silenciosamente depois que este processo já retornou sucesso, sem
 * nenhum erro sinalizado. Aceito como risco residual documentado (mesmo
 * tratamento best-effort já dado à falha síncrona): a deleção resolve o
 * caso comum, e replicar aqui a verificação com delay do Passo 3
 * adicionaria latência real a TODA reordenação de destaque para mitigar
 * um cenário de baixa probabilidade (a janela de reversão do Google Drive é
 * mais associada a escritas de conteúdo variável, tipo `run-log.jsonl`,
 * do que a deleções simples) e severidade P2. Se o órfão reaparecer
 * depois de um reorder, é detectável/limpável manualmente — não há
 * dano invisível de conteúdo publicado errado, só um arquivo obsoleto
 * sobrando no diretório.
 */
function stageAndWriteVerified(
  dir: string,
  pending: PendingFileRename[],
  deps: RenameFileDeps,
): Array<{ from: string; to: string }> {
  if (pending.length === 0) return [];

  const stagingDir = mkdtempSync(join(tmpdir(), "reorder-destaques-staging-"));
  const staged: Array<PendingFileRename & { stagingPath: string }> = [];
  try {
    // Passo 1: captura o conteúdo ATUAL de cada arquivo afetado no staging
    // local — nunca toca o diretório sincronizado nesta etapa.
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i];
      const stagingPath = join(stagingDir, `staged-${i}-${basename(p.originalName)}`);
      deps.copyFileSync(join(dir, p.originalName), stagingPath);
      staged.push({ ...p, stagingPath });
    }

    try {
      // Passo 2: escreve cada arquivo final DIRETO no destino — sem nome
      // temporário dentro do diretório sincronizado.
      for (const s of staged) {
        const finalPath = join(dir, s.finalName);
        deps.copyFileSync(s.stagingPath, finalPath);
        if (!deps.existsSync(finalPath)) {
          throw new Error(
            `reorder-destaques: escrita de ${s.finalName} retornou sem erro mas o arquivo não ` +
              `existe no disco logo depois. Provável conflito de sync do Drive (bisync do 300 / Drive for desktop) descartando a ` +
              `escrita. Abortando (#5564).`,
          );
        }
      }
      // Passo 3: passada FINAL de verificação, depois que TODAS as escritas
      // já terminaram — pega a "reversão pós-hoc" (#5564): um arquivo que
      // passou na checagem imediata do passo 2 mas foi revertido pelo
      // provedor de sync enquanto os DEMAIS arquivos da sequência ainda
      // estavam sendo escritos.
      for (const s of staged) {
        const finalPath = join(dir, s.finalName);
        const expected = deps.readFileSync(s.stagingPath);
        const actual = deps.existsSync(finalPath) ? deps.readFileSync(finalPath) : null;
        if (actual === null || !actual.equals(expected)) {
          throw new Error(
            `reorder-destaques: ${s.finalName} não bate com o conteúdo esperado na verificação ` +
              `final pós-reorder (#5564 — "reversão pós-hoc": o arquivo foi revertido pelo ` +
              `provedor de sync depois de a escrita individual ter reportado sucesso). Abortando ` +
              `para evitar publicação com imagem/prompt errado — reexecute reorder-destaques.ts ` +
              `depois de confirmar que o sync do Drive terminou.`,
          );
        }
      }
    } catch (e) {
      // Rollback best-effort: restaura o conteúdo ORIGINAL em cada path
      // ORIGINAL a partir do staging — independe de quais escritas do passo
      // 2 chegaram a rodar, então não precisa de pilha cronológica.
      for (const s of staged) {
        try {
          deps.copyFileSync(s.stagingPath, join(dir, s.originalName));
        } catch {
          // best-effort — nunca lançar por cima do erro original.
        }
      }
      throw e;
    }

    // Passo 4 (#5581): agora que TODO o lote foi escrito + verificado com
    // sucesso, remove cada `originalName` que não é `finalName` de nenhuma
    // entrada do lote — evita o arquivo órfão sob o slot antigo quando o
    // conjunto de sufixos é assimétrico entre destaques (ex: `4x5-nativo`
    // presente no D1 e ausente no D2). `finalNames` inclui o lote inteiro,
    // não só a própria entrada, para nunca apagar um `originalName` que
    // ainda é o `finalName` de OUTRA entrada pendente (ex: rotação de 3).
    const finalNames = new Set(staged.map((s) => s.finalName));
    for (const s of staged) {
      if (finalNames.has(s.originalName)) continue;
      try {
        (deps.unlinkSync ?? unlinkSync)(join(dir, s.originalName));
      } catch (e) {
        // Best-effort: o lote já está integralmente escrito e verificado
        // nesse ponto — falhar a operação inteira por causa de um unlink
        // que não conseguiu limpar o órfão seria pior que deixar o órfão
        // (que ainda é detectável/limpável manualmente) e reportar sucesso
        // silencioso do reorder em si.
        console.warn(
          `WARN: reorder-destaques — não foi possível remover ${s.originalName} (órfão pós-reorder, #5581): ${e}`,
        );
      }
    }

    return staged.map((s) => ({ from: s.originalName, to: s.finalName }));
  } finally {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup — staging é local, não business-sensitive.
    }
  }
}

export interface CliArgs {
  edition: string;
  newOrder: number[];
  editionDir: string;
  dryRun: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  // #2834: --dry-run é flag booleana incondicional no parser local original
  // (checada antes da lógica genérica, com `continue` — nunca é tratada como
  // valor de outra flag) → argv.includes preserva isso. O consumo de valor das
  // demais flags é incondicional (argv[i+1] vira valor mesmo que comece com
  // "--") → parseArgsSimple replica; por isso removemos "--dry-run" antes de
  // repassar pro parser genérico, senão ele tentaria consumir o próximo token
  // como se "--dry-run" fosse uma flag de valor.
  // #17698: `--dry-run=1` não casa com o teste abaixo e o reorder seria gravado.
  if (refuseDryRunValue(argv, "reorder-destaques")) process.exit(2);
  const dryRun = argv.includes("--dry-run");
  const args = parseArgsSimple(argv.filter((a) => a !== "--dry-run"));
  if (!args.edition || !args["new-order"]) {
    console.error(
      "Uso: reorder-destaques.ts --edition AAMMDD --new-order 2,1,3 [--edition-dir <path>] [--dry-run]",
    );
    process.exit(2);
  }
  const newOrder = args["new-order"].split(",").map((s) => parseInt(s.trim(), 10));
  // #2352: aceita permutação de [1,2] (2-destaque) OU [1,2,3] (3-destaque).
  // N = length do newOrder; válido se length ∈ {2,3} e é permutação de [1..N].
  const n = newOrder.length;
  const validNs = [2, 3];
  const expected = Array.from({ length: n }, (_, i) => i + 1);
  if (
    !validNs.includes(n) ||
    newOrder.some((x) => !expected.includes(x)) ||
    new Set(newOrder).size !== n
  ) {
    console.error(
      `--new-order inválido: "${args["new-order"]}". Deve ser permutação de 1,2 (2-destaque) ou 1,2,3 (3-destaque).`,
    );
    process.exit(2);
  }
  // #3491: sem --edition-dir (o override "cru" de path COMPLETO, já existente),
  // o default construía `data/editions/{AAMMDD}` à mão (layout FLAT) — mesma
  // classe de bug de #3483/#3484. Este é um comando editor-invocado
  // diretamente (sem caller fixo no orchestrator que sempre passe
  // --edition-dir), então o default É o path realmente exercitado no uso
  // normal. `resolveEditionDir` acha o dir REAL no disco (flat ou nested).
  // `--editions-dir` (plural, raiz) é um segundo override, só de teste (mesmo
  // padrão de close-poll.ts #3031) — distinto de `--edition-dir` (singular,
  // dir completo).
  const editionsRootDir = args["editions-dir"]
    ? resolve(args["editions-dir"])
    : resolve(ROOT, "data", "editions");
  const editionDir =
    args["edition-dir"] ?? resolveEditionDir(editionsRootDir, args.edition);
  return { edition: args.edition, newOrder, editionDir, dryRun };
}

interface FilesModified {
  rewritten: string[];
  renamed: Array<{ from: string; to: string }>;
  /** #12692: play do D1 defasado / órfão apagado (regerado pelo upload em modo newsletter). */
  removed: string[];
}

/**
 * Reordena highlights[] em JSON file (01-approved.json ou 01-approved-capped.json).
 * newOrder[i] é o número canônico (1-based) do destaque que vai pra posição i.
 *
 * Ex: newOrder=[2,1,3] → highlights[0] = original highlights[1] (D2),
 *                       highlights[1] = original highlights[0] (D1),
 *                       highlights[2] = original highlights[2] (D3).
 *
 * #2352: suporta newOrder de comprimento 2 (2-destaque) ou 3 (3-destaque).
 * `h.length < newOrder.length` → return false (não tenta reordenar mais
 * destaques do que existem no JSON). 3-destaque com newOrder de 2 elementos
 * é inválido por definição — CLI valida antes de chegar aqui.
 */
export function reorderHighlightsInJson(
  json: { highlights?: unknown[] },
  newOrder: number[],
): boolean {
  const h = json.highlights;
  if (!Array.isArray(h) || h.length < newOrder.length) return false;
  const reordered = newOrder.map((n) => h[n - 1]);
  // Preserva slots após os N reordenados (ex: runners-up em posição 3+)
  const tail = h.slice(newOrder.length);
  json.highlights = [...reordered, ...tail];
  // #17637: `rank` é a posição; sem renumerar, o item levava o rank antigo.
  (json.highlights as unknown[]).forEach((x, i) => {
    if (x && typeof x === "object") (x as { rank?: number }).rank = i + 1;
  });
  return true;
}

/**
 * Heurística best-effort (#5585) pra sinalizar conteúdo "sobrando" num bloco
 * DESTAQUE N capturado por `blockRe` — sinal indireto de que um box de
 * divulgação (ou outro conteúdo solto na lacuna) ficou embutido no chunk do
 * destaque anterior e vai viajar junto no reorder (ver docstring do topo do
 * arquivo).
 *
 * Ancora na última seção canônica ESCRITA do bloco DESTAQUE. No template
 * atual (`context/templates/newsletter.md`: título → parágrafos → "Por que
 * isso importa:" + 1 parágrafo) é o "Por que isso importa:" (#14657); em
 * edição anterior ao #14529 é o "Aprofunde:" + bullets `* [Título](URL) -
 * Fonte`, que vinha depois dele e segue reconhecido quando presente. Depois
 * da âncora, sobrar texto além do parágrafo (ou dos bullets), dentro do mesmo
 * chunk, é sinal de conteúdo que não pertence ao destaque — COM UMA exceção
 * mecânica reconhecida explicitamente: o bloco "Saiba mais:" + link do hub
 * temático (#4907), injetado por `stitch-newsletter.ts` como o último
 * elemento do destaque quando exatamente 1 hub casa. Sem essa exceção, toda
 * edição com hub matched dispararia falso positivo.
 *
 * Até o #14657 a âncora era só o "Aprofunde:": com a seção fora do template,
 * a função devolvia `false` sempre e o aviso ficou mudo.
 *
 * Deliberadamente conservador: sem nenhuma das duas âncoras (formato
 * legado), retorna `false`. "Por que isso importa:" com 2 parágrafos (fora do
 * template, que pede 1) avisa: o aviso é best-effort, e o falso positivo custa
 * só um `console.warn`. Silêncio (`false`) NUNCA significa "confirmado sem
 * box" — só "não detectado por esta heurística".
 */
export function detectTrailingNonDestaqueContent(block: string): boolean {
  const aprofundeMarker = "\nAprofunde:";
  const aprofundeIdx = block.indexOf(aprofundeMarker);
  if (aprofundeIdx !== -1) {
    return hasContentAfterTail(block.slice(aprofundeIdx + aprofundeMarker.length).split("\n"), "bullets");
  }

  // #14657: última linha "Por que isso importa:" (com ou sem negrito); o
  // parágrafo pode vir na mesma linha ou depois de uma linha em branco.
  const lines = block.split("\n");
  let anchor = -1;
  for (let k = lines.length - 1; k >= 0; k--) {
    if (/^(?:\*\*)?Por que isso importa:/i.test(lines[k].trim())) {
      anchor = k;
      break;
    }
  }
  if (anchor === -1) return false;
  const inline = lines[anchor].trim().replace(/^(?:\*\*)?Por que isso importa:(?:\*\*)?/i, "").trim();
  // Parágrafo na mesma linha da âncora: ele começa nela mesma.
  return hasContentAfterTail(lines.slice(inline === "" ? anchor + 1 : anchor), "paragraph");
}

/**
 * Consome o fim canônico do destaque depois da âncora (`bullets` do
 * "Aprofunde:", ou 1 `paragraph` do "Por que isso importa:") e o "Saiba
 * mais:" + link do hub (#4907). Devolve se sobrou texto.
 */
function hasContentAfterTail(lines: string[], tail: "bullets" | "paragraph"): boolean {
  let i = 0;
  if (tail === "paragraph") {
    while (i < lines.length && lines[i].trim() === "") i++;
    while (i < lines.length && lines[i].trim() !== "") i++;
  }
  while (i < lines.length) {
    const line = lines[i].trim();
    // Bullet item de "Aprofunde:" é "* [Título](URL) - Fonte" ou "- ...":
    // marcador seguido de espaço. NÃO usar startsWith("*") puro — um box em
    // formato bold-line ("**Título...**") também começa com "*" (é "**"),
    // e seria confundido com bullet, mascarando o próprio caso que este
    // detector existe pra pegar.
    if (line === "" || (tail === "bullets" && /^[*-]\s/.test(line))) {
      i++;
      continue;
    }
    // #4907: "Saiba mais:" + link do hub é conteúdo mecânico do PRÓPRIO
    // destaque (nunca um box de divulgação) — reconhece e consome antes de
    // decidir se sobrou algo de fato estranho.
    if (line === "Saiba mais:") {
      i++;
      while (i < lines.length && lines[i].trim() === "") i++;
      if (i < lines.length && /^\[[^\]]+\]\([^)]+\)$/.test(lines[i].trim())) {
        i++;
      }
      continue;
    }
    break;
  }
  return lines.slice(i).join("\n").trim().length > 0;
}

/**
 * #9596: separa um chunk capturado por `blockRe` em `core` (o destaque em si,
 * do header até antes do primeiro separador `---`) e `gap` (o separador +
 * tudo que vem depois dele no chunk — boxes de divulgação da lacuna seguinte,
 * Retrospectiva, etc; só whitespace final, ou `""`, quando a lacuna está
 * vazia). Concatenar `core + gap`
 * devolve o chunk original byte a byte.
 *
 * Premissa: o corpo de um destaque nunca contém `---` em linha própria — o
 * template (`context/templates/newsletter.md`) usa `---` só ENTRE seções, e
 * `stitch-newsletter.ts` isola todo box de lacuna com `---` antes e depois.
 */
export function splitDestaqueAndGap(block: string): { core: string; gap: string } {
  const m = /\n[ \t]*---[ \t]*(?:\n|$)/.exec(block);
  // Recua até o início das linhas em branco que precedem o separador (ou o
  // fim do chunk), pra que o whitespace entre o destaque e o `---` acompanhe
  // a lacuna (não o core) — senão um core movido carregaria \n extra.
  let cut = m ? m.index : block.length;
  while (cut > 0 && /\s/.test(block[cut - 1])) cut--;
  return { core: block.slice(0, cut), gap: block.slice(cut) };
}

/**
 * Reordena blocos DESTAQUE N em 02-reviewed.md. Renumera headers no
 * resultado (`DESTAQUE 1 | …` no top, `DESTAQUE 2 | …`, etc).
 *
 * Estratégia:
 *   1. Split MD em pre-destaques + N blocos DESTAQUE + post-destaques
 *   2. Reordenar blocos conforme newOrder
 *   3. Renumerar `DESTAQUE N | …` → posição final
 *   4. Re-join
 *
 * Não toca `_internal/intentional-error.json` (caller cuida do campo `location`
 * via `updateIntentionalErrorLocationJson`, #3222).
 */
export function reorderDestaquesInMd(md: string, newOrder: number[]): string {
  // Match cada bloco: header + content until next `---\n\n**DESTAQUE` OR
  // next non-destaque section (LANÇAMENTOS, RADAR/PESQUISAS/OUTRAS legacy, etc).
  // #1569: 📡 RADAR adicionado como terminator (caso 260529+ teve D3 engolindo
  // RADAR inteiro porque emoji ausente da lista).
  // Review #1606: `\Z` é literal Z em JS — usar `$(?![\s\S])` pra true EOF.
  const blockRe =
    /(\*\*DESTAQUE\s+\d+\s*\|[^\n]*\*\*[\s\S]*?)(?=\n+---\n+\*\*(?:DESTAQUE\s+\d|🚀|🔬|📰|📡|🛠️|VÍDEOS?|🎁|🙋|ERRO\s+INTENCIONAL|ASSINE)|$(?![\s\S]))/g;
  const blocks: string[] = [];
  const positions: Array<{ start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(md)) !== null) {
    blocks.push(m[1]);
    positions.push({ start: m.index, end: m.index + m[1].length });
  }
  // #2352: require at least as many blocks as positions in newOrder (2 or 3).
  if (blocks.length < newOrder.length) return md;

  // #5585: aviso best-effort — conteúdo (ex: box de divulgação) COLADO no
  // destaque, sem `---` isolando (formato que `stitch-newsletter.ts` não
  // produz, mas edição manual pode), vai ser reordenado junto com ele. Box
  // isolado por `---` já fica na lacuna desde o #9596 e não entra aqui
  // (a heurística só olha o `core` do chunk). Nunca bloqueia.
  // Só avalia blocos que de fato MUDAM de posição sob este `newOrder` —
  // `n - 1 === i` é a posição original ficando igual à posição final (o
  // bloco não se move, então não há nada "viajando" pra avisar); blocos fora
  // do escopo de `newOrder` (tail, nunca tocados) nem entram no loop.
  newOrder.forEach((n, i) => {
    if (n - 1 === i) return;
    const block = blocks[n - 1];
    if (block && detectTrailingNonDestaqueContent(splitDestaqueAndGap(block).core)) {
      console.warn(
        `WARN: reorder-destaques — bloco DESTAQUE ${n} parece conter conteúdo além do destaque ` +
          `colado sem \`---\` (ex: box de divulgação) — esse conteúdo viaja para a posição ${i + 1} ` +
          `junto com o destaque. Boxes isolados por \`---\` ficam na lacuna (#9596); confira o resultado.`,
      );
    }
  });

  // #9596: boxes nas lacunas são POSICIONAIS — slot 1 = entre D1 e D2,
  // slot 2 = entre D2 e D3, seja qual for o destaque que ocupa a posição.
  // Cada chunk capturado por `blockRe` = destaque + (opcional) conteúdo da
  // lacuna seguinte isolado por `---`. Só o destaque permuta; o trailer da
  // lacuna i fica na posição i.
  const split = blocks.map(splitDestaqueAndGap);

  // Reorder + renumerar
  const reorderedBlocks = newOrder.map((n, i) => {
    const core = split[n - 1].core;
    // Substitui "DESTAQUE N |" pra "DESTAQUE i+1 |" no header
    const renumbered = core.replace(
      /^\*\*DESTAQUE\s+\d+(\s*\|)/m,
      `**DESTAQUE ${i + 1}$1`,
    );
    return renumbered + split[i].gap;
  });
  // #2352: tail = blocks beyond the N reordered ones (e.g. slot 3 in a 3-block
  // MD when newOrder has 2 elements is intentionally not included here, because
  // a 2-destaque edition has only 2 blocks — tail is empty in the normal case).
  const tail = blocks.slice(newOrder.length);

  // Construir resultado: prefixo (antes do 1º block) + blocos reordenados +
  // sufixo (após o último block original).
  const firstStart = positions[0].start;
  const lastEnd = positions[positions.length - 1].end;
  const prefix = md.slice(0, firstStart);
  const suffix = md.slice(lastEnd);
  // Separator entre blocos: usar `\n\n---\n\n` (canônico do template)
  const blocksSerialized = [...reorderedBlocks, ...tail].join("\n\n---\n\n");
  return prefix + blocksSerialized + suffix;
}

/**
 * Atualiza `location` do record `_internal/intentional-error.json` quando
 * refere a DESTAQUE N. "DESTAQUE 2, paragrafo 2" + newOrder=[2,1,3] →
 * "DESTAQUE 1, paragrafo 2" (porque o que era D2 agora é D1).
 *
 * (#3222) Migrado de regex sobre frontmatter YAML em `02-reviewed.md` pra
 * operar direto no campo `location` do JSON estruturado — `_internal/*`
 * nunca sincroniza com o Drive, então não há mais round-trip de Google Docs
 * a se preocupar aqui.
 *
 * Review #1606 (herdado): só reescreve quando `location` começa literalmente
 * com "DESTAQUE N" — conservador, evita tocar valores que citam destaque
 * fora desse padrão.
 */
export function updateIntentionalErrorLocationJson(
  record: IntentionalErrorJson,
  newOrder: number[],
): { record: IntentionalErrorJson; changed: boolean } {
  if (typeof record.location !== "string") return { record, changed: false };
  const m = record.location.match(/^DESTAQUE\s+(\d)(\s*,.*)?$/);
  if (!m) return { record, changed: false };

  const oldNum = parseInt(m[1], 10);
  if (![1, 2, 3].includes(oldNum)) return { record, changed: false };
  const newIdx = newOrder.indexOf(oldNum);
  if (newIdx < 0) {
    // #2366: DESTAQUE N referenciado na location não existe no newOrder
    // (ex: location='DESTAQUE 3' num reorder 3→2 destaques). Sem este
    // tratamento a location ficaria stale silenciosamente apontando pro
    // destaque eliminado.
    //
    // NÃO limpar pra string vazia: o lint de intentional-error (Stage 5,
    // scripts/lib/lint-checks/intentional-error.ts) trata location vazia
    // como campo faltando → "intentional_error_incomplete: campos faltando
    // — location" → BLOQUEIA publicação. Em vez disso, escrever um sentinel
    // não-vazio que (a) passa a checagem de completude e (b) sinaliza ao
    // editor que precisa redeclarar o erro manualmente.
    console.warn(
      `[updateIntentionalErrorLocationJson] location aponta para DESTAQUE ${oldNum} que não existe em newOrder=[${newOrder.join(",")}] — marcando location como REVISAR (destaque removido no reorder)`,
    );
    return {
      record: { ...record, location: "[REVISAR — destaque removido no reorder]" },
      changed: true,
    };
  }
  const newN = newIdx + 1;
  const rest = m[2] ?? "";
  return { record: { ...record, location: `DESTAQUE ${newN}${rest}` }, changed: true };
}

/**
 * #10098: remapeia toda menção `destaque N` (case-insensitive) num texto livre
 * segundo `newOrder` — "destaque 3" + newOrder=[3,1,2] → "destaque 1". Passada
 * ÚNICA com callback (nunca replaces encadeados, que transformariam 3→1→2).
 * Preserva a caixa da palavra ("Destaque", "DESTAQUE"). N fora de `newOrder`
 * (destaque eliminado num reorder 3→2) fica intacto — o `location` já recebe o
 * sentinel REVISAR nesse caso (#2366) e o editor redeclara à mão.
 */
export function remapDestaqueWordRefsInText(text: string, newOrder: number[]): string {
  return text.replace(/\b(destaque)(\s+)([1-9])\b/gi, (full, word: string, sp: string, num: string) => {
    const idx = newOrder.indexOf(parseInt(num, 10));
    if (idx < 0) return full;
    return `${word}${sp}${idx + 1}`;
  });
}

/**
 * #10098: `description` e `reveal` do `_internal/intentional-error.json` citam a
 * posição do erro em prosa ("… (Bradesko) no destaque 3") — o `description` vira
 * o reveal da edição seguinte. Remapeia junto com o `location`.
 */
export function updateIntentionalErrorProseJson(
  record: IntentionalErrorJson,
  newOrder: number[],
): { record: IntentionalErrorJson; changed: boolean } {
  let changed = false;
  const next: IntentionalErrorJson = { ...record };
  for (const field of ["description", "reveal"] as const) {
    const value = record[field];
    if (typeof value !== "string") continue;
    const remapped = remapDestaqueWordRefsInText(value, newOrder);
    if (remapped !== value) {
      next[field] = remapped;
      changed = true;
    }
  }
  return { record: changed ? next : record, changed };
}

/**
 * #10098: no bloco `**ERRO INTENCIONAL**` de `02-reviewed.md`, remapeia o
 * `destaque N` só nas linhas `Nessa edição, …` — a linha `Na última edição, …`
 * fala da ordem da edição ANTERIOR e não pode ser tocada. O bloco vai até o
 * próximo separador `---` (ou EOF).
 */
export function remapErroIntencionalNarrativeInMd(md: string, newOrder: number[]): string {
  return md.replace(
    /(\*\*ERRO\s+INTENCIONAL\*\*)([\s\S]*?)(?=\n---\s*(?:\n|$)|$(?![\s\S]))/g,
    (_full, header: string, body: string) =>
      header +
      body.replace(/^(\s*Nessa\s+edi[çc][ãa]o\b.*)$/gim, (line: string) =>
        remapDestaqueWordRefsInText(line, newOrder),
      ),
  );
}

/**
 * Reordena sections `## d{N}` em 03-social.md (renomeia E move fisicamente, #9796). Sintaxe é repetida por
 * plataforma (LinkedIn, Facebook), então re-aplicar pra cada bloco.
 *
 * Header pattern: `^## d(\d)\b` (case-insensitive). Renumerar igual ao MD.
 */
export function reorderSocialMd(md: string, newOrder: number[]): string {
  // Review #1612: dead-code loop de sectionRe removido. O reorder real é
  // o token-replace abaixo (## d{N} → ## TEMP_D{N} → ## d{newN}).
  if (!/^##\s+d\d/im.test(md)) return md;

  // Grupos por d-number. Pode haver múltiplas plataformas com d1/d2/d3.
  // Estratégia: pra cada plataforma block (sequência de d1/d2/d3 consecutiva),
  // reordenar. Por simplicidade, reorder GLOBAL — se há 2 plataformas, cada
  // d1 original vira d{newOrder.indexOf(1)+1}.
  let result = md;
  // Build mapping old N → new N
  const oldToNew = new Map<number, number>();
  for (let i = 0; i < newOrder.length; i++) {
    oldToNew.set(newOrder[i], i + 1);
  }
  // Replace each `## d{N}` header — usar token temporário pra evitar conflito
  // entre passes (## d1 → ## d2 → ## d1 oscilação).
  let temp = result;
  // `[ \t]*(?=\r?$)`, não `\s*$` (#8757): `\s*` com a flag `m` consumia o `\n` seguinte e
  // apagava a linha em branco depois do header; o lookahead preserva CRLF.
  // #12094: `## d{N}-cards` (texto dos cards do carrossel) acompanha o `## d{N}`.
  temp = temp.replace(/^##\s+d(\d)(-cards)?[ \t]*(?=\r?$)/gim, (full, oldNStr, cards = "") => {
    const oldN = parseInt(oldNStr, 10);
    const newN = oldToNew.get(oldN);
    return newN ? `## TEMP_D${newN}${cards}` : full;
  });
  result = temp.replace(/^##\s+TEMP_D(\d)(-cards)?[ \t]*(?=\r?$)/gim, "## d$1$2");
  // #9796: renomear não basta — sem mover, `--new-order 3,1,2` deixava os
  // blocos na ordem física d2, d3, d1 (em `# Social` E em `# Curto`). Os
  // parsers leem por rótulo, mas quem revisa o arquivo via D1 por último.
  return sortDestaqueSectionsPhysically(result);
}

/**
 * (#9796) Reordena fisicamente as seções `## d{N}` de cada seção de topo
 * (`# Social`, `# Curto`, `# LinkedIn`...) em ordem crescente de N.
 *
 * Só as POSIÇÕES ocupadas por seções `## d{N}` são reocupadas — qualquer
 * outra seção `##` (ex: `## um`) fica exatamente onde estava. O whitespace
 * final de cada seção (linhas em branco antes do próximo header) é
 * POSICIONAL: fica no slot, não viaja com o conteúdo, pra que mover a última
 * seção do arquivo (sem linha em branco no fim) pro meio não cole dois
 * headers. Ordenação estável — rótulos duplicados mantêm a ordem relativa.
 * Arquivo já em ordem volta byte a byte idêntico.
 */
export function sortDestaqueSectionsPhysically(md: string): string {
  // Linhas preservando o terminador (\n ou \r\n) de cada uma.
  const lines = md.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const isTop = (l: string) => /^#\s/.test(l);
  const isSub = (l: string) => /^##\s/.test(l);
  // #12094: `## d{N}-cards` ordena junto com o `## d{N}`, logo depois dele.
  const dNum = (l: string): number | null => {
    const m = l.match(/^##\s+d(\d+)(-cards)?[ \t]*\r?\n?$/i);
    return m ? parseInt(m[1], 10) + (m[2] ? 0.5 : 0) : null;
  };

  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!isSub(lines[i])) {
      out.push(lines[i]);
      i++;
      continue;
    }
    // Run de seções `##` consecutivas até o próximo `# ` (ou fim).
    const sections: string[][] = [];
    while (i < lines.length && !isTop(lines[i])) {
      if (isSub(lines[i])) sections.push([]);
      sections[sections.length - 1].push(lines[i]);
      i++;
    }
    const split = sections.map((sec) => {
      let end = sec.length;
      while (end > 1 && sec[end - 1].trim() === "") end--;
      return { core: sec.slice(0, end), gap: sec.slice(end), n: dNum(sec[0]) };
    });
    const dSlots = split.map((s, idx) => (s.n !== null ? idx : -1)).filter((idx) => idx >= 0);
    const sortedD = dSlots
      .map((idx) => split[idx])
      .map((s, k) => ({ s, k }))
      .sort((a, b) => (a.s.n! - b.s.n!) || (a.k - b.k))
      .map(({ s }) => s);
    const cores = split.map((s) => s.core);
    dSlots.forEach((slot, k) => {
      cores[slot] = sortedD[k].core;
    });
    cores.forEach((core, idx) => {
      out.push(...core, ...split[idx].gap);
    });
  }
  // Só a última linha do arquivo pode vir sem terminador; se ela foi movida
  // pro meio, garantir o `\n` pra não colar no header seguinte.
  const eol = md.includes("\r\n") ? "\r\n" : "\n";
  return out
    .map((p, idx) => (idx < out.length - 1 && !p.endsWith("\n") ? p + eol : p))
    .join("");
}

/**
 * Renomeia arquivos de imagem 04-d{N}-*.jpg conforme newOrder — via
 * `stageAndWriteVerified` (#5564, ver docstring lá pra causa raiz + fix
 * estrutural completo). Nunca cria nome `TMP{N}` dentro do diretório
 * sincronizado; toda a reordenação roda num staging local primeiro.
 *
 * #5085: regex de match do sufixo aceita hífen (`[a-z0-9-]+`, não só
 * `[a-z0-9]+`) — sem isso, `04-d{N}-4x5-nativo.jpg` (arte nativa gerada por
 * `image-generate.ts`) nunca era pego pelo filtro e ficava com o número de
 * destaque ERRADO após um reorder, silenciosamente (nenhum erro, só o
 * arquivo órfão do slot antigo).
 *
 * Retorna lista de renames aplicados (ou que seriam aplicados, em dry-run).
 */
export function renameDestaqueImages(
  editionDir: string,
  newOrder: number[],
  dryRun: boolean,
  deps: RenameFileDeps = defaultRenameFileDeps,
): Array<{ from: string; to: string }> {
  if (!deps.existsSync(editionDir)) return [];
  const files = readdirSync(editionDir).filter((f) =>
    // #9679: `.json` cobre `04-d{N}-sd-prompt.json` na raiz (layout legado).
    /^04-d[123]-[a-z0-9-]+\.(?:jpg|png|jpeg|json)$/i.test(f),
  );
  const oldToNew = new Map<number, number>();
  for (let i = 0; i < newOrder.length; i++) {
    oldToNew.set(newOrder[i], i + 1);
  }
  const pending: PendingFileRename[] = [];
  for (const f of files) {
    // #12692: a cópia com o convite do vídeo (`04-d1-2x1-play.jpg`) é derivada
    // do hero do D1 e só existe no D1 — nunca segue o destaque para outra
    // posição. `removeStaleD1PlayImages` cuida dela depois dos renames.
    if (D1_PLAY_FILE_RE.test(f)) continue;
    const m = f.match(/^04-d([123])-(.+)$/);
    if (!m) continue;
    const oldN = parseInt(m[1], 10);
    const newN = oldToNew.get(oldN);
    if (!newN || newN === oldN) continue;
    pending.push({ originalName: f, finalName: `04-d${newN}-${m[2]}` });
  }
  if (dryRun) {
    return pending.map((p) => ({ from: p.originalName, to: p.finalName }));
  }
  return stageAndWriteVerified(editionDir, pending, deps);
}

/** #12692: `04-d{N}-2x1-play.{jpg,png,jpeg}` — a cópia do hero com o convite do vídeo. */
const D1_PLAY_FILE_RE = /^04-d[123]-2x1-play\.(?:jpg|png|jpeg)$/i;

/**
 * (#12692) Remove a cópia do hero com o convite do vídeo que deixou de valer
 * depois do reorder. Só o D1 tem play (`04-d1-2x1-play.jpg`, gerada por
 * `upload-images-public.ts --mode newsletter` a partir de `04-d1-2x1.jpg`,
 * `lib/diaria/d1-play-image.ts`):
 *   - com outro destaque na posição 1 (`newOrder[0] !== 1`), a cópia do D1 é
 *     do hero ANTIGO — apagada; o upload em modo newsletter regera a partir do
 *     hero novo. Antes ela era renomeada junto com o destaque e sobrava como
 *     `04-d2-2x1-play.jpg` órfão (achado na edição 261111);
 *   - `04-d2-`/`04-d3-2x1-play` são sempre órfãos (resíduo de um reorder
 *     anterior a este fix) — apagados em qualquer ordem.
 *
 * Artefato derivado e regerável, por isso apagado e não guardado em
 * `_forensic`. Best-effort como o Passo 4 do `stageAndWriteVerified`: falha
 * no unlink vira aviso, nunca aborta o reorder já gravado.
 */
export function removeStaleD1PlayImages(
  editionDir: string,
  newOrder: number[],
  dryRun: boolean,
  deps: Pick<RenameFileDeps, "existsSync" | "unlinkSync"> = defaultRenameFileDeps,
): { removed: string[]; warnings: string[] } {
  const removed: string[] = [];
  const warnings: string[] = [];
  if (!deps.existsSync(editionDir)) return { removed, warnings };
  const d1Moved = newOrder[0] !== 1;
  for (const f of readdirSync(editionDir).filter((x) => D1_PLAY_FILE_RE.test(x)).sort()) {
    const isD1 = /^04-d1-/i.test(f);
    if (isD1 && !d1Moved) continue;
    if (dryRun) {
      removed.push(f);
      continue;
    }
    try {
      (deps.unlinkSync ?? unlinkSync)(join(editionDir, f));
      removed.push(f);
    } catch (e) {
      warnings.push(`não foi possível remover ${f} (play do D1 defasado, #12692): ${(e as Error).message ?? e}`);
    }
  }
  return { removed, warnings };
}

/**
 * (#3980) Re-deriva o bloco TÍTULO/SUBTÍTULO do topo de `02-reviewed.md` a
 * partir dos títulos D1/D2/D3 JÁ REORDENADOS no `md` passado. Pura — delega
 * inteiramente a `insert-titulo-subtitulo.ts` (#916, mesma lógica usada no
 * Stage 2) em vez de duplicar extração/render aqui. Sem isso, um reorder
 * deixava TÍTULO/SUBTÍTULO com os títulos ANTIGOS (pré-reorder), vazando pro
 * assunto/preview do Beehiiv no Stage 5.
 *
 * Retorna `null` quando não há DESTAQUE 1 reconhecível no md (ex: reviewed.md
 * ainda não escrito no formato esperado) — caller trata como no-op, não erro
 * fatal (reorder já reportaria isso via outros caminhos se fosse grave).
 */
export function deriveTituloSubtitulo(
  md: string,
): { md: string; action: "inserted" | "updated" | "no_change" } | null {
  const { d1, d2, d3 } = extractTitlesFromMd(md);
  if (!d1) return null;
  return insertOrUpdateTituloSubtitulo(md, d1, d2 ?? "", d3 ?? "");
}

/**
 * Renomeia arquivos `_internal/02-d{N}-prompt.md` e `_internal/02-d{N}-sd-prompt.json`
 * — via `stageAndWriteVerified` (#5564), mesmo padrão de `renameDestaqueImages`.
 * #9679: também `_internal/04-d{N}-sd-prompt.json` e `_internal/04-d{N}-generator.json`.
 */
export function renameDestaquePrompts(
  internalDir: string,
  newOrder: number[],
  dryRun: boolean,
  deps: RenameFileDeps = defaultRenameFileDeps,
): Array<{ from: string; to: string }> {
  if (!deps.existsSync(internalDir)) return [];
  const files = readdirSync(internalDir).filter((f) =>
    /^02-d[123]-(?:prompt\.md|sd-prompt\.json|draft\.md)$/.test(f) ||
    /^04-d[123]-(?:sd-prompt|generator)\.json$/.test(f), // #9679
  );
  const oldToNew = new Map<number, number>();
  for (let i = 0; i < newOrder.length; i++) {
    oldToNew.set(newOrder[i], i + 1);
  }
  const pending: PendingFileRename[] = [];
  for (const f of files) {
    const m = f.match(/^(0[24])-d([123])-(.+)$/);
    if (!m) continue;
    const oldN = parseInt(m[2], 10);
    const newN = oldToNew.get(oldN);
    if (!newN || newN === oldN) continue;
    pending.push({ originalName: f, finalName: `${m[1]}-d${newN}-${m[3]}` });
  }
  if (dryRun) {
    return pending.map((p) => ({ from: p.originalName, to: p.finalName }));
  }
  return stageAndWriteVerified(internalDir, pending, deps);
}

/**
 * (#6062) Recomputa `_internal/.social-source-hash.json` — o carimbo que diz
 * "com QUAL conjunto de destaques aprovados o `03-social.md` foi gerado"
 * (#1413, gravado originalmente por `merge-social-md.ts` no Stage 2).
 *
 * Sem isto, todo reorder deixava o carimbo apontando pra ordem ANTIGA e
 * `check-invariants.ts --stage 4` acusava `social-hash-fresh` como ERROR
 * mesmo com o `03-social.md` JÁ corrigido pelo passo 4 logo acima — falso
 * positivo que o editor destravava à mão (achado ao vivo na edição 260825).
 * Mesmo padrão que `swap-destaque-link.ts` já aplicava na sua seção (d).
 *
 * Reusa `hashFromApprovedFile`: a MESMA função que `merge-social-md.ts` usa
 * pra gravar e que o invariante de Stage 4 usa pra comparar — a forma do
 * hash nunca é recalculada aqui.
 *
 * Best-effort igual ao writer original (`merge-social-md.ts`): approved
 * AUSENTE → skip silencioso (não há o que carimbar); approved ILEGÍVEL →
 * `console.warn` + skip. Nenhum dos dois aborta um reorder que já escreveu
 * imagens e texto.
 */
export function refreshSocialSourceHash(
  editionDir: string,
  dryRun: boolean,
): { path: string; hash: string } | null {
  const internalDir = resolve(editionDir, "_internal");
  const approvedPath = resolve(internalDir, "01-approved.json");
  if (!existsSync(approvedPath)) return null;

  let hash: string;
  try {
    hash = hashFromApprovedFile(approvedPath);
  } catch (err) {
    console.warn(
      "WARN: reorder-destaques — .social-source-hash.json não recomputado " +
        `(${(err as Error).message}). check-invariants --stage 4 pode acusar ` +
        "social-hash-fresh mesmo com 03-social.md correto; recompute à mão antes do gate.",
    );
    return null;
  }

  const hashPath = resolve(internalDir, ".social-source-hash.json");
  if (!dryRun) {
    writeSocialSourceHash(internalDir, hash);
  }
  return { path: hashPath, hash };
}

/**
 * (#9688) Estado do carimbo `_internal/.social-source-hash.json` ANTES do
 * reorder, comparado contra o `01-approved.json` também pré-reorder:
 *   - `fresh`      — o carimbo batia: o social estava em dia, recarimbar
 *                    depois do reorder só acompanha a renumeração;
 *   - `stale`      — o carimbo já divergia (approved mudou depois de o social
 *                    ser gerado). Recarimbar aqui MASCARARIA o
 *                    `social-hash-fresh` que deveria acusar — o carimbo fica;
 *   - `absent`     — sem carimbo (ou sem approved): nada a preservar, e criar
 *                    um do nada também declararia frescor sem evidência;
 *   - `unreadable` — carimbo/approved ilegível: tratado como não-fresco.
 * Mesmo critério do re-selo do humanizador (#9679, `planHumanizerReseal`).
 * Precisa rodar ANTES do lote principal gravar o approved reordenado.
 */
export type SocialStampBefore = "fresh" | "stale" | "absent" | "unreadable";

export function assessSocialStampBeforeReorder(internalDir: string): SocialStampBefore {
  const hashPath = resolve(internalDir, ".social-source-hash.json");
  const approvedPath = resolve(internalDir, "01-approved.json");
  if (!existsSync(hashPath) || !existsSync(approvedPath)) return "absent";
  try {
    const cached = (JSON.parse(readFileSync(hashPath, "utf8")) as { hash?: unknown }).hash;
    if (typeof cached !== "string") return "unreadable";
    return cached === hashFromApprovedFile(approvedPath) ? "fresh" : "stale";
  } catch {
    return "unreadable";
  }
}

/**
 * (#6068) Reindexa `_internal/.carousel-source-hash.json` conforme `newOrder`.
 *
 * Os slides do carrossel (`04-d{N}-carousel-{slot}-4x5.jpg`) já são
 * RENOMEADOS por `renameDestaqueImages` — o regex de sufixo com hífen (#5085)
 * os pega sem código dedicado. O carimbo, não: sem reindexar, um swap D1↔D2
 * deixa a entrada `d1` com o hash do texto do ex-D1 enquanto o arquivo `d1` já
 * é a arte do ex-D2. Consequência medida no review do #6068: o invariante
 * `carousel-cards-stale` acusa ERROR **falso** nos dois destaques trocados,
 * com a arte local genuinamente correta — e um editor que descarte esse
 * alarme como "bug conhecido" deixa de re-subir o KV, que é o único jeito de
 * a arte publicada acompanhar. Mesma classe do #6062, um arquivo ao lado.
 *
 * Reindexa em vez de recomputar: o texto de cada posição já foi movido pelo
 * passo 4, então o hash correto da posição nova É o hash que estava na
 * posição antiga — nada precisa ser re-hasheado.
 *
 * Sem carimbo em disco (edição sem carrossel, ou anterior ao #6064) → no-op.
 */
export function reindexCarouselSourceHashes(
  editionDir: string,
  newOrder: number[],
  dryRun: boolean,
): { path: string; hashes: CarouselSourceHashes } | null {
  const stored = readCarouselSourceHashes(editionDir);
  if (Object.keys(stored).length === 0) return null;

  const reindexed: CarouselSourceHashes = { ...stored };

  // Chaves ALÉM das posições desta edição (ex: `d3` sobrevivente de uma
  // demoção 3→2) nunca são visitadas pelo laço abaixo e ficariam pra sempre
  // no arquivo com um hash obsoleto. Nenhum consumidor as lê hoje (todos
  // escopam por `readDestaqueCount`), mas dado morto que ninguém sinaliza é
  // como o leitor humano se engana ao abrir o JSON. #6068.
  for (const key of Object.keys(reindexed) as DailyDestaqueId[]) {
    const pos = Number(key.slice(1));
    if (Number.isFinite(pos) && pos > newOrder.length) {
      console.warn(
        `reorder-destaques: removendo entrada órfã '${key}' de .carousel-source-hash.json — ` +
          `esta edição tem ${newOrder.length} destaques.`,
      );
      delete reindexed[key];
    }
  }

  for (let i = 0; i < newOrder.length; i++) {
    const novo = `d${i + 1}` as DailyDestaqueId;
    const antigo = `d${newOrder[i]}` as DailyDestaqueId;
    const hash = stored[antigo];
    if (hash === undefined) delete reindexed[novo];
    else reindexed[novo] = hash;
  }

  // `replace` (não merge): o reindex REMOVE entradas (posição de origem sem
  // hash, chave órfã fora do range) — com merge, a escrita ressuscitaria do
  // disco exatamente o que acabou de ser deletado.
  if (!dryRun) writeCarouselSourceHashes(editionDir, reindexed, { replace: true });
  return { path: carouselSourceHashPath(editionDir), hashes: reindexed };
}

/**
 * (#16260) Reindexa `hashes` e `font_sizes` de `_internal/.card-title-hash.json`
 * conforme `newOrder`. Os cards 4:5 e as capas já são renomeados junto com o
 * destaque; sem o carimbo seguir, `card-title-stale` acusa cards certos.
 * Posição de origem sem entrada fica sem entrada; chave além das posições desta
 * edição sai. Sem carimbo (ou ilegível) → no-op.
 */
export function reindexCardTitleStamp(editionDir: string, newOrder: number[], dryRun: boolean): string | null {
  const hashes = readCardTitleHashes(editionDir);
  const sizes = readCardFontSizes(editionDir);
  if (Object.keys(hashes).length === 0 && Object.keys(sizes).length === 0) return null;

  const reindex = <T>(stored: Record<string, T>): Record<string, T> => {
    const out: Record<string, T> = {};
    for (let i = 0; i < newOrder.length; i++) {
      const value = stored[`d${newOrder[i]}`];
      if (value !== undefined) out[`d${i + 1}`] = value;
    }
    return out;
  };
  if (!dryRun) writeCardTitleStamp(editionDir, reindex(hashes), reindex(sizes));
  return cardTitleStampPath(editionDir);
}

/**
 * (#8679) Remapeia `_internal/fact-check-sources/manifest.json` conforme
 * `newOrder` e move os arquivos de texto pré-baixados `d{N}.txt` que
 * acompanham cada entrada (ver `prefetchHighlightSources` em
 * `run-fact-checker.ts`).
 *
 * Achado real (edição 260922, #8679): depois de um swap manual D1↔D2, o
 * manifest continuou com `destaque: 1` apontando pra URL do D1 antigo — o
 * fact-checker precisou usar a URL do highlight (já reordenado em
 * `01-approved.json`) como referência em vez de confiar no manifest.
 *
 * Cada entrada do array tem campo `destaque` (1-indexed) — a entrada que
 * hoje está em `destaque: newOrder[i]` passa a ser `destaque: i+1`, e o
 * array é reordenado na mesma ordem (posição 0 = D1 novo, etc). O texto
 * pré-baixado (`d{N}.txt`) segue a mesma permutação via
 * `stageAndWriteVerified` — mesmo mecanismo anti-corrida do Google Drive usado
 * pelas imagens/prompts.
 *
 * Ausente (edição sem fact-check pré-baixado, ou já rodou Stage 5) → no-op
 * silencioso, mesmo padrão de `refreshSocialSourceHash`.
 */
export function reorderFactCheckManifest(
  entries: unknown,
  newOrder: number[],
): { changed: boolean; entries: unknown } {
  if (!Array.isArray(entries)) return { changed: false, entries };
  const byDestaque = new Map<number, Record<string, unknown>>();
  for (const e of entries) {
    if (e && typeof e === "object" && typeof (e as { destaque?: unknown }).destaque === "number") {
      const destaque = (e as { destaque: number }).destaque;
      // Fail-soft, mas AVISADO (review #8679): manifest com `destaque`
      // duplicado é malformado — sem o warn, a 2ª entrada sobrescreveria a
      // 1ª em silêncio (last-write-wins do Map), inconsistente com o
      // fail-soft "preserva em vez de descartar" usado pras entradas fora
      // do range logo abaixo.
      if (byDestaque.has(destaque)) {
        console.warn(
          `WARN: reorder-destaques — fact-check-sources/manifest.json tem mais de uma entrada com ` +
            `destaque: ${destaque}; mantendo a última, descartando a anterior.`,
        );
      }
      byDestaque.set(destaque, e as Record<string, unknown>);
    }
  }
  if (byDestaque.size === 0) return { changed: false, entries };

  const reordered: Record<string, unknown>[] = [];
  let changed = false;
  for (let i = 0; i < newOrder.length; i++) {
    const original = byDestaque.get(newOrder[i]);
    if (original === undefined) continue;
    const newPos = i + 1;
    if (original.destaque !== newPos) changed = true;
    reordered.push({ ...original, destaque: newPos });
  }
  // Entradas fora do range de newOrder (não deveria acontecer numa edição
  // consistente, mas fail-soft: preserva em vez de descartar em silêncio).
  for (const [destaque, entry] of byDestaque) {
    if (destaque > newOrder.length) reordered.push(entry);
  }

  return { changed, entries: reordered };
}

/**
 * (#11531) Remapeia `_internal/fact-check-sources/extras.json` (fontes
 * ADICIONAIS por destaque, `scripts/lib/fact-check-extra-sources.ts`) conforme
 * `newOrder`: a entrada com `destaque: newOrder[i]` passa a `destaque: i+1`. O
 * `k` e a `primary_url` ficam como estão — a URL primária acompanha a história,
 * então depois do reorder ela volta a bater com o slot novo e
 * `syncExtraSources` não descarta a entrada (sem isso, a fonte registrada pelo
 * editor com `add-destaque-source.ts` se perdia no reorder). Puro. Entradas
 * fora do range de `newOrder` ficam intactas.
 */
export function reorderExtrasManifest(
  entries: unknown,
  newOrder: number[],
): { changed: boolean; entries: unknown } {
  if (!Array.isArray(entries)) return { changed: false, entries };
  const newPosOf = new Map<number, number>();
  newOrder.forEach((oldN, i) => newPosOf.set(oldN, i + 1));
  let changed = false;
  const out = entries.map((e) => {
    if (!e || typeof e !== "object") return e;
    const d = (e as { destaque?: unknown }).destaque;
    if (typeof d !== "number") return e;
    const np = newPosOf.get(d);
    if (np === undefined || np === d) return e;
    changed = true;
    return { ...(e as Record<string, unknown>), destaque: np };
  });
  if (changed) {
    out.sort((a, b) => {
      const da = (a as { destaque?: number })?.destaque ?? Infinity;
      const db = (b as { destaque?: number })?.destaque ?? Infinity;
      const ka = (a as { k?: number })?.k ?? 0;
      const kb = (b as { k?: number })?.k ?? 0;
      return da - db || ka - kb;
    });
  }
  return { changed, entries: out };
}

export function reorderFactCheckSources(
  internalDir: string,
  newOrder: number[],
  dryRun: boolean,
  deps: RenameFileDeps = defaultRenameFileDeps,
): { modified: string[]; renamed: Array<{ from: string; to: string }> } {
  const dir = resolve(internalDir, "fact-check-sources");
  const modified: string[] = [];
  let renamed: Array<{ from: string; to: string }> = [];

  const manifestPath = join(dir, "manifest.json");
  if (existsSync(manifestPath)) {
    let entries: unknown;
    try {
      entries = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (e) {
      console.warn(
        `WARN: reorder-destaques — fact-check-sources/manifest.json ilegível (${e}), pulando.`,
      );
      entries = undefined;
    }
    if (entries !== undefined) {
      const result = reorderFactCheckManifest(entries, newOrder);
      if (result.changed) {
        if (!dryRun) {
          writeFilesVerified(
            [{ path: manifestPath, content: JSON.stringify(result.entries, null, 2) + "\n" }],
            "reorder-destaques",
          ); // #9188
        }
        modified.push(manifestPath);
      }
    }
  }

  // extras.json (#11531) — fontes adicionais por destaque seguem a mesma
  // permutação; os `d{N}-extra-{k}.txt` entram no lote de rename abaixo.
  const extrasPath = join(dir, EXTRAS_MANIFEST);
  if (existsSync(extrasPath)) {
    let extras: unknown;
    try {
      extras = JSON.parse(readFileSync(extrasPath, "utf8"));
    } catch (e) {
      console.warn(
        `WARN: reorder-destaques — fact-check-sources/${EXTRAS_MANIFEST} ilegível (${e}), pulando.`,
      );
      extras = undefined;
    }
    if (extras !== undefined) {
      const result = reorderExtrasManifest(extras, newOrder);
      if (result.changed) {
        if (!dryRun) {
          writeFilesVerified(
            [{ path: extrasPath, content: JSON.stringify(result.entries, null, 2) + "\n" }],
            "reorder-destaques",
          );
        }
        modified.push(extrasPath);
      }
    }
  }

  // d{N}.txt + d{N}-extra-{k}.txt — mesmo mecanismo staging+verify das
  // imagens/prompts, já que este diretório também mora dentro do `data/`
  // sincronizado pelo Google Drive. Um lote só: o staging resolve ciclos da
  // permutação (d1↔d2) para os dois tipos de arquivo de uma vez.
  const pending: PendingFileRename[] = [];
  for (let i = 0; i < newOrder.length; i++) {
    const from = `d${newOrder[i]}.txt`;
    const to = `d${i + 1}.txt`;
    if (from === to) continue;
    if (existsSync(join(dir, from))) pending.push({ originalName: from, finalName: to });
  }
  if (existsSync(dir)) {
    const newPosOf = new Map<number, number>();
    newOrder.forEach((oldN, i) => newPosOf.set(oldN, i + 1));
    for (const name of readdirSync(dir)) {
      const m = /^d(\d+)-extra-(\d+)\.txt$/.exec(name);
      if (!m) continue;
      const oldN = Number(m[1]);
      const np = newPosOf.get(oldN);
      if (np === undefined || np === oldN) continue;
      pending.push({ originalName: name, finalName: extraSourceFileName(np, Number(m[2])) });
    }
  }
  if (pending.length > 0) {
    if (!dryRun) {
      renamed = stageAndWriteVerified(dir, pending, deps);
    } else {
      renamed = pending.map((p) => ({ from: p.originalName, to: p.finalName }));
    }
  }

  return { modified, renamed };
}

/**
 * (#9679) Remapeia menções `D{N}`/`d{N}` num texto livre conforme `newOrder`
 * (o conteúdo que estava em `newOrder[i]` passa a ser `i+1`). Números fora da
 * permutação ficam intactos.
 */
export function remapDestaqueRefsInText(text: string, newOrder: number[]): string {
  const oldToNew = new Map<number, number>();
  for (let i = 0; i < newOrder.length; i++) oldToNew.set(newOrder[i], i + 1);
  // Passada única (callback) — sem oscilação D1→D2→D1 de replaces encadeados.
  return text.replace(/\b([Dd])([1-9])\b/g, (full, letter: string, n: string) => {
    const newN = oldToNew.get(parseInt(n, 10));
    return newN ? `${letter}${newN}` : full;
  });
}

/** Mesma entrada se nenhum campo string (fora `destaque`) mudou; cópia caso contrário. */
function remapStringFields(
  entry: Record<string, unknown>,
  newOrder: number[],
): Record<string, unknown> {
  let out: Record<string, unknown> | null = null;
  for (const [k, v] of Object.entries(entry)) {
    if (k === "destaque" || typeof v !== "string") continue;
    const nv = remapDestaqueRefsInText(v, newOrder);
    if (nv !== v) {
      out = out ?? { ...entry };
      out[k] = nv;
    }
  }
  return out ?? entry;
}

/**
 * (#8679) Remapeia `_internal/04-crop-review.json` — `results[].destaque`
 * é `"d1"`/`"d2"`/`"d3"` (string, não número, ao contrário do manifest de
 * fact-check acima). O resto de cada entrada (`ratio`, `status`) segue o
 * destaque, já que o crop review descreve o CONTEÚDO, e o conteúdo se
 * moveu junto com a posição.
 *
 * #9679: o texto livre (`motivo`, `sugestao`, qualquer campo string além de
 * `destaque`) cita destaques por número ("Regenerar D3…") — remapeado com
 * `remapDestaqueRefsInText`, senão o aviso de crop do gate manda regenerar o
 * destaque errado (edição 261006, reorder 3,1,2).
 *
 * Ausente ou sem `results[]` reconhecível → no-op.
 */
export function reorderCropReviewJson(
  data: unknown,
  newOrder: number[],
): { changed: boolean; data: unknown } {
  if (!data || typeof data !== "object" || !Array.isArray((data as { results?: unknown }).results)) {
    return { changed: false, data };
  }
  const results = (data as { results: Array<Record<string, unknown>> }).results;
  const byDestaque = new Map<string, Array<Record<string, unknown>>>();
  for (const r of results) {
    const key = typeof r.destaque === "string" ? r.destaque : null;
    if (key === null) continue;
    if (!byDestaque.has(key)) byDestaque.set(key, []);
    byDestaque.get(key)!.push(r);
  }
  if (byDestaque.size === 0) return { changed: false, data };

  const reorderedResults: Record<string, unknown>[] = [];
  let changed = false;
  for (let i = 0; i < newOrder.length; i++) {
    const oldKey = `d${newOrder[i]}`;
    const newKey = `d${i + 1}`;
    const entries = byDestaque.get(oldKey);
    if (!entries) continue;
    for (const e of entries) {
      if (e.destaque !== newKey) changed = true;
      const remapped = remapStringFields(e, newOrder);
      if (remapped !== e) changed = true;
      reorderedResults.push({ ...remapped, destaque: newKey });
    }
  }
  // Chaves fora do range de destaques desta edição — preserva, fail-soft.
  for (const [key, entries] of byDestaque) {
    const pos = Number(key.slice(1));
    if (!Number.isFinite(pos) || pos > newOrder.length) reorderedResults.push(...entries);
  }

  if (!changed) return { changed: false, data };
  return { changed: true, data: { ...(data as object), results: reorderedResults } };
}

/**
 * (#8679) Invalida (remove) as chaves de `06-public-images.json` afetadas
 * pelo reorder — a arte apontada por essas URLs públicas continua sendo a
 * ANTIGA até o editor re-rodar `upload-images-public.ts`. Nunca re-upload
 * automático aqui (mesmo racional do resto do script: reorder não sobe
 * pro Drive/Cloudflare sozinho).
 *
 * Uma posição é "afetada" quando seu conteúdo mudou — ou seja, qualquer
 * `i` onde `newOrder[i] !== i+1` (ponto fixo de uma permutação = posição
 * cujo conteúdo NÃO mudou, cobre corretamente ciclos de 2 e de 3).
 *
 * Chaves por posição: `publicImageKeysForPosition` (#11252,
 * `lib/public-images-invalidate.ts`) — `cover` (hero 2:1 do D1) ou
 * `d{N}_2x1`, `d1_play` no D1, `d{N}_4x5`, `d{N}_carousel_{p1,p2,p3,cta}` e a
 * chave base 1:1 legada `d{N}`.
 */
export function invalidatePublicImagesForReorder(
  data: unknown,
  newOrder: number[],
): { changed: boolean; removedKeys: string[]; data: unknown } {
  const rawImages = (data && typeof data === "object" ? (data as { images?: unknown }).images : undefined);
  if (!rawImages || typeof rawImages !== "object" || Array.isArray(rawImages)) {
    return { changed: false, removedKeys: [], data };
  }
  const images = { ...(rawImages as Record<string, unknown>) };
  const removedKeys: string[] = [];

  for (let i = 0; i < newOrder.length; i++) {
    const pos = i + 1;
    if (newOrder[i] === pos) continue; // ponto fixo — conteúdo não mudou.
    // #11252: lista de chaves por posição compartilhada com swap-destaque(s).
    for (const key of publicImageKeysForPosition(pos)) {
      if (key in images) {
        delete images[key];
        removedKeys.push(key);
      }
    }
  }

  if (removedKeys.length === 0) return { changed: false, removedKeys: [], data };
  return { changed: true, removedKeys, data: { ...(data as object), images } };
}

/**
 * #9461: passos 4a–7 de `main()` rodam DEPOIS do lote principal
 * (01-approved*.json, 02-reviewed.md, 03-social.md) e dos renames de
 * imagens/prompts já gravados. Uma falha ali ("Lote revertido…" reverte só
 * aquele arquivo) não pode levar o operador a re-rodar o mesmo --new-order —
 * isso permutaria os destaques uma 2ª vez (mesma classe do #9320).
 */
export function annotateMainBatchAlreadyApplied(err: unknown, newOrder: number[]): Error {
  const base = err instanceof Error ? err : new Error(String(err));
  base.message +=
    ` ATENÇÃO: o lote principal JÁ foi aplicado (01-approved*.json, 02-reviewed.md, 03-social.md ` +
    `e renames de imagens/prompts estão na ordem nova --new-order ${newOrder.join(",")}). ` +
    `NÃO re-rodar o mesmo --new-order — isso permutaria os destaques uma 2ª vez; ` +
    `corrija à mão só o arquivo que falhou.`;
  return base;
}

/** #9461: `writeFilesVerified` dos passos pós-lote, com a anotação acima. */
export function writePostBatchVerified(
  writes: VerifiedWrite[],
  newOrder: number[],
  deps?: WriteFilesVerifiedDeps,
): void {
  try {
    writeFilesVerified(writes, "reorder-destaques", deps);
  } catch (err) {
    throw annotateMainBatchAlreadyApplied(err, newOrder);
  }
}

/**
 * Conteúdo reordenado de um JSON canônico, ou null se ausente/inalterado.
 * #9188: não grava — o chamador acumula no lote verificado.
 */
function processJsonFile(path: string, newOrder: number[]): string | null {
  if (!existsSync(path)) return null;
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!reorderHighlightsInJson(data, newOrder)) return null;
  return JSON.stringify(data, null, 2) + "\n";
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const editionDir = args.editionDir;
  if (!existsSync(editionDir)) {
    console.error(`Edition dir não encontrado: ${editionDir}`);
    process.exit(1);
  }
  const internalDir = resolve(editionDir, "_internal");

  // #2352: Rejeita quando o comprimento de --new-order não bate com o
  // destaque_count real da edição. Ex: --new-order 2,1 numa edição 3-destaque
  // faria reorderHighlightsInJson emitir [D2,D1,D3] sem aviso — footgun.
  const editionDestaqueCount = readDestaqueCount(editionDir);
  if (args.newOrder.length !== editionDestaqueCount) {
    console.error(
      `Erro: --new-order tem ${args.newOrder.length} posições mas a edição tem ${editionDestaqueCount} destaques. ` +
      `Forneça uma permutação completa de 1..${editionDestaqueCount} (ex: ${Array.from({ length: editionDestaqueCount }, (_, i) => i + 1).join(",")}).`,
    );
    process.exit(2);
  }

  // No-op se ordem é canônica (1,2 ou 1,2,3 dependendo de N).
  const canonical = Array.from({ length: args.newOrder.length }, (_, i) => i + 1).join(",");
  if (args.newOrder.join(",") === canonical) {
    console.log(JSON.stringify({ edition: args.edition, no_op: true }, null, 2));
    return;
  }

  if (!args.dryRun) recordUndoOnExit(editionDir, "reorder-destaques"); // #17637

  const modified: FilesModified = { rewritten: [], renamed: [], removed: [] };
  // (#8679, review finding #1) Avisos não-fatais que precisam sobreviver no
  // relatório JSON final — nunca só `console.warn`/`console.error`, senão um
  // caller que só lê stdout estruturado (ex: um orchestrator futuro) nunca
  // aprende que algo precisou de atenção (mesmo racional de max_chars_warnings
  // abaixo, generalizado pros 3 passos novos deste PR).
  const warnings: string[] = [];

  // 1. Image files + 2. Prompts — RENOMEADOS ANTES de qualquer escrita de
  // texto (#5087 self-review finding do #5085 reordena esta seção pra cá,
  // era o passo 4/5 originais, executado DEPOIS dos writes de texto).
  //
  // Motivo: `renameDestaqueImages`/`renameDestaquePrompts` são as únicas
  // operações desta função capazes de abortar no meio de uma sequência
  // (`renameSyncVerified` lança em conflito de sync — ver docstring).
  // Rodando-as primeiro, um abort aqui propaga com o disco AINDA no estado
  // pré-reorder para JSON/md/social — nunca deixa texto já reordenado à
  // frente de imagens só parcialmente reordenadas (estado misto). As
  // funções não dependem de nada computado pelas etapas de texto abaixo
  // (só de `editionDir`/`internalDir`/`args.newOrder`/`args.dryRun`), então
  // a reordenação é puramente de sequenciamento — sem mudança de
  // comportamento em nenhum dos dois lados.
  modified.renamed.push(
    ...renameDestaqueImages(editionDir, args.newOrder, args.dryRun),
  );
  modified.renamed.push(
    ...renameDestaquePrompts(internalDir, args.newOrder, args.dryRun),
  );
  // #12692: play do D1 defasado (outro destaque na posição 1) e órfãos
  // `04-d{2,3}-2x1-play` — depois dos renames, que podem abortar.
  const stalePlay = removeStaleD1PlayImages(editionDir, args.newOrder, args.dryRun);
  modified.removed.push(...stalePlay.removed);
  for (const w of stalePlay.warnings) {
    console.warn(`WARN: reorder-destaques — ${w}`);
    warnings.push(w);
  }

  // 3. JSONs canônicos. #9188: 01-approved*.json, 02-reviewed.md e
  // 03-social.md são acumulados em `pendingWrites` e gravados num LOTE
  // verificado (writeFilesVerified: snapshot → escrita → verificação final
  // byte a byte → rollback do lote) no fim do passo 4, antes do carimbo do
  // social (4b), que relê o disco.
  // #9688: estado do carimbo do social ANTES do lote gravar o approved
  // reordenado — decide no passo 4b se o recarimbo é legítimo.
  const socialStampBefore = assessSocialStampBeforeReorder(internalDir);
  const pendingWrites: VerifiedWrite[] = [];
  const queueWrite = (path: string, content: string): void => {
    const existing = pendingWrites.find((w) => w.path === path);
    if (existing) existing.content = content;
    else pendingWrites.push({ path, content });
  };
  for (const f of ["01-approved.json", "01-approved-capped.json"]) {
    const path = resolve(internalDir, f);
    const content = processJsonFile(path, args.newOrder);
    if (content !== null) queueWrite(path, content);
  }

  // 3b. 02-reviewed.md
  const mdPath = resolve(editionDir, "02-reviewed.md");
  // Conteúdo pós-reorder de 02-reviewed.md (em memória, mesmo em --dry-run) —
  // usado pelos passos 2c (#3980) e pela validação max-chars (#3982) abaixo,
  // sem precisar reler o disco (que em dry-run continuaria com o conteúdo
  // ANTIGO, pré-reorder).
  let reorderedReviewedMd: string | null = null;
  // #9674: o MD foi DE FATO reordenado? `reorderDestaquesInMd` devolve o md
  // intacto quando há menos blocos que o `newOrder` — aí o bloco TÍTULO/
  // SUBTÍTULO continua na ordem velha e o marcador (3e) não pode seguir a nova.
  let reviewedMdReordered = false;
  if (existsSync(mdPath)) {
    let md = readFileSync(mdPath, "utf8");
    const before = md;
    md = reorderDestaquesInMd(md, args.newOrder);
    if (md !== before) {
      // #10098: a narrativa "Nessa edição, … no destaque N." do bloco ERRO
      // INTENCIONAL cita a posição — segue o destaque junto com o `location`.
      md = remapErroIntencionalNarrativeInMd(md, args.newOrder);
      queueWrite(mdPath, md);
      reviewedMdReordered = true;
    }
    reorderedReviewedMd = md;
  }


  // 3d. TÍTULO/SUBTÍTULO (#3980): re-derivar do D1/D2/D3 JÁ REORDENADOS.
  // Reusa `deriveTituloSubtitulo` (→ insert-titulo-subtitulo.ts, #916) — não
  // duplica a lógica de extração/render. Idempotente: no-op se o bloco já
  // reflete a ordem atual (ex: reorder de um campo que não afeta o header,
  // ou 2ª invocação acidental).
  // #9674: o bloco foi re-derivado da ordem nova (ou já estava nela)?
  let tituloRederived = false;
  if (reorderedReviewedMd !== null) {
    const derived = deriveTituloSubtitulo(reorderedReviewedMd);
    if (derived === null) {
      // Self-review finding (#3980): sem DESTAQUE 1 reconhecível, o bloco
      // TÍTULO/SUBTÍTULO não é re-derivado — avisar em vez de pular em
      // silêncio, mesmo padrão do WARN de destaque-max-chars logo abaixo.
      console.warn(
        "WARN: reorder-destaques — TÍTULO/SUBTÍTULO não re-derivado (DESTAQUE 1 não reconhecível em " +
          `${mdPath}). O bloco pode ficar desatualizado em relação à nova ordem D1/D2/D3.`,
      );
    } else {
      tituloRederived = true;
      if (derived.action !== "no_change") {
        queueWrite(mdPath, derived.md);
        reorderedReviewedMd = derived.md;
      }
    }
  }

  // 3e. (#9669) Marcador de título provisório do swap-destaque guarda a
  // POSIÇÃO do destaque trocado; o bloco TÍTULO/SUBTÍTULO acabou de ser
  // re-derivado na ordem nova, então a posição precisa seguir junto (senão
  // invariante/finalize olham a linha errada). Marcador ilegível: avisa e não
  // toca — invariante e finalize já reportam o marcador quebrado.
  // #9674: só remapeia se o MD foi de fato reordenado E o bloco re-derivado —
  // com `02-reviewed.md` ausente, blocos de menos ou DESTAQUE 1 irreconhecível
  // o bloco fica na ordem velha, e o marcador precisa ficar junto com ele.
  const tituloMarkerPath = tituloPendingPath(editionDir);
  const identityOrder = args.newOrder.every((n, i) => n === i + 1);
  if (existsSync(tituloMarkerPath) && identityOrder) {
    // ordem identidade: nada a remapear
  } else if (existsSync(tituloMarkerPath) && !(reviewedMdReordered && tituloRederived)) {
    warnings.push(
      `marcador ${tituloMarkerPath} NÃO remapeado: 02-reviewed.md ${
        reorderedReviewedMd === null ? "ausente" : !reviewedMdReordered ? "não reordenado" : "sem TÍTULO/SUBTÍTULO re-derivado"
      } — o bloco segue na ordem antiga e o marcador fica junto (#9674)`,
    );
  } else if (existsSync(tituloMarkerPath)) {
    const raw = readFileSync(tituloMarkerPath, "utf8");
    try {
      const entries = parsePendingTitulos(raw);
      const remapped = serializePendingTitulos(remapPendingTitulosForReorder(entries, args.newOrder));
      if (remapped !== raw) queueWrite(tituloMarkerPath, remapped);
    } catch (e) {
      warnings.push(
        `marcador ${tituloMarkerPath} ilegível (${(e as Error).message}) — posição do título provisório NÃO remapeada (#9669)`,
      );
    }
  }

  // 4. 03-social.md
  const socialPath = resolve(editionDir, "03-social.md");
  let socialReordered = false;
  // #9679: conteúdo antes/depois, pro re-selo do humanizador (passo 4d).
  let socialBefore: string | null = null;
  let socialAfter: string | null = null;
  if (existsSync(socialPath)) {
    const md = readFileSync(socialPath, "utf8");
    const reordered = reorderSocialMd(md, args.newOrder);
    if (reordered !== md) {
      queueWrite(socialPath, reordered);
      socialReordered = true;
      socialBefore = md;
      socialAfter = reordered;
    }
  }
  // #9679: o que o script não resolve sozinho — impresso no JSON final.
  const nextSteps: string[] = [];
  // #9688: carimbo do social já stale antes do reorder (passo 4b) — evita o
  // next_step genérico de "recarimbar" no fim, que contradiria o específico.
  let socialStampStaleBefore = false;

  if (!args.dryRun) {
    try {
      writeFilesVerified(pendingWrites, "reorder-destaques");
    } catch (err) {
      throw annotateRenamesNotReverted(err, modified.renamed); // #9320
    }
  }
  for (const w of pendingWrites) modified.rewritten.push(w.path);

  // 4a. _internal/intentional-error.json (#3222 — location não mora mais no
  // frontmatter de 02-reviewed.md). #9320: gravado DEPOIS do lote verificado
  // (como o promote já fazia) — se o lote falha e é revertido, o erro
  // intencional não fica permutado na ordem nova.
  // #9461: daqui pra baixo (4a–7) o lote principal JÁ está gravado — toda
  // falha de escrita precisa avisar isso, senão o operador re-roda o mesmo
  // --new-order e permuta os destaques uma 2ª vez.
  try {
  const intentionalErrorPath = intentionalErrorJsonPath(editionDir);
  const intentionalErrorRecord = loadIntentionalErrorJson(intentionalErrorPath);
  if (intentionalErrorRecord) {
    const loc = updateIntentionalErrorLocationJson(intentionalErrorRecord, args.newOrder);
    // #10098: description/reveal citam "destaque N" em prosa — seguem o location.
    const prose = updateIntentionalErrorProseJson(loc.record, args.newOrder);
    const updatedRecord = prose.record;
    const changed = loc.changed || prose.changed;
    if (changed) {
      if (!args.dryRun) writeIntentionalErrorJson(intentionalErrorPath, updatedRecord);
      modified.rewritten.push(intentionalErrorPath);
    }
  }

  // 4b. _internal/.social-source-hash.json (#6062) — recarimbar SÓ quando o
  // passo 4 de fato reordenou o social. Recarimbar quando ele não mudou
  // (arquivo ausente, ou sem seções `## d{N}` reconhecíveis) transformaria o
  // invariante `social-hash-fresh` num carimbo automático: diria "fresco" pra
  // um social que continua na ordem velha — exatamente o estado que o #1413
  // existe pra pegar.
  // #9688: e SÓ quando o carimbo batia com o approved pré-reorder. Carimbo já
  // stale antes (approved mudou depois de o social ser gerado) fica como está
  // — recarimbar lavaria a divergência — e o próximo passo sai em next_steps.
  if (socialReordered) {
    if (socialStampBefore === "fresh") {
      const refreshed = refreshSocialSourceHash(editionDir, args.dryRun);
      if (refreshed) modified.rewritten.push(refreshed.path);
    } else if (socialStampBefore === "stale" || socialStampBefore === "unreadable") {
      socialStampStaleBefore = true;
      nextSteps.push(
        `.social-source-hash.json já não batia com 01-approved.json ANTES do reorder ` +
          `(destaques mudaram depois de o 03-social.md ser gerado) — carimbo NÃO refeito, ` +
          `social-hash-fresh vai acusar. Conferir/regenerar o 03-social.md contra os destaques atuais e só então recarimbar: ` +
          `npx tsx scripts/refresh-social-hash.ts --edition-dir ${editionDir}`,
      );
    }
  }

  // 4c. _internal/.carousel-source-hash.json (#6068) — INCONDICIONAL, ao
  // contrário do 4b: o carimbo do carrossel indexa ARQUIVOS de slide, que
  // `renameDestaqueImages` já renomeou lá em cima. Ele precisa seguir o
  // rename mesmo numa edição cujo `03-social.md` nem existe ainda.
  const carouselReindex = reindexCarouselSourceHashes(editionDir, args.newOrder, args.dryRun);
  if (carouselReindex) modified.rewritten.push(carouselReindex.path);
  const cardStamp = reindexCardTitleStamp(editionDir, args.newOrder, args.dryRun); // #16260
  if (cardStamp) modified.rewritten.push(cardStamp);

  // 4d. _internal/.humanizer-social-done.json (#9679) — o reorder só renumera
  // headers `## d{N}`, mas o sha256 do arquivo muda e `check-humanizer-social
  // --check` acusava hash_mismatch. Re-sela SÓ se o selo batia com o social
  // pré-reorder; se já divergia, não lava a edição não humanizada.
  if (socialBefore !== null && socialAfter !== null) {
    const plan = planHumanizerReseal(
      editionDir,
      socialBefore,
      socialAfter,
      `reorder-destaques --new-order ${args.newOrder.join(",")} (#9679, #9796): headers ## d{N} renumerados e seções reordenadas, texto intacto`,
    );
    if (plan.status === "reseal") {
      if (!args.dryRun) writePostBatchVerified([{ path: plan.path, content: plan.content }], args.newOrder);
      modified.rewritten.push(plan.path);
    } else if (plan.status === "stale_before") {
      nextSteps.push(
        `03-social.md já divergia do selo do humanizador ANTES do reorder (editado depois da humanização) — ` +
          `selo NÃO refeito. Re-humanizar as seções alteradas e gravar: npx tsx scripts/check-humanizer-social.ts ` +
          `--write --bypass-reason "<motivo>" --edition-dir ${editionDir}`,
      );
    }
  }
  } catch (err) {
    // Em --dry-run nada foi gravado — não afirmar "JÁ aplicado".
    throw args.dryRun ? err : annotateMainBatchAlreadyApplied(err, args.newOrder); // #9461
  }

  // 5. fact-check-sources/manifest.json + d{N}.txt (#8679).
  //
  // (#8679, review finding #1 — P1) `reorderFactCheckSources` internamente
  // chama `stageAndWriteVerified` pro rename de `d{N}.txt` — a MESMA
  // primitiva de imagens/prompts do passo 1/2 acima, que pode LANÇAR em
  // conflito de sync do Google Drive (ver docstring de `stageAndWriteVerified`).
  // Ao contrário do passo 1/2 (que roda ANTES de qualquer escrita de texto,
  // justamente pra que um abort ali deixe o disco no estado PRÉ-reorder),
  // este passo roda DEPOIS que `01-approved*.json`/`02-reviewed.md`/
  // `03-social.md`/os carimbos já foram reescritos — um throw não-capturado
  // aqui propagaria até o `catch` de topo de `main()`, que só imprime
  // "Fatal:" e sai(2) SEM nunca chegar ao `console.log(JSON.stringify(...))`
  // final: o operador ficaria com um stack trace cru, sem saber quais dos
  // passos 1-4c já tinham sido gravados com sucesso. Fact-check-sources é
  // secundário ao conteúdo publicável (a newsletter não deixa de ser
  // publicável sem ele) — por isso, ao contrário do passo 1/2, uma falha
  // aqui vira WARNING no relatório final em vez de abortar o processo
  // inteiro deixando um estado parcial invisível.
  try {
    const factCheckResult = reorderFactCheckSources(internalDir, args.newOrder, args.dryRun);
    modified.rewritten.push(...factCheckResult.modified);
    modified.renamed.push(...factCheckResult.renamed);
  } catch (e) {
    const msg =
      `fact-check-sources/ pode ter ficado PARCIALMENTE reordenado (manifest.json e/ou d{N}.txt) — ` +
      `${(e as Error).message ?? e}. Os passos 1-4c (imagens, JSONs, 02-reviewed.md, 03-social.md) já ` +
      `foram concluídos normalmente; revise fact-check-sources/ manualmente antes do gate.`;
    console.error(`⚠️  reorder-destaques — passo 5 (fact-check-sources): ${msg}`);
    warnings.push(msg);
  }

  // 6. _internal/04-crop-review.json (#8679).
  const cropReviewPath = resolve(internalDir, "04-crop-review.json");
  if (existsSync(cropReviewPath)) {
    let cropRaw: string | undefined;
    try {
      cropRaw = readFileSync(cropReviewPath, "utf8");
    } catch (e) {
      const msg = `04-crop-review.json não pôde ser lido (${(e as Error).message ?? e}), pulando.`;
      console.warn(`WARN: reorder-destaques — ${msg}`);
      warnings.push(msg);
    }
    if (cropRaw !== undefined) {
      let cropData: unknown;
      try {
        cropData = JSON.parse(cropRaw);
      } catch (e) {
        const msg = `04-crop-review.json tem JSON malformado (${(e as Error).message ?? e}), pulando.`;
        console.warn(`WARN: reorder-destaques — ${msg}`);
        warnings.push(msg);
        cropData = undefined;
      }
      if (cropData !== undefined) {
        const cropResult = reorderCropReviewJson(cropData, args.newOrder);
        if (cropResult.changed) {
          if (!args.dryRun) {
            writePostBatchVerified(
              [{ path: cropReviewPath, content: JSON.stringify(cropResult.data, null, 2) + "\n" }],
              args.newOrder,
            ); // #9188, #9461
          }
          modified.rewritten.push(cropReviewPath);
        }
      }
    }
  }

  // 7. 06-public-images.json (#8679) — invalida (remove) chaves das posições
  // afetadas em vez de tentar remapear URL: a arte publicada em cada URL
  // não muda de conteúdo sozinha, então a chave errada precisa desaparecer
  // (forçando re-upload) em vez de apontar pra arte de outra posição.
  const publicImagesPath = resolve(editionDir, "06-public-images.json");
  if (existsSync(publicImagesPath)) {
    let publicImagesRaw: string | undefined;
    try {
      publicImagesRaw = readFileSync(publicImagesPath, "utf8");
    } catch (e) {
      const msg = `06-public-images.json não pôde ser lido (${(e as Error).message ?? e}), pulando.`;
      console.warn(`WARN: reorder-destaques — ${msg}`);
      warnings.push(msg);
    }
    if (publicImagesRaw !== undefined) {
      let publicImagesData: unknown;
      try {
        publicImagesData = JSON.parse(publicImagesRaw);
      } catch (e) {
        const msg = `06-public-images.json tem JSON malformado (${(e as Error).message ?? e}), pulando.`;
        console.warn(`WARN: reorder-destaques — ${msg}`);
        warnings.push(msg);
        publicImagesData = undefined;
      }
      if (publicImagesData !== undefined) {
        const publicImagesResult = invalidatePublicImagesForReorder(publicImagesData, args.newOrder);
        if (publicImagesResult.changed) {
          if (!args.dryRun) {
            writePostBatchVerified(
              [{ path: publicImagesPath, content: JSON.stringify(publicImagesResult.data, null, 2) + "\n" }],
              args.newOrder,
            ); // #9188, #9461
          }
          modified.rewritten.push(publicImagesPath);
          const reuploadMsg =
            `06-public-images.json: removidas ${publicImagesResult.removedKeys.length} chave(s) das ` +
            `posições afetadas pelo reorder (${publicImagesResult.removedKeys.join(", ")}) — as URLs ` +
            `públicas antigas ainda apontam pra arte pré-reorder. Rode upload-images-public.ts ` +
            `novamente antes de publicar/agendar.`;
          console.error(`⚠️  ${reuploadMsg}`);
          warnings.push(reuploadMsg);
        }
      }
    }
  }

  // 8. _internal/04-estilo-regen.json (#10335) — o estado do plano de
  // regeneração por Noite Estrelada é chaveado por posição; sem remapear, o
  // `pending` vivo da posição antiga é comparado com a imagem que chegou e a
  // troca passa por regeneração (destaque vai a `exhausted` sem nunca ter
  // sido regerado). O estado segue a imagem, como o 04-crop-review.json.
  {
    const r = updateEstiloRegenStateFile(
      internalDir,
      (d) => reorderEstiloRegenState(d, args.newOrder),
      args.dryRun,
      (path, content) => writePostBatchVerified([{ path, content }], args.newOrder),
    );
    if (r.rewritten) modified.rewritten.push(r.rewritten);
    if (r.warning) {
      console.warn(`WARN: reorder-destaques — ${r.warning}`);
      warnings.push(r.warning);
    }
  }

  // 8b. _internal/carousel-keep-art.json (#11213) — a exceção "manter a arte"
  // é chaveada por POSIÇÃO; os slides já foram renomeados no passo 1, então a
  // exceção segue a história deles. Sem isso, um swap D1↔D2 com exceção em d2
  // rebaixa a warning o stale/overflow da história errada.
  {
    const r = updateCarouselKeepArtFile(
      editionDir,
      (k) => remapCarouselKeepArt(k, args.newOrder),
      args.dryRun,
      (path, content) => writePostBatchVerified([{ path, content }], args.newOrder),
      `reorder aplicado com ${describeCarouselKeepArtRemap(args.newOrder)}`,
    );
    if (r.rewritten) modified.rewritten.push(r.rewritten);
    if (r.warning) {
      console.warn(`WARN: reorder-destaques — ${r.warning}`);
      warnings.push(r.warning);
    }
  }

  // 8c. _internal/stage4-capture-state.json (#12589): outro destaque assumiu a
  // posição 1 — whatsappUrl/metaDescriptionSuggestion derivavam do D1 antigo.
  if (!args.dryRun && args.newOrder[0] !== 1) {
    const d1Capture = invalidateStage4D1Capture(editionDir);
    if (d1Capture.rewritten) modified.rewritten.push(d1Capture.rewritten);
    if (d1Capture.message) {
      console.warn(`WARN: reorder-destaques — ${d1Capture.message}`);
      warnings.push(d1Capture.message);
    }
  }

  // #9679: o carimbo do social (.social-source-hash.json) precisa bater com o
  // approved já reordenado. Recarimbado em 4b quando o social foi reordenado;
  // se ainda diverge (social sem headers `## d{N}`, ou carimbo já stale antes),
  // o próximo passo vai explícito em vez de o editor descobrir pelo invariante.
  const socialHashPath = resolve(internalDir, ".social-source-hash.json");
  const approvedPath = resolve(internalDir, "01-approved.json");
  if (!args.dryRun && !socialStampStaleBefore && existsSync(socialHashPath) && existsSync(approvedPath)) {
    try {
      const cached = (JSON.parse(readFileSync(socialHashPath, "utf8")) as { hash?: unknown }).hash;
      if (cached !== hashFromApprovedFile(approvedPath)) {
        nextSteps.push(
          `social-hash-fresh vai acusar: o carimbo de .social-source-hash.json não bate com o approved reordenado. ` +
            `Se 03-social.md já está na ordem nova, recarimbar: npx tsx scripts/refresh-social-hash.ts --edition-dir ${editionDir}`,
        );
      }
    } catch (e) {
      warnings.push(`.social-source-hash.json ilegível pós-reorder (${(e as Error).message ?? e})`);
    }
  }
  // #12692: imagem renomeada (ou chave pública removida) = upload nos DOIS
  // modos — sem `--mode`, o upload roda só o social e não gera cover/d{N}_2x1.
  const imagesMoved = modified.renamed.some((r) => /^04-d[123]-/i.test(basename(r.from)));
  if (modified.rewritten.includes(publicImagesPath) || imagesMoved || modified.removed.length > 0) {
    // #12946: D1 trocou de arte em edição sem vídeo — marcar antes do upload, senão o convite volta.
    const d1Moved = modified.renamed.some((r) => /^04-d1-/i.test(basename(r.from)) || /^04-d1-/i.test(basename(r.to)));
    const noVideoStep = d1NoVideoSwapStep(editionDir, d1Moved);
    if (noVideoStep) nextSteps.push(noVideoStep);
    nextSteps.push(...uploadImagesNextSteps(editionDir));
  }

  // #3982: validação PÓS-reorder do limite de chars por slot (janela única
  // 900–1000 desde #6061, de novo desde #12218 depois do D1 1100–1200 da
  // #11321, que tinha também um aviso de piso aqui; antes do #6061 era D1=1200,
  // D2/D3=1000 — scripts/lib/lint-checks/destaque-chars.ts, mesmo rubrico de
  // `lint-newsletter-md.ts --check destaque-max-chars`). WARN-only: trim é
  // call editorial do humano, então reorder NUNCA bloqueia por isso, só avisa.
  // Com a janela única do #6061 o MOVIMENTO em si não estoura mais nada (os
  // três slots têm o mesmo teto) — o que sobra desta checagem é pegar
  // destaque que já estava acima da janela antes do reorder.
  const maxCharsWarnings: string[] = [];
  if (reorderedReviewedMd !== null) {
    const maxCharsResult = checkDestaqueMaxChars(reorderedReviewedMd);
    for (const e of maxCharsResult.errors) {
      const msg =
        `D${e.destaque} (${e.category}): ${e.chars} chars — acima do máximo de ${e.max} ` +
        `chars pro slot novo (excesso: ${e.chars - e.max}). Trim manual recomendado.`;
      maxCharsWarnings.push(msg);
      console.error(`⚠️  destaque-max-chars pós-reorder: ${msg}`);
    }
  }

  console.log(
    JSON.stringify(
      {
        edition: args.edition,
        new_order: args.newOrder,
        dry_run: args.dryRun,
        modified,
        max_chars_warnings: maxCharsWarnings,
        warnings,
        next_steps: nextSteps,
      },
      null,
      2,
    ),
  );
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error("Fatal:", e);
    process.exit(2);
  }
}

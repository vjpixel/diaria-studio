/**
 * select-use-melhor-post.ts (#9568)
 *
 * Seleciona o item do 4º post social diário (o de maior `score` do USE MELHOR)
 * e reporta o estado dele pro gate. Miolo puro em `scripts/lib/use-melhor-post.ts`.
 *
 * Feature INERTE enquanto `publishing.social.use_melhor_time` não estiver
 * definido em `platform.config.json`: nesse caso o modo seleção não grava nada
 * (só imprime `{"enabled": false, ...}`) e o modo status imprime
 * "4º post desligado (use_melhor_time não definido)".
 *
 * Uso:
 *   # Stage 2 (antes do dispatch dos social agents): seleciona contra o
 *   # 01-approved-capped.json e grava _internal/use-melhor-post.json.
 *   npx tsx scripts/select-use-melhor-post.ts --edition-dir data/editions/AAMMDD/
 *
 *   # Re-seleção contra o 02-reviewed.md final (editor mexeu no USE MELHOR no gate).
 *   # Preserva o item já escolhido (Stage 2 ou troca manual `editor-override-*`)
 *   # enquanto ele seguir renderizado no USE MELHOR final — só re-seleciona por
 *   # score quando ele saiu da edição (#9610). `--force` re-seleciona sempre.
 *   npx tsx scripts/select-use-melhor-post.ts --edition-dir ... --reviewed [--force]
 *   # #13849: a disputa inclui item movido de outro bucket (RADAR etc.) para o
 *   # USE MELHOR no gate, com o score que ele tem no pool, limitado ao maior
 *   # score do bucket `use_melhor` (escalas não comparáveis; empate fica com o
 *   # item do `use_melhor`). Para escolher o item movido, use `--url`.
 *
 *   # #13849: o editor escolhe o item do 4º post pela URL (qualquer item do
 *   # USE MELHOR final). Grava `selected_from: editor-override-pick` e baixa o
 *   # texto da fonte. `--pick` é sinônimo. Exit 2 se a URL não está no USE MELHOR.
 *   npx tsx scripts/select-use-melhor-post.ts --edition-dir ... --url <url>
 *
 *   # #13977: estado com `editor_off: true` (refresh-use-melhor-post.ts --off)
 *   # é preservado por toda seleção (inclusive --force); --url sai exit 2.
 *
 *   # Stage 4: linha(s) do 4º post pro resumo do gate ({use_melhor_post_block}).
 *   npx tsx scripts/select-use-melhor-post.ts --edition-dir ... --status [--json]
 *
 * Exit 0 sempre (fail-soft — o 4º post nunca bloqueia a edição), exceto uso
 * errado da CLI (exit 2).
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseArgs as parseCliArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import {
  checkUseMelhorItemInFinal,
  computeStage2UseMelhorPostState,
  enrichUseMelhorItem,
  describeUseMelhorPostStatus,
  loadUseMelhorPostConfigState,
  pickUseMelhorItem,
  poolCandidatesForReviewed,
  readApprovedSourcesForUseMelhor,
  readUseMelhorPostState,
  renderedUseMelhorUrls,
  selectUseMelhorItem,
  USE_MELHOR_PICK_SELECTED_FROM,
  USE_MELHOR_SOURCE_TEXT_REL,
  writeUseMelhorPostState,
  type UseMelhorPostConfigState,
  type UseMelhorPostState,
} from "./lib/use-melhor-post.ts";
import { fetchSourceText } from "./fetch-source-text.ts";
import { gatherUseMelhorStatusInput } from "./lib/use-melhor-status.ts";
import {
  describeDiscontinuedMatch,
  findDiscontinuedTopic,
  loadDiscontinuationTopics,
  type DiscontinuationTopic,
} from "./lib/use-melhor-discontinued.ts"; // #9599
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "select-use-melhor-post.ts"); // #17821

const ROOT = resolve(import.meta.dirname, "..");

function readIfExists(p: string): string | null {
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

// Self-review #9572 (finding 5): o helper de I/O mudou pra `scripts/lib/use-melhor-status.ts`
// (dois consumidores além deste CLI). Re-export mantém o import antigo funcionando.
export { gatherUseMelhorStatusInput };

/**
 * Seleção. `useReviewed` = re-seleção contra o `02-reviewed.md` final.
 * Desligado → devolve o estado SEM gravar nada.
 */
export function runSelection(
  editionDir: string,
  config: UseMelhorPostConfigState,
  opts: {
    useReviewed?: boolean;
    /**
     * #9610: com `useReviewed`, re-seleciona por score mesmo quando o item já
     * escolhido segue na edição (descarta troca manual do editor). Default false.
     */
    forceReselect?: boolean;
    now?: Date;
    /** #9599: tópicos de descontinuação; default = lidos de `data/past-editions.md`. */
    discontinuationTopics?: readonly DiscontinuationTopic[];
    /**
     * #13849: URL escolhida pelo editor (`--url`/`--pick`). Implica `useReviewed`;
     * ignora score, preservação e filtro de descontinuação (a escolha é dele).
     * URL fora do USE MELHOR final → lança `PickError`, sem gravar nada.
     */
    pickUrl?: string;
  } = {},
): { state: UseMelhorPostState; written: string | null; preserved?: boolean } {
  const topics = opts.discontinuationTopics ?? loadDiscontinuationTopics(ROOT);
  const exclude = (c: { url: string; title: string }): string | null => {
    const m = findDiscontinuedTopic(c, topics);
    return m ? describeDiscontinuedMatch(m) : null;
  };
  // #9610: lido ANTES de qualquer recomputação — é o item para o qual o `## um`
  // foi escrito (seleção do Stage 2 ou troca manual do editor).
  const previous = opts.useReviewed ? readUseMelhorPostState(editionDir) : null;
  let state = computeStage2UseMelhorPostState(editionDir, config, opts.now, { exclude });
  if (!state.enabled) return { state, written: null };
  // #13977: o editor desligou o 4º post desta edição (`--off`). Nenhuma seleção
  // o religa — nem a do Stage 2, nem `--force`; só `refresh-use-melhor-post.ts --on`.
  const offState = previous ?? readUseMelhorPostState(editionDir);
  if (offState?.editor_off === true) {
    if (opts.pickUrl !== undefined) {
      throw new PickError(
        "4º post desligado pelo editor nesta edição (--off) — religar com refresh-use-melhor-post.ts --on antes de escolher o item",
      );
    }
    return { state: offState, written: null, preserved: true };
  }
  if (opts.pickUrl !== undefined) {
    const reviewed = readIfExists(resolve(editionDir, "02-reviewed.md"));
    if (reviewed === null) throw new PickError("02-reviewed.md ausente — --url só vale contra a edição revisada");
    const pick = pickUseMelhorItem(opts.pickUrl, reviewed, readApprovedSourcesForUseMelhor(editionDir));
    if (!pick.ok) throw new PickError(pick.reason);
    const picked: UseMelhorPostState = {
      enabled: true,
      time: state.time,
      item: pick.item,
      selected_from: USE_MELHOR_PICK_SELECTED_FROM,
      generated_at: state.generated_at,
    };
    return { state: picked, written: writeUseMelhorPostState(editionDir, picked) };
  }
  if (opts.useReviewed) {
    const reviewed = readIfExists(resolve(editionDir, "02-reviewed.md"));
    // #9610: o item escolhido ainda está no USE MELHOR final → preserva-o
    // (inclusive `selected_from: editor-override-*` e `cover_title`). Re-selecionar
    // por maior score aqui desfaria a troca do editor e descasaria o `## um`.
    if (
      !opts.forceReselect &&
      reviewed !== null &&
      previous?.enabled &&
      previous.item &&
      checkUseMelhorItemInFinal(previous.item, reviewed).ok
    ) {
      return { state: previous, written: null, preserved: true };
    }
    // #9869: capped + pool completo — item do pool incluído no gate é elegível.
    // #13849: de qualquer bucket — item movido do RADAR para o USE MELHOR no gate também.
    const sources = readApprovedSourcesForUseMelhor(editionDir);
    if (reviewed !== null && sources.length > 0) {
      const sel = selectUseMelhorItem(poolCandidatesForReviewed(sources), renderedUseMelhorUrls(reviewed), {
        exclude,
      });
      state = { ...state, ...sel, reason: sel.reason };
      if (!sel.excluded) delete state.excluded;
      if (sel.item) delete state.reason;
    }
  }
  return { state, written: writeUseMelhorPostState(editionDir, state) };
}

/** #13849: `--url`/`--pick` inválido (URL fora do USE MELHOR final, sem `02-reviewed.md`). */
export class PickError extends Error {}

/**
 * Pure (#13849): aviso quando o `--url` foi ignorado porque o 4º post está
 * desligado (`enabled: false`). Sem ele o CLI sairia 0 sem gravar nada e sem
 * dizer que a escolha do editor não valeu. `null` quando não há o que avisar.
 */
export function pickIgnoredWarning(
  pickUrl: string | undefined,
state: Pick<UseMelhorPostState, "enabled" | "reason">,
): string | null {
  if (pickUrl === undefined || state.enabled) return null;
  return (
    `--url ${pickUrl} ignorado — 4º post desligado (${state.reason ?? "use_melhor_time ausente no config"}). ` +
    "Nada gravado."
  );
}

/**
 * #9585: seleção + corpo/passos da fonte no item gravado. Fail-soft — fetch
 * falho mantém o item sem `steps`/`body` (post no formato atual). O fetch
 * tem timeout de 20s dentro de `fetchSourceText`.
 */
export async function runSelectionWithSteps(
  editionDir: string,
  config: UseMelhorPostConfigState,
  opts: {
    useReviewed?: boolean;
    forceReselect?: boolean;
    pickUrl?: string;
    now?: Date;
    fetchImpl?: typeof fetch;
    discontinuationTopics?: readonly DiscontinuationTopic[];
  } = {},
): Promise<{ state: UseMelhorPostState; written: string | null; preserved?: boolean }> {
  const res = runSelection(editionDir, config, opts);
  // `preserved` (#9610): não rebusca, mesmo sem `steps` — o `## um` foi escrito pro estado preservado.
  if (!res.state.enabled || !res.state.item || res.preserved) return res;
  // #9871: o texto gravado é sempre do item ATUAL — apagar antes do fetch, senão um fetch
  // falho deixaria o texto do item anterior em disco pra quem procurar o arquivo.
  const sourceAbs = resolve(editionDir, USE_MELHOR_SOURCE_TEXT_REL);
  rmSync(sourceAbs, { force: true });
  try {
    const r = await fetchSourceText(res.state.item.url, opts.fetchImpl ?? fetch);
    if (!r.ok) {
      console.error(`select-use-melhor-post: fonte sem corpo (${r.message}) — item sem passos`);
      return res;
    }
    mkdirSync(dirname(sourceAbs), { recursive: true });
    writeFileSync(sourceAbs, r.text, "utf8");
    const item = { ...enrichUseMelhorItem(res.state.item, r.text), source_text_path: USE_MELHOR_SOURCE_TEXT_REL };
    const state = { ...res.state, item };
    return { state, written: writeUseMelhorPostState(editionDir, state) };
  } catch (e) {
    console.error(`select-use-melhor-post: erro ao buscar a fonte (${(e as Error).message}) — item sem passos`);
    return res;
  }
}

async function main(): Promise<number | void> {
  const args = parseCliArgs(process.argv.slice(2));
  const editionDir = args.values["edition-dir"];
  if (!editionDir) {
    console.error(
      "uso: select-use-melhor-post.ts --edition-dir <dir> [--reviewed [--force] | --url <url> | --status [--json]]",
    );
    return 2;
  }
  // #13849: `--pick` é sinônimo de `--url`. Flag sem valor = uso errado.
  const pickUrl = args.values["url"] ?? args.values["pick"];
  if ((args.flags.has("url") || args.flags.has("pick") || pickUrl === "") && !pickUrl) {
    console.error("select-use-melhor-post: --url/--pick exige a URL do item do USE MELHOR");
    return 2;
  }
  const config = loadUseMelhorPostConfigState(ROOT);

  if (args.flags.has("status")) {
    // #10305: o gate mostra o horário da rotação do dia (o que o Stage 5 agenda), não o fixo.
    const statusConfig = loadUseMelhorPostConfigState(ROOT, basename(resolve(editionDir)));
    const status = describeUseMelhorPostStatus(gatherUseMelhorStatusInput(editionDir, statusConfig));
    if (args.flags.has("json")) console.log(JSON.stringify(status, null, 2));
    else console.log(status.lines.join("\n"));
    return;
  }

  let res: Awaited<ReturnType<typeof runSelectionWithSteps>>;
  try {
    res = await runSelectionWithSteps(editionDir, config, {
      useReviewed: args.flags.has("reviewed"),
      forceReselect: args.flags.has("force"),
      pickUrl,
    });
  } catch (e) {
    // #13849: escolha inválida do editor é uso errado (exit 2), não falha fail-soft.
    if (e instanceof PickError) {
      console.error(`select-use-melhor-post: --url recusado — ${e.message}. Nada gravado.`);
      return 2;
    }
    throw e;
  }
  const { state, written, preserved } = res;
  const ignoredPick = pickIgnoredWarning(pickUrl, state);
  if (ignoredPick) console.error(`select-use-melhor-post: ${ignoredPick}`);
  if (preserved) {
    console.error(
      "select-use-melhor-post: item escolhido segue no USE MELHOR final — preservado (passe --force para re-selecionar por score).",
    );
  }
  console.log(JSON.stringify({ ...state, path: written, ...(preserved ? { preserved: true } : {}) }, null, 2));
}

if (isMainModule(import.meta.url)) {
  try {
    // #9911: exitCode, não process.exit — no Windows o exit logo após um fetch sai 127.
    const code = await main();
    if (typeof code === "number") process.exitCode = code;
  } catch (e) {
    // Fail-soft (#9568): o 4º post nunca derruba o stage. O erro aparece no
    // stderr e o orchestrator segue sem o 4º post.
    console.error(`select-use-melhor-post: erro — ${(e as Error).message} (4º post pulado)`);
    console.log(JSON.stringify({ enabled: false, item: null, reason: `erro: ${(e as Error).message}` }));
  }
}

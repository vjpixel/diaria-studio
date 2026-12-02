#!/usr/bin/env node
/**
 * scripts/build-apoiador-allowlist.ts (#3940)
 *
 * Constrói a allowlist de e-mails com direito à **Retrospectiva do Mês** — o
 * recap mensal servido por `workers/retrospectiva` (`retrospectiva.diar.ia.br`;
 * absorveu o antigo `workers/artigo-mensal` no #7658).
 * Limiar: Clube (id interno `apoiador`) R$10+/mês do mês vigente (ver `RETROSPECTIVA_DO_MES_NIVEIS`
 * abaixo; foi R$25+ do #7658 até o redesenho dos níveis do #12613, em 01/12/2026).
 *
 * NÃO reimplementa a checagem de apoio: reusa a MESMA maquinaria já testada
 * do painel Apoios (`scripts/lib/apoios-data.ts`) —
 * `buildApoiosData` (loadContacts + fetchCurrentStatuses/checkBacker +
 * deriveContactStatus, tudo já fail-soft em 3 camadas) e `computeRewardGroup`
 * (fonte única da correspondência valor→nível). A ÚNICA lógica nova aqui é
 * `computeApoiadorAllowlist` — pura, filtra `ContactWithStatus[]` já
 * resolvido pra a lista de e-mails que qualificam.
 *
 * Uso:
 *   npx tsx scripts/build-apoiador-allowlist.ts [--manual-de-bolso] [--out <path>] [--push] [--allow-partial] [--force-blast-radius]
 *
 * `--manual-de-bolso` (#14545): monta a allowlist do **Manual de Bolso**
 * (Conselho e Núcleo, R$ 25+, `MANUAL_DE_BOLSO_NIVEIS`) e grava na chave
 * `emails-manual-de-bolso` do MESMO namespace `ALLOWLIST`, que o Worker lê em
 * `/manual-de-bolso/AAMM`. Guards (dado faltando, falha transiente, blast
 * radius contra a chave atual, e-mails de editor) valem iguais.
 *
 * Sem `--out`: imprime o JSON (array de e-mails) em stdout.
 * `--push` (+ credenciais Cloudflare no env): grava no KV `ALLOWLIST` via
 * `uploadTextToWorkerKV` — mesmo padrão de `scripts/clarice-db-summary.ts`.
 * Recusa o push (fail-closed) se `buildApoiosData` reportou erro (data/
 * ausente, credenciais apoia.se ausentes, 401) — uma allowlist parcial
 * nunca é gravada por cima da anterior.
 *
 * **Falha transiente POR CONTATO (#3965, follow-up do #3940/PR #3964):**
 * `data.error` (acima) só cobre falha TOTAL — `buildApoiosData` é fail-soft
 * em 3 camadas e uma falha pontual de `checkBacker` pra 1 e-mail específico
 * (hiccup de rede, não-auth) nunca vira esse `data.error` de nível superior:
 * o contato afetado só cai com `status.label === "sem_dados"` internamente
 * (distinto de `"nao_apoia"`, que é resultado válido — consultado com
 * sucesso, não paga este mês) e o restante segue normal. Sem o guard
 * abaixo, `--push` prosseguiria e aquele apoiador real ficaria
 * silenciosamente FORA da allowlist gravada. `findTransientFailureContacts`
 * detecta esses contatos; por padrão o `--push` é recusado (fail-closed,
 * mesmo padrão do `data.error`) — `--allow-partial` é o escape hatch
 * explícito pra prosseguir mesmo assim (ex: 1-2 falhas pontuais em centenas
 * de contatos, cenário onde recusar sempre tornaria o push impraticável),
 * sempre logando os e-mails afetados.
 *
 * **Guard de blast radius (#7688):** antes do push, o script LÊ a allowlist
 * atual do KV e compara. Se as remoções passarem de 30%
 * (`APOIO_TAG_BLAST_RADIUS_THRESHOLD`, o mesmo limiar dos 4 syncs de audiência
 * vizinhos), recusa o push inteiro e lista QUEM sai — `--force-blast-radius` é
 * a decisão consciente. Falha na LEITURA também recusa, pela mesma razão:
 * sem o estado anterior o guard não roda, e sobrescrever às cegas é o que esta
 * issue fechou. Até o #7688 o script tinha guard para dado FALTANDO
 * (`data.error`, `findTransientFailureContacts`) e nenhum para dado que
 * ENCOLHEU — medido ao vivo em 08/09/2026, quando o push do limiar novo levou
 * a allowlist de 21 para 10 sem nenhum aviso proporcional. Quem sai perde
 * acesso às Retrospectivas do Mês já publicadas.
 *
 * **E-mails de editor/QA (#9491):** `platform.config.json` →
 * `apoio_gate_editor_emails.emails` entra SEMPRE na lista gravada (via
 * `scripts/lib/apoio-gate-editor-emails.ts`), pra o editor conseguir conferir
 * o que o apoiador vê. Nunca entram no cálculo do blast radius (não são
 * apoiadores) e o diff impresso os marca como `(editor)`. Os guards de dado
 * faltando/parcial acima seguem valendo igual — editor nunca destrava push.
 *
 * HISTÓRICO (#3940 → #7580): `--push` nunca tinha sido executado, e o
 * namespace era um literal `REPLACE_ME_...`. Em 07/09/2026 a allowlist foi
 * publicada pela primeira vez (21 apoiadores, contra `contacts.jsonl` real) —
 * até então o KV estava VAZIO, e o fail-closed do gate recusava todo mundo,
 * apoiador incluído. O namespace agora é lido do `wrangler.toml` (ver
 * `apoiadorAllowlistKvNamespaceId` abaixo).
 */
import { writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { buildApoiosData, computeRewardGroup, type ContactWithStatus, type RewardGroup } from "./lib/apoios-data.ts";
import { uploadTextToWorkerKV, getTextFromWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { readRetrospectivaNamespaceId } from "./lib/shared/retrospectiva-kv-namespaces.ts";
import {
  diffTagMembership,
  evaluateTagBlastRadius,
  APOIO_TAG_BLAST_RADIUS_THRESHOLD,
} from "./lib/shared/kit-apoio-tag.ts";
import { mergeEditorEmails, normalizeGateEmail, readApoioGateEditorEmails } from "./lib/apoio-gate-editor-emails.ts";
import { MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY, MANUAL_DE_BOLSO_NIVEIS } from "./lib/shared/manual-de-bolso.ts";

const __dir = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dir, "..");

/**
 * Namespace KV do binding `ALLOWLIST`, lido de
 * `workers/retrospectiva/wrangler.toml` — a MESMA fonte que o `wrangler deploy`
 * consome.
 *
 * Função, e não `const` de módulo: a leitura acontece só no caminho que grava.
 * Como `const` ela rodava no IMPORT, acoplando qualquer uso deste arquivo
 * (dry-run, teste que importe um helper daqui) à existência e ao formato do
 * `wrangler.toml`, com exceção de carga de módulo antes de qualquer tratamento
 * de erro do `main()`. Mesma disciplina do `loadProjectEnv`, que já é escopado
 * ao push (achado do review da PR #7592).
 */
export function apoiadorAllowlistKvNamespaceId(): string {
  return readRetrospectivaNamespaceId("ALLOWLIST");
}

/** Chave única do KV ALLOWLIST — valor é o JSON array de e-mails. */
export const APOIADOR_ALLOWLIST_KV_KEY = "emails";

/**
 * Níveis que têm direito à **Retrospectiva do Mês** — o recap mensal servido em
 * `artigo.diar.ia.br/{ciclo}` (futuramente `retrospectiva.diar.ia.br/AAMM`,
 * #7658).
 *
 * **Corrigido de R$10+ para R$25+ em 08/09/2026 (#7658).** A página pública
 * da campanha vende a Retrospectiva do Mês como recompensa de **Conselho
 * (R$25/mês, id interno `mantenedor`; o nível se chamava Mantenedor até o
 * #11203)** — transcrito da apoia.se na época: "🚀 Mantenedor — R$ 25/mês […]
 * Retrospectiva do Mês - Recap conectando os principais acontecimentos do último
 * mês. Enviado na primeira semana do mês." O que o Clube (R$10) compra é
 * outra coisa: o **Artigo Especial**, servido por `especial.diar.ia.br`
 * (`workers/artigos`, limiar próprio em `apoio-gate-config.ts`, que segue
 * correto em R$10+).
 *
 * O gate daqui nasceu em R$10+ (#3940, "paywall de apoiador R$10+") e nunca
 * acompanhou a recompensa anunciada — quem apoiava com R$10 lia na web um
 * conteúdo vendido como exclusivo do Conselho, esvaziando a diferença entre
 * os dois níveis. Não era acesso negado indevidamente; era o contrário.
 *
 * O canal de E-MAIL do mesmo recap (`/diaria-mensal-apoiadores`) já mirava
 * Conselho/Núcleo desde sempre — esta constante é o que faz web e e-mail
 * finalmente concordarem.
 *
 * **Desceu para o Clube (R$10+) em 01/12/2026 (#12613).** O redesenho dos
 * níveis de apoio, lançado no Dia de Doar da apoia.se, passou a Retrospectiva
 * do Mês para a recompensa do Clube (o Conselho ganhou o Guia do mês no lugar).
 * O canal de e-mail acompanha: `APOIADORES_MENSAL_NIVEIS`
 * (`lib/mensal/apoiadores-kit-channel.ts`) tem os mesmos três níveis, e
 * `test/retrospectiva-clube-12613.test.ts` trava as duas listas juntas.
 *
 * Mudar o limiar é mudar ESTA lista e a do canal de e-mail, e nada mais.
 */
export const RETROSPECTIVA_DO_MES_NIVEIS: readonly RewardGroup[] = ["apoiador", "mantenedor", "patrono"];

/**
 * Pure: filtra contatos com status "apoiando" no mês corrente E nível dentro
 * de `niveis` — por padrão `RETROSPECTIVA_DO_MES_NIVEIS` (Clube/Conselho/Núcleo,
 * R$10+); o Manual de Bolso passa `MANUAL_DE_BOLSO_NIVEIS` (R$ 25+, #14545). Cada contato pode ter
 * múltiplos e-mails cadastrados (#3500) — TODOS entram na allowlist, não só
 * o e-mail que casou com a apoia.se, pra que o apoiador consiga logar com
 * qualquer um dos e-mails que ele mesmo cadastrou.
 *
 * Retorna lista ordenada, deduplicada, sem I/O — caller decide o que fazer
 * com o resultado (imprimir, gravar em arquivo, ou push pro KV).
 */
export function computeApoiadorAllowlist(
  contacts: ContactWithStatus[],
  niveis: readonly RewardGroup[] = RETROSPECTIVA_DO_MES_NIVEIS,
): string[] {
  const emails = new Set<string>();
  for (const c of contacts) {
    if (c.status.label !== "apoiando") continue;
    const group = computeRewardGroup(c.status.monthlyValue);
    if (group === null || !niveis.includes(group)) continue;
    for (const email of c.emails) emails.add(email);
  }
  return [...emails].sort();
}

/**
 * Pure: filtra contatos com falha TRANSIENTE de `checkBacker` — status
 * `"sem_dados"`, atribuído por `buildApoiosData`/`deriveContactStatus` quando
 * pelo menos 1 e-mail do contato nunca recebeu resposta definitiva do mês
 * corrente nesta rodada (rede, timeout, erro pontual não-auth). Distinto de
 * `"nao_apoia"` (resultado válido: consultado com sucesso, não paga este
 * mês) — nunca confundir os dois (#3965).
 *
 * Usado como guard PRÉ-`--push`: se não-vazio, o caller decide entre
 * recusar (default) ou prosseguir explicitamente via `--allow-partial`,
 * sempre logando os e-mails retornados.
 */
export function findTransientFailureContacts(contacts: ContactWithStatus[]): ContactWithStatus[] {
  return contacts.filter((c) => c.status.label === "sem_dados");
}

// ── guard de blast radius (#7688) ─────────────────────────────────────────

/**
 * Pura: lê o JSON gravado no KV e devolve a allowlist ATUAL.
 *
 * `null` (chave ausente — 1º push de todos) vira `[]`, que é a leitura certa:
 * ninguém tinha acesso, então não há remoção possível e o guard nunca bloqueia
 * a primeira escrita.
 *
 * Conteúdo que não é um array de strings LANÇA em vez de virar `[]`: tratar
 * lixo como "lista vazia" transformaria uma leitura corrompida em "0 remoções",
 * que é exatamente o silêncio que este guard existe pra impedir.
 *
 * @pure
 */
export function parseCurrentAllowlist(raw: string | null, kvKey: string = APOIADOR_ALLOWLIST_KV_KEY): string[] {
  if (raw === null) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    throw new Error(
      `a allowlist atual no KV não é JSON válido (${(e as Error).message}) — recusando comparar contra ela. ` +
        `Conferir a chave '${kvKey}' no namespace ALLOWLIST antes de sobrescrever.`,
    );
  }
  if (!Array.isArray(parsed) || parsed.some((e) => typeof e !== "string")) {
    throw new Error(
      "a allowlist atual no KV não é um array de strings — recusando comparar contra ela. " +
        `Conferir a chave '${kvKey}' no namespace ALLOWLIST antes de sobrescrever.`,
    );
  }
  return parsed as string[];
}

export interface AllowlistBlastRadius {
  entram: string[];
  saem: string[];
  inalterados: string[];
  blocked: boolean;
  ratio: number;
  currentCount: number;
  /** E-mails de editor/QA (#9491) — fora de `entram`/`saem`/`inalterados` e
   *  do cálculo de blast radius; listados à parte pro diff marcar `(editor)`. */
  editores: { entram: string[]; inalterados: string[] };
}

/**
 * Pura: quem entra, quem sai, e se a proporção de saídas passa do limiar.
 *
 * Reusa `diffTagMembership`/`evaluateTagBlastRadius` (`lib/shared/kit-apoio-tag.ts`,
 * #7659) em vez de reimplementar: é a MESMA pergunta que os 4 syncs de
 * audiência vizinhos já fazem, com o mesmo limiar de 30%, e ter duas respostas
 * diferentes pra ela seria a origem do próximo bug.
 *
 * `editors` (#9491): e-mails de editor/QA são tirados das DUAS listas antes do
 * diff — não são apoiadores, então nem diluem nem inflam a razão de remoção.
 *
 * @pure
 */
export function evaluateAllowlistBlastRadius(
  next: readonly string[],
  current: readonly string[],
  force: boolean,
  editors: readonly string[] = [],
): AllowlistBlastRadius {
  const editorSet = new Set(editors.map(normalizeGateEmail).filter(Boolean));
  const isEditor = (e: string) => editorSet.has(normalizeGateEmail(e));
  const currentNorm = new Set(current.map(normalizeGateEmail).filter(Boolean));
  const editoresNoNext = [...new Set(next.map(normalizeGateEmail).filter((e) => e && editorSet.has(e)))].sort();
  const editores = {
    entram: editoresNoNext.filter((e) => !currentNorm.has(e)),
    inalterados: editoresNoNext.filter((e) => currentNorm.has(e)),
  };
  next = next.filter((e) => !isEditor(e));
  current = current.filter((e) => !isEditor(e));
  const diff = diffTagMembership(next, current);
  // Denominador DEDUPLICADO/normalizado, não `current.length` cru: o numerador
  // (`toRemove`) já sai de um `Set` normalizado dentro de `diffTagMembership`,
  // e misturar as duas contagens diluiria a razão — uma allowlist com e-mails
  // repetidos (só alcançável por uma escrita forçada/à mão anterior, já que
  // `computeApoiadorAllowlist` sempre deduplica) faria o guard bloquear MENOS
  // do que deveria. Achado do review da #7688.
  const currentCount = new Set(current.map((e) => e.trim().toLowerCase()).filter(Boolean)).size;
  const blast = evaluateTagBlastRadius(diff.toRemove.length, currentCount, force);
  return {
    entram: diff.toAdd,
    saem: diff.toRemove,
    inalterados: diff.unchanged,
    blocked: blast.blocked,
    ratio: blast.ratio,
    currentCount: blast.currentCount,
    editores,
  };
}

/**
 * Decisão de push, com a leitura do KV injetada — é ESTE o miolo do #7688
 * (ler o estado anterior antes de sobrescrever), e ele fica fora de `main()`
 * justamente pra ser testável: a 1ª versão desta PR só tinha teste das funções
 * puras, deixando sem cobertura o caminho que a issue chama de correção
 * (achado do code-reviewer).
 *
 * Três desfechos, e o terceiro existe pra não mentir no log:
 *   - `refuse` — leitura falhou sem `--force-blast-radius`, ou queda acima do
 *     limiar. Nada é escrito.
 *   - `push` — comparado de verdade; `blast` traz quem entra e quem sai.
 *   - `push-unverified` — a leitura falhou e o editor forçou. Grava, mas SEM
 *     diff: reportar "-0 saem (atual: 0)" aqui pareceria autoritativo e diria
 *     o oposto da verdade (as remoções reais são desconhecidas) — justamente
 *     no cenário em que o operador mais precisa saber que não sabe.
 */
export type AllowlistPushDecision =
  | { action: "refuse"; reason: string }
  | { action: "push"; blast: AllowlistBlastRadius }
  | { action: "push-unverified"; reason: string };

export async function decideAllowlistPush(opts: {
  next: readonly string[];
  force: boolean;
  /** Chave lida (`emails` por padrão; `emails-manual-de-bolso` no #14545) — citada nas mensagens. */
  kvKey?: string;
  /** Objeto da perda de acesso na recusa, com o artigo ("às Retrospectivas do Mês já publicadas" por padrão; #14545). */
  perdaDeAcesso?: string;
  /** E-mails de editor/QA (#9491) — ver `evaluateAllowlistBlastRadius`. */
  editors?: readonly string[];
  readCurrent: () => Promise<string | null>;
}): Promise<AllowlistPushDecision> {
  // #14545: zero apoiadores (só e-mails de editor, ou nada) recusa sem
  // --force-blast-radius. Numa chave que ainda não existe (1ª escrita da
  // allowlist do Manual de Bolso) o blast radius não tem contra o que comparar,
  // e uma leitura vazia do apoia.se seria gravada como "ninguém tem acesso".
  const editorSet = new Set((opts.editors ?? []).map(normalizeGateEmail).filter(Boolean));
  const apoiadores = opts.next.filter((e) => !editorSet.has(normalizeGateEmail(e)));
  if (apoiadores.length === 0 && !opts.force) {
    return {
      action: "refuse",
      reason:
        "a allowlist calculada não tem nenhum apoiador (só e-mails de editor, ou vazia). Isso costuma ser " +
        "leitura vazia do apoia.se, e gravar trancaria todo mundo fora. Se for real, use --force-blast-radius.",
    };
  }
  let current: string[];
  try {
    current = parseCurrentAllowlist(await opts.readCurrent(), opts.kvKey);
  } catch (e) {
    if (!opts.force) {
      return {
        action: "refuse",
        reason:
          `não foi possível ler a allowlist ATUAL do KV pra comparar (${(e as Error).message}). Sem essa ` +
          "leitura o guard de blast radius não tem como rodar, e sobrescrever às cegas é justamente o que o " +
          "#7688 fechou. Re-tente, ou use --force-blast-radius pra gravar assumindo o risco (sempre logado).",
      };
    }
    return {
      action: "push-unverified",
      reason:
        `leitura da allowlist atual falhou (${(e as Error).message}), mas --force-blast-radius foi passado — ` +
        "gravando SEM comparação prévia. As remoções desta escrita são DESCONHECIDAS.",
    };
  }

  const blast = evaluateAllowlistBlastRadius(opts.next, current, opts.force, opts.editors ?? []);
  if (blast.blocked) {
    return {
      action: "refuse",
      reason:
        `${blast.saem.length}/${blast.currentCount} remoções (${(blast.ratio * 100).toFixed(1)}%) — acima do ` +
        `limiar de ${(APOIO_TAG_BLAST_RADIUS_THRESHOLD * 100).toFixed(0)}%. Quem sai perde acesso ` +
        `${opts.perdaDeAcesso ?? "às Retrospectivas do Mês já publicadas"}, então uma queda desse tamanho precisa ser confirmada, não ` +
        "aplicada por inércia: confira se não é leitura parcial do apoia.se/virada de mês. Se a queda for " +
        "REAL (ex: mudança de limiar), use --force-blast-radius.",
    };
  }
  return { action: "push", blast };
}

export interface AllowlistTarget {
  produto: string;
  /** Objeto da perda de acesso na mensagem de recusa, com o artigo certo. */
  perdaDeAcesso: string;
  niveis: readonly RewardGroup[];
  kvKey: string;
}

/**
 * Pura: qual allowlist esta execução monta. Sem flag, a da Retrospectiva do Mês
 * (chave `emails`, Clube+); `--manual-de-bolso` (#14545), a do Manual de Bolso
 * (chave `emails-manual-de-bolso`, Conselho e Núcleo). As duas vivem no mesmo
 * namespace `ALLOWLIST` e nunca se sobrescrevem.
 *
 * @pure
 */
export function resolveAllowlistTarget(argv: readonly string[]): AllowlistTarget {
  if (argv.includes("--manual-de-bolso")) {
    return { produto: "Manual de Bolso", perdaDeAcesso: "aos Manuais de Bolso já publicados", niveis: MANUAL_DE_BOLSO_NIVEIS, kvKey: MANUAL_DE_BOLSO_ALLOWLIST_KV_KEY };
  }
  return { produto: "Retrospectiva do Mês", perdaDeAcesso: "às Retrospectivas do Mês já publicadas", niveis: RETROSPECTIVA_DO_MES_NIVEIS, kvKey: APOIADOR_ALLOWLIST_KV_KEY };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  loadProjectEnv(REPO_ROOT);

  const target = resolveAllowlistTarget(argv);
  console.error(
    `[build-apoiador-allowlist] alvo: ${target.produto} — níveis ${target.niveis.join("/")}, chave KV "${target.kvKey}".`,
  );

  // #14654: só lê o CRM — nunca reescreve `contacts.jsonl` com o marco da caneca.
  const data = await buildApoiosData(REPO_ROOT, { persistNucleoMugs: false });
  const apoiadores = computeApoiadorAllowlist(data.contacts, target.niveis);
  // #9491: e-mails de editor/QA (config) entram sempre — ver cabeçalho.
  const editors = readApoioGateEditorEmails(REPO_ROOT);
  const { merged: allowlist, editorsOnly } = mergeEditorEmails(apoiadores, editors);
  const payload = JSON.stringify(allowlist);
  console.error(
    `[build-apoiador-allowlist] ${apoiadores.length} apoiador(es) + ${editorsOnly.length} e-mail(s) de editor ` +
      `(apoio_gate_editor_emails) = ${allowlist.length} na allowlist.`,
  );

  const outPath = getArg(argv, "out");
  if (outPath) {
    writeFileSync(resolve(REPO_ROOT, outPath), payload, "utf-8");
    console.error(`[build-apoiador-allowlist] gravado em ${outPath} (${allowlist.length} e-mails)`);
  } else {
    console.log(payload);
  }

  if (data.error) {
    console.error(
      `[build-apoiador-allowlist] aviso: buildApoiosData reportou erro (dados podem estar incompletos): ${data.error}`,
    );
  }

  if (hasFlag(argv, "push")) {
    if (data.error) {
      console.error(
        "[build-apoiador-allowlist] RECUSANDO --push: dados de apoio incompletos/indisponíveis " +
          "(ver aviso acima) — nunca sobrescreve a allowlist do KV com dado parcial.",
      );
      process.exit(1);
      return;
    }

    const transientFailures = findTransientFailureContacts(data.contacts);
    if (transientFailures.length > 0) {
      const affectedEmails = transientFailures.flatMap((c) => c.emails).sort();
      if (!hasFlag(argv, "allow-partial")) {
        console.error(
          `[build-apoiador-allowlist] RECUSANDO --push: ${transientFailures.length} contato(s) com falha ` +
            'TRANSIENTE de checkBacker (status "sem_dados" — distinto de "não apoia", que é resultado ' +
            "válido) — allowlist parcial nunca sobrescreve a anterior silenciosamente. E-mail(s) afetado(s): " +
            `${affectedEmails.join(", ")}. Re-tente, ou use --allow-partial pra prosseguir mesmo assim ` +
            "(decisão consciente do editor, sempre logada).",
        );
        process.exit(1);
        return;
      }
      console.error(
        `[build-apoiador-allowlist] aviso: prosseguindo com --allow-partial apesar de ${transientFailures.length} ` +
          `contato(s) com falha transiente de checkBacker. E-mail(s) afetado(s): ${affectedEmails.join(", ")}.`,
      );
    }

    const kvNamespaceId = apoiadorAllowlistKvNamespaceId();

    // #7688: LER antes de escrever por cima. Até aqui o script era o único
    // sync de audiência do projeto sem guard de blast radius — e nem sequer
    // consultava o estado anterior, então uma leitura parcial do apoia.se que
    // derrubasse metade dos apoiadores seria aplicada sem nada acusar.
    const decision = await decideAllowlistPush({
      next: allowlist,
      force: hasFlag(argv, "force-blast-radius"),
      kvKey: target.kvKey,
      perdaDeAcesso: target.perdaDeAcesso,
      // Só quem NÃO é apoiador conta como editor no diff: editor que também
      // apoia segue no diff de apoiadores (achado do review da PR #9494).
      editors: editorsOnly,
      readCurrent: () => getTextFromWorkerKV(target.kvKey, { kvNamespaceId }),
    });

    if (decision.action === "refuse") {
      console.error(`[build-apoiador-allowlist] RECUSANDO --push: ${decision.reason}`);
      process.exit(1);
      return;
    }

    if (decision.action === "push-unverified") {
      // Sem diff aqui de propósito — ver `decideAllowlistPush`.
      console.error(`[build-apoiador-allowlist] aviso: ${decision.reason}`);
    } else {
      const { blast } = decision;
      console.error(
        `[build-apoiador-allowlist] diff vs KV: +${blast.entram.length} entram · -${blast.saem.length} saem · ` +
          `${blast.inalterados.length} já corretos (apoiadores na allowlist atual: ${blast.currentCount}) · ` +
          `editor: +${blast.editores.entram.length} entram, ${blast.editores.inalterados.length} já presentes.`,
      );
      // Lista explícita, como os syncs vizinhos — quem revisa precisa ver QUEM
      // perde acesso, não só quantos.
      for (const e of blast.entram) console.error(`[build-apoiador-allowlist]   + ${e}`);
      for (const e of blast.saem) console.error(`[build-apoiador-allowlist]   - ${e}`);
      for (const e of blast.editores.entram) console.error(`[build-apoiador-allowlist]   + ${e} (editor)`);
      for (const e of blast.editores.inalterados) console.error(`[build-apoiador-allowlist]   = ${e} (editor)`);
    }

    console.error(
      `[build-apoiador-allowlist] --push: enviando ${allowlist.length} e-mail(s) pro KV ALLOWLIST...`,
    );
    await uploadTextToWorkerKV(payload, target.kvKey, {
      kvNamespaceId,
      contentType: "application/json",
    });
    console.error(`[build-apoiador-allowlist] push concluído.`);
  } else {
    console.error(
      `[build-apoiador-allowlist] dry-run (default) — ${allowlist.length} e-mail(s) computados, ` +
        "NENHUM push ao KV. Use --push para gravar.",
    );
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`build-apoiador-allowlist: erro fatal: ${(e as Error).message}`);
    process.exit(1);
  });
}

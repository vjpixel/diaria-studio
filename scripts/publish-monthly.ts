/**
 * publish-monthly.ts
 *
 * @deprecated (#2009) Fluxo legado de campanha única. O fluxo canônico
 * multi-campanha usa: clarice-build-edition-sends → clarice-split-cells →
 * clarice-schedule-sends (com close-poll --brand clarice --cycle {cycle}
 * ANTES do --schedule). Este script será removido em release futuro.
 *
 * Cria uma campanha de email Brevo para o digest mensal e envia email de teste.
 *
 * Uso:
 *   npx tsx scripts/publish-monthly.ts --yymm 2604 [flags]
 *
 * Flags:
 *   --yymm                 Mês no formato YYMM (obrigatório)
 *   --list-id N            Override da lista Brevo (sobrepõe platform.config.json → brevo_monthly.list_id)
 *   --send-test            Envia email de teste após criar a campanha
 *   --send-test-to <email> Override do destinatário do test email (default: brevo_monthly.test_email)
 *   --send-now             Dispara campanha IMEDIATAMENTE pra lista (irreversível)
 *   --schedule-at <ISO>    Agenda dispatch pra timestamp futuro (ISO 8601, com timezone)
 *                          Ex: --schedule-at 2026-05-09T12:00:00-03:00
 *                          #7047: exige antecedência mínima de 2h a partir de "agora"
 *                          (SCHEDULE_AT_MIN_LEAD_MS, scripts/lib/schedule-guard.ts) —
 *                          "no futuro" sozinho aceitava segundos à frente (mesma
 *                          classe de bug do #7042). --allow-imminent pula só esta
 *                          checagem (nunca a de "no futuro").
 *   --allow-imminent       #7047: pula a checagem de antecedência mínima do --schedule-at
 *   --update-existing N    Atualiza campanha existente (id N) em vez de criar nova
 *   --new-campaign         #11808: força criar campanha nova mesmo havendo rascunho
 *                          registrado em _internal/05-published.json (ver "Resume")
 *   --dry-run              Valida inputs e gera HTML preview local sem chamar a API
 *
 * Mutuamente exclusivos: --send-test, --send-now, --schedule-at.
 *
 * Output: data/monthly/{YYMM}/_internal/05-published.json
 *
 * Resume (#11808): o id da campanha é gravado em 05-published.json LOGO depois
 * do POST/PUT, antes do dispatch (/sendTest, /sendNow, scheduledAt). Se o
 * dispatch falhar (ex.: 429), o registro fica com `status: "draft"` + `error`.
 * Uma re-execução sem --update-existing lê esse registro e, se a campanha
 * registrada ainda está `draft` na Brevo, faz PUT nela em vez de criar outra
 * (antes, rodar de novo duplicava a campanha). --new-campaign desliga isso.
 *
 * Pré-requisitos:
 *   - BREVO_CLARICE_API_KEY definido no ambiente (ou .env)
 *   - platform.config.json → brevo_monthly.sender_email preenchido
 *   - list_id resolvido: --list-id N ou brevo_monthly.list_id (CLI tem prioridade)
 *   - data/monthly/{YYMM}/draft.md existente (Etapa 2)
 *
 * #3455: diferente do fluxo canônico (clarice-import-waves.ts /
 * clarice-import-sends.ts, que injetam scripts/lib/editor-copy.ts ->
 * EDITOR_COPY_EMAIL determinística em todo CSV de import), este script
 * dispara pra `recipients: { listIds: [effectiveListId] }` — uma lista Brevo
 * ESTÁTICA já existente na conta (não um CSV montado por este pipeline).
 * Garantir que o editor receba cópia aqui exigiria uma chamada de API contra
 * dados AO VIVO (adicionar contato à lista de produção), fora do escopo de
 * uma mudança só-de-código. Ação manual (1x, se necessário enquanto este
 * script legado não é removido): adicionar EDITOR_COPY_EMAIL
 * (vjpixel@gmail.com) à lista Brevo `brevo_monthly.list_id` via UI.
 */

import { resolveEditionImageGenerator } from "./lib/shared/image-generator-sidecar.ts"; // #9095
import { resolveImageGenerator } from "./lib/image-backends.ts"; // #16125
import { config as dotenvConfig } from "dotenv";
// override: true necessário pois shell pode ter CLOUDFLARE_ACCOUNT_ID=<placeholder> setado,
// e dotenv sem override não sobrescreve vars já existentes no processo.
dotenvConfig({ override: true, quiet: true });
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, refuseDryRunValue, applyCliAction, type CliSpec, parseArgs as parseCliArgs } from "./lib/cli-args.ts";
import { CliExit, runCli } from "./lib/cli-exit.ts";
import { checkScheduleLeadTime } from "./lib/schedule-guard.ts"; // #7047
import {
  parseMonthlyCycleArg,
  isValidMonthlyCycle,
  yymmToCycle,
  cycleToYymm,
  monthlyDir as resolveMonthlyDir,
} from "./lib/mensal/monthly-paths.ts";
import { readEiaAnswerSidecar, aiSideFromAnswer } from "./lib/eia-answer.ts"; // #927
import { parseEiaMeta } from "./lib/schemas/eia-meta.ts"; // #1012
import {
  uploadDestaqueImages as uploadDestaqueImagesDefault,
  uploadEiaImages as uploadEiaImagesDefault,
  uploadLivrosImage as uploadLivrosImageDefault,
} from "./lib/mensal/monthly-image-upload.ts"; // #1914 #1916 #2802
import { fetchMonthlyEiaPrevResultLine as fetchMonthlyEiaPrevResultLineDefault } from "./lib/mensal/monthly-eia-prev-result.ts"; // #2948
import { DIARIA_EIA_URL } from "./lib/canonical-urls.ts"; // #3904
import { findSubjectMonthYear, MONTHLY_SUBJECT_MAX_CHARS } from "./lib/mensal/monthly-subject.ts"; // #14709
// #1844: camada de render (md → HTML do email) extraída pra módulo dedicado.
// main() usa só eiaEditionFromYymm + draftToEmail + parseEiaLegend; o resto vai no re-export.
import {
  eiaEditionFromYymm,
  draftToEmail,
  parseEiaLegend,
  captionForGenerator, // #2018-fix: extraído pra evitar duplicação com monthly-preview-cloudflare
} from "./lib/mensal/monthly-render.ts";
// #1844: cliente HTTP Brevo (transporte) — wrappers que main() usa pra campanha.
import {
  brevoPost,
  brevoGetCampaign,
  brevoGetList,
  brevoPut,
} from "./lib/brevo-client.ts";
// Re-export pra back-compat (publish-monthly.test + -mock-fetch/-integration/-brevo-put importam por nome).
export {
  escHtml,
  stripBackslashEscapes,
  renderInline,
  renderParagraphs,
  renderDestaque,
  renderIntro,
  renderLaboratorio,
  renderClarice,
  renderLinkListSection,
  renderOutrasNoticias,
  eiaEditionFromYymm,
  renderEia,
  normalizeLabel,
  parseHeaderChunk,
  wrapEmail,
  isSectionLabel,
  splitByLabels,
  draftToEmail,
} from "./lib/mensal/monthly-render.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ─── Types ─────────────────────────────────────────────────────────────────

interface BrevoConfig {
  api_key_env: string;
  list_id: number | null;
  sender_email: string | null;
  sender_name: string;
  reply_to?: string;
  test_email: string;
}

interface PlatformConfig {
  newsletter_monthly?: string;
  brevo_monthly?: BrevoConfig;
  image_generator?: string; // #2018: "gemini" | "comfyui" | "cloudflare" | etc.
  image_generator_by_use?: Partial<Record<string, string>>; // #16125: gerador por uso (eia | 2x1 | 4x5 | carrossel | video)
}

interface MonthlyPublished {
  campaign_id: number;
  campaign_name: string;
  subject: string;
  preview_text: string;
  status: "draft" | "test_sent" | "sent" | "scheduled" | "failed";
  brevo_dashboard_url: string;
  list_id: number;
  list_name: string;
  list_subscribers: number;
  test_email?: string;
  test_sent_at?: string;
  sent_at?: string;
  scheduled_at?: string;       // #1015: agendamento futuro
  updated_existing?: boolean;  // #1015: campanha reusada (não criada nova)
  created_at: string;
  error?: string;
}

// ─── CLI ───────────────────────────────────────────────────────────────────

interface ParsedArgs {
  yymm: string;
  cycle: string;        // ciclo {conteúdo}-{envio} (ex: 2605-06), derivado de yymm se necessário
  sendTest: boolean;
  sendNow: boolean;
  dryRun: boolean;
  listIdOverride: number | null;
  sendTestTo: string | null;       // override do destinatário do test email (#1015)
  scheduleAt: string | null;       // timestamp ISO 8601 pra agendamento (#1015)
  updateExisting: number | null;   // campaign_id pra reusar (#1015)
  newCampaign: boolean;            // #11808: ignora o registro de resume e cria campanha nova
}

/**
 * Parse args. Aceita `argv` opcional pra testabilidade — em produção usa
 * `process.argv.slice(2)` (CLI). Em testes, pass `["--yymm", "2604", ...]`.
 *
 * Em casos inválidos imprime o erro em stderr e lança `CliExit(1)` (#9911 —
 * antes chamava `process.exit(1)`, que depois de um fetch sai 127 no
 * Windows). `main()` converte o `CliExit` no código devolvido; tests podem
 * usar `assert.throws(() => parseArgs([...]), CliExit)`.
 */
export function parseArgs(argv: string[] = process.argv.slice(2)): ParsedArgs {
  if (refuseDryRunValue(argv, "publish-monthly")) throw new CliExit(1);
  let yymm = "";
  let cycleRaw = "";
  let sendTest = false;
  let sendNow = false;
  let dryRun = false;
  let listIdOverride: number | null = null;
  let sendTestTo: string | null = null;
  let scheduleAt: string | null = null;
  let updateExisting: number | null = null;
  let allowImminent = false; // #7047
  let newCampaign = false; // #11808

  // #17456: o laço abaixo só lê `--chave valor`; `--chave=valor` seria ignorado
  // (ex.: `--list-id=9` cairia na lista default).
  argv = argv.flatMap((a) => {
    const m = /^(--([^=]+))=(.*)$/s.exec(a);
    return m && CLI_SPEC.values?.includes(m[2]) ? [m[1], m[3]] : [a];
  });

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--yymm" && i + 1 < argv.length) {
      yymm = argv[++i];
    } else if (argv[i] === "--cycle" && i + 1 < argv.length) {
      cycleRaw = argv[++i];
    } else if (argv[i] === "--send-test") {
      sendTest = true;
    } else if (argv[i] === "--send-now") {
      sendNow = true;
    } else if (argv[i] === "--dry-run") {
      dryRun = true;
    } else if (argv[i] === "--allow-imminent") {
      allowImminent = true; // #7047
    } else if (argv[i] === "--new-campaign") {
      newCampaign = true; // #11808
    } else if (argv[i] === "--list-id" && i + 1 < argv.length) {
      const raw = argv[++i];
      const n = parseInt(raw, 10);
      if (Number.isNaN(n) || n <= 0) {
        process.stderr.write(`ERRO: --list-id inválido: "${raw}"\n`);
        throw new CliExit(1);
      }
      listIdOverride = n;
    } else if (argv[i] === "--send-test-to" && i + 1 < argv.length) {
      const raw = argv[++i].trim();
      // Validação básica de email (não hard, só checa que tem @ e .)
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
        process.stderr.write(`ERRO: --send-test-to inválido: "${raw}"\n`);
        throw new CliExit(1);
      }
      sendTestTo = raw;
    } else if (argv[i] === "--schedule-at" && i + 1 < argv.length) {
      const raw = argv[++i];
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) {
        process.stderr.write(`ERRO: --schedule-at não é ISO 8601 válido: "${raw}"\n`);
        throw new CliExit(1);
      }
      if (d.getTime() <= Date.now()) {
        process.stderr.write(
          `ERRO: --schedule-at deve estar no futuro. Recebido: ${d.toISOString()}, agora: ${new Date().toISOString()}\n`,
        );
        throw new CliExit(1);
      }
      scheduleAt = d.toISOString();
    } else if (argv[i] === "--update-existing" && i + 1 < argv.length) {
      const raw = argv[++i];
      const n = parseInt(raw, 10);
      if (Number.isNaN(n) || n <= 0) {
        process.stderr.write(`ERRO: --update-existing inválido: "${raw}"\n`);
        throw new CliExit(1);
      }
      updateExisting = n;
    }
  }

  // #7047: antecedência mínima — checado DEPOIS do loop (não inline junto
  // com --schedule-at acima) porque `--allow-imminent` pode aparecer em
  // qualquer posição do argv, inclusive depois de --schedule-at. Sem
  // convenção de horário canônico documentada pra este script legado
  // (`@deprecated` #2009) — só a antecedência é checada aqui, sem aviso de
  // horário fora do canônico (ver docstring de scripts/lib/schedule-guard.ts).
  if (scheduleAt) {
    const leadCheck = checkScheduleLeadTime(scheduleAt, {
      allowImminent,
      contextIssues: "#7042, #7047",
      immediateDispatchFlagName: "--send-now",
    });
    if (!leadCheck.ok) {
      process.stderr.write(`ERRO: ${leadCheck.error}\n`);
      throw new CliExit(1);
    }
  }

  // #17456: com `--cycle`/`--yymm`, o posicional seria ignorado em silêncio e o
  // envio sairia para o outro ciclo.
  const positional = parseCliArgs(argv).positional.find((a) => /^\d{4}$/.test(a));
  if (positional && (cycleRaw || yymm)) {
    process.stderr.write(`ERRO: ciclo posicional "${positional}" junto de --cycle/--yymm: passe só um.\n`);
    throw new CliExit(1);
  }

  // Aceita --cycle 2605-06 (novo) ou --yymm 2605 (legado).
  // --cycle tem prioridade; --yymm deriva o ciclo com aviso.
  let cycle = "";
  if (cycleRaw && isValidMonthlyCycle(cycleRaw)) {
    cycle = cycleRaw;
    if (!yymm) yymm = cycleToYymm(cycle);
  } else if (yymm && /^\d{4}$/.test(yymm)) {
    cycle = yymmToCycle(yymm);
    process.stderr.write(
      `[publish-monthly] warn: --yymm "${yymm}" é formato legado — ` +
      `derivando ciclo "${cycle}". Use --cycle ${cycle} para suprimir.\n`,
    );
  } else if (!yymm && !cycleRaw) {
    // Nenhum dos dois: tenta parseMonthlyCycleArg com argumento posicional
    const derived = parseMonthlyCycleArg(argv);
    if (derived) {
      cycle = derived;
      yymm = cycleToYymm(cycle);
    }
  }

  if (!yymm || !cycle) {
    process.stderr.write(
      "Uso: publish-monthly.ts --cycle YYMM-MM [--list-id N]\n" +
      "                         [--send-test [--send-test-to <email>]]\n" +
      "                         [--send-now] [--schedule-at <ISO>]\n" +
      "                         [--update-existing <campaign_id> | --new-campaign] [--dry-run]\n" +
      "Legado: --yymm YYMM (deriva ciclo automaticamente)\n" +
      "Exemplo: --cycle 2605-06 --list-id 9 --send-test --send-test-to felipe@clarice.ai\n",
    );
    throw new CliExit(1);
  }

  if (newCampaign && updateExisting !== null) {
    process.stderr.write("ERRO: --new-campaign e --update-existing são mutuamente exclusivos.\n");
    throw new CliExit(1);
  }

  return { yymm, cycle, sendTest, sendNow, dryRun, listIdOverride, sendTestTo, scheduleAt, updateExisting, newCampaign };
}

// ─── Resume do registro de campanha (#11808) ───────────────────────────────

/** Status do registro local que ainda indicam campanha não disparada pra lista. */
const RESUMABLE_RECORD_STATUSES = new Set(["draft", "test_sent"]);

/**
 * #11808: lê `_internal/05-published.json` e devolve o id da campanha se o
 * registro aponta pra uma campanha que nunca foi disparada pra lista
 * (`draft`/`test_sent`). `null` se não há registro, se ele é ilegível ou se a
 * campanha já foi enviada/agendada — nesses casos o fluxo cria uma campanha
 * nova, como antes. Só lê disco; a conferência do status real na Brevo é do
 * chamador.
 */
export function readResumableCampaignId(internalDir: string): number | null {
  const path = resolve(internalDir, "05-published.json");
  if (!existsSync(path)) return null;
  let rec: unknown;
  try {
    rec = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    process.stderr.write(`warn: ${path} ilegível (${(e as Error).message}) — ignorando para resume.\n`);
    return null;
  }
  if (!rec || typeof rec !== "object") return null;
  const { campaign_id, status } = rec as { campaign_id?: unknown; status?: unknown };
  if (typeof campaign_id !== "number" || !Number.isInteger(campaign_id) || campaign_id <= 0) return null;
  if (typeof status !== "string" || !RESUMABLE_RECORD_STATUSES.has(status)) return null;
  return campaign_id;
}

function writePublished(internalDir: string, published: MonthlyPublished): string {
  if (!existsSync(internalDir)) mkdirSync(internalDir, { recursive: true });
  const outputPath = resolve(internalDir, "05-published.json");
  writeFileSync(outputPath, JSON.stringify(published, null, 2) + "\n");
  return outputPath;
}

// #1844: camada de render (escHtml/render*/draftToEmail/parse) → scripts/lib/mensal/monthly-render.ts. Re-export no topo; main() importa.

// ─── Brevo API ─────────────────────────────────────────────────────────────

/**
 * Lê o ai_side do É IA? mensal e pré-registra o gabarito no Worker.
 * Isso permite que o leitor veja o resultado imediatamente ao votar,
 * sem esperar até a próxima edição.
 *
 * Tenta ler de (em ordem):
 *   1. data/monthly/{YYMM}/_internal/01-eia-answer.json — sidecar (#927)
 *   2. data/monthly/{YYMM}/_internal/01-eia-meta.json — campo ai_side
 *   3. data/monthly/{YYMM}/01-eia.md — frontmatter eia_answer
 */
async function registerEiaAnswer(monthlyDir: string, edition: string): Promise<void> {
  const workerUrl = process.env.POLL_WORKER_URL ?? DIARIA_EIA_URL; // #3904
  // #3226: Worker /admin/correct valida sig contra ADMIN_SECRET (workers/poll
  // src/index.ts:325), não POLL_SECRET — mesmo fix aplicado em close-poll.ts
  // (#1176). Aceitar tanto ADMIN_SECRET (canonical) quanto POLL_ADMIN_SECRET
  // (alias usado em alguns ambientes).
  const secret = process.env.ADMIN_SECRET ?? process.env.POLL_ADMIN_SECRET;
  if (!secret) {
    process.stderr.write("warn: ADMIN_SECRET não definido — gabarito É IA? não pré-registrado\n");
    return;
  }

  // #927: sidecar JSON é canonical (sobrevive Drive round-trip).
  let aiSide: string | null = null;
  const sidecar = readEiaAnswerSidecar(monthlyDir);
  if (sidecar) {
    aiSide = aiSideFromAnswer(sidecar);
  }

  // Fallback 1: ler ai_side de 01-eia-meta.json (schema-validado, #1012)
  if (!aiSide) {
    const metaPath = resolve(monthlyDir, "_internal", "01-eia-meta.json");
    if (existsSync(metaPath)) {
      try {
        const meta = parseEiaMeta(JSON.parse(readFileSync(metaPath, "utf8")));
        aiSide = meta.ai_side;
      } catch { /* ignorar — schema drift cai no fallback 2 (frontmatter) */ }
    }
  }

  // Fallback 2: parsear frontmatter de 01-eia.md
  if (!aiSide) {
    const eiaPath = resolve(monthlyDir, "01-eia.md");
    if (existsSync(eiaPath)) {
      const text = readFileSync(eiaPath, "utf8");
      const m = text.match(/^---[\s\S]*?eia_answer:\s*([AB])/m);
      if (m) aiSide = m[1];
    }
  }

  if (!aiSide || !["A", "B"].includes(aiSide)) {
    process.stderr.write("warn: ai_side não encontrado — gabarito É IA? não pré-registrado (leitor verá resultado na próxima edição)\n");
    return;
  }

  // Calcular HMAC admin (mesmo algoritmo de close-poll.ts)
  // #3118 item 8: mensagem assinada inclui o brand ("clarice", sempre, aqui)
  // — mesmo fix espelhado em close-poll.ts e workers/poll/src/index.ts
  // (handleAdminCorrect). Sem o brand na assinatura, um sig gerado aqui
  // também validaria contra o brand=diaria do mesmo Worker.
  const { createHmac } = await import("node:crypto");
  const sig = createHmac("sha256", secret).update(`clarice:${edition}:${aiSide}`).digest("hex");
  // #1905: brand=clarice — gabarito do É IA? mensal atualiza o leaderboard da
  // Clarice News (namespace isolado do diário).
  const url = `${workerUrl}/admin/correct?edition=${edition}&answer=${aiSide}&sig=${sig}&brand=clarice`;

  try {
    const res = await fetch(url, { method: "POST" });
    const data = await res.json() as { ok?: boolean; updated_votes?: number };
    if (res.ok && data.ok) {
      process.stdout.write(`Gabarito registrado: É IA? edição ${edition} = ${aiSide} (${data.updated_votes ?? 0} votos retroativos)\n`);
    } else {
      process.stderr.write(`warn: falha ao registrar gabarito: ${JSON.stringify(data)}\n`);
    }
  } catch (e) {
    process.stderr.write(`warn: erro ao registrar gabarito É IA? — ${(e as Error).message}\n`);
  }
}

// #1914: monthlyEiaImageKey extraído pra lib/mensal/monthly-image-upload.ts
// (compartilhado com monthly-preview-cloudflare.ts). Re-export mantém back-compat
// (test/monthly-eia-image-key importa daqui).
// #2802: uploadEiaImages/uploadDestaqueImages/uploadLivrosImage (também da lib) agora
// cobrem todos os uploads deste script — o wrapper local uploadMonthlyImage foi removido
// por ficar sem callers.
export { monthlyEiaImageKey } from "./lib/mensal/monthly-image-upload.ts";

// #1844: cliente Brevo (brevoPost/GetCampaign/GetList/Put) → scripts/lib/brevo-client.ts. main() importa.

// ─── Main ──────────────────────────────────────────────────────────────────

const CLI_SPEC: CliSpec = {
  script: "scripts/publish-monthly.ts",
  booleans: ["send-test", "send-now", "dry-run", "allow-imminent", "new-campaign"],
  values: ["cycle", "yymm", "list-id", "send-test-to", "schedule-at", "update-existing"],
  // Ciclo legado posicional (`publish-monthly.ts 2604`).
  positional: (v) => /^\d{4}$/.test(v),
  usage: [
    "uso: npx tsx scripts/publish-monthly.ts [--send-test] [--send-now] [--dry-run] [--allow-imminent] [--new-campaign] [--cycle <valor>] [--yymm <valor>] [--list-id <valor>] [--send-test-to <valor>] [--schedule-at <valor>] [--update-existing <valor>] [--help | -h]",
    "Legado: um YYMM posicional no lugar de --cycle. --send-test, --send-now e --schedule-at enviam.",
  ].join("\n"),
};

/**
 * Main entrypoint do script.
 *
 * @param monthlyDirOverride Opcional. Default = `data/monthly/{yymm}`.
 *                           Em testes, passar tempdir com fixture controlado
 *                           pra evitar tocar dados reais (#1029).
 * @param uploadDeps Opcional (#2802). Overrides das funções de upload de imagem
 *                    pro KV (lib/mensal/monthly-image-upload.ts). Em testes,
 *                    injetar mocks que retornam URL fake em vez de fazer upload
 *                    real — evita rede real (GUARD DE PUBLICAÇÃO) e permite testar
 *                    a wiring do livrosImageUrl até o draftToEmail sem depender de
 *                    credenciais Cloudflare.
 *                    `fetchEiaPrevResultLine` (#2948) segue o mesmo padrão —
 *                    override opcional pra testar a wiring do "% acertaram"
 *                    sem tocar o Worker poll real.
 */
export async function main(
  monthlyDirOverride?: string,
  uploadDeps: {
    uploadEiaImages: typeof uploadEiaImagesDefault;
    uploadDestaqueImages: typeof uploadDestaqueImagesDefault;
    uploadLivrosImage: typeof uploadLivrosImageDefault;
    fetchEiaPrevResultLine?: typeof fetchMonthlyEiaPrevResultLineDefault;
  } = {
    uploadEiaImages: uploadEiaImagesDefault,
    uploadDestaqueImages: uploadDestaqueImagesDefault,
    uploadLivrosImage: uploadLivrosImageDefault,
  },
): Promise<number | void> {
  // #17456: antes de qualquer outra coisa. `--dry-run=1` mantém a mensagem do #17300.
  const argv = process.argv.slice(2);
  if (refuseDryRunValue(argv, "publish-monthly")) return 1;
  const exit = applyCliAction(argv, CLI_SPEC);
  if (exit !== null) return exit;

  // #2009: aviso de deprecação em runtime — fluxo canônico é multi-campanha.
  process.stderr.write(
    `\n⚠️  DEPRECATED (#2009): publish-monthly.ts é o fluxo legado de campanha única.\n` +
    `   O fluxo canônico é:\n` +
    `     clarice-build-edition-sends → clarice-split-cells → clarice-schedule-sends\n` +
    // #4157: --edition precisa ser o formato de CICLO (ex: 2605-06) pra
    // brand clarice — AAMMDD é rejeitado pelo Worker (sobrescreveria o
    // gabarito de uma edição diária real que compartilha o mesmo AAMMDD).
    `   + npx tsx scripts/close-poll.ts --brand clarice --cycle {cycle} --edition {cycle} --answer A|B\n` +
    `     (ANTES do clarice-schedule-sends --schedule)\n` +
    `   Este script será removido em release futuro.\n\n`,
  );

  // #9911: parseArgs lança CliExit(1) em uso inválido (já imprimiu o erro);
  // main() devolve o código em vez de sair, e runCli grava process.exitCode.
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    if (e instanceof CliExit) return e.code;
    throw e;
  }
  const { yymm, cycle, sendTest, sendNow, dryRun, listIdOverride, sendTestTo, scheduleAt, updateExisting, newCampaign } = parsed;

  // #1015: --send-test, --send-now e --schedule-at são 3 ações mutuamente exclusivas.
  const actions = [sendTest && "--send-test", sendNow && "--send-now", scheduleAt && "--schedule-at"].filter(Boolean);
  if (actions.length > 1) {
    process.stderr.write(`ERRO: ${actions.join(", ")} são mutuamente exclusivos.\n`);
    return 1;
  }
  // --send-test-to só faz sentido com --send-test
  if (sendTestTo && !sendTest) {
    process.stderr.write("ERRO: --send-test-to requer --send-test.\n");
    return 1;
  }

  // Load platform config
  const configPath = resolve(ROOT, "platform.config.json");
  const platformConfig: PlatformConfig = JSON.parse(
    readFileSync(configPath, "utf8")
  );

  if (platformConfig.newsletter_monthly !== "brevo") {
    process.stderr.write(
      `newsletter_monthly é "${platformConfig.newsletter_monthly}", esperado "brevo"\n`
    );
    return 1;
  }

  const brevo = platformConfig.brevo_monthly;
  if (!brevo) {
    process.stderr.write(
      "brevo_monthly não configurado em platform.config.json\n"
    );
    return 1;
  }

  // Resolve list_id: CLI override (--list-id) tem prioridade sobre platform.config.json.
  const effectiveListId = listIdOverride ?? brevo.list_id;
  const listSource = listIdOverride !== null ? "--list-id flag" : "platform.config.json";

  if (!dryRun) {
    if (effectiveListId === null) {
      process.stderr.write(
        "ERRO: list_id não definido. Passe --list-id N ou configure brevo_monthly.list_id em platform.config.json.\n"
      );
      return 1;
    }

    if (brevo.sender_email === null) {
      process.stderr.write(
        "ERRO: brevo_monthly.sender_email é null.\n" +
        "Configure o remetente verificado no painel Brevo e preencha sender_email em platform.config.json (#653).\n"
      );
      return 1;
    }
  }

  const apiKeyRaw = process.env[brevo.api_key_env];
  if (!apiKeyRaw && !dryRun) {
    process.stderr.write(
      `ERRO: ${brevo.api_key_env} não está definido no ambiente.\n` +
      `Adicione ao .env: ${brevo.api_key_env}=<chave>\n`
    );
    return 1;
  }
  // After this point we're either dry-run (apiKey unused) or apiKeyRaw is non-empty.
  const apiKey = apiKeyRaw ?? "";

  // Load draft (#1029: monthlyDirOverride permite injetar fixture em testes;
  // #1962: usar resolveMonthlyDir com ciclo pra suportar o novo formato de pasta;
  // #2048 item 2: escrita usa allowLegacyFallback=false — contrato explícito.)
  const monthlyDir = monthlyDirOverride ?? resolveMonthlyDir(cycle, { allowLegacyFallback: false });
  const draftPath = resolve(monthlyDir, "draft.md");

  if (!existsSync(draftPath)) {
    process.stderr.write(
      `draft.md não encontrado: ${draftPath}\n` +
      "Rode a Etapa 2 do /diaria-mensal primeiro.\n"
    );
    return 1;
  }

  const draft = readFileSync(draftPath, "utf8");

  // Load chosen subject if available
  const chosenSubjectPath = resolve(
    monthlyDir,
    "_internal/02-chosen-subject.txt"
  );
  const chosenSubject = existsSync(chosenSubjectPath)
    ? readFileSync(chosenSubjectPath, "utf8").trim()
    : null;

  // Upload É IA? images to Cloudflare KV (Brevo não expõe API de upload de arquivos)
  let eiaImageUrlA: string | undefined;
  let eiaImageUrlB: string | undefined;
  // #1908: a key da imagem usa a edição (último dia do mês) — mesma que a
  // result page do voto monta. Computar antes do upload.
  const eiaEdition = eiaEditionFromYymm(yymm);
  if (!dryRun) {
    try {
      process.stdout.write(`Uploading É IA? images to Cloudflare KV...\n`);
      // #2802: busca com fallback legado extraída pra lib/mensal/monthly-image-upload.ts
      // (compartilhada com monthly-preview-cloudflare.ts — divergência era o bug do #1908).
      const eia = await uploadDeps.uploadEiaImages(monthlyDir, eiaEdition, ROOT);
      eiaImageUrlA = eia.a;
      eiaImageUrlB = eia.b;
      if (eiaImageUrlA) {
        process.stdout.write(`Imagens enviadas:\n  A: ${eiaImageUrlA}\n  B: ${eiaImageUrlB}\n`);
      } else {
        process.stderr.write("warn: imagens É IA? não encontradas — seção sem imagens\n");
      }
    } catch (e) {
      process.stderr.write(`warn: upload de imagens É IA? falhou — ${(e as Error).message}\n`);
    }

    // Pré-registrar gabarito no Worker para resultado imediato ao votar
    await registerEiaAnswer(monthlyDir, eiaEdition);
  }

  // #1916: imagens 2x1 dos destaques (D1/D2/D3) → URLs públicas no KV.
  let destaqueImageUrls: Record<number, string> = {};
  if (!dryRun) {
    try {
      destaqueImageUrls = await uploadDeps.uploadDestaqueImages(monthlyDir, eiaEdition, ROOT);
      const ns = Object.keys(destaqueImageUrls);
      process.stdout.write(ns.length ? `Imagens de destaque enviadas: D${ns.join(", D")}\n` : "warn: sem imagens de destaque (04-d{N}-2x1.jpg)\n");
    } catch (e) {
      process.stderr.write(`warn: upload de imagens de destaque falhou — ${(e as Error).message}\n`);
    }
  }

  // #2802: imagem do box de curadoria de livros (04-livros-promo.jpg) → URL pública no
  // KV, igual ao preview (monthly-preview-cloudflare.ts). Antes só o preview subia essa
  // imagem — o email real publicado via Brevo saía sem ela.
  // #12040: mesma condição do preview — draft sem `**LIVROS**` não usa a imagem.
  let livrosImageUrl: string | undefined;
  if (!dryRun && /^\**LIVROS\**\s*$/m.test(draft)) {
    try {
      livrosImageUrl = await uploadDeps.uploadLivrosImage(monthlyDir, eiaEdition, ROOT);
      if (livrosImageUrl) {
        process.stdout.write(`Imagem de livros enviada: ${livrosImageUrl}\n`);
      } else {
        process.stderr.write("warn: 04-livros-promo.jpg ausente — box de livros sem imagem\n");
      }
    } catch (e) {
      process.stderr.write(`warn: upload da imagem de livros falhou — ${(e as Error).message}\n`);
    }
  }

  // #1914: legenda do É IA? vem do 01-eia.md (o draft só tem placeholder).
  const eiaMdPath = resolve(monthlyDir, "01-eia.md");
  const eiaCredit = existsSync(eiaMdPath)
    ? parseEiaLegend(readFileSync(eiaMdPath, "utf8"))
    : undefined;

  // #2018-fix: legenda via helper centralizado (evita duplicação com monthly-preview-cloudflare).
  const destaqueImageCaption = captionForGenerator(resolveEditionImageGenerator(monthlyDir, resolveImageGenerator(platformConfig, "2x1") /* #16125 */)) /* #9095 */;

  // #2948: "% acertaram" do É IA? mensal do ciclo anterior (brand=clarice) —
  // suporte de render era opt-in desde #2709, este é o fetch real. Fail-soft:
  // sem ciclo anterior elegível (1ª edição, poll sem votos, abaixo do piso de
  // confiança) → null, e a linha é OMITIDA no render (comportamento já opt-in).
  let eiaPrevResultLine: string | null = null;
  if (!dryRun) {
    const fetchEiaPrevResultLineImpl = uploadDeps.fetchEiaPrevResultLine ?? fetchMonthlyEiaPrevResultLineDefault;
    try {
      eiaPrevResultLine = await fetchEiaPrevResultLineImpl(yymm);
    } catch (e) {
      process.stderr.write(`warn: fetch de "% acertaram" (edição anterior) falhou — ${(e as Error).message}\n`);
    }
  }

  // Convert draft to email
  let { subject, previewText, html } = draftToEmail(draft, chosenSubject, yymm, eiaImageUrlA, eiaImageUrlB, eiaCredit, destaqueImageUrls, destaqueImageCaption, livrosImageUrl, eiaPrevResultLine);

  if (!subject) {
    process.stderr.write(
      "Não foi possível extrair subject do draft.\n" +
      "Verifique a seção ASSUNTO em draft.md ou crie _internal/02-chosen-subject.txt.\n"
    );
    return 1;
  }

  // #14709: o assunto nunca leva mês e ano. O lint do draft já confere o bloco
  // ASSUNTO, mas o texto ditado pelo editor em 02-chosen-subject.txt tem
  // precedência e não passa pelo lint — conferir aqui, antes de criar a campanha.
  if (subject.length > MONTHLY_SUBJECT_MAX_CHARS) {
    process.stderr.write(
      `Assunto com ${subject.length} caracteres (máx. ${MONTHLY_SUBJECT_MAX_CHARS}). Corrija ` +
      (chosenSubject ? "_internal/02-chosen-subject.txt" : "a seção ASSUNTO do draft.md") + ".\n",
    );
    return 1;
  }
  const subjectMonthYear = findSubjectMonthYear(subject);
  if (subjectMonthYear) {
    process.stderr.write(
      `Assunto com mês e ano ("${subjectMonthYear}"): ${subject}\n` +
      "O formato é `diar.ia.br | {ângulo}`, sem mês nem ano (#14709). Corrija " +
      (chosenSubject ? "_internal/02-chosen-subject.txt" : "a seção ASSUNTO do draft.md") + ".\n",
    );
    return 1;
  }

  const ts = new Date().toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" }).slice(0, 16);
  let campaignName = `Diar.ia Mensal ${yymm} — ${ts}`;

  // Para `--send-test`: PRÉ-COMPUTA o próximo número, prefixa subject + nome
  // com `[Teste N]`. O write em disco do counter só acontece DEPOIS do sucesso
  // do /sendTest API call (mais abaixo) — assim falhas de API não consomem
  // numbers de teste fantasmas.
  let nextTestNumber = 0;
  if (sendTest && !dryRun) {
    const internalDir = resolve(monthlyDir, "_internal");
    if (!existsSync(internalDir)) mkdirSync(internalDir, { recursive: true });
    const counterPath = resolve(internalDir, "test-counter.txt");
    const current = existsSync(counterPath)
      ? parseInt(readFileSync(counterPath, "utf8").trim(), 10) || 0
      : 0;
    nextTestNumber = current + 1;
    subject = `[Teste ${nextTestNumber}] ${subject}`;
    campaignName = `${campaignName} — Teste ${nextTestNumber}`;
  }

  // #11808: candidato a resume — campanha registrada por uma execução anterior
  // que criou o rascunho mas não chegou a disparar (ex.: 429 no /sendTest).
  const internalDirPath = resolve(monthlyDir, "_internal");
  const resumeCandidate = updateExisting === null && !newCampaign
    ? readResumableCampaignId(internalDirPath)
    : null;

  if (dryRun) {
    const internalDir = internalDirPath;
    if (!existsSync(internalDir)) mkdirSync(internalDir, { recursive: true });
    const previewPath = resolve(internalDir, `preview-list${effectiveListId ?? "default"}.html`);
    writeFileSync(previewPath, html);
    const action = updateExisting !== null
      ? `atualizada (id=${updateExisting})`
      : resumeCandidate !== null
      ? `reaproveitada do registro anterior (id=${resumeCandidate}, se ainda draft na Brevo)`
      : "criada";
    const dispatchLabel = scheduleAt
      ? `\n  Dispatch: AGENDADO pra ${scheduleAt}`
      : sendNow
      ? "\n  Dispatch: ENVIO IMEDIATO"
      : sendTest
      ? `\n  Dispatch: TEST EMAIL pra ${sendTestTo ?? brevo.test_email}`
      : "\n  Dispatch: nenhum (só draft)";
    process.stdout.write(
      `[DRY RUN] Campanha que seria ${action}:\n` +
      `  Nome:     ${campaignName}\n` +
      `  Assunto:  ${subject}\n` +
      `  Preview:  ${previewText}\n` +
      `  List ID:  ${effectiveListId} (fonte: ${listSource})\n` +
      `  Remetente: ${brevo.sender_name} <${brevo.sender_email}>${dispatchLabel}\n` +
      `  HTML completo: ${previewPath}\n`,
    );
    return;
  }

  // Lookup list metadata para confirmar destinatário antes de criar a campanha (#336).
  const listInfo = await brevoGetList(apiKey, effectiveListId as number);
  process.stdout.write(
    `\nDestinatário:\n` +
    `  List ID:        ${listInfo.id} (fonte: ${listSource})\n` +
    `  Nome da lista:  ${listInfo.name}\n` +
    `  Assinantes:     ${listInfo.totalSubscribers}\n\n`
  );

  // #11808: confere o candidato a resume na Brevo. Só reaproveita campanha
  // ainda `draft`; apagada (404) → cria nova. Qualquer outro status (sent,
  // queued, in_process, suspended, archive) diverge do registro local, que
  // dizia "não disparada": um dispatch anterior pode ter saído apesar do erro,
  // então aborta em vez de criar (e talvez enviar) uma segunda campanha. Erro
  // de rede/429 no GET também propaga: criar às cegas é o que duplicaria.
  let resumedId: number | null = null;
  if (resumeCandidate !== null) {
    try {
      const prev = await brevoGetCampaign(apiKey, resumeCandidate);
      if (prev.status === "draft") {
        resumedId = resumeCandidate;
        process.stdout.write(
          `Resume (#11808): campanha ${resumeCandidate} registrada em 05-published.json segue draft — atualizando em vez de criar outra.\n` +
          `  (passe --new-campaign para forçar uma campanha nova)\n`,
        );
      } else {
        process.stderr.write(
          `ERRO (#11808): 05-published.json registra a campanha ${resumeCandidate} como não disparada, ` +
          `mas na Brevo ela está em status "${prev.status}" — um dispatch anterior pode ter saído.\n` +
          `Confira no painel (https://app.brevo.com/campaign/email/${resumeCandidate}/edit) e rode de novo com ` +
          `--new-campaign (cria outra) ou --update-existing <id>.\n`,
        );
        return 1;
      }
    } catch (e) {
      if (/\(404\)/.test((e as Error).message)) {
        process.stdout.write(
          `Resume (#11808): campanha ${resumeCandidate} registrada não existe mais na Brevo (404) — criando campanha nova.\n`,
        );
      } else {
        throw e;
      }
    }
  }

  // #1015: --update-existing reusa campanha existente (PUT), default cria nova (POST).
  // #11808: o resume entra pelo mesmo caminho de PUT, já com o status conferido.
  const existingTarget = updateExisting ?? resumedId;
  let campaignId: number;
  if (updateExisting !== null) {
    // Pre-check: campanha existe e não está em status terminal (sent).
    // Brevo rejeita update em sent campaigns, mas mensagem nativa é confusa.
    const existing = await brevoGetCampaign(apiKey, updateExisting);
    const TERMINAL_STATUSES = new Set(["sent", "archive"]);
    if (TERMINAL_STATUSES.has(existing.status)) {
      process.stderr.write(
        `ERRO: campanha ${updateExisting} está em status "${existing.status}" e não pode ser atualizada.\n` +
        `Crie uma campanha nova (omitir --update-existing) ou use uma diferente.\n`,
      );
      return 1;
    }
    process.stdout.write(
      `Campanha ${updateExisting} encontrada (status: ${existing.status}). Prosseguindo com PUT.\n`,
    );

    await brevoPut(apiKey, `/emailCampaigns/${updateExisting}`, {
      name: campaignName,
      subject,
      previewText,
      sender: {
        name: brevo.sender_name,
        email: brevo.sender_email,
      },
      ...(brevo.reply_to ? { replyTo: brevo.reply_to } : {}),
      recipients: { listIds: [effectiveListId] },
      htmlContent: html,
    });
    campaignId = updateExisting;
    process.stdout.write(`Campanha atualizada: id=${campaignId} (--update-existing)\n`);
  } else if (resumedId !== null) {
    await brevoPut(apiKey, `/emailCampaigns/${resumedId}`, {
      name: campaignName,
      subject,
      previewText,
      sender: {
        name: brevo.sender_name,
        email: brevo.sender_email,
      },
      ...(brevo.reply_to ? { replyTo: brevo.reply_to } : {}),
      recipients: { listIds: [effectiveListId] },
      htmlContent: html,
    });
    campaignId = resumedId;
    process.stdout.write(`Campanha atualizada: id=${campaignId} (resume #11808)\n`);
  } else {
    const campaignResp = await brevoPost(apiKey, "/emailCampaigns", {
      name: campaignName,
      subject,
      previewText,
      sender: {
        name: brevo.sender_name,
        email: brevo.sender_email,
      },
      ...(brevo.reply_to ? { replyTo: brevo.reply_to } : {}),
      recipients: { listIds: [effectiveListId] },
      htmlContent: html,
    }) as Record<string, unknown>;

    if (typeof campaignResp.id !== "number") {
      throw new Error(
        `Brevo API retornou resposta inesperada (sem campo 'id'): ${JSON.stringify(campaignResp)}`
      );
    }
    campaignId = campaignResp.id;
    process.stdout.write(`Campanha criada: id=${campaignId}\n`);
  }
  const dashboardUrl = `https://app.brevo.com/campaign/email/${campaignId}/edit`;
  process.stdout.write(`Dashboard: ${dashboardUrl}\n`);

  const published: MonthlyPublished = {
    campaign_id: campaignId,
    campaign_name: campaignName,
    subject,
    preview_text: previewText,
    status: "draft",
    brevo_dashboard_url: dashboardUrl,
    updated_existing: existingTarget !== null ? true : undefined,
    list_id: listInfo.id,
    list_name: listInfo.name,
    list_subscribers: listInfo.totalSubscribers,
    created_at: new Date().toISOString(),
  };

  // #11808: registra o id ANTES do dispatch. Se /sendTest, /sendNow ou o
  // agendamento falharem (429, sender, rede), a próxima execução encontra a
  // campanha e a reaproveita em vez de criar uma duplicada.
  const internalDir = internalDirPath;
  writePublished(internalDir, published);

  try {
    // Send test email — destinatário pode ser overrideado via --send-test-to (#1015)
    if (sendTest) {
      const testRecipient = sendTestTo ?? brevo.test_email;
      await brevoPost(apiKey, `/emailCampaigns/${campaignId}/sendTest`, {
        emailTo: [testRecipient],
      });

      // Counter só persiste após sucesso do /sendTest — evita "queimar" números
      // se a API falhar (rate limit, sender unverified, etc.).
      if (nextTestNumber > 0) {
        const counterPath = resolve(monthlyDir, "_internal/test-counter.txt");
        writeFileSync(counterPath, String(nextTestNumber));
      }

      published.status = "test_sent";
      published.test_email = testRecipient;
      published.test_sent_at = new Date().toISOString();

      const sourceLabel = sendTestTo ? "--send-test-to flag" : "platform.config.json";
      process.stdout.write(
        `Email de teste enviado para: ${testRecipient} (fonte: ${sourceLabel})\n`,
      );
    }

    // Send campaign now (real dispatch para a lista)
    if (sendNow) {
      await brevoPost(apiKey, `/emailCampaigns/${campaignId}/sendNow`, {});
      published.status = "sent";
      published.sent_at = new Date().toISOString();
      process.stdout.write(
        `Campanha disparada para lista ${listInfo.id} ("${listInfo.name}", ${listInfo.totalSubscribers} assinante${listInfo.totalSubscribers === 1 ? "" : "s"}).\n`,
      );
    }

    // #1015: agenda dispatch futuro via PUT /emailCampaigns/{id} { scheduledAt }
    if (scheduleAt) {
      await brevoPut(apiKey, `/emailCampaigns/${campaignId}`, {
        scheduledAt: scheduleAt,
      });
      published.status = "scheduled";
      published.scheduled_at = scheduleAt;
      const localTime = new Date(scheduleAt).toLocaleString("pt-BR", {
        timeZone: "America/Sao_Paulo",
      });
      process.stdout.write(
        `Campanha agendada pra ${scheduleAt} (BRT: ${localTime}) → lista ${listInfo.id} ("${listInfo.name}", ${listInfo.totalSubscribers} assinantes).\n`,
      );
    }
  } catch (e) {
    // #11808: o dispatch falhou depois de a campanha existir — grava o erro no
    // registro (status segue o da última etapa concluída, tipicamente "draft")
    // e propaga, para a re-execução reconciliar em vez de duplicar.
    published.error = (e as Error).message;
    const failedPath = writePublished(internalDir, published);
    process.stderr.write(
      `ERRO no dispatch da campanha ${campaignId}: ${published.error}\n` +
      `Registro salvo em ${failedPath} — rode de novo para reaproveitar a campanha ${campaignId} (sem duplicar).\n`,
    );
    throw e;
  }

  // Save output
  const outputPath = writePublished(internalDir, published);

  process.stdout.write(`Output salvo: ${outputPath}\n`);
}

// Guard: só roda main() quando invocado como CLI (não em import de test).
// Pattern: import.meta.url vs file:// do argv[1] (entrypoint Node).
// #9911: main() devolve 1 nos guards e runCli grava process.exitCode (1 no
// erro fatal) — process.exit() depois do fetch da Brevo sai 127 no Windows.
if (isMainModule(import.meta.url)) {
  runCli(() => main(), {
    onError: (err) => process.stderr.write(`Fatal: ${(err as Error).message}\n`),
  });
}

#!/usr/bin/env node
/**
 * lgpd-forget.ts (#16384) — pedido de exclusão de dados (LGPD) em todos os
 * stores declarados em `lib/lgpd-stores.ts`. Runbook:
 * docs/pedido-de-exclusao-lgpd.md.
 *
 *   npx tsx scripts/lgpd-forget.ts              # dry-run: só lê
 *   npx tsx scripts/lgpd-forget.ts --execute    # apaga e minimiza
 *   npx tsx scripts/lgpd-forget.ts --desfazer              # simula a retirada do pedido
 *   npx tsx scripts/lgpd-forget.ts --desfazer --execute    # retira (registro e lista da Clarice)
 *
 * O e-mail vem pela ENTRADA PADRÃO (digitado no prompt, ou redirecionado de um
 * arquivo), nunca por argumento: argumento fica no histórico do shell e na
 * lista de processos. Um endereço por linha, para quem usa mais de um. A saída
 * mascara os endereços e nada vai para o run-log.
 *
 * `--execute` pede cada endereço duas vezes; sem `--desfazer`, exige também um
 * dry-run do mesmo endereço nas últimas 24h. A retirada gravada fica em
 * `data/lgpd/forget-undo.jsonl` (hash, nunca o endereço).
 *
 * Saída 0 = stores tratados ou retidos com motivo. 1 = algum falhou, sobrou
 * dado ou não pôde ser verificado. 2 = uso inválido ou sem o dry-run exigido,
 * nada feito. 3 = nenhum store tem o endereço (pode haver arquivo a conferir).
 * 4 = endereço achado e há o que conferir à mão. Repetir é seguro.
 */

import { createHmac } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { LGPD_FORGOTTEN_METADATA_KEY } from "./lib/stripe-coupons.ts"; // #16499
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import {
  appendForgetRequest,
  FORGET_LEDGER_RELATIVE,
  forgetKeyFromEnv,
  hashForgetEmail,
  hasForgetRequest,
  maskEmail,
  normalizeForgetEmail,
  redactEmails,
  removeForgetRequest,
} from "./lib/lgpd-forget-ledger.ts";
import {
  discoverSubject,
  findRetained,
  previewClariceForget,
  removeClariceForget,
  runClariceStore,
  runDataFiles,
  runDiariaStore,
  runResidual,
  runRunLog,
  type StoreResult,
  type StoreStatus,
  type Subject,
} from "./lib/lgpd-local.ts";
import {
  runBeehiiv,
  runBrevo,
  runKit,
  runKvForm,
  runKvKitEvents,
  runKvPoll,
  runKvQuiz,
  runKvTokens,
  runMetaPublicos,
  safeError,
  type RemoteCtx,
} from "./lib/lgpd-remote.ts";
import { LGPD_STORES, storeSpec } from "./lib/lgpd-stores.ts";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const USAGE = "uso: lgpd-forget.ts [--desfazer] [--execute] [--data-dir DIR]  (o e-mail vem pela entrada padrão)";
const EMAIL_RE = /^[a-z0-9._+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

export interface LgpdDeps {
  input?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  pollFetch?: RemoteCtx["pollFetch"];
  /** Onde fica o comprovante do dry-run (fora de `data/`, sem PII). O do cancelamento no Kit fica em `data/lgpd/`. */
  receiptDir?: string;
}

/** Terceiros e registros por hash que o comando não lê. */
const UNCHECKED_STORES = ["stripe", "apoia-se", "millionverifier", "hotmart-abandono", "anuncios", "vote-dedup", "painel-cupons", "quiz-nivel"];

const UNDO_LOG_RELATIVE = "lgpd/forget-undo.jsonl";
const DRY_RUN_TTL_MS = 24 * 60 * 60 * 1000;

/** O que cada estado conta no veredito. Estado novo sem linha aqui não compila. */
const STATUS_EFFECT: Record<StoreStatus, { failed?: true; manual?: true; found?: true }> = {
  ok: { found: true },
  nada: {},
  retido: {},
  conferir: { manual: true },
  nao_verificado: { failed: true },
  falhou: { failed: true },
};

/** Comprovante sem PII: o nome é o HMAC dos endereços e do diretório de dados. */
function receiptPath(dir: string, kind: "dryrun" | "kitcancel", scope: string, keys: Set<string>, key: string): string {
  const id = createHmac("sha256", key).update(`${kind}:${[...keys].sort().join(",")}|${scope}`).digest("hex").slice(0, 32);
  return join(dir, `diaria-lgpd-${kind}-${id}`);
}

const recent = (path: string) => existsSync(path) && Date.now() - statSync(path).mtimeMs < DRY_RUN_TTL_MS;

async function readInput(twice: boolean): Promise<string> {
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const first = await rl.question("E-mail da pessoa: ");
      return twice ? `${first} ${await rl.question("Repita o e-mail: ")}` : first;
    } finally {
      rl.close();
    }
  }
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

/**
 * #16499: retirada do pedido (a própria pessoa voltou a pedir cadastro). Simula
 * por padrão. Na escrita, o registro do que foi feito começa ANTES: sem poder
 * gravá-lo, nada é retirado.
 */
function runUndo(o: {
  dataDir: string;
  ledger: string;
  emails: string[];
  key: string;
  execute: boolean;
  log: (line: string) => void;
}): number {
  const { dataDir, ledger, emails, key, execute, log } = o;
  const fail = (what: string, e: unknown) => {
    log(`[falhou] ${what}: ${redactEmails((e as Error).message)}`);
    return 1;
  };
  if (!execute) {
    let registry: number;
    let clarice: number;
    try {
      registry = emails.filter((e) => hasForgetRequest(ledger, e, key)).length;
      clarice = previewClariceForget(dataDir, emails);
    } catch (e) {
      return fail("simulação da retirada", e);
    }
    log(`SIMULAÇÃO, nada foi alterado: ${registry} pedido(s) a retirar do registro, ${clarice} da lista de esquecimento da Clarice.`);
    if (registry + clarice === 0) return 3;
    log("para aplicar: --desfazer --execute.");
    return 0;
  }

  const logFile = join(dataDir, UNDO_LOG_RELATIVE);
  const hashes = emails.map((e) => hashForgetEmail(e, key));
  const record = (entry: Record<string, unknown>) => {
    mkdirSync(dirname(logFile), { recursive: true });
    appendFileSync(logFile, JSON.stringify({ v: 1, at: new Date().toISOString(), hashes, ...entry }) + "\n", "utf8");
  };
  try {
    record({ status: "iniciado" });
  } catch (e) {
    return fail("registro da retirada (nada foi retirado)", e);
  }

  let removed = 0;
  let clarice = 0;
  let failed = false;
  try {
    for (const e of emails) removed += removeForgetRequest(ledger, e, key);
    log(removed ? `${removed} pedido(s) retirado(s) do registro.` : "não há pedido registrado para o endereço.");
  } catch (e) {
    failed = fail("registro", e) === 1;
  }
  if (!failed) {
    try {
      clarice = removeClariceForget(dataDir, emails);
      if (clarice) log("retirado da lista de esquecimento da Clarice. A blacklist na Brevo continua: liberar no painel.");
    } catch (e) {
      failed = fail("lista de esquecimento da Clarice (rodar de novo)", e) === 1;
    }
  }
  try {
    record({ status: failed ? "falhou" : "ok", registry_removed: removed, clarice_removed: clarice });
  } catch (e) {
    return fail("registro do resultado da retirada", e);
  }
  if (failed) return 1;
  return removed || clarice ? 0 : 3;
}

export async function main(argv: string[] = process.argv.slice(2), deps: LgpdDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  let execute = false;
  let undo = false;
  let dataDir = resolve(ROOT, "data");
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--execute") execute = true;
    else if (argv[i] === "--desfazer") undo = true;
    else if (argv[i] === "--data-dir" && argv[i + 1]) dataDir = resolve(argv[++i]);
    else {
      // Sem ecoar o argumento: pode ser o próprio e-mail.
      log(`argumento não aceito. ${USAGE}`);
      return 2;
    }
  }
  if (!deps.env) loadProjectEnv();
  const env = deps.env ?? process.env;

  const typed = (deps.input ?? (await readInput(execute))).split(/[\s,;]+/).filter(Boolean).map((e) => e.toLowerCase());
  const emails = [...new Set(typed)];
  if (emails.length === 0 || emails.some((e) => !EMAIL_RE.test(e))) {
    log("entrada sem e-mail válido; nada foi feito.");
    return 2;
  }
  // Proteção contra erro de digitação em tudo que escreve.
  if (execute && emails.some((e) => typed.filter((t) => t === e).length < 2)) {
    log("para escrever, informe cada endereço duas vezes, igual; nada foi feito.");
    return 2;
  }

  // Sem data/ (worktree, Drive desmontado) os stores locais diriam "sem registro".
  if (!existsSync(dataDir)) {
    log("diretório de dados não encontrado; nada foi feito.");
    return 2;
  }

  const key = forgetKeyFromEnv(env);
  const ledger = join(dataDir, FORGET_LEDGER_RELATIVE);
  if (undo) {
    if (!key) {
      log("sem LGPD_FORGET_KEY nem POLL_SECRET; nada foi feito.");
      return 1;
    }
    return runUndo({ dataDir, ledger, emails, key, execute, log });
  }

  const subject: Subject = {
    emails: new Set(emails),
    kitIds: new Set(),
    keys: new Set(emails.map(normalizeForgetEmail)),
    kitCancelledNow: new Set(),
    token: (e) => (key ? `lgpd:${hashForgetEmail(e, key).slice(0, 16)}` : "lgpd:removido"),
  };
  for (const e of [...subject.emails]) subject.emails.add(normalizeForgetEmail(e));
  const receiptDir = deps.receiptDir ?? tmpdir();
  const receipt = key ? receiptPath(receiptDir, "dryrun", dataDir, subject.keys, key) : null;
  if (execute && receipt && !recent(receipt)) {
    log("rode antes o dry-run para este endereço (vale por 24 horas); nada foi feito.");
    return 2;
  }

  let bad = 0;
  let manual = 0;
  let found = false;
  const report = (id: string, result: StoreResult) => {
    const effect = STATUS_EFFECT[result.status];
    if (effect.failed) bad++;
    if (effect.manual) manual++;
    // A Meta aceita o pedido de qualquer hash: não prova que o endereço existe.
    if ((effect.found || result.found) && id !== "registro" && id !== "meta-publicos") found = true;
    const action = LGPD_STORES.find((s) => s.id === id)?.action;
    log(`[${result.status}] ${id}${action ? ` (${action})` : ""}: ${redactEmails(result.detail)}`);
  };
  /** Uma falha não impede os outros stores. */
  const run = async <T extends StoreResult>(id: string, fn: () => T | Promise<T>): Promise<T | StoreResult> => {
    let result: T | StoreResult;
    try {
      result = await fn();
    } catch (e) {
      result = { status: "falhou", detail: safeError(e, subject) };
    }
    report(id, result);
    return result;
  };

  const startedAt = new Date().toISOString();
  log(`${execute ? "EXECUÇÃO" : "DRY-RUN (nenhum store é escrito; --execute para aplicar)"}: ${emails.map(maskEmail).join(", ")}`);

  const informed = subject.emails.size;
  const progress = (line: string) => log(`... ${line}`);
  const problems = discoverSubject(dataDir, subject, progress);
  for (const problem of problems) report("descoberta", { status: "falhou", detail: problem });
  // Sem as variantes e os ids, apagar o resto deixaria sobras que ninguém mais acha.
  if (execute && problems.length > 0) {
    log("INCOMPLETO: a descoberta falhou, nada foi apagado.");
    return 1;
  }
  log(`variantes de endereço achadas nos stores locais: ${subject.emails.size - informed}`);

  // O registro vem antes de apagar, para nenhum sync recriar o contato no meio.
  const registry = await run("registro", () => {
    if (!key) return { status: "falhou", detail: "sem LGPD_FORGET_KEY nem POLL_SECRET: o pedido não foi registrado" };
    if (!execute) {
      // Consulta o registro: sumido ou de outra chave falha já na simulação.
      const known = [...subject.keys].filter((e) => hasForgetRequest(ledger, e, key)).length;
      return { status: "ok", detail: known === subject.keys.size ? "já registrado" : "o pedido seria registrado (só o hash)" };
    }
    let added = 0;
    for (const e of subject.keys) if (appendForgetRequest(ledger, e, key, startedAt, "lgpd-forget")) added++;
    return { status: "ok", detail: added ? `${added} hash(es) registrado(s)` : "já registrado" };
  });
  if (execute && registry.status !== "ok") {
    log("INCOMPLETO: sem o registro do pedido, nada foi apagado.");
    return 1;
  }
  if (execute && receipt) utimesSync(receipt, new Date(), new Date()); // repetir continua valendo

  // Em data/: a espera sobrevive a um reinício e vale em qualquer máquina (sem o caminho no id).
  const cancelReceipt = key ? receiptPath(join(dataDir, "lgpd"), "kitcancel", "", subject.keys, key) : undefined;
  const ctx: RemoteCtx = { subject, execute, env, pollFetch: deps.pollFetch, cancelReceipt, dataDir };
  const badBeforeRemote = bad;
  // Antes dos passos do Kit: eles limpam a sessão e o código que levam ao resultado do quiz.
  await run("quiz-nivel", () => runKvQuiz(ctx));
  const kit = await run("kit-diaria", () => runKit(ctx, "KIT_API_KEY"));
  await run("kit-cursos", () => runKit(ctx, "KIT_CURSOS_API_KEY"));
  const brevoClarice = await run("brevo-clarice", () => runBrevo(ctx, "BREVO_CLARICE_API_KEY"));
  await run("brevo-diaria", () => runBrevo(ctx, "BREVO_DIARIA_API_KEY"));
  await run("beehiiv", () => runBeehiiv(ctx));
  await run("kv-tokens", () => runKvTokens(ctx));
  await run("kv-poll", () => runKvPoll(ctx));
  await run("kv-formulario", () => runKvForm(ctx));
  await run("meta-publicos", () => runMetaPublicos(ctx));

  // Depois de todo cancelamento no Kit, que dispara o webhook com o e-mail.
  await run("kv-kit-events", () => runKvKitEvents(ctx, kit.status === "ok" || kit.status === "nada", startedAt));

  // Dos stores locais saem variantes e ids: só são limpos se nenhum remoto
  // falhou nem ficou sem verificação (um `conferir` não segura).
  if (execute && bad > badBeforeRemote) {
    for (const id of ["store-clarice", "store-diaria", "arquivos-data"]) {
      report(id, { status: "nao_verificado", detail: "não executado: há falha remota; resolver e rodar de novo" });
    }
  } else {
    const inBrevoClarice = "found" in brevoClarice && brevoClarice.found === true;
    await run("store-clarice", () => runClariceStore(dataDir, subject, { execute, inBrevoClarice }));
    await run("store-diaria", () => runDiariaStore(dataDir, subject, execute));
    await run("arquivos-data", () => runDataFiles(dataDir, subject, execute));
  }
  const runLog = await run("run-log", () => runRunLog(dataDir, subject, execute));

  for (const spec of LGPD_STORES.filter((s) => s.action === "reter" && s.id !== "run-log")) {
    await run(spec.id, () => {
      const files = findRetained(dataDir, subject, spec.id, progress);
      const where = files > 0 ? `; aparece em ${files} arquivo(s)` : "";
      return { status: "retido", detail: `${storeSpec(spec.id).where}: ${spec.reason}${where}`, found: files > 0 };
    });
  }
  if (execute) await run("varredura", () => runResidual(dataDir, subject, progress));

  // Sem a descoberta inteira o dry-run não viu o que a execução vai apagar.
  if (!execute && receipt && problems.length === 0) writeFileSync(receipt, "", { mode: 0o600 });
  // #16499: a CI regrava o relatório de cupons sem o registro; só o metadata na Stripe tira o e-mail dele.
  log(`Passo manual na Stripe (o comando não consulta): se a pessoa for cliente, acrescentar o metadata ${LGPD_FORGOTTEN_METADATA_KEY} no cliente dela.`);
  if (bad > 0) {
    log(`INCOMPLETO: ${bad} item(ns) falharam ou não foram verificados.`);
    return 1;
  }
  // Antes do `conferir`: arquivo fechado não prova que o endereço existe.
  if (!found) {
    log("NENHUM store consultado tem este endereço: conferir se foi digitado certo.");
    // #16499: a pessoa pode existir só onde o comando não procura.
    const unchecked = UNCHECKED_STORES.map((id) => storeSpec(id).where).join("; ");
    log(`Não consultados, a pessoa pode estar só lá (conferir antes de responder que não há dados): ${unchecked}; Gmail; registros de venda no KV ainda não espelhados em data/hotmart.`);
    if (manual > 0) log("Há ainda o que abrir à mão nas linhas [conferir] acima.");
    return 3;
  }
  if (manual > 0) {
    log(`${execute ? "TRATADO" : "SIMULAÇÃO, nada foi alterado"}; falta conferir à mão o que está nas linhas [conferir].`);
    return 4;
  }
  log(execute ? "concluído." : "simulação concluída; nada foi alterado.");
  return 0;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "lgpd-forget.ts", ["execute"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    () => {
      // A mensagem de um erro inesperado pode levar o endereço: não é impressa.
      console.error("erro inesperado antes do relatório; nada a concluir.");
      process.exit(1);
    },
  );
}

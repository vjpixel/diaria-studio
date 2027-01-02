/**
 * Grava o voto da pergunta de frequência no assinante do Kit (#16510, decisão
 * de 27/12/2026). Não altera edição nem envio.
 *
 *   npx tsx scripts/pergunta-frequencia-gravar-kit.ts [--push] [--seguir-sem-votante]
 *
 * Sem `--push` é ensaio (só leitura). Os votos vêm da mesma coleta de
 * `pergunta-frequencia-resultado.ts`; indefinido fica com o campo vazio. A
 * listagem do Kit serve `fields` defasado, então votante e indefinido são lidos
 * por ID antes de gravar ou limpar (#18224, #18233). Depois relê cada um e compara
 * o total por opção com a apuração: diferença sai com exit 1. A saída tem só
 * contagens.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, hasFlag, isMainModule, refuseDryRun, type CliSpec } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { kitFetch } from "./lib/kit-client.ts";
import { resolveKitConfig } from "./lib/kit-config.ts";
import { getSubscriberById, listAllKitSubscribers, updateSubscriberFields } from "./lib/kit-subscribers.ts";
import { fetchKitCustomFieldKeys } from "./lib/kit-worker-custom-fields-guard.ts";
import { splitForgotten, type ForgetGuard, loadForgetGuard } from "./lib/lgpd-forget-ledger.ts";
import { FREQUENCIA_OPCOES, type PerguntaFrequenciaConfig } from "./lib/pergunta-frequencia.ts";
import { votoPorPessoa, type Voto } from "./lib/pergunta-frequencia-resultado.ts";
import { coletarVotos, realDeps } from "./pergunta-frequencia-resultado.ts";

export const FREQUENCIA_KIT_FIELD = "frequencia_preferida";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KIT_MIN_INTERVAL_MS = 600;

const CLI_SPEC: CliSpec = {
  script: "scripts/pergunta-frequencia-gravar-kit.ts",
  booleans: ["push", "dry-run", "seguir-sem-votante"],
  errorExit: 2,
  usage: [
    "uso: npx tsx scripts/pergunta-frequencia-gravar-kit.ts [--push | --dry-run] [--seguir-sem-votante]",
    "",
    `Sem --push só lê e conta. Com --push grava o campo ${FREQUENCIA_KIT_FIELD} no Kit e confere por releitura.`,
  ].join("\n"),
};

export interface AssinanteKit {
  id: number;
  email_address: string;
  fields?: Record<string, string | null>;
}

export interface Plano {
  /** Apurados com opção (inclui quem não está mais no Kit). */
  apurado: Record<string, number>;
  /** Um por assinante com opção; a leitura por ID decide se há o que gravar (#18233). */
  votantes: { id: number; valor: string }[];
  /** Todos os indefinidos que o Kit lista; a leitura por ID decide se há o que esvaziar (#18224). */
  limpar: number[];
  /** Votantes com opção que o Kit não lista (apagados) ou que pediram exclusão. */
  foraDoKit: Record<string, number>;
  /** Campo preenchido em quem não aparece na apuração. */
  sobras: number;
}

const porOpcao = (): Record<string, number> => Object.fromEntries(FREQUENCIA_OPCOES.map((o) => [o.slug, 0]));

export function planejarGravacao(
  votos: ReadonlyMap<string, Voto>,
  assinantes: readonly AssinanteKit[],
  loadGuard: () => ForgetGuard = loadForgetGuard,
): Plano {
  const plano: Plano = { apurado: porOpcao(), votantes: [], limpar: [], foraDoKit: porOpcao(), sobras: 0 };
  const porEmail = new Map(
    splitForgotten(assinantes, (a) => a.email_address, loadGuard).kept.map((a) => [a.email_address.trim().toLowerCase(), a]),
  );
  for (const [email, voto] of votos) {
    if (voto !== "indefinido") plano.apurado[voto]++;
    const a = porEmail.get(email);
    if (voto === "indefinido") {
      if (a) plano.limpar.push(a.id);
    } else if (!a) plano.foraDoKit[voto]++;
    else plano.votantes.push({ id: a.id, valor: voto });
  }
  for (const [email, a] of porEmail) {
    if (!votos.has(email) && (a.fields?.[FREQUENCIA_KIT_FIELD] ?? "").trim()) plano.sobras++;
  }
  return plano;
}

export interface GravacaoDeps {
  patch: (id: number, valor: string) => Promise<void>;
  /** Valor do campo lido por ID. */
  ler: (id: number) => Promise<string>;
}

/** Grava o plano e relê; `conferido` conta o que o Kit devolveu por opção. */
export async function gravarEConferir(plano: Plano, deps: GravacaoDeps) {
  let gravados = 0;
  for (const v of plano.votantes) {
    if ((await deps.ler(v.id)) === v.valor) continue;
    await deps.patch(v.id, v.valor);
    gravados++;
  }
  const limpos: number[] = [];
  for (const id of plano.limpar) {
    if (!(await deps.ler(id))) continue;
    await deps.patch(id, "");
    limpos.push(id);
  }
  const conferido = porOpcao();
  let divergentes = 0;
  for (const v of plano.votantes) {
    const lido = await deps.ler(v.id);
    if (lido === v.valor) conferido[v.valor]++;
    else divergentes++;
  }
  for (const id of limpos) if (await deps.ler(id)) divergentes++;
  const confere =
    divergentes === 0 &&
    plano.sobras === 0 &&
    Object.keys(plano.apurado).every((k) => conferido[k] === plano.apurado[k]);
  return { conferido, divergentes, gravados, limpos: limpos.length, confere };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  loadProjectEnv();
  const kit = resolveKitConfig();
  if (!kit.ok) throw new Error(kit.reason);
  const platform = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")) as {
    pergunta_frequencia?: PerguntaFrequenciaConfig;
    publishing?: { newsletter?: { test_email?: string } };
  };
  const config = platform.pergunta_frequencia;
  if (!config?.first_edition) throw new Error("platform.config.json sem pergunta_frequencia.first_edition");

  const { broadcasts, avisos } = await coletarVotos(config.first_edition, realDeps(platform.publishing?.newsletter?.test_email), {
    editions: config.editions,
    seguirSemVotante: hasFlag(argv, "seguir-sem-votante"),
  });
  for (const a of avisos) console.log(`AVISO: ${a}`);
  const plano = planejarGravacao(votoPorPessoa(broadcasts), await listAllKitSubscribers(kit.config, { status: "all" }));
  console.log(`apurado: ${JSON.stringify(plano.apurado)}`);
  console.log(
    `votantes no Kit (--push lê por ID e grava): ${plano.votantes.length} | indefinidos no Kit (--push lê por ID e limpa): ${plano.limpar.length} | ` +
      `fora do Kit: ${JSON.stringify(plano.foraDoKit)} | campo preenchido sem voto: ${plano.sobras}`,
  );

  const existe = (await fetchKitCustomFieldKeys((p) => kitFetch(p, { config: kit.config }))).includes(FREQUENCIA_KIT_FIELD);
  if (!hasFlag(argv, "push")) {
    console.log(`ensaio: nada gravado (campo ${FREQUENCIA_KIT_FIELD} ${existe ? "existe" : "ainda não existe"}).`);
    return;
  }
  if (!existe) {
    await kitFetch("/custom_fields", { method: "POST", body: { label: FREQUENCIA_KIT_FIELD }, config: kit.config });
    // Sem o campo o PATCH é descartado com 2xx (#9663).
    const keys = await fetchKitCustomFieldKeys((p) => kitFetch(p, { config: kit.config }));
    if (!keys.includes(FREQUENCIA_KIT_FIELD)) throw new Error(`campo ${FREQUENCIA_KIT_FIELD} não apareceu após a criação`);
  }
  const pausa = () => new Promise((r) => setTimeout(r, KIT_MIN_INTERVAL_MS));
  const r = await gravarEConferir(plano, {
    patch: async (id, valor) => {
      await pausa();
      await updateSubscriberFields(id, { [FREQUENCIA_KIT_FIELD]: valor }, kit.config);
    },
    ler: async (id) => {
      await pausa();
      return ((await getSubscriberById(id, kit.config)).fields?.[FREQUENCIA_KIT_FIELD] ?? "").trim();
    },
  });
  console.log(`lido no Kit: ${JSON.stringify(r.conferido)} | gravados: ${r.gravados} | limpos: ${r.limpos} | divergentes: ${r.divergentes}`);
  console.log(
    r.confere
      ? "confere com a apuração."
      : "NÃO confere com a apuração: ver divergentes, fora do Kit e campo preenchido sem voto (contagens acima).",
  );
  if (!r.confere) process.exitCode = 1;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "pergunta-frequencia-gravar-kit.ts", ["push"])) {
  process.exit(2); // #17730
}
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`[pergunta-frequencia-gravar-kit] erro: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}

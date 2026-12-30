/**
 * list-convite-aula.ts (#16509)
 *
 * Lista quem recebe o convite para assinar a diar.ia.br entre os inscritos da
 * aula, com quantos saíram por motivo. SÓ LEITURA: não envia, não cria
 * broadcast, não marca ninguém. Rodar no dia do envio, logo antes dele.
 *
 * Uso:
 *   npx tsx scripts/list-convite-aula.ts                       # só contagens (ensaio)
 *   npx tsx scripts/list-convite-aula.ts --out data/convite-aula/1712.json
 *   npx tsx scripts/list-convite-aula.ts --turma 2027-01-14 \
 *     --onda-anterior data/convite-aula/1712.json --out data/convite-aula/1401.json
 *
 *   --help      mostra o uso e sai 0.
 *   --turma T   `sem-campo` (default, aula de 17/12) ou AAAA-MM-DD.
 *   --out PATH  grava a lista (dado pessoal): `data/` ou fora do repo.
 *   --onda-anterior PATH  lista gravada por `--out` numa onda já enviada; quem
 *               está nela sai, contado em `excluidos["ja-convidado"]` (#17288).
 *               Repetível. Não pode ser o mesmo arquivo do `--out`.
 *
 * A tela mostra só contagens. Precisa de `KIT_API_KEY`, `KIT_CURSOS_API_KEY`,
 * `BREVO_DIARIA_API_KEY` e de `data/` (registro de pedidos de exclusão e
 * `beehiiv-backup/`).
 *
 * Exit: 0 ok; 1 falha (nenhuma lista é gravada); 2 argumento inválido.
 */

import "dotenv/config";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { brevoGet } from "./lib/brevo-client.ts";
import { findUnknownFlags, isMainModule } from "./lib/cli-args.ts";
import { parseApoioGateEditorEmails } from "./lib/apoio-gate-editor-emails.ts";
import {
  excluirJaConvidados,
  lerContatosBrevo,
  lerKitDiaria,
  lerOndaAnterior,
  lerSnapshotBeehiiv,
  linkAssinatura,
  montarConvite,
  resumo,
  type Fontes,
  type PaginaKit,
} from "./lib/convite-aula.ts";
import { EDITOR_SEED_EMAILS } from "./lib/editor-copy.ts";
import { fetchKitCursosInscritos, resolveInscritosOutPath } from "./lib/kit-cursos-inscritos.ts";
import { ehTurmaValida, loadKitCursosConfig, resolveKitCursosApiKey, TURMA_SEM_CAMPO } from "./lib/kit-cursos-utm.ts";
import { kitFetch } from "./lib/kit-client.ts";
import { listAllKitSubscribers } from "./lib/kit-subscribers.ts";
import { defaultForgetLedgerPath, loadForgetGuard } from "./lib/lgpd-forget-ledger.ts";
import { listTransactionalBlocks } from "./sync-brevo-transactional-unsubs-to-kit.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface Args {
  turma: string;
  out?: string;
  ondasAnteriores?: string[];
}

/** @pure */
export function parseArgsConvite(argv: string[]): Args {
  const unknown = findUnknownFlags(argv, ["turma", "out", "onda-anterior"]);
  if (unknown.length > 0) throw new Error(`flag desconhecida: ${unknown.join(", ")}`);
  const out: Args = { turma: TURMA_SEM_CAMPO };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (flag !== "--turma" && flag !== "--out" && flag !== "--onda-anterior") throw new Error(`argumento inesperado na posição ${i + 1}`);
    const v = inline ?? argv[++i];
    if (!v || v.startsWith("--")) throw new Error(`${flag} exige um valor`);
    if (flag === "--out") out.out = v;
    else if (flag === "--onda-anterior") (out.ondasAnteriores ??= []).push(v);
    else if (ehTurmaValida(v)) out.turma = v;
    else throw new Error(`--turma deve ser AAAA-MM-DD ou ${TURMA_SEM_CAMPO}`);
  }
  return out;
}

export async function coletarFontes(turma: string): Promise<Fontes> {
  const cfg = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
  const brevoCfg = cfg.brevo_diaria;
  if (!Number.isInteger(brevoCfg?.list_id)) throw new Error("platform.config.json → brevo_diaria.list_id ausente");
  const env = (nome: string): string => {
    const v = process.env[nome];
    if (!v) throw new Error(`${nome} não definida`);
    return v;
  };
  const brevoKey = env(brevoCfg.api_key_env);
  const cursos = resolveKitCursosApiKey(loadKitCursosConfig(), process.env);
  if (!cursos.ok) throw new Error(cursos.reason);
  if (!existsSync(resolve(ROOT, "data"))) throw new Error("data/ ausente: sem o registro de pedidos de exclusão");
  const ledger_existe = existsSync(defaultForgetLedgerPath());
  // Antes do aviso: registro sumido (sinal presente) lança aqui, com a mensagem própria.
  const guard = loadForgetGuard();
  if (!ledger_existe && guard.size === 0) {
    process.stderr.write("[list-convite-aula] AVISO: registro de pedidos de exclusão (LGPD) não existe; nenhum pedido aplicado\n");
  }
  const beehiiv = lerSnapshotBeehiiv(resolve(ROOT, "data", "beehiiv-backup"));

  const inscritos = (await fetchKitCursosInscritos({ turma })).inscritos;
  const kitKey = env("KIT_API_KEY");
  const diaria = await lerKitDiaria((path) => kitFetch<PaginaKit>(path, { config: { apiKey: kitKey } }));
  return {
    inscritos,
    kitCursos: await listAllKitSubscribers({ apiKey: cursos.apiKey }, { status: "all" }),
    kitDiaria: diaria.pessoas,
    kitDiariaTotalConferido: diaria.totalConferido,
    beehiiv,
    lgpd: { ledger_existe, pedidos_carregados: guard.size },
    brevo: await lerContatosBrevo((path) => brevoGet(brevoKey, path)),
    brevoBloqueados: await listTransactionalBlocks(brevoKey),
    listasDiaria: [brevoCfg.list_id, brevoCfg.semanal?.terca_list_id].filter((l): l is number => Number.isInteger(l)),
    equipe: [
      ...EDITOR_SEED_EMAILS,
      ...parseApoioGateEditorEmails(cfg),
      ...[brevoCfg.test_email, brevoCfg.reply_to, ...(brevoCfg.seed_deliberately_blacklisted ?? [])].filter(
        (e): e is string => typeof e === "string",
      ),
    ],
    esquecido: guard.isForgotten,
  };
}

/** Caminho real quando o arquivo existe (`data/` é symlink). */
const real = (p: string): string => (existsSync(p) ? realpathSync(p) : p);

export async function run(
  argv: string[],
  deps: {
    coletar?: (turma: string) => Promise<Fontes>;
    root?: string;
    now?: () => string;
    log?: (s: string) => void;
  } = {},
): Promise<number> {
  const log = deps.log ?? ((s: string) => process.stdout.write(`${s}\n`));
  if (argv.includes("--help")) {
    log("Uso: npx tsx scripts/list-convite-aula.ts [--turma T] [--out data/caminho.json] [--onda-anterior data/anterior.json]");
    return 0;
  }
  let args: Args;
  let outPath: string | null;
  let anteriores: string[];
  try {
    args = parseArgsConvite(argv);
    outPath = args.out !== undefined ? resolveInscritosOutPath(args.out, deps.root ?? ROOT) : null;
    anteriores = (args.ondasAnteriores ?? []).map((p) => resolve(deps.root ?? ROOT, p));
    // O --out é apagado antes da leitura: nunca pode ser a lista já enviada.
    if (outPath && anteriores.some((p) => real(p) === real(outPath!))) {
      throw new Error("--out não pode ser o mesmo arquivo de --onda-anterior");
    }
  } catch (e) {
    process.stderr.write(`[list-convite-aula] ${(e as Error).message}\n`);
    return 2;
  }
  try {
    // Lista de uma execução anterior não pode sobreviver a uma checagem que falhou.
    if (outPath) rmSync(outPath, { force: true });
    // Antes das APIs: lista anterior ruim falha sem gastar leitura nenhuma.
    const jaConvidados = anteriores.flatMap(lerOndaAnterior);
    const todos = montarConvite(await (deps.coletar ?? coletarFontes)(args.turma));
    const r = anteriores.length > 0 ? excluirJaConvidados(todos, jaConvidados) : todos;
    const link = linkAssinatura(args.turma);
    const gerado_em = (deps.now ?? (() => new Date().toISOString()))();
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify({ gerado_em, turma: args.turma, link, ...r }, null, 2) + "\n");
    }
    log(JSON.stringify({ gerado_em, turma: args.turma, link, ...resumo(r), lista: outPath ?? "não gravada (sem --out)" }, null, 2));
    return 0;
  } catch (e) {
    process.stderr.write(`[list-convite-aula] ERRO: ${(e as Error).message}\n`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) {
  run(process.argv.slice(2)).then((code) => {
    // #9911: exitCode, não process.exit.
    process.exitCode = code;
  });
}

/**
 * scripts/aula-delegue/inscritos.ts (#15346, #15447)
 *
 * Atualiza a lista de inscritos de uma aula (#16346): lê o form da aula no Kit
 * dos cursos (reusa `fetchKitCursosInscritos`, #15273), marca quem está no
 * grupo do WhatsApp (mapa em `data/`, fora do git) e grava, em
 * `data/aula-delegue/`, o snapshot que a página do Studio lê
 * (`inscritos.json`, #15438), a página avulsa (`inscritos.html`) e o status
 * da atualização (`inscritos-status.json`). O núcleo é
 * `scripts/lib/aula-inscritos-atualizacao.ts`, o mesmo do botão "Atualizar
 * agora" do Studio.
 *
 * Uso (raiz do diaria-studio; a key vem do `.env`, sem Doppler):
 *   npm run inscritos
 *   npx tsx scripts/aula-delegue/inscritos.ts [flags]
 *
 *   --form ID        form do Kit dos cursos (default: o único de kit_cursos.utm_forms)
 *   --turma T        aula: AAAA-MM-DD ou sem-campo (17/12); default: a próxima
 *                    pelos produtos de data/anuncios/produtos.json. Cada turma tem
 *                    os seus arquivos (sufixo -AAAA-MM-DD; sem-campo sem sufixo)
 *   --grupo PATH     mapa do grupo do WhatsApp (default: data/aula-delegue/grupo-whatsapp.json)
 *   --sem-grupo      gera a página sem o mapa (todo mundo "fora do grupo")
 *   --template PATH  default: scripts/aula-delegue/template.html
 *   --out PATH       default: data/aula-delegue/inscritos.html (só data/ ou fora do repo: dado pessoal)
 *   --de-json PATH   usa um payload salvo de list-kit-cursos-inscritos.ts em vez da API
 *   --agendado       modo das tasks Diaria-Aula-Inscritos* (#15447): só roda até o
 *                    teste.fim do produto da aula em data/anuncios/produtos.json;
 *                    depois dele sai 0 sem chamar a API; sem data de fim, sai 1
 *
 * Falha (Kit fora, key vencida, mapa inválido) não apaga a última página boa:
 * o erro vai para o status e para o run-log.
 *
 * Exit: 0 ok (ou pulado: outra atualização em andamento, aula encerrada);
 * 1 erro (key, API, arquivo, sem data de fim no --agendado); 2 argumento inválido.
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule, refuseDryRunEntrypoint } from "../lib/cli-args.ts";
import { loadProjectEnv } from "../lib/env-loader.ts";
import { parseInscritosArgs, type InscritosArgs } from "../lib/aula-delegue.ts";
import { loadAnunciosConfig } from "../lib/anuncios-produtos-config.ts";
import { loadKitCursosConfig, type KitCursosConfig } from "../lib/kit-cursos-utm.ts";
import { pickForm } from "../lib/kit-cursos-inscritos.ts";
import {
  atualizarInscritos,
  aulaAtual,
  carregarGrupo,
  decidirAgendado,
  hojeBrt,
  resolverFimDaAula,
  textoOutrasTurmas,
  type AtualizarInscritosOpts,
  type DecisaoAgendado,
  type ResultadoAtualizacao,
} from "../lib/aula-inscritos-atualizacao.ts";
refuseDryRunEntrypoint(import.meta.url, "aula-delegue/inscritos.ts"); // #17821

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Lê o mapa do grupo. Ausente sem `--sem-grupo` é erro: a página diria que ninguém entrou. */
export function loadGrupo(args: Pick<InscritosArgs, "grupo" | "semGrupo">, root = ROOT): Record<string, boolean> {
  return carregarGrupo(root, args);
}

/** Decide se a rodada agendada chama a API (data de fim da aula). */
export function decidirRodadaAgendada(
  args: Pick<InscritosArgs, "formId" | "turma">,
  root = ROOT,
  agora: Date = new Date(),
  loadConfig: () => KitCursosConfig = () => loadKitCursosConfig(resolve(root, "platform.config.json")),
): DecisaoAgendado {
  const form = pickForm(loadConfig(), args.formId);
  const config = loadAnunciosConfig(root).config;
  const fim = args.turma ? resolverFimDaAula(config, form.id, args.turma) : aulaAtual(config, form.id, hojeBrt(agora)).fim;
  return decidirAgendado(fim, hojeBrt(agora), form.id);
}

/**
 * Roda a atualização. Lança quando ela falha (o CLI sai 1); `pulado` volta
 * normalmente com a nota.
 */
export async function runInscritos(
  args: InscritosArgs,
  root = ROOT,
  extra: Pick<AtualizarInscritosOpts, "buscar" | "registrar" | "agora"> = {},
): Promise<ResultadoAtualizacao> {
  const r = await atualizarInscritos({
    root,
    origem: args.agendado ? "agendado" : "terminal",
    formId: args.formId,
    turma: args.turma,
    grupo: args.grupo,
    semGrupo: args.semGrupo,
    template: args.template,
    out: args.out,
    deJson: args.deJson,
    ...extra,
  });
  if (r.estado === "falhou") throw new Error(r.erro);
  if (r.estado === "pulado") {
    process.stderr.write(`[aula-delegue/inscritos] ${r.nota}\n`);
    return r;
  }
  if (r.orfas.length) {
    process.stderr.write(`[aula-delegue/inscritos] AVISO: ${r.orfas.length} chave(s) do mapa do grupo não casam com nenhum inscrito: ${r.orfas.join(", ")}\n`);
  }
  process.stderr.write(`[aula-delegue/inscritos] ${r.total} inscritos, ${r.noGrupo} no grupo → ${r.outPath}\n`);
  if (r.deOutrasTurmas > 0) process.stderr.write(`[aula-delegue/inscritos] ${textoOutrasTurmas(r.deOutrasTurmas)}\n`);
  return r;
}

async function main(): Promise<void> {
  let args: InscritosArgs;
  try {
    args = parseInscritosArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[aula-delegue/inscritos] ${(e as Error).message}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(
      "Uso: npm run inscritos -- [--form ID] [--turma T] [--grupo PATH | --sem-grupo] [--template PATH] [--out PATH] [--de-json PATH] [--agendado]\n",
    );
    return;
  }
  loadProjectEnv();
  if (args.agendado) {
    const d = decidirRodadaAgendada(args);
    if (!d.rodar) {
      if (d.motivo === "encerrada") {
        process.stderr.write(`[aula-delegue/inscritos] SKIP: ${d.mensagem}\n`);
        return;
      }
      throw new Error(d.mensagem);
    }
  }
  await runInscritos(args);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[aula-delegue/inscritos] ERRO: ${(err as Error).message ?? String(err)}\n`);
    process.exitCode = 1;
  });
}

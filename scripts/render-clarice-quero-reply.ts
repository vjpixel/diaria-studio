/**
 * #14765: imprime em JSON os dois corpos da confirmação do "quero" da Clarice
 * (`body` em texto puro e `htmlBody`), prontos para o `create_draft` do Gmail.
 * Não toca o Gmail nem a rede: só lê o template aprovado.
 *
 * Uso:
 *   npx tsx scripts/render-clarice-quero-reply.ts --in {passada.json} --thread-id {id}
 *   npx tsx scripts/render-clarice-quero-reply.ts --name Ana   # só à mão
 *   npx tsx scripts/render-clarice-quero-reply.ts            # sem nome: "Olá!"
 *
 * Saída: `{ "body": "...", "htmlBody": "...", "firstName": "Ana" }`.
 * O nome do remetente é lido do arquivo da passada (#16423), nunca passado na
 * linha de comando.
 *
 * Sai 2 em argumento inválido, thread ausente da passada, template ilegível ou
 * sobra de sintaxe Markdown.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs, isMainModule } from "./lib/cli-args.ts";
import { renderClariceQueroReply } from "./lib/clarice-quero-reply-render.ts";
import { readCapturedSender } from "./lib/captured-reply-lookup.ts";

export const CLARICE_QUERO_TEMPLATE_PATH = "context/templates/clarice-quero-reply.md";

function main(): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { values, flags } = parseCliArgs(process.argv.slice(2));
  const inArg = values["in"];
  const threadId = values["thread-id"];
  const name = typeof values["name"] === "string" ? values["name"] : undefined;
  try {
    if (flags.has("in") || flags.has("thread-id")) throw new Error("--in e --thread-id exigem valor");
    if ("display-from" in values) throw new Error("--display-from saiu (#16423): use --in e --thread-id");
    if ((inArg === undefined) !== (threadId === undefined)) throw new Error("--in e --thread-id andam juntos");
    const displayFrom = inArg !== undefined ? readCapturedSender(resolve(ROOT, inArg), threadId!).from : undefined;
    const template = readFileSync(resolve(ROOT, CLARICE_QUERO_TEMPLATE_PATH), "utf8");
    console.log(JSON.stringify(renderClariceQueroReply(template, { displayFrom, name }), null, 2));
  } catch (err) {
    console.error(`render-clarice-quero-reply: ${(err as Error).message}`);
    process.exit(2);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}

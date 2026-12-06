/**
 * #14765: imprime em JSON os dois corpos da confirmação do "quero" da Clarice
 * (`body` em texto puro e `htmlBody`), prontos para o `create_draft` do Gmail.
 * Não toca o Gmail nem a rede: só lê o template aprovado.
 *
 * Uso:
 *   npx tsx scripts/render-clarice-quero-reply.ts --display-from "Ana Souza <ana@x.com>"
 *   npx tsx scripts/render-clarice-quero-reply.ts --name Ana
 *   npx tsx scripts/render-clarice-quero-reply.ts            # sem nome: "Olá!"
 *
 * Saída: `{ "body": "...", "htmlBody": "...", "firstName": "Ana" }`.
 * Sai 2 se o template não puder ser lido ou se sobrar sintaxe Markdown.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs, isMainModule } from "./lib/cli-args.ts";
import { renderClariceQueroReply } from "./lib/clarice-quero-reply-render.ts";

export const CLARICE_QUERO_TEMPLATE_PATH = "context/templates/clarice-quero-reply.md";

function main(): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { values } = parseCliArgs(process.argv.slice(2));
  const displayFrom = typeof values["display-from"] === "string" ? values["display-from"] : undefined;
  const name = typeof values["name"] === "string" ? values["name"] : undefined;
  try {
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

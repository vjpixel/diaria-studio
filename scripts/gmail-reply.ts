#!/usr/bin/env tsx
/**
 * gmail-reply.ts (#16663) — responde uma conversa do Gmail pelo alias, sem Chrome.
 *
 * Uso:
 *   npx tsx scripts/gmail-reply.ts --message-id ID --body-file resposta.txt --from ALIAS
 *     cria o RASCUNHO, relê e confere. Não envia.
 *   ... --send --draft-id ID_DO_RASCUNHO
 *     envia o rascunho revisado (nunca cria outro) e confere nos Enviados que saiu uma vez,
 *     pelo alias.
 *
 * `ALIAS` é o remetente (o alias do editor em diar.ia.br). `ID` é o id da mensagem recebida na API do Gmail (o mesmo que o conector
 * mostra). O arquivo é texto puro.
 *
 * Exit: 0 ok; 1 recusado ou falhou, nada enviado; 2 uso; 3 saiu ou pode ter
 * saído: conferir no Gmail antes de repetir.
 *
 * @uso-manual: responder conversa do Gmail pelo alias
 */

import { readFileSync } from "node:fs";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { GmailReplyError, replyInThread, type ReplyDeps } from "./lib/gmail-reply.ts";
import { gFetch } from "./lib/google-auth.ts";
refuseDryRunEntrypoint(import.meta.url, "gmail-reply.ts"); // #17821

const USAGE = "uso: npx tsx scripts/gmail-reply.ts --message-id ID --body-file ARQUIVO --from EMAIL [--send --draft-id ID]";

export async function main(argv: string[], deps: ReplyDeps = { fetch: gFetch }): Promise<number> {
  // Flag desconhecida é erro: um `--sent`/`--send=true` não pode passar calado.
  const known = ["--message-id", "--body-file", "--from", "--draft-id"];
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--send") continue;
    const value = argv[i + 1];
    if (!known.includes(argv[i]) || value === undefined || value.startsWith("--")) {
      console.error(USAGE);
      return 2;
    }
    values[argv[i]] = value;
    i++;
  }
  const send = argv.includes("--send");
  // `--draft-id` e `--send` andam juntos.
  if (!values["--message-id"] || !values["--body-file"] || !values["--from"] || send !== !!values["--draft-id"]) {
    console.error(USAGE);
    return 2;
  }
  try {
    const result = await replyInThread(
      {
        messageId: values["--message-id"],
        body: readFileSync(values["--body-file"], "utf-8"),
        from: values["--from"],
        send,
        draftId: values["--draft-id"],
      },
      deps,
    );
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } catch (e) {
    console.error(`[gmail-reply] ${(e as Error).message}`);
    return e instanceof GmailReplyError && e.maybeSent ? 3 : 1;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}

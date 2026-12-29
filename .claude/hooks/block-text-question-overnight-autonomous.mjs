// Stop hook — na fase autônoma do `/diaria-overnight`, devolve UMA vez o turno
// cuja última mensagem faz pergunta ou pede retorno ao editor (#16629). O guard
// do #4450 só vê a ferramenta `AskUserQuestion`; na rodada 261222c as perguntas
// saíram em texto, nas mensagens de andamento (reincidência da #7886).
//
// Contrato (https://code.claude.com/docs/en/hooks#stop, 23/12/2026): o input
// traz `last_assistant_message` e `stop_hook_active` (`true` quando o turno já
// continua por um hook de Stop); `{"decision":"block","reason":...}` devolve o
// turno. Só a mensagem final é lida: texto no meio do turno não é visto.
//
// Não vale quando o editor escreveu no turno. O que distingue no transcript
// (formato observado no Claude Code 2.1.354, não documentado): mensagem do
// editor é entrada `user` (ou anexo `queued_command`) com `origin.kind:
// "human"`; notificação traz `task-notification` ou `peer`; o fim do turno
// anterior é `system` `turn_duration`/`stop_hook_summary`. Slash command não
// conta como mensagem a responder.
//
// Falha do hook, stop_hook_active ou outra sessão = comportamento atual.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { logHookBlock } from "./lib/hook-block-log.mjs";
import { isOwnAutonomousRound } from "./lib/overnight-autonomous-session.mjs";
import { warnHookFailure } from "./lib/hook-failure-warning.mjs";

const TAIL_BYTES = 4 * 1024 * 1024;

/** Tira o que não é fala ao editor: código, citação, título, tabela, link, "É IA?". */
export function stripNonSpeech(text) {
  return String(text)
    .replace(/^[ \t]*(```|~~~)[\s\S]*?(^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, " ")
    .replace(/`[^`\n]*`/g, " ")
    // Título exige espaço depois do `#`: linha que começa com "#16384" é fala.
    .replace(/^[ \t]*(?:>|\||#{1,6}[ \t]).*$/gm, " ")
    .replace(/^[ \t]*\*\*(Por que|O que|Como|Quando|Onde|Qual)\b[^*\n]*\*\*:?[ \t]*$/gm, " ")
    .replace(/\[[^\]\n]*\]\([^)\n]*\)/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/"[^"\n]*"|“[^”\n]*”|«[^»\n]*»/g, " ")
    .replace(/É\s+IA\?/gi, " ");
}

const REQUEST_PATTERNS = [
  /\?(?=$|[\s)\]*_.,;:!—])/m,
  /(?<!\p{L})me (avise|diga|confirme|responda|conte|informe|mande|passe|envie|fale)(?!\p{L})/iu,
  /(?<!\p{L})(basta|é só) (você )?(me )?(dizer|avisar|responder|falar)(?!\p{L})/iu,
  // "me avisa" coloquial só em início de oração: "essa sessão me avisa" é relato.
  /(^|[.:;!,—(]\s*|\*\*\s*|(?<!\p{L})(então|aí|só|depois) )me (avisa|diz|fala)(?!\p{L})/imu,
  /(?<!\p{L})fico no aguardo(?!\p{L})/iu,
  /(?<!\p{L})(deixo|fica) ((a )?(escolha|decisão) (com você|para você|pra você|a seu critério)|com você a (escolha|decisão))(?!\p{L})/iu,
  /(?<!\p{L})você (decide|escolhe)(?!\p{L})/iu,
  /(?<!\p{L})se (você )?(concordar|preferir|quiser)(?!\p{L})[^.;!\n]*(?<!\p{L})(responda|diga|avise|fale|confirme|peça)(?!\p{L})/iu,
  /(^|[.:;]\s+|\*\*)(responda|confirme|decida)(?!\p{L})/imu,
  /(?<!\p{L})(aguardo|aguardando|espero|esperando|preciso|precisamos) (d[ea] |pel[ao] |a |o )?(sua|seu) (resposta|retorno|decisão|confirmação|aprovação|ok|aval)(?!\p{L})/iu,
  /(?<!\p{L})preciso que você (me )?(confirme|decida|responda|aprove|escolha|libere|diga)(?!\p{L})/iu,
];

/** Trecho (linha) que pergunta ou pede retorno, ou `null`. */
export function findEditorRequest(message) {
  const speech = stripNonSpeech(message ?? "");
  for (const pattern of REQUEST_PATTERNS) {
    const match = pattern.exec(speech);
    if (!match) continue;
    const start = speech.lastIndexOf("\n", match.index) + 1;
    const from = Math.max(start, match.index - 80);
    return speech.slice(from, match.index + 60).split("\n")[0].trim();
  }
  return null;
}

function entryText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block?.type === "text" ? block.text : "")).join(" ");
}

/** O editor escreveu no turno corrente? `entries` na ordem do transcript. */
export function editorWroteThisTurn(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || entry.isSidechain) continue;
    if (entry.type === "system" && ["turn_duration", "stop_hook_summary"].includes(entry.subtype)) return false;
    const queued = entry.type === "attachment" && entry.attachment?.type === "queued_command";
    if (entry.type !== "user" && !queued) continue;
    const kind = queued ? entry.attachment.origin?.kind : entry.origin?.kind;
    if (kind === "human") {
      const text = queued ? entryText(entry.attachment.prompt) : entryText(entry.message?.content);
      if (!/^\s*<command-(message|name)>/.test(text)) return true;
    } else if (!queued && (kind === "task-notification" || kind === "peer")) {
      return false;
    }
  }
  return false;
}

/** Entradas do fim do transcript; `[]` se ausente ou ilegível. */
export function readTranscriptTail(path, maxBytes = TAIL_BYTES) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const entries = [];
    for (const line of buffer.toString("utf8").split("\n")) {
      try {
        entries.push(JSON.parse(line));
      } catch {
        // linha cortada pelo início da janela ou vazia
      }
    }
    return entries;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function buildReason(excerpt) {
  return (
    "Rodada overnight em fase autônoma: o editor não está esperando, e a Regra 1 vale também para texto " +
    `(#16629). Sua última mensagem pergunta ou pede retorno: «${excerpt}». Reescreva como informação: o que ` +
    "foi decidido e a premissa. O que depender do editor vai para um comentário na issue e para a lista " +
    "única do relatório. Depois siga a rodada."
  );
}

/** Saída do hook para o payload, ou `null` (o turno encerra). */
export function decide(payload, options) {
  if (!payload || payload.stop_hook_active) return null;
  if (!isOwnAutonomousRound(payload.session_id, options)) return null;
  const excerpt = findEditorRequest(payload.last_assistant_message);
  if (!excerpt) return null;
  if (editorWroteThisTurn(readTranscriptTail(payload.transcript_path))) return null;
  return { decision: "block", reason: buildReason(excerpt) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => {
    try {
      const output = decide(JSON.parse(data || "{}"));
      if (output) {
        process.stdout.write(JSON.stringify(output));
        logHookBlock("block-text-question-overnight-autonomous", output.reason);
      }
    } catch (err) {
      // Falha do hook = comportamento atual, com aviso (#17625).
      warnHookFailure("block-text-question-overnight-autonomous", err, { effect: "a mensagem final não foi conferida" });
    }
  });
}

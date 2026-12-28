/**
 * Parse de um arquivo TS/JS com o TypeScript 7 (#17372).
 *
 * No 7 o parser roda no binário nativo, num processo filho: subido na 1ª
 * chamada, reaproveitado nas seguintes e morto na saída do Node. A AST chega
 * serializada e é lida localmente, por isso o lease é solto na hora (sem isso
 * a varredura do repo acumularia um arquivo por chamada no filho).
 */
import { API } from "typescript/sync";
import type { ScriptKind, SourceFile } from "typescript/ast";

let api: API | undefined;

/** Sem `scriptKind`, vale a extensão de `fileName`. Os nós já vêm com `parent`. */
export function parseSource(fileName: string, text: string, scriptKind?: ScriptKind): SourceFile {
  api ??= new API();
  // O processo nativo descarta o BOM, e as posições deixariam de casar com o
  // `text` de quem chamou. O espaço preserva os offsets.
  const input = text.charCodeAt(0) === 0xfeff ? ` ${text.slice(1)}` : text;
  const lease = api.createSourceFile(fileName, input, { scriptKind });
  lease.dispose();
  return lease.sourceFile;
}

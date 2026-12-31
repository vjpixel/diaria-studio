// Leitura do registro do `agy` sobre o `generate_image` e a regra de "caminho
// dentro da execução", comuns a `scripts/antigravity-image.js` e
// `agy-generator-guard.ts` (#18053). Fica em `.js` porque o CLI roda em node puro.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Pasta de conversa no `brain/`; toda conversa vista tinha registro próprio. */
const CONVERSATION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const KNOWN_IMAGE_ARGS = ['AspectRatio', 'ImageName', 'ImagePaths', 'Prompt'];

export const agyBrainDir = (home) => path.join(home, '.gemini', 'antigravity-cli', 'brain');

/**
 * Argumentos de cada `generate_image` em todas as conversas, subagentes inclusive.
 * `problems`, na ordem em que apareceram: `brain_missing`, `conversation_without_log`,
 * `logs_dir_without_file` (pasta que não é conversa), `unreadable`, `empty`, `bad_line`.
 * O que cada um significa é decisão de quem chama. `lines` = linhas lidas.
 */
export function scanGeneratorLog(home) {
  const brain = agyBrainDir(home);
  const args = [];
  const problems = new Set();
  let lines = 0;
  let dirs = [];
  try { dirs = fs.readdirSync(brain); } catch { problems.add('brain_missing'); }
  for (const dir of dirs) {
    const logs = path.join(brain, dir, '.system_generated', 'logs');
    const file = path.join(logs, 'transcript_full.jsonl');
    if (!fs.existsSync(file)) {
      if (CONVERSATION_ID.test(dir)) problems.add('conversation_without_log');
      else if (fs.existsSync(logs)) problems.add('logs_dir_without_file');
      continue;
    }
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { problems.add('unreadable'); continue; }
    if (!text.trim()) problems.add('empty');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { problems.add('bad_line'); continue; }
      lines++;
      if (!Array.isArray(entry?.tool_calls)) continue;
      for (const call of entry.tool_calls) {
        if (call?.name === 'generate_image') args.push(call.args);
      }
    }
  }
  return { args, problems, lines };
}

/** `file:` vira caminho; `undefined` se a URI não tiver um. Outro valor volta como veio. */
export function localPath(file) {
  if (typeof file !== 'string' || !/^file:/i.test(file)) return file;
  try { return fileURLToPath(file); } catch { return undefined; }
}

/** Forma literal e forma resolvida: `/var` é link no macOS, e `TEMP` pode vir em nome 8.3 no Windows. */
export function pathForms(file, realpath = fs.realpathSync.native) {
  const forms = [path.resolve(file)];
  try { forms.push(realpath(file)); } catch { /* arquivo já não existe */ }
  return forms;
}

/**
 * `full` (absoluto) está dentro de uma das `dirs`, que são nossas. A forma literal
 * é comparada antes de qualquer `realpath`: resolver um caminho de fora (UNC vindo
 * do modelo) faria o nosso processo ir à rede. A forma resolvida também tem de cair
 * dentro, para um link que aponta para fora não passar; `missingOk` diz o que fazer
 * com o arquivo que não dá para resolver.
 */
export function isWithinDirs(full, dirs, { missingOk, realpath = fs.realpathSync.native }) {
  const roots = dirs.flatMap((dir) => pathForms(dir, realpath));
  const within = (form) => roots.some((root) => {
    const rel = path.relative(root, form);
    return rel !== '' && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
  });
  if (!within(path.resolve(full))) return false;
  try { return within(realpath(full)); } catch { return missingOk; }
}

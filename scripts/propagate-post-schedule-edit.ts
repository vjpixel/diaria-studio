#!/usr/bin/env npx tsx
/** #15973: correção pós-Etapa 6. Sem --apply-post-schedule-edit não executa nada. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule, parseArgs, refuseDryRun } from './lib/cli-args.ts';
import { loadProjectEnv } from './lib/env-loader.ts';
import { getBroadcast } from './lib/kit-client.ts';
import { updateBroadcast, KitCorruptedTextError } from './lib/kit-broadcasts.ts';
import { loadPlatformConfig, readPublishedState, renderKitPayload } from './publish-newsletter-kit.ts';
import { sitePageRepublishArgs } from './video-d1-link-watch.ts';

// #15990: `status` e `published_at` não são garantidos pela doc do Kit (GET singular).
type Snapshot = { send_at: string | null; published_at?: string | null; status?: string | null; content: string | null };
export interface PropagateDeps {
  get(): Promise<Snapshot>;
  update(body: { content?: string; send_at: string }): Promise<unknown>;
  render(): string;
  publishSite(): void;
  log(message: string): void;
  now(): number;
  /** Para a mensagem de erro com o comando de reagendamento. */
  editionDir: string;
}

// Estados que provam "não agendado / já saiu". `status` ausente ou de valor desconhecido
// não reprova sozinho (mesma premissa de `assessBroadcastStillDraft`, #10410): quem decide
// é `send_at` futuro.
const NOT_SCHEDULED_STATUSES = new Set(['draft', 'sent', 'completed', 'sending', 'failed', 'aborted', 'cancelled', 'canceled']);

/** Comando de reagendamento citado nas mensagens de erro. */
export function rescheduleCommand(editionDir: string, sendAt: string): string {
  return `npx tsx scripts/schedule-newsletter-kit.ts --edition-dir ${editionDir} --scheduled-at ${sendAt}`;
}

/** Tolera whitespace e o badge "Built with Kit" anexado pelo template do Kit. */
function contentConfirmed(actual: string | null, expected: string): boolean {
  if (actual == null) return false;
  const norm = (v: string) => v.replace(/\s+/g, ' ').trim();
  return norm(actual).includes(norm(expected));
}

export async function propagatePostScheduleEdit(apply: boolean, deps: PropagateDeps): Promise<void> {
  if (!apply) throw new Error('Requer --apply-post-schedule-edit: altera broadcast agendado e página pública.');
  const before = await deps.get();
  const sendAt = before.send_at;
  if ((before.status != null && NOT_SCHEDULED_STATUSES.has(before.status)) || !sendAt || !Number.isFinite(Date.parse(sendAt)) || Date.parse(sendAt) <= deps.now() + 300_000) {
    throw new Error('Broadcast precisa estar agendado (send_at futuro, a mais de 5 minutos do envio) e não enviado.');
  }
  const html = deps.render();
  if (!html.trim() || html.includes('{{IMG:')) throw new Error('HTML vazio ou imagens não resolvidas.');
  deps.log('HTML: regenerado a partir de 02-reviewed.md.');
  // Revalida após render: nunca usa scheduled_at do cache como autoridade.
  const current = await deps.get();
  if (current.send_at !== sendAt || current.status !== before.status || current.content !== before.content || Date.parse(sendAt) <= deps.now() + 300_000) {
    throw new Error('Broadcast mudou durante o render; nenhuma atualização enviada.');
  }
  const desagendado = (why: string) => new Error(
    `Kit: ${why}. O broadcast pode estar DESAGENDADO e a edição não sai no horário. Reagendar AGORA: ${rescheduleCommand(deps.editionDir, sendAt)}. Site não atualizado.`,
  );
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
  try { await deps.update({ content: html, send_at: sendAt }); } catch (e) {
    // #17412: recusa local, antes do PATCH — o broadcast segue agendado.
    if (e instanceof KitCorruptedTextError) throw new Error(`${e.message} Nada foi alterado; o envio segue em ${sendAt}. Site não atualizado.`);
    throw desagendado(`PATCH falhou (${msg(e)})`);
  }
  let after: Snapshot;
  try { after = await deps.get(); } catch (e) { throw desagendado(`releitura pós-PATCH falhou (${msg(e)})`); }
  if (!after.send_at) {
    // #8208: PATCH em broadcast agendado zera send_at; mesma defesa de updateExistingKitBroadcast.
    deps.log(`[#8208] PATCH zerou send_at; reagendando para ${sendAt}.`);
    try { await deps.update({ send_at: sendAt }); after = await deps.get(); } catch (e) { throw desagendado(`reagendamento falhou (${msg(e)})`); }
  }
  if (after.send_at !== sendAt || (after.status != null && NOT_SCHEDULED_STATUSES.has(after.status))) {
    throw desagendado('releitura não confirmou o send_at original');
  }
  if (!contentConfirmed(after.content, html)) {
    throw new Error(`Kit: releitura não confirmou o conteúdo atualizado (send_at=${sendAt} preservado). Site não atualizado; conferir o broadcast no Kit.`);
  }
  deps.log(`Kit: conteúdo ${before.content === html ? 'sem alteração' : 'atualizado'}; send_at=${sendAt} confirmado por GET.`);
  deps.publishSite();
  deps.log('Site: republicação solicitada; consulte o resultado/PR acima (merge não executado).');
}

/** #15991: mesmos argv dos outros chamadores (`--slug-from-d1`, `--sitemap`) + sem fallback de código fresco. */
export function sitePageArgv(edition: string): [string, string[]] {
  const [script, ...args] = sitePageRepublishArgs(edition);
  return [script.replace(/^scripts\//, ''), [...args, '--no-fresh-code-fallback']];
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values, flags } = parseArgs(argv);
  // Guard antes de ler arquivos, renderizar ou acessar a rede.
  if (!flags.has('apply-post-schedule-edit')) throw new Error('Requer --edition-dir DIR --apply-post-schedule-edit. Altera Kit e site.');
  if (!values['edition-dir']) throw new Error('--edition-dir é obrigatório.');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  loadProjectEnv(root);
  const edition = resolve(root, values['edition-dir']);
  const state = readPublishedState(edition);
  if (!state || !Number.isSafeInteger(state.broadcast_id) || state.broadcast_id <= 0) throw new Error('Broadcast existente não identificado.');
  const run = (script: string, args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', resolve(root, 'scripts', script), ...args], { cwd: root, stdio: 'inherit' });
  await propagatePostScheduleEdit(true, {
    editionDir: values['edition-dir'],
    get: () => getBroadcast(state.broadcast_id),
    update: body => updateBroadcast(state.broadcast_id, body),
    render: () => {
      const reviewed = readFileSync(resolve(edition, '02-reviewed.md'), 'utf8');
      run('render-newsletter-html.ts', [edition, '--out', resolve(edition, '_internal/newsletter-draft.html')]);
      run('substitute-image-urls.ts', ['--html', resolve(edition, '_internal/newsletter-draft.html'), '--images', resolve(edition, '06-public-images.json'), '--out', resolve(edition, '_internal/newsletter-final.html'), '--reviewed-md', resolve(edition, '02-reviewed.md')]);
      const payload = renderKitPayload(edition, loadPlatformConfig(root));
      if (readFileSync(resolve(edition, '02-reviewed.md'), 'utf8') !== reviewed) throw new Error('02-reviewed.md mudou durante o render; repita.');
      return payload.html;
    },
    publishSite: () => run(...sitePageArgv(edition)),
    log: console.log,
    now: Date.now,
  });
}
if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "propagate-post-schedule-edit.ts", ["apply-post-schedule-edit"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });

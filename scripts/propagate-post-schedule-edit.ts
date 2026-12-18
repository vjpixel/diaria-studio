#!/usr/bin/env npx tsx
/** #15973: correção pós-Etapa 6. Sem --apply-post-schedule-edit não executa nada. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule, parseArgs } from './lib/cli-args.ts';
import { loadProjectEnv } from './lib/env-loader.ts';
import { getBroadcast } from './lib/kit-client.ts';
import { updateBroadcast } from './lib/kit-broadcasts.ts';
import { loadPlatformConfig, readPublishedState, renderKitPayload } from './publish-newsletter-kit.ts';

type Snapshot = { send_at: string | null; published_at: string | null; status: string; content: string | null };
export interface PropagateDeps {
  get(): Promise<Snapshot>;
  update(body: { content: string; send_at: string }): Promise<unknown>;
  render(): string;
  publishSite(): void;
  log(message: string): void;
  now(): number;
}

export async function propagatePostScheduleEdit(apply: boolean, deps: PropagateDeps): Promise<void> {
  if (!apply) throw new Error('Requer --apply-post-schedule-edit: altera broadcast agendado e página pública.');
  const before = await deps.get();
  const sendAt = before.send_at;
  if (before.status !== 'scheduled' || before.published_at || !sendAt || Date.parse(sendAt) <= deps.now() + 300_000 || !Number.isFinite(Date.parse(sendAt))) {
    throw new Error('Broadcast precisa estar scheduled, não enviado e a mais de 5 minutos do envio.');
  }
  const html = deps.render();
  if (!html.trim() || html.includes('{{IMG:')) throw new Error('HTML vazio ou imagens não resolvidas.');
  deps.log('HTML: regenerado a partir de 02-reviewed.md.');
  // Revalida após render: nunca usa scheduled_at do cache como autoridade.
  const current = await deps.get();
  if (current.send_at !== sendAt || current.status !== 'scheduled' || current.published_at || current.content !== before.content || Date.parse(sendAt) <= deps.now() + 300_000) {
    throw new Error('Broadcast mudou durante o render; nenhuma atualização enviada.');
  }
  await deps.update({ content: html, send_at: sendAt });
  const after = await deps.get();
  if (after.send_at !== sendAt || after.status !== 'scheduled' || after.published_at || after.content !== html) {
    throw new Error('Kit: releitura não confirmou conteúdo e send_at original. Site não atualizado; verificar Kit manualmente.');
  }
  deps.log(`Kit: conteúdo ${before.content === html ? 'sem alteração' : 'atualizado'}; send_at=${sendAt} confirmado por GET.`);
  deps.publishSite();
  deps.log('Site: republicação solicitada; consulte o resultado/PR acima (merge não executado).');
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
    publishSite: () => run('publish-edition-site-page.ts', ['--edition-dir', edition, '--no-wait-merge', '--no-merge-waiter', '--no-fresh-code-fallback']),
    log: console.log,
    now: Date.now,
  });
}
if (isMainModule(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });

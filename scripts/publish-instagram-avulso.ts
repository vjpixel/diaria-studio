/** #15750: post fora da edição. Ver docs/instagram-avulso.md. */
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { loadProjectEnv } from './lib/env-loader.ts';
import { parseArgs, isMainModule, refuseDryRun } from './lib/cli-args.ts';
import { runCli } from './lib/cli-exit.ts';
import { metaGraphBase } from './lib/shared/meta-graph.ts';
import { uploadImageToWorkerKV, readCompleteMediaFile } from './lib/cloudflare-kv-upload.ts';
import { publishInstagramImmediate } from './lib/instagram-immediate-publish.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IG_ID = '17841400101313334';
export interface AvulsoInput {
  conta: string;
  imagens: string[];
  legenda: string;
  utmContent: string;
  schedule?: string;
}
export function validateAvulso(input: AvulsoInput): void {
  if (input.schedule !== undefined) throw new Error('--schedule: a Graph API do Instagram não agenda publicação (ver docs/instagram-avulso.md); nenhum post foi enfileirado.');
  if (input.conta !== 'vjpixel') throw new Error('--conta deve ser vjpixel');
  // Limite conservador compartilhado com os publishers existentes.
  if (input.imagens.length < 1 || input.imagens.length > 10 || input.imagens.some(p => !p.trim())) throw new Error('Informe de 1 a 10 imagens, na ordem do carrossel.');
  if (!input.legenda.trim() || Array.from(input.legenda).length > 2200) throw new Error('Legenda deve ter de 1 a 2200 caracteres.');
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(input.utmContent)) throw new Error('--utm-content deve ser um identificador próprio deste post.');
}
export function avulsoImageKey(bytes: Buffer): string {
  return `img-instagram-avulso-vjpixel-${createHash('sha256').update(bytes).digest('hex')}.jpg`;
}
export async function prepareAvulsoImages(paths: string[], upload: (path: string, key: string) => Promise<string>): Promise<string[]> {
  const dir = mkdtempSync(resolve(tmpdir(), 'instagram-avulso-'));
  try {
    // Validar/converter TODAS antes do primeiro upload.
    const images = await Promise.all(paths.map(async (path, i) => {
      const bytes = await readCompleteMediaFile(path);
      const jpeg = await sharp(bytes).rotate().flatten({ background: '#ffffff' }).toColourspace('srgb').jpeg({ quality: 95 }).toBuffer();
      const meta = await sharp(jpeg).metadata();
      const ratio = meta.width! / meta.height!;
      if (ratio < 0.8 || ratio > 1.91 || jpeg.length > 8 * 1024 * 1024) throw new Error(`Imagem ${i + 1}: proporção deve estar entre 4:5 e 1.91:1 e JPEG até 8 MB.`);
      const output = resolve(dir, `${i}.jpg`);
      writeFileSync(output, jpeg);
      return { output, key: avulsoImageKey(jpeg) };
    }));
    const urls: string[] = [];
    for (const image of images) urls.push(await upload(image.output, image.key));
    return urls;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function publishAvulso(input: AvulsoInput, deps: {
  token: string;
  upload: () => Promise<string[]>;
  save: (record: Record<string, unknown>) => void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}) {
  validateAvulso(input);
  if (!deps.token) throw new Error('FACEBOOK_VJPIXEL_PAGE_ACCESS_TOKEN ausente');
  const fetcher = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  async function graph(path: string, params: Record<string, string>, post = false): Promise<any> {
    const url = new URL(`${metaGraphBase()}/${path}`);
    const body = new URLSearchParams(params);
    if (!post) url.search = body.toString();
    const response = await fetcher(url, {
      method: post ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${deps.token}` },
      ...(post ? { body } : {}), signal: AbortSignal.timeout(30000),
    });
    // Não persistir respostas arbitrárias que possam conter credenciais.
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Graph ${path}: HTTP ${response.status}`);
    }
    // SyntaxError de json() pode ecoar trecho do corpo; mensagem fixa (#15895).
    let data: any;
    try { data = await response.json(); } catch { throw new Error(`Graph ${path}: resposta não-JSON`); }
    if (data.error) throw new Error(`Graph ${path}: API error (code ${data.error.code ?? 'unknown'})`);
    return data;
  }
  async function create(params: Record<string, string>): Promise<string> {
    const data = await graph(`${IG_ID}/media`, params, true);
    if (!data.id) throw new Error('Graph /media sem id');
    for (let i = 0; i < 5; i++) {
      const state = await graph(data.id, { fields: 'status_code' });
      if (state.status_code === 'FINISHED') return data.id;
      if (state.status_code !== 'IN_PROGRESS') throw new Error(`Container não pronto: ${state.status_code}`);
      if (i < 4) await sleep(60000);
    }
    throw new Error('Container não terminou em 5 consultas');
  }
  const record: Record<string, unknown> = {
    schema_version: 1, account: 'vjpixel', ig_user_id: IG_ID,
    at: new Date().toISOString(), caption: input.legenda, images: input.imagens,
    utm_content: input.utmContent, nextags: 'pending_manual_setup', status: 'preparing',
  };
  deps.save(record);
  try {
    const account = await graph(IG_ID, { fields: 'id,username' });
    if (account.id !== IG_ID || account.username?.toLowerCase() !== 'vjpixel') throw new Error('Conta Graph não corresponde a @vjpixel');
    const urls = await deps.upload();
    if (urls.length !== input.imagens.length) throw new Error('Upload incompleto');
    record.image_urls = urls;
    const outcome = await publishInstagramImmediate({
      label: 'instagram-avulso/vjpixel', sleep,
      createContainer: async () => {
        let container: string;
        if (urls.length === 1) container = await create({ image_url: urls[0], caption: input.legenda });
        else {
          const children: string[] = [];
          for (const image_url of urls) children.push(await create({ image_url, is_carousel_item: 'true' }));
          container = await create({ media_type: 'CAROUSEL', children: children.join(','), caption: input.legenda });
        }
        // Persistir antes da operação irreversível; crash exige conferência manual.
        Object.assign(record, { status: 'send_unknown', ig_container_id: container });
        deps.save(record);
        return container;
      },
      publishContainer: async creation_id => {
        const data = await graph(`${IG_ID}/media_publish`, { creation_id }, true);
        if (!data.id) throw new Error('Graph /media_publish sem id');
        return data.id;
      },
      containerStatus: async id => {
        try { return { status: 'ok', statusCode: (await graph(id, { fields: 'status_code' })).status_code }; }
        catch { return { status: 'error', error: 'consulta de status falhou' }; }
      },
      // Não atribuir por legenda: posts avulsos podem repetir a mesma legenda.
      findPublishedMedia: async () => null,
    });
    Object.assign(record, outcome, { status: outcome.kind });
    if (outcome.kind === 'published' && outcome.mediaId) {
      try { record.permalink = (await graph(outcome.mediaId, { fields: 'permalink' })).permalink ?? null; }
      catch { record.permalink = null; record.permalink_error = 'Consultar mediaId; não republicar'; }
    }
    deps.save(record);
    return record;
  } catch (error) {
    Object.assign(record, { status: ['published', 'send_unknown'].includes(String(record.status)) ? record.status : 'failed', reason: (error as Error).message });
    deps.save(record);
    throw error;
  }
}

/** Registros vizinhos (mesma pasta) que já usaram este utm_content (#15895 item 2). */
export function findUtmContentConflict(registroPath: string, utmContent: string): string | null {
  const dir = dirname(registroPath);
  let names: string[];
  try { names = readdirSync(dir); } catch { return null; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = resolve(dir, name);
    if (file === registroPath) continue;
    try {
      const rec = JSON.parse(readFileSync(file, 'utf8'));
      if (rec?.utm_content === utmContent && rec?.status !== 'failed') return file;
    } catch { /* arquivo alheio ou ilegível: ignora */ }
  }
  return null;
}

export interface MainDeps {
  loadEnv?: () => void;
  readConfig?: () => any;
  publish?: typeof publishAvulso;
}

export async function main(argv = process.argv.slice(2), deps: MainDeps = {}): Promise<number> {
  const { values, flags } = parseArgs(argv);
  const input: AvulsoInput = {
    conta: values.conta ?? '', imagens: (values.imagens ?? '').split(',').map(p => p.trim()),
    legenda: values.legenda ? readFileSync(resolve(values.legenda), 'utf8').trim() : '',
    utmContent: values['utm-content'] ?? '',
    ...(('schedule' in values || flags.has('schedule')) ? { schedule: values.schedule ?? '' } : {}),
  };
  validateAvulso(input);
  if (!values.registro) throw new Error('--registro é obrigatório (JSON novo; arquivo existente nunca é reenviado).');
  (deps.loadEnv ?? loadProjectEnv)();
  const token = process.env.FACEBOOK_VJPIXEL_PAGE_ACCESS_TOKEN ?? '';
  if (!token) throw new Error('FACEBOOK_VJPIXEL_PAGE_ACCESS_TOKEN ausente');
  const config = deps.readConfig ? deps.readConfig() : JSON.parse(readFileSync(resolve(ROOT, 'platform.config.json'), 'utf8'));
  if (!config.poll?.kv_namespace_id) throw new Error('poll.kv_namespace_id ausente');
  const path = resolve(values.registro);
  const conflict = findUtmContentConflict(path, input.utmContent);
  if (conflict) throw new Error(`--utm-content já usado no registro ${conflict}; use um identificador novo ou remova o registro antigo após conferir o perfil.`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ status: 'reserved', utm_content: input.utmContent }), { flag: 'wx' });
  const record = await (deps.publish ?? publishAvulso)(input, {
    token, save: entry => writeFileSync(path, JSON.stringify(entry, null, 2) + '\n'),
    upload: () => prepareAvulsoImages(input.imagens, (file, key) => uploadImageToWorkerKV(file, key, {
      kvNamespaceId: config.poll.kv_namespace_id, workerUrl: config.poll.worker_url,
    })),
  });
  console.log(JSON.stringify({ registro: path, ...record }, null, 2));
  return record.status === 'published' ? 0 : 1;
}
if (isMainModule(import.meta.url)) {
  if (refuseDryRun(process.argv.slice(2), "publish-instagram-avulso.ts")) process.exitCode = 1; // #17292
  else runCli(main);
}

/**
 * scripts/lib/clarice-group-campaigns-store.ts (#13098, extraído no #13135)
 *
 * Leitura e escrita MESCLADA do registro `{ciclo}/segments/group-campaigns.json`.
 *
 * Uma invocação lê o registro no início e regrava o array INTEIRO no fim (no
 * `clarice-schedule-group.ts --send-now`, depois de um poll de até ~15 min; no
 * `clarice-envio-guard.ts`, depois dos PUTs de suspensão). Duas invocações no
 * mesmo ciclo apagariam uma a entrada da outra; o guard das 05:00 depende da
 * entrada da onda do dia. Cada escrita relê o disco sob trava e só aplica as
 * entradas que ESTA invocação mudou desde a leitura (ou criou). O registro
 * nunca remove entradas, então o que está no disco e não mudou aqui fica.
 *
 * Todo writer de `group-campaigns.json` passa por `writeGroupCampaignsMerged`
 * (ou, para uma reescrita pontual sob a mesma trava, `withGroupCampaignsLock`).
 * `test/clarice-group-campaigns-writers-13135.test.ts` lista os writers e
 * reprova um writer novo que grave o arquivo por fora deste módulo.
 *
 * Fica em `lib/` (e não em `clarice-schedule-group.ts`, onde nasceu) para o
 * guard das 05:00 não importar o grafo inteiro do script de agendamento.
 */
import { CONFLICT_COPY_WARNING_PREFIX } from "./report-warning-lines.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { withFileLock } from "./file-lock.ts";
import { listFileVersions } from "./file-conflict-versions.ts";

/** O mínimo que a mescla precisa: a identidade de uma entrada do registro. */
export interface GroupCampaignKeyed {
  key: string;
  campaignId: number;
}

/** Retrato do que esta invocação leu (ou gravou por último), por path absoluto. */
const groupCampaignsBaseline = new Map<string, GroupCampaignKeyed[]>();

const sameCampaign = (a: GroupCampaignKeyed, b: GroupCampaignKeyed): boolean =>
  a.key === b.key && a.campaignId === b.campaignId;

/**
 * Lê o registro SEM registrar o retrato. Ausente = `[]` (1º envio do ciclo);
 * JSON inválido lança (nunca cai num `[]` silencioso).
 */
export function readGroupCampaignsRaw<T extends GroupCampaignKeyed>(path: string): T[] {
  if (!existsSync(path)) return [];
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T[];
  } catch (e) {
    throw new Error(`group-campaigns.json corrompido (JSON inválido): ${path}\n${String(e)}`);
  }
}

/** Lê o registro e guarda o retrato desta leitura, base da escrita mesclada. */
export function readGroupCampaignsTracked<T extends GroupCampaignKeyed>(path: string): T[] {
  const parsed = readGroupCampaignsRaw<T>(path);
  groupCampaignsBaseline.set(resolve(path), structuredClone(parsed));
  return parsed;
}

/**
 * Pura: `onDisk` mais as entradas de `current` que diferem de `baseline`
 * (mesma `key` + `campaignId`) ou que não existiam nele. A entrada mudada
 * substitui a do disco na mesma posição; a nova vai para o fim.
 *
 * Entrada que esta invocação NÃO mudou mas que sumiu do disco (edição à mão,
 * arquivo trocado) volta para o fim (#13224): o registro nunca remove
 * entradas, e o guard das 05:00 depende da entrada da onda do dia. É o que o
 * aviso de `writeGroupCampaignsMerged` ("regravada a partir desta invocação")
 * promete.
 */
export function mergeGroupCampaigns<T extends GroupCampaignKeyed>(
  baseline: readonly T[],
  current: readonly T[],
  onDisk: readonly T[],
): T[] {
  const merged = onDisk.map((e) => ({ ...e }));
  for (const cur of current) {
    const base = baseline.find((b) => sameCampaign(b, cur));
    const i = merged.findIndex((d) => sameCampaign(d, cur));
    if (i >= 0 && base && JSON.stringify(base) === JSON.stringify(cur)) continue;
    if (i >= 0) merged[i] = { ...cur };
    else merged.push({ ...cur });
  }
  return merged;
}

/** Pura: entradas do `baseline` que não estão mais no disco (o registro
 * nunca remove; sumir é edição à mão ou arquivo trocado). */
export function baselineEntriesMissingFromDisk<T extends GroupCampaignKeyed>(
  baseline: readonly T[],
  onDisk: readonly T[],
): T[] {
  return baseline.filter((b) => !onDisk.some((d) => sameCampaign(d, b)));
}

/** Trava da escrita do registro (`file-lock.ts`, seção crítica curta). */
export function withGroupCampaignsLock<T>(path: string, fn: (abs: string) => T): T {
  const abs = resolve(path);
  return withFileLock(`${abs}.lock`, () => fn(abs));
}

/** Escreve `content` (o array desta invocação) no registro, mesclado com o
 * disco sob trava. Sem leitura rastreada antes, o retrato é `[]` e toda
 * entrada de `content` conta como mudada (nada do disco é perdido). */
export function writeGroupCampaignsMerged(
  path: string,
  content: string,
  logFn: (msg: string) => void = (m) => console.error(m),
): void {
  const current = JSON.parse(content) as GroupCampaignKeyed[];
  const abs = withGroupCampaignsLock(path, (absPath) => {
    const baseline = groupCampaignsBaseline.get(absPath) ?? [];
    const onDisk = readGroupCampaignsRaw(absPath);
    for (const gone of baselineEntriesMissingFromDisk(baseline, onDisk)) {
      logFn(
        `⚠ group-campaigns.json: a entrada ${gone.key} (campanha #${gone.campaignId}) lida no início sumiu do disco ` +
          `(edição à mão ou arquivo trocado?) — ` +
          (current.some((c) => sameCampaign(c, gone)) ? "regravada a partir desta invocação." : "mantida fora."),
      );
    }
    writeFileAtomic(absPath, JSON.stringify(mergeGroupCampaigns(baseline, current, onDisk), null, 2));
    return absPath;
  });
  groupCampaignsBaseline.set(abs, structuredClone(current));
}

/** Leitura do disco, injetável nos testes. */
export interface GroupCampaignsIo {
  readdir(dir: string): string[];
  readFile(path: string): string;
}

const NODE_GROUP_CAMPAIGNS_IO: GroupCampaignsIo = {
  readdir: (d) => readdirSync(d),
  readFile: (p) => readFileSync(p, "utf8"),
};

/** `entries` quando o arquivo é uma lista legível; senão `problem`, com o motivo. */
export type GroupCampaignsVersion = { path: string; name: string; original: boolean } & (
  | { entries: unknown[]; problem?: undefined }
  | { entries?: undefined; problem: "unreadable" | "not-a-list"; detail: string }
);

/**
 * O registro e as cópias de conflito dele (#17687). Falha por arquivo vem em
 * `problem`; só a listagem da pasta lança. Arquivo que some entre listar e ler
 * (bisync em curso) relista a pasta 1 vez.
 */
export function readGroupCampaignsVersions(
  path: string,
  io: GroupCampaignsIo = NODE_GROUP_CAMPAIGNS_IO,
  relist = true,
): GroupCampaignsVersion[] {
  const out: GroupCampaignsVersion[] = [];
  for (const file of listFileVersions(path, (d) => io.readdir(d))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(io.readFile(file.path));
    } catch (e) {
      if (relist && (e as NodeJS.ErrnoException).code === "ENOENT") return readGroupCampaignsVersions(path, io, false);
      out.push({ ...file, problem: "unreadable", detail: String(e) });
      continue;
    }
    out.push(Array.isArray(parsed) ? { ...file, entries: parsed } : { ...file, problem: "not-a-list", detail: "" });
  }
  return out;
}

export { CONFLICT_COPY_WARNING_PREFIX };

/**
 * A campanha de `key` que existe numa cópia de conflito e não no registro
 * (#17767). É o único caso em que o conteúdo da cópia decide algo: recusar um
 * `--create` que duplicaria a campanha. Nunca lança.
 */
export function findKeyOnlyInConflictCopy(
  path: string,
  key: string,
  io: GroupCampaignsIo = NODE_GROUP_CAMPAIGNS_IO,
): { campaignId?: number; status?: string; copyPath: string } | undefined {
  try {
    let found: { campaignId?: number; status?: string; copyPath: string } | undefined;
    for (const v of readGroupCampaignsVersions(path, io)) {
      const entry = (v.entries as Array<{ key?: unknown; campaignId?: number; status?: string } | null> | undefined)?.find(
        (c) => c?.key === key,
      );
      if (!entry) continue;
      if (v.original) return undefined;
      found ??= { campaignId: entry.campaignId, status: entry.status, copyPath: v.path };
    }
    return found;
  } catch {
    return undefined; // a falha de listagem já sai em groupCampaignsConflictWarnings
  }
}

/**
 * Avisos sobre campanha que só existe numa cópia de conflito do registro, sobre
 * cópia ilegível e sobre o próprio registro ilegível (#17767). Só AVISA. Vazio
 * com o registro legível e sem cópia; nunca lança.
 */
export function groupCampaignsConflictWarnings(path: string, io: GroupCampaignsIo = NODE_GROUP_CAMPAIGNS_IO): string[] {
  try {
    const versions = readGroupCampaignsVersions(path, io);
    const identity = (c: unknown): { id: string; label: string } | null => {
      const { key, campaignId } = (c ?? {}) as Partial<GroupCampaignKeyed>;
      if (typeof campaignId === "number") return { id: `id:${campaignId}`, label: `"${key}" (campaignId ${campaignId})` };
      return key ? { id: `key:${key}`, label: `"${key}" (sem campaignId)` } : null;
    };
    const original = versions.find((v) => v.original);
    // Sem o original não há com o que comparar: 1 aviso, não 1 por campanha da cópia.
    if (original?.problem) {
      return [
        `${CONFLICT_COPY_WARNING_PREFIX} ${path} está ilegível ou não é uma lista — não dá pra conferir as campanhas ` +
          "nem comparar com cópias de conflito. Corrigir o arquivo.",
      ];
    }
    const known = new Set<string>();
    for (const v of versions) {
      if (v.original) for (const c of v.entries ?? []) known.add(identity(c)?.id ?? "");
    }
    const warnings: string[] = [];
    for (const v of versions) {
      if (v.original) continue;
      if (v.problem) {
        warnings.push(`${CONFLICT_COPY_WARNING_PREFIX} cópia de conflito ilegível: ${v.path} — não deu pra saber se há campanha só nela. Conferir e mover para _conflitos-AAMMDD/.`);
        continue;
      }
      for (const c of v.entries) {
        const found = identity(c);
        if (!found || known.has(found.id)) continue;
        known.add(found.id);
        warnings.push(
          `${CONFLICT_COPY_WARNING_PREFIX} campanha ${found.label} está só na cópia de conflito ${v.path}, não em group-campaigns.json — ` +
            "a cópia não é usada para decidir nada: conferir a campanha no painel da Brevo e reconciliar o registro.",
        );
      }
    }
    return warnings;
  } catch (e) {
    return [`${CONFLICT_COPY_WARNING_PREFIX} não deu pra procurar cópias de conflito de ${path}: ${String(e)}`];
  }
}

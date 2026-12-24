// #16786: regra única de "esta sessão já chamou `end`", usada pelo registro
// (`scripts/lib/sessions/`) e pelos hooks que leem `data/sessions/` direto.
//
// O `end` apaga o arquivo, mas o bisync do Drive pode trazer de volta uma versão
// sem `endedAt`, e o heartbeat dela pode ser renovado depois. Por isso o que
// separa "ressurreição" de "novo `register`" é o `startedAt`: um registro só
// sobrevive a um fim se NASCEU depois dele.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

const END_EVENTS = new Set(["ended", "swept-without-end"]);
const CONFLICT_SUFFIX_RE = /\.conflict\d+$/;

export function endedSessionKey(kind, machineTag, sessionId) {
  return `${kind}\u0000${machineTag}\u0000${sessionId}`;
}

/**
 * Último fim registrado por identidade no log de ciclo de vida (shards por
 * máquina, legado e cópias de conflito). Fail-soft: o que não der pra ler não
 * conta.
 */
export function readEndedEvents(repoRoot, fs = { readdirSync, readFileSync }) {
  const out = new Map();
  const dir = join(repoRoot, "data");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const original = String(name).replace(CONFLICT_SUFFIX_RE, "");
    if (!original.startsWith("session-lifecycle.") || !original.endsWith(".jsonl")) continue;
    let raw;
    try {
      raw = fs.readFileSync(join(dir, name), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.includes('ended"') && !line.includes("swept-without-end")) continue;
      try {
        const ev = JSON.parse(line);
        if (!END_EVENTS.has(ev.event)) continue;
        const ms = Date.parse(ev.ts);
        if (!Number.isFinite(ms)) continue;
        const key = endedSessionKey(ev.kind, ev.machineTag, ev.sessionId);
        if (!(out.get(key) >= ms)) out.set(key, ms);
      } catch {
        // linha parcial ou corrompida
      }
    }
  }
  return out;
}

/** O fim mais recente entre o evento e os `endedAt` legíveis do grupo, ou `null`. */
export function latestEndMs(records, events) {
  let latest = null;
  for (const r of records) {
    if (!r) continue;
    const stamped = r.endedAt ? Date.parse(r.endedAt) : NaN;
    const event = events?.get(endedSessionKey(r.kind, r.machineTag, r.sessionId));
    for (const ms of [stamped, event]) {
      if (Number.isFinite(ms) && (latest === null || ms > latest)) latest = ms;
    }
  }
  return latest;
}

/**
 * Veredito para UM registro lido direto de `data/sessions/` (hooks): olha o
 * carimbo dele, o das cópias de conflito do mesmo arquivo e o log de ciclo de
 * vida. `names` é a listagem do diretório.
 */
export function isEndedSessionRecord(sessionsDir, record, names, fs = { readdirSync, readFileSync }) {
  const stem = `${record.kind}-${record.machineTag}-${record.sessionId}`;
  const copies = names
    .filter((n) => n.startsWith(`${stem}.json.conflict`) || (n.startsWith(`${stem}-`) && n.includes("-safeBackup-")))
    .map((n) => {
      try {
        return JSON.parse(fs.readFileSync(join(sessionsDir, n), "utf8"));
      } catch {
        return null;
      }
    });
  const events = readEndedEvents(dirname(dirname(sessionsDir)), fs);
  return isRecordEndedBy(record, latestEndMs([record, ...copies], events));
}

/** `true` se este registro não sobrevive ao fim `endMs`. */
export function isRecordEndedBy(record, endMs) {
  if (endMs === null || endMs === undefined) return false;
  if (record.endedAt) return true;
  return !(Date.parse(record.startedAt ?? "") > endMs);
}

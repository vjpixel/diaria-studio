export interface EndableRecord {
  kind: string;
  machineTag?: string;
  sessionId: string;
  startedAt?: string;
  endedAt?: string;
}

export function endedSessionKey(kind: string, machineTag: string | undefined, sessionId: string): string;
export function readEndedEvents(repoRoot: string): Map<string, number>;
export function latestEndMs(
  records: ReadonlyArray<EndableRecord | null | undefined>,
  events?: Map<string, number>,
): number | null;
export function isEndedSessionRecord(sessionsDir: string, record: EndableRecord, names: readonly string[]): boolean;
export function isRecordEndedBy(record: EndableRecord, endMs: number | null | undefined): boolean;

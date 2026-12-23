export interface DailyFinding {
  title: string;
  body: string;
  type: string;
  priority: string;
  commit: string;
}
export type GhRunner = (args: string[], input?: string) => string;
export function rangeCommit(commit: string, rangeShas: string[]): string | null;
export function findOrigin(commit: string | null, gh?: GhRunner): { pr: string; trilha: string };
export function publishFindings(data: { findings: DailyFinding[] }, coverage: string, rangeShas: string[], gh?: GhRunner): string;

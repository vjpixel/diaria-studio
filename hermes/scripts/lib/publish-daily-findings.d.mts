export interface DailyFinding {
  title: string;
  body: string;
  type: string;
  priority: string;
  commit: string;
}
export type GhRunner = (args: string[], input?: string) => string;
export function findOrigin(commit: string, gh?: GhRunner): { pr: string; trilha: string };
export function publishFindings(data: { commits: number; findings: DailyFinding[] }, coverage: string, gh?: GhRunner): string;

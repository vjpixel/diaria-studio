export const COMMITTING_AGENT_RE: RegExp;

export function modelDisplayName(modelId: unknown): string | null;
export function parseDisplayName(display: unknown): { family: string; version: string | null } | null;
export function sameModel(a: string, b: string): boolean;
export function extractClaudeCoAuthors(text: unknown): string[];
export function stripPastedMaterial(text: unknown): string;
export function pinnedModelFromFrontmatter(markdown: unknown): string | null;
export function readPinnedModel(root: string, agentType: string, readFile?: (p: string) => string): string | null;

export type DispatchAttributionVerdict =
  | { block: false }
  | { block: true; dictated: string[]; expected: string; reason: string };

export function evaluateDispatchAttribution(input: {
  subagentType?: unknown;
  prompt?: unknown;
  pinnedModel?: string | null;
  /** `model` do dispatch (`tool_input.model`, #15123): legível, vale no lugar do frontmatter. */
  modelOverride?: unknown;
}): DispatchAttributionVerdict;

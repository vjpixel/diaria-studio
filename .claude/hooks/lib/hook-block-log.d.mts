export declare const HOOK_BLOCK_MOTIVOS: Readonly<Record<string, string>>;
export declare function mainCheckoutRoot(root: string): string;
export declare function hookBlockLogDisabled(env?: Record<string, string | undefined>): boolean;
export declare function hookBlockLogRoot(env?: Record<string, string | undefined>, libDir?: string): string | null;
export declare function logHookBlock(
  hook: string,
  reason: unknown,
  constants?: Record<string, unknown>,
  opts?: { env?: Record<string, string | undefined> },
): void;

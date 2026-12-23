export function installHook(name: string, hooksDir: string, srcDir: string): "installed" | "unchanged" | "foreign";
export function main(names?: string[], root?: string, opts?: { warn?: (message: string) => void }): void;

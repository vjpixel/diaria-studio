export declare const KNOWN_IMAGE_ARGS: string[];
export declare function agyBrainDir(home: string): string;
export declare function scanGeneratorLog(home: string): { args: unknown[]; problems: Set<string>; lines: number };
export declare function localPath(file: unknown): unknown;
export declare function pathForms(file: string, realpath?: (p: string) => string): string[];
export declare function isWithinDirs(
  full: string,
  dirs: readonly string[],
  options: { missingOk: boolean; realpath?: (p: string) => string },
): boolean;

export declare const TEST_SUITE_ENV: "DIARIA_TEST_SUITE";
export declare const TEST_SUITE_FILE_ENV: "DIARIA_TEST_SUITE_FILE";
export declare const TEST_SUITE_LOG_ENV: "DIARIA_TEST_SUITE_LOG";
export declare const PRELOAD_IMPORT_FLAG: string;
export declare const EMPTY_DOTENV_PATH: string;
export declare const TEST_SUITE_PRELOAD_ENV: "DIARIA_TEST_SUITE_PRELOAD";
export declare const TEST_SUITE_EMPTY_DIR_ENV: "DIARIA_TEST_SUITE_EMPTY_DIR";
export declare function withTestSuiteBarrier(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare function isLocalHost(host: string | null | undefined): boolean;
export declare function isRealDataPath(p: string | Buffer | URL): boolean;
export declare const CLOCK_OFFSET_ENV: "DIARIA_TEST_CLOCK_OFFSET_DAYS";
export declare function parseClockOffsetMs(raw: string | undefined): number;
export declare function linkTarget(
  p: string,
  deps?: { platform?: string; readlink?: (p: string) => string; realpath?: (p: string) => string },
): string | null;

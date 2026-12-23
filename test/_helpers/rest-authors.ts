/**
 * test/_helpers/rest-authors.ts (#16365)
 *
 * Resposta do `gh` falso para a leitura REST de autores das issues abertas
 * (`fetchOpenItemAuthors`): uma linha JSON por issue.
 */

export function isAuthorsCall(args: readonly string[]): boolean {
  return args[0] === "api" && args.some((a) => /\/issues\?state=open/.test(a));
}

/** Todas as issues abertas pelo dono. */
export function ownerAuthorLines(issues: readonly { number: number }[]): string {
  return issues
    .map((i) => JSON.stringify({ number: i.number, author_association: "OWNER", user: { login: "vjpixel", type: "User" } }))
    .join("\n");
}

type Run = (args: string[], cwd: string) => { status: number | null; stdout: string; stderr: string };

/**
 * Envolve um `GhRunFn` falso: a leitura de autores responde "dono" para toda
 * issue que o `issue list` falso já devolveu, sem passar pelo fake interno
 * (contagem de chamadas dele não muda).
 */
export function withOwnerAuthors<T extends Run>(run: T): T {
  const seen = new Map<number, { number: number }>();
  return ((args: string[], cwd: string) => {
    if (isAuthorsCall(args)) return { status: 0, stdout: ownerAuthorLines([...seen.values()]), stderr: "" };
    const res = run(args, cwd);
    if (args[0] === "issue" && args[1] === "list" && res.status === 0) {
      try {
        for (const i of JSON.parse(res.stdout) as { number: number }[]) seen.set(i.number, i);
      } catch {
        // stdout propositalmente inválido: o teste exercita o erro do caller.
      }
    }
    return res;
  }) as T;
}

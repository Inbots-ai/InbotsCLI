// Imports nothing, so bin.ts can load it on any Node and say what to install.

// Raise together with package.json engines, @types/node and the CI Node.
export const MINIMUM_NODE_MAJOR = 26;

export function nodeVersionProblem(version: string, minimumMajor: number): string | undefined {
  const major = Number.parseInt(version, 10);
  if (major >= minimumMajor) return undefined;
  return (
    `inbots needs Node ${minimumMajor} or newer; this is Node ${version}.\n` +
    `\n` +
    `To fix, run:\n` +
    `  nvm install ${minimumMajor}\n`
  );
}

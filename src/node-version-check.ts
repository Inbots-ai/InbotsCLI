// No imports, on purpose: bin.ts runs this before loading anything that an older
// Node could fail to parse or run.

export const MINIMUM_NODE_MAJOR = 24;

export function unsupportedNodeMessage(version: string, minimumMajor: number): string | undefined {
  const major = Number.parseInt(version, 10);
  if (major >= minimumMajor) return undefined;
  return `inbots needs Node ${minimumMajor} or newer; this is Node ${version}.\n\nTo fix, run:\n  nvm install ${minimumMajor}\n`;
}

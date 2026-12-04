// The name an agent's signing secret has in credentials.json. Shared core: agent setup writes it and the
// listener reads it, and those two groups may not import each other. The agent: prefix keeps it apart from
// cli-sign-in.
export function signingSecretName(agentId: string): string {
  return `agent:${agentId}:webhook`;
}

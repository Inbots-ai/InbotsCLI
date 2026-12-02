// The URL Inbots posts an agent's events to. Shared core: listen turns webhooks on with it and agent setup
// does too, so the two can never register different paths.
export function hookUrl(listenerUrl: string, agentId: string): string {
  return `${listenerUrl.replace(/\/+$/, "")}/hooks/${encodeURIComponent(agentId)}`;
}

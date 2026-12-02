// The agent as the server returns it and as agent.json stores it: one type for both (Harmit, 2026-12-02).
// Its own file because two ports use it (InbotsApi and AgentInbox) and neither owns it.
// The stored webhookUrl is a snapshot; the listener repoints the webhook with setWebhook at start.

export type Agent = {
  id: string;
  username: string;
  description: string | null;
  workspace: { id: string; name: string };
  webhookUrl: string | null;
};

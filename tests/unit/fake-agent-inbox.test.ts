// The fake must behave like the real store, or core tests prove nothing.
import { fakeAgentInbox } from "../support/fake-agent-inbox.ts";
import { agentInboxContract } from "../support/agent-inbox-contract.ts";

agentInboxContract("fake-agent-inbox", async () => fakeAgentInbox());

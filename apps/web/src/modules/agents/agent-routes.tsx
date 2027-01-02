import { AgentEditor, AgentPage } from "./agent-page";
import { agentRoute, newAgentRoute } from "./routes";

/** The pages of `/agents/new` and `/agents/$agentId` with their address's parameters; loaded with the page. */
export function NewAgentRoute() {
  const { tab } = newAgentRoute.useSearch();
  const navigate = newAgentRoute.useNavigate();
  return (
    <AgentEditor
      agent={null}
      tab={tab ?? "settings"}
      onTab={(next) => void navigate({ search: { tab: next }, replace: true })}
    />
  );
}

export function AgentRoute() {
  const { agentId } = agentRoute.useParams();
  const { tab } = agentRoute.useSearch();
  const navigate = agentRoute.useNavigate();
  return (
    <AgentPage
      agentId={agentId}
      tab={tab ?? "settings"}
      onTab={(next) => void navigate({ search: { tab: next }, replace: true })}
    />
  );
}

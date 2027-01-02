import { ConversationsPage } from "./conversations-page";
import { conversationsRoute } from "./routes";

/** The page of `/conversations` with its address's parameters; loaded with the page. */
export function ConversationsRoute() {
  const navigate = conversationsRoute.useNavigate();
  return (
    <ConversationsPage
      search={conversationsRoute.useSearch()}
      onSearch={(search) => void navigate({ search })}
    />
  );
}

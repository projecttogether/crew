import { AuditPage } from "./audit-page";
import { auditRoute } from "./routes";

/** The page of `/audit` with its address's parameters; loaded with the page. */
export function AuditRoute() {
  const { page } = auditRoute.useSearch();
  const navigate = auditRoute.useNavigate();
  return (
    <AuditPage
      page={page ?? 1}
      onPage={(next) => void navigate({ search: { page: next > 1 ? next : undefined } })}
    />
  );
}

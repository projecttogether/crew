import { Page } from "@/components/ui/page";
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/states";
import { useT } from "@/i18n";
import { useKnowledgeSources } from "./api";
import { messages } from "./messages";
import { sourceRoute } from "./routes";
import { SourceForm } from "./source-form";

/** The pages of `/knowledge/new` and `/knowledge/$sourceId`; loaded with the page. */
export function NewSourceRoute() {
  return <SourceForm source={null} />;
}

export function SourceRoute() {
  const t = useT(messages);
  const { sourceId } = sourceRoute.useParams();
  // There is no single-source endpoint; the list holds everything.
  const sources = useKnowledgeSources();
  if (sources.isLoading) return <LoadingState />;
  if (sources.isError) {
    return (
      <Page>
        <ErrorState error={sources.error} onRetry={() => void sources.refetch()} />
      </Page>
    );
  }
  const source = sources.data?.find((item) => item.id === sourceId);
  if (!source) {
    return (
      <Page>
        <EmptyState title={t("notFound")} />
      </Page>
    );
  }
  return <SourceForm key={source.id} source={source} />;
}

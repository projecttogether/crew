import type { IssueKind } from "../github/issues";
import type { SlackBlock } from "../bot/slack-port";
import { escapeMrkdwn, isSlackLink, markdownToMrkdwn } from "./slack-format";

/** Where a draft is: posted with its buttons, being created, done, or failed (it can be tried again). */
export type IssueDraftStatus = "open" | "creating" | "created" | "cancelled" | "failed";

/** The issue a Product Owner drafted, as the pipeline returns it. */
export type IssueDraftResult = {
  /** `owner/name` */
  repository: string;
  kind: IssueKind;
  title: string;
  /** English Markdown, cleaned, with the links to the cited refs; the footer is added when it is created. */
  body: string;
  /** Whether the GitHub App can create it (false: the repository is read anonymously). */
  canCreate: boolean;
};

/** The buttons' action IDs; their value is the draft's ID. */
export const ISSUE_ACTIONS = {
  create: "crew_issue_create",
  retry: "crew_issue_retry",
  cancel: "crew_issue_cancel",
} as const;

export const KIND_LABELS: Record<IssueKind, string> = {
  feature: "Feature request",
  bug: "Bug report",
  documentation: "Documentation change",
};

/** Characters of the body shown in Slack (a section takes 3000); the full body goes to GitHub. */
const MAX_SLACK_BODY = 2800;

/**
 * Text for a public issue from the model: Slack mentions and broadcasts
 * removed, Markdown links kept only to `linkable` URLs (the others keep
 * their label), other URLs removed.
 */
export function cleanIssueText(text: string, linkable: Set<string>): string {
  const withoutMentions = text
    .replace(/<@[UW][A-Z0-9]+(?:\|[^>]*)?>|<![a-z_]+(?:\^[A-Z0-9]+)?(?:\|[^>]*)?>/gi, "\uE001")
    // A removed mention takes its space along: at the start of a line the one after it, else the one before.
    .replace(/^\uE001[ \t]*/gm, "")
    .replace(/[ \t]*\uE001/g, "")
    .replace(/<#[CG][A-Z0-9]+(?:\|([^>]*))?>/g, (_match, name?: string) => (name ? `#${name}` : ""));
  const held: string[] = [];
  const withLinks = withoutMentions.replace(
    /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi,
    (_match, label: string, url: string) => {
      if (!linkable.has(url) || !isSlackLink(url)) return label;
      held.push(`[${label}](${url})`);
      return `${held.length - 1}`;
    },
  );
  return withLinks
    .replace(/[ \t]*<?https?:\/\/[^\s<>()\]]+>?/gi, (match) => {
      const url = match.trim().replace(/^<|>$/g, "");
      const bare = url.replace(/[.,;:!?]+$/, "");
      return linkable.has(bare) && isSlackLink(bare) ? match : url.slice(bare.length);
    })
    .replace(/(\d+)/g, (_token, index: string) => held[Number(index)]!)
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

/** A draft's body: the model's text, cleaned, and a list of links to the cited refs. */
export function draftIssueBody(
  body: string,
  cited: { title: string; url: string | null }[],
  linkable: Set<string>,
): string {
  const links = cited
    .filter((source) => source.url && isSlackLink(source.url))
    .map((source) => `- [${source.title.replace(/[[\]]/g, "")}](${source.url})`);
  return [cleanIssueText(body, linkable), links.length ? `## Links\n${links.join("\n")}` : null]
    .filter(Boolean)
    .join("\n\n");
}

/** The line every created issue ends with. */
export function issueFooter(threadLink: string | null): string {
  return `---\nDrafted by Crew from a Slack conversation${threadLink ? `: ${threadLink}` : "."}`;
}

/** Why creating an issue failed, for the people in the channel (an admin can act on the permission ones). */
export function failureReason(code: string, repository: string): string {
  const issues = `<https://github.com/${repository}/issues|the issues of ${escapeMrkdwn(repository)}>`;
  switch (code) {
    case "not_configured":
      return "Creating issues needs the GitHub App: an admin can set it up in Crew.";
    case "not_installed":
      return `The GitHub App is not installed on ${escapeMrkdwn(repository)}: an admin can install it there.`;
    case "authentication":
    case "invalid_key":
      return `The GitHub App may not create issues in ${escapeMrkdwn(repository)}: an admin needs to grant it "Issues: Read and write" and accept the new permission for the installation.`;
    case "not_found":
      return `${escapeMrkdwn(repository)} was not found.`;
    case "rate_limited":
      return "GitHub limits requests right now. Try again in a few minutes.";
    case "expired":
      return "This draft expired. Mention me again to draft a new one.";
    // GitHub may have created the issue anyway (no answer in time, a network
    // error, a stopped bot process), and any other failure.
    case "timeout":
    case "unavailable":
    case "unknown":
    case "interrupted":
    default:
      return `GitHub did not confirm the issue. Check ${issues} before you try again: it may exist already.`;
  }
}

/** What a draft's Slack message shows. */
export type DraftView = {
  id: string;
  repository: string;
  kind: IssueKind;
  title: string | null;
  body: string | null;
  status: IssueDraftStatus;
  canCreate: boolean;
  /** The agent's sentence that introduces the draft (Slack mrkdwn). */
  intro?: string | null;
  issueNumber?: number | null;
  issueUrl?: string | null;
  actedBy?: string | null;
  errorCode?: string | null;
};

const mrkdwn = (text: string) => ({ type: "mrkdwn" as const, text, verbatim: true });
const section = (text: string): SlackBlock => ({ type: "section", text: mrkdwn(text) });
const user = (id: string | null | undefined) => (id && /^[UW][A-Z0-9]+$/.test(id) ? `<@${id}>` : "someone");
type Button = {
  type: "button";
  text: { type: "plain_text"; text: string };
  action_id: string;
  value: string;
  style?: "primary";
};
const button = (text: string, actionId: string, value: string, primary = false): Button => ({
  type: "button",
  text: { type: "plain_text", text },
  action_id: actionId,
  value,
  ...(primary ? { style: "primary" as const } : {}),
});

/** The body in Slack: headings bold, cut to fit a section (the full text goes to GitHub). */
function slackBody(body: string): string {
  const links = [...body.matchAll(/\]\((https?:\/\/[^\s)]+)\)/g)].map((match) => match[1]!);
  let text = markdownToMrkdwn(body.replace(/^(\s*)- \[ \]/gm, "$1- ☐"), links);
  if (text.length > MAX_SLACK_BODY) {
    const cut = text.lastIndexOf("\n", MAX_SLACK_BODY);
    text = `${text.slice(0, cut > 0 ? cut : MAX_SLACK_BODY)}\n…\n_The full text goes to GitHub._`;
  }
  return text;
}

/** A draft as text (the test console and saved tests): the sentence, the kind and title, the body. */
export function draftText(
  intro: string | null,
  issue: Pick<IssueDraftResult, "kind" | "title" | "body">,
): string {
  return [intro, `*${KIND_LABELS[issue.kind]}:* ${escapeMrkdwn(issue.title)}`, slackBody(issue.body)]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * A draft's Slack message (Block Kit and the plain text for notifications):
 * open with Create and Cancel buttons (none without the GitHub App), failed
 * with the reason and Try again, or the line that it was created or cancelled.
 */
export function draftMessage(view: DraftView): { text: string; blocks: SlackBlock[] } {
  const label = KIND_LABELS[view.kind];
  const title = view.title ?? "";
  const repository = escapeMrkdwn(view.repository);
  if (view.status === "created" && view.issueUrl && isSlackLink(view.issueUrl)) {
    const line = `:white_check_mark: Created <${view.issueUrl}|#${view.issueNumber ?? ""} ${escapeMrkdwn(title.replace(/[|>]/g, " "))}> by ${user(view.actedBy)}`;
    return {
      text: `Created issue #${view.issueNumber ?? ""} in ${view.repository}`,
      blocks: [section(line)],
    };
  }
  if (view.status === "cancelled") {
    const line = `Cancelled by ${user(view.actedBy)}${title ? `: ~${escapeMrkdwn(title)}~` : "."}`;
    return { text: "Issue draft cancelled", blocks: [section(line)] };
  }
  if (view.title === null || view.body === null) {
    return { text: "Issue draft expired", blocks: [section(failureReason("expired", view.repository))] };
  }
  const blocks: SlackBlock[] = [];
  if (view.intro) blocks.push(section(view.intro));
  blocks.push(section(`*${label}:* ${escapeMrkdwn(title)}`), section(slackBody(view.body)));
  const link = `<https://github.com/${view.repository}|${repository}>`;
  const actions: Button[] = [];
  if (view.status === "failed") {
    blocks.push({
      type: "context",
      elements: [mrkdwn(`:warning: ${failureReason(view.errorCode ?? "unknown", view.repository)}`)],
    });
    actions.push(
      button("Try again", ISSUE_ACTIONS.retry, view.id, true),
      button("Cancel", ISSUE_ACTIONS.cancel, view.id),
    );
  } else if (view.status === "creating") {
    blocks.push({ type: "context", elements: [mrkdwn(`Creating the issue in ${link}…`)] });
  } else if (view.canCreate) {
    blocks.push({
      type: "context",
      elements: [mrkdwn(`Anyone here can create it. It will be public in ${link}.`)],
    });
    actions.push(
      button("Create issue", ISSUE_ACTIONS.create, view.id, true),
      button("Cancel", ISSUE_ACTIONS.cancel, view.id),
    );
  } else {
    blocks.push({
      type: "context",
      elements: [
        mrkdwn(
          `Creating issues needs the GitHub connection: an admin can set up the GitHub App in Crew. Until then, copy the draft to ${link}.`,
        ),
      ],
    });
  }
  if (actions.length) blocks.push({ type: "actions", elements: actions });
  const text =
    view.status === "failed"
      ? `Could not create the issue: ${title}`
      : `Issue draft (${label.toLowerCase()}): ${title}`;
  return { text, blocks };
}

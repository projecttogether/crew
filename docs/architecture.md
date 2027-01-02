# Architecture

An overview for contributors: the parts of Crew, what happens to
a Slack message, and why it is built this way. The rules for writing code are
in [AGENTS.md](../AGENTS.md).

## Processes

One Docker image runs every process; `APP_ROLE` (the image's command) picks
the role:

| Role      | Runs                                                                                                                               |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `web`     | The admin interface: the React app, its API under `/api/v1`, sign-in.                                                              |
| `bot`     | The Slack bot: one Socket Mode connection, the answering pipeline, thread checks, button clicks, maintenance, scheduled test runs. |
| `all`     | Both in one process (simplest setup, one container).                                                                               |
| `migrate` | Applies the database migrations, then exits.                                                                                       |

`compose.yaml` runs `web` and `bot` as separate containers, so the bot keeps
answering while the admin interface is down or being deployed.

The image's command `cli` runs the operator command (`src/cli.ts`, bundled
as `dist/cli.mjs`; `/usr/local/bin/cli` in the image): `cli settings`
lists, shows, applies, removes and tests what admins set in the admin
interface. The routes and the command call the same service functions (in
`modules/`); the command acts as the `operator` (`OperatorPrincipal`),
which only it creates, with an admin's rights. It reads bodies from stdin,
prints only its output on stdout and logs to stderr, starts no server or
bot, and reports nothing to Sentry.

PostgreSQL is the only stateful dependency: agents, providers, knowledge
sources, encrypted credentials, the conversation log, sessions and the bot's
status are tables.

```
 admin interface (web)                                   Slack
   React app · /api/v1 · /api/auth (OIDC)                  ▲ │ Socket Mode (outbound
        │ writes + NOTIFY                                  │ ▼  WebSocket, no public URL)
        ▼                                             ┌──────────────┐
   PostgreSQL ──── agents, providers, sources ──────▶ │  bot process │──▶ model providers
        ▲          (LISTEN, and every minute)         │              │──▶ knowledge search APIs
        └──── exchanges, heartbeat ◀──────────────────└──────────────┘──▶ GitHub (Product Owners)
```

## A message, step by step

1. **Slack delivers the event** over the Socket Mode connection. The bot
   acknowledges it at once (Slack redelivers events not acknowledged within
   three seconds).
2. **Filter without a model** (`bot/handler.ts`): only channels with an
   enabled agent; no bots, edits or the bot's own messages; nothing older
   than 15 minutes (no late answers after downtime). Top-level messages
   count in reply mode "questions", or with a mention; thread replies count
   with a mention, or as follow-ups from the person the agent answered in
   that thread (if the agent allows it and the reply mentions nobody else),
   or under a headline
   (below) when the poster replies.
3. **Record the exchange** (outcome `pending`): one row per Slack message
   (unique on channel and message timestamp), so a redelivered event stops
   here. From now on the message survives a restart
   ([below](#restarts-and-deploys)). The answer waits in a queue;
   `BOT_CONCURRENCY` messages are answered at a time.
4. **Triage** (`agent/pipeline.ts`): one model call decides whether to answer
   and writes one to three search queries. Most chatter ends here, silently.
   A top-level message that only names a topic is a **headline** (if the
   agent waits for requests): the agent posts its headline message, if any,
   and treats the poster's replies in that thread as the request. Each such
   reply waits 30 seconds outside the queue (`Bot.later`), then goes ahead
   only if the poster wrote nothing newer (the newest reply answers for all,
   with the earlier ones as thread) and no colleague replied; otherwise its
   exchange is deleted.
5. **Search** every knowledge source with every query, in parallel; merge
   the passages by rank (at most 12) and give each a ref (`S1`, `S2`, …).
6. **Answer:** one model call with the passages, the thread and the
   question. It answers only from the passages and names the refs it used,
   or reports that they don't answer the question.
7. **Post** in the thread: the answer converted to Slack mrkdwn, plus links
   to the cited passages (each page once, and none the answer already
   links). The model never writes links of its own into that
   line. Links in the answer stay links only when their URL appears in the
   passages or the instructions; others keep just their text. Without an
   answer, the agent posts its escalation message or stays silent; under a
   headline, its headline message; on
   errors it posts the error message from the settings and alerts the alert
   channel. `agent/reply.ts` renders every reply.
8. **Update the exchange** with outcome, sources, model and tokens before
   posting (step 7), and with the reply's timestamp and the timing after it.

Steps 4 to 6 are a support agent's; a Product Owner works differently
([below](#product-owner-agents)). The test console, saved tests and
`cli tests run` run steps 4 to 7 through the same code (`simulate`, then
`replyFor`), without Slack: a Product Owner's message without a mention
goes through the thread check ([below](#watching-threads)) as in Slack.

## Product Owner agents

An agent's role (`support` or `product_owner`) decides what `runPipeline`
does. A Product Owner knows one product from its GitHub repositories:

- **When it answers:** when someone mentions the bot, top-level or in a
  thread (step 2). Its reply mode, follow-up and headline settings are
  ignored; it never stays silent on purpose. Outcomes are `answered`,
  `no_answer` (escalation message or silence, as for support agents),
  `drafted` ([issue drafts](#issue-drafts)) and `error`. Unasked, it may add
  one note to a thread that went quiet ([watching threads](#watching-threads)).
- **Repositories** (`agent/repositories.ts`): the product repository
  (`agents.github_repository`, where issue drafts go) and up to 5 more
  (`agents.additional_repositories`, jsonb `[{repository, contextFiles}]`),
  set by an editor. Each answer loads all snapshots at once; a repository
  other than the product's that cannot be read is named in the prompt as
  unreadable and the agent works with the rest. `GET
/agents/:id/repositories` shows each one's status and which context files
  its snapshot holds.
- **Snapshot** (`github/snapshot.ts`): the newest commit of the default
  branch, downloaded as a tarball (`redirect: manual`; the download URL is
  fetched without the token) and unpacked in memory. Only text files are
  kept: UTF-8 without NUL bytes, at most 512 KB each and 40 MB in all;
  `.git/`, `node_modules/`, `dist/`, `build/`, `vendor/` and lock files are
  left out. Each process keeps one snapshot per repository and checks for a
  new commit at most every 10 minutes, one check per repository at a time; a
  failed refresh keeps the last good snapshot. The bot refreshes the enabled
  Product Owners' snapshots every 10 minutes in the background.
- **Access** (`github/app-auth.ts`): with the GitHub App set up (Admin ›
  GitHub), an installation token for one repository and the permissions a
  call needs (`contents: read`, `issues: read`, `pull_requests: read`,
  `actions: read` or `deployments: read`), cached until 5 minutes before
  it expires. Creating an issue takes a token of its own with only `issues:
write` and `metadata: read`.
  Without the App, or when the App is not installed on the repository,
  public repositories are read anonymously (GitHub's limit is 60 requests
  per hour per address). When the App lacks a permission (GitHub refuses
  the token with 422: code `permission`), a public repository's data is
  read anonymously, and otherwise the tool tells the model which
  permission an admin must grant.
- **Prompt:** the current time in UTC ("It is now Thursday, 2026-12-10
  08:15 UTC", so "the last 48 hours" has a meaning), the agent's
  repositories, its instructions, the context files of all its
  repositories (default `docs/VISION.md` and `CONTEXT.md`; a path ending
  in `/` is a folder), about 60,000 characters in all with a note where
  they were cut, the passages of its knowledge sources if it has any (the
  message is the query), and the conversation. The thread gate's prompt
  has no time.
- **Tools** (`agent/repo-tools.ts`, `agent/tool-loop.ts`): read-only and
  limited to the agent's repositories (with more than one, each tool takes
  a `repository` chosen from them, default the product's):
  `list_files`, `search_code`, `read_file` (at most 400 lines or 40,000
  characters, numbered), `search_issues`, `list_pull_requests` (open,
  merged, closed or all, newest first, optionally since a date and
  matching words), `list_releases`, `list_workflow_runs` (all runs or one
  workflow's, by name or file, for example the deploy workflow; without a
  match it lists the workflows) and `list_deployments` (with the newest
  status of up to 10). The `list_` tools return the newest 15 to 30 items;
  pull requests and runs say when there are more. Paths that are absolute, contain `..` or are not in the snapshot
  are refused. The loop runs until the model calls `final_answer`, with at
  most 12 tool calls and 150 seconds; then a last request offers only
  `final_answer`. The fallback model takes over as for support agents.
- **Links:** every file range read gets a ref (`F1`, `F2`, …), every issue
  or pull request found one (`I12` for issue #12, `P56` for pull request
  #56 of the product repository; `owner/name#12` in another), every
  release, workflow run and deployment one (`R1`, `W1`, `D1`). The posted
  links come from the cited refs: permalinks to the lines at the
  snapshot's commit
  (`https://github.com/{owner}/{repo}/blob/{sha}/{path}#L{a}-L{b}`) and the
  items' GitHub URLs. Links in the answer stay links only when their URL
  appears in what the agent read, or in its instructions. What a tool
  repeats of the model's own input does not count as read (`echoed` in
  `agent/repo-tools.ts`): otherwise injected text could have the agent
  search for a URL with private text in it and then link it.

### Watching threads

`bot/thread-watch.ts` and `agent/thread-check.ts`; per agent with **Watch
threads** (on for a new Product Owner).

- **Recording:** every person's message in the agent's channels (top-level
  or reply; no bots, no edits, not the bot's own, at most 15 minutes old)
  marks its thread in `thread_watches`: ids and times, no text. A top-level
  message without replies is a thread of its own.
- **Due:** quiet for 10 minutes, messages newer than the last check, the
  last one at most 7 days old, no note yet, and the agent has not spoken
  there: no exchange of the agent in the thread that is pending, answered,
  without an answer, a draft or a note, or that has a reply.
- **Claims:** every minute the bot claims due threads in one transaction
  (`FOR UPDATE SKIP LOCKED`, then `claimed_at`), as many as
  `BOT_CONCURRENCY` has room for, and queues their checks with the answers.
  A claim older than 15 minutes counts as abandoned, so a thread whose
  process stopped is checked again; a check that starts while the bot stops
  gives its claim back. Two bot processes never check a thread at the same
  time: releasing, settling and storing act only while the row still has
  the process's `claimed_at`, so a check whose claim was taken over stores
  and posts nothing.
- **Check:** the bot reads the thread (`conversations.replies`: the first
  message and the newest replies, 100 in all; no images). A thread where
  the bot posted or was mentioned is marked as checked without a model call
  (a mention gets its answer). Authors become "person 1", "person 2", …,
  also where they are mentioned. Then the **gate**: one JSON call with the
  context files and the thread, no tools, decides `speak` and gives a short
  reason; most threads end here. Only when it speaks, the **note**: the tool
  loop as for a mention, ending in a note of about 120 words in the
  thread's language, or `silent`. A note on a concrete feature request or
  bug ends with the offer to draft an issue. Both use the agent's model and
  fallback.
- **Order:** the outcome (`note`, `silent` or `error`) is stored as an
  exchange, and the thread as checked, in one transaction (which also
  checks that the agent did not speak meanwhile; when someone wrote in the
  thread during the check, it stores nothing and gives the claim back, and
  the thread is checked again once it is quiet) before the note is posted;
  then the reply's timestamp and `noted_at`. The exchange's message ts is
  the newest person message the check read. A thread with a mention of the
  bot is never checked, so that ts is never a mention's, and a note never
  takes the exchange of an answer (exchanges stay unique per message). A
  restart never posts a note twice; a note that could not be posted becomes
  an `error` and an alert.

### Issue drafts

`agent/issue-drafts.ts` and `bot/interactions.ts`.

- **Asking:** when a mention asks for an issue (any wording or language),
  the agent searches the repository's issues first (a draft without a search
  goes back to the model once; only a search that returned a result
  counts, and a draft still without one is not accepted: `no_answer`) and
  answers with an existing issue that covers it. Issues are drafted only
  for the product repository; the search that counts is one there. Otherwise `final_answer`
  returns `draft_issue`: the kind (`feature`, `bug` or `documentation`), an
  English title (at most 80 characters) and body with sections by kind. The
  code removes Slack mentions, email addresses and phone numbers, and every
  link except those into the agent's own repository that the agent read,
  lists the links of the cited refs in the repository, and cuts the body to
  12,000 characters; a draft left without title or body is not accepted
  (`no_answer`). The footer "Drafted by Crew from a Slack conversation:
  <thread permalink>" is added when the issue is created.
- **Posting:** the draft (`issue_drafts`, status `open`) and the exchange's
  outcome `drafted` are stored in one transaction, then the draft is posted
  in the thread with Block Kit: kind and title, the whole body (in sections
  of at most 3,000 characters: what people see is what GitHub gets), who can create it and where it will be
  public, and the buttons **Create issue** and **Cancel** (their value is the
  draft's ID). Without the GitHub App (the repository is read anonymously)
  there are no buttons.
- **Clicks:** Socket Mode delivers `interactive` envelopes (the manifest
  turns interactivity on; no request URL). The bot acknowledges at once and
  handles `block_actions`; the draft must belong to the click's channel and
  message (a draft whose message ts was not stored yet takes the click's in
  the same update). Creating also needs the draft's agent to be enabled in
  the channel with the draft's repository as its product repository (also
  under a new name, when it was renamed on GitHub);
  otherwise the draft becomes `failed` (code `agent_changed`). **Create** moves it `open → creating` with a conditional update,
  so a second click or a second bot process changes nothing; creates the
  issue (one request, never retried) with the label `enhancement`, `bug` or
  `documentation`; stores `created` with number and URL; and replaces the
  message with "Created #N title by @person". A failure stores `failed`
  with the GitHub error code, shows the reason (for permissions, what an
  admin can do; where the issue may exist, to check the issues first) and
  **Try again** (`failed → creating`). Both are stored only while the draft
  is still `creating` in that attempt (its `updated_at`). **Cancel**:
  `open` or `failed → cancelled`. This is the only place Crew writes to
  GitHub, and only after a person's click.
- **Restarts:** a stop waits for clicks in progress as for answers. A draft
  `creating` for more than 5 minutes (its process stopped; creating takes
  far less) becomes `failed` (code `interrupted`), checked at the start and
  every minute, with the hint to check the repository's issues before
  trying again; it is never created again by itself.

### Saved tests

A run of all saved tests (`modules/test-runs.ts`) gets its `test_runs` row
first; four tests run at a time, each finished one adds to the row's counts,
and the end stores every test's verdict (question, outcome, failure, whether
the expected page was found and cited and the evidence found; no answers) to
compare runs later. An answer test passes when it cites the expected page or
says every phrase of `mustSay` (`judge` in `modules/agents.ts`); `evidence`
only counts whether the search gave the model the answer. A Product Owner's
"posts a note" and "drafts an issue" tests pass on that outcome; nothing is
created on GitHub.
**Run all** runs in the web process in the background, `cli tests run` in
the command's process, and scheduled runs in the bot (`bot/scheduled-tests.ts`):
every hour, the bot starts the runs that are due, one agent after the other,
and posts each result to the alert channel. One run per agent at a time (a
unique index); a scheduled run checks again under the agent's row lock that
it is still due, so two bot processes don't both run it. A run whose counts stopped for 15 minutes, because its process
stopped (a deploy, for example), shows as interrupted, and the schedule runs it
again at the next check; a run that could not start (no model) waits for the
next due time.

## Models

`llm/` has two adapters behind one interface (`LlmClient.chatJson`, and
`chatTools` for Product Owners' tool calls): the
Anthropic SDK for Anthropic, and OpenAI's chat completions for OpenAI,
Mistral AI and every OpenAI-compatible API. Both steps ask for a JSON object
with a hand-written schema (strict structured output); an API that rejects
structured output gets JSON mode, then a plain prompt. Replies are validated
with zod; an invalid reply gets one correction round. When the main model
fails or refuses, the agent's fallback model takes over for the rest of the
message (`agent/model-caller.ts`). Tool calls use Anthropic's `tool_use` and
OpenAI's `tools`; an OpenAI-compatible API that rejects a required or named
tool choice gets `auto`, and the loop asks again for `final_answer` when the
model answers in text. Anthropic models that reject a forced tool choice
(Claude Sonnet 5.5, Opus 5.5) get `auto` and a line in the system prompt that
names the tool to call; the adapter remembers such a model until the process
restarts. Each turn of a tool loop sends the whole conversation again, so the
Anthropic adapter marks its end for the prompt cache (`cache_control`): the
next turn reads the earlier part from the cache. The stored input tokens count
all of them, cached or not. Mistral's reasoning models (`mistral-large-4`,
Magistral) send their reply as chunks, their reasoning in `thinking` chunks and
the answer in `text` chunks; the adapter keeps only the text. A provider's
model list leaves out models that its API marks as unable to chat (Mistral's
`capabilities.completion_chat`: speech, OCR and embedding models).

## Loading the admin app

The first load brings only the frame and the overview; every other page is
loaded when it is opened (`lazyRouteComponent` in the `routes.tsx` of its
module). To keep it that way, what the frame and the `routes.tsx` files import
stays free of page code and of zod: search parameters are read with
`lib/search-params.ts`. The libraries every page needs are a file of their own
(`framework`, `vite.config.ts`), which browsers keep across deploys that don't
change them. The build writes Brotli and gzip copies of scripts and styles
(`scripts/precompress.mjs`), which the server sends to browsers that accept
them; API answers are compressed as they are sent. The reverse proxy needs no
compression of its own.

## Configuration changes

The admin interface and the operator command write to the database and send
`NOTIFY crew_config` in the same transaction. The bot listens on that channel
and reloads within a second; it also reloads every minute. When a reload
fails (database unreachable), the bot keeps its last good configuration.
When the Slack tokens change, it reconnects.

## Staying up

- **Watchdog:** when Slack stays unreachable for `BOT_WATCHDOG_SECONDS`, the
  bot exits with an error; the container restart policy starts a fresh
  process. Rejected tokens don't trigger it (a restart would not help); the
  status page shows the problem instead.
- **Heartbeat:** every 30 seconds the bot writes its state to `bot_status`
  (shown on the admin interface's overview) and, while healthy, touches
  `BOT_HEARTBEAT_FILE` for the container health check.
- **Bounded waits:** model calls time out after 60 seconds with one retry,
  searches after 20 seconds, Slack calls after 20 seconds, GitHub API calls
  after 20 seconds and repository downloads after 60 seconds; a background
  refresh of a snapshot stops after 3 minutes.
- **Visible failures:** errors become a reply ("can't answer right now"), an
  alert in the alert channel (once per agent and error per 15 minutes), an
  error-level log line (and an error report when `SENTRY_DSN` is set), and
  an exchange with outcome `error`.

## Restarts and deploys

Every deploy restarts the bot (`docker compose up` stops the old container,
then starts the new one). A Slack message is neither answered twice nor
lost across it:

- **Stop** (`Bot.stop`, on SIGTERM): the bot closes the Slack connection, so
  Slack sends it nothing more (Slack redelivers events it could not
  deliver), reports `disconnected`, and gives the answers in progress and in
  the queue 45 seconds to finish (`STOP_WAIT_MS`; `compose.yaml` gives the
  container a minute). Replies that wait under a headline are not run early.
- **What a stop leaves:** every message the agent took on has its exchange
  (step 3). Exchanges still `pending` are the ones a stop, a crash or the
  stop timeout cut short. Their outcome is stored before the reply is posted
  (step 8), so a pending exchange has no reply in Slack yet.
- **Start** (`resumeInterrupted`): once connected, and once no other bot
  process reported `connected` in the last minute, the bot takes up the
  pending exchanges that processes before it recorded in the last 15
  minutes (`findInterrupted`). It reads each message from Slack again and
  handles it as before: a reply under a headline waits again; a message
  that is gone is forgotten; when the bot already replied after the message
  (a version that posted before it stored the outcome), it is left alone.
- **Redelivered events** find their exchange and stop (step 3), also while
  the exchange is being resumed.

What is left: a process killed in the moment between storing the outcome
and Slack taking the reply loses that one reply; it is never posted twice.
Messages older than 15 minutes get no late answer (step 2). Thread checks
and issue drafts keep the same order ([watching threads](#watching-threads),
[issue drafts](#issue-drafts)).

## Data and privacy

- **Credentials** (API keys, Slack tokens, search secrets, the GitHub App's
  private key) are encrypted with AES-256-GCM and `ENCRYPTION_KEY`. The API
  never returns them; it shows the last four characters (the key: its
  SHA-256 fingerprint, as GitHub shows it).
- **Message texts** (question, answer, reason, search queries) are removed
  after the retention period (`retentionDays`, default 90; 0 stores none).
  Outcome, sources, model, timings and tokens stay for a year.
- **Test runs** keep each saved test's question and verdict, without
  answers, until the agent is deleted.
- **Thread watches** hold ids and times, no text; a watch goes 7 days after
  its thread's last message. A check's exchange keeps the thread (authors as
  "person 1", …) as its question, under the retention period like other
  texts.
- **Issue drafts** keep their title and body for the retention period, at
  least a day so that they can still be created (with retention 0, until
  they are created or cancelled); ids, status and the issue's number stay a
  year.
- **Logs and error reports** carry identifiers, never message texts or keys.
  The sign-in library writes through the app's logger too (`auth/log.ts`).
- **Model providers** receive the question, the thread and the passages
  found; for Product Owners also the repositories' files, issues, pull
  requests, releases, runs and deployments the agent
  reads. With **Watch threads** on, every thread of a Product Owner's
  channels that goes quiet is sent to the agent's model (the gate), not
  only messages that mention it. Choose providers your organization allows
  for that data.
- **Public issues:** a created issue is public in a public repository. The
  prompt forbids names, personal data and internal details, and the code
  removes Slack mentions and unread links; a person reads the draft before
  clicking **Create issue**.
- **Prompt injection:** retrieved passages and Slack messages are marked as
  data, and cannot end their block of the prompt or pose as another
  message (`asData`, `messageText` in `agent/prompts.ts`). They can still influence search queries and answers. A support
  agent's model cannot choose a search destination or run other tools.
  Limit each source to material its Slack audience may read.
- **Prompt injection, Product Owners:** a repository's files, issues,
  pull requests, releases and run names are written by whoever can push or
  open issues, and the tools' results are marked as data, but they can
  still steer the answer: what the agent reads, says and links. The tools
  only read, and only the repositories an editor set for the agent: the
  model picks one from that list, never a name of its own; each token is
  scoped to one repository, and searches are limited to it (`repo:`, `org:`
  and similar qualifiers are removed from the model's words, results from
  elsewhere dropped). So injected text cannot write anywhere or reach
  repositories outside the list; links still come only from what the agent
  read. Text from one repository can make the agent quote another of its
  repositories, for example a private content repository, in an answer;
  issue drafts link only into the product repository and the prompt
  forbids quoting the others there, but a person still reads the draft
  before creating it. Anyone who can mention the bot in the agent's
  channels can read, through it, what all its repositories hold: give a
  Product Owner only channels whose members may read every one of them,
  and keep secrets out of repositories.

## Sign-in and roles

Better Auth with one OpenID Connect provider; no passwords. Nobody can sign
up: people sign in once an admin added their email address, and addresses in
`ADMIN_EMAILS` are always active admins (first setup and recovery).
The provider's tokens are used during the sign-in only and never stored.
Admins manage everything; editors manage agents, tests and the
conversation log, but not providers, keys, Slack, users or settings.

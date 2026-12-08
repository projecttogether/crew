# Architecture

An overview for contributors: the parts of Crew, what happens to
a Slack message, and why it is built this way. The rules for writing code are
in [AGENTS.md](../AGENTS.md).

## Processes

One Docker image runs every process; `APP_ROLE` (the image's command) picks
the role:

| Role      | Runs                                                                                                 |
| --------- | ---------------------------------------------------------------------------------------------------- |
| `web`     | The admin interface: the React app, its API under `/api/v1`, sign-in.                                |
| `bot`     | The Slack bot: one Socket Mode connection, the answering pipeline, maintenance, scheduled test runs. |
| `all`     | Both in one process (simplest setup, one container).                                                 |
| `migrate` | Applies the database migrations, then exits.                                                         |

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
`cli tests run` run steps 4 to 7 through the same code (`runPipeline`, then
`replyFor`), without Slack.

## Product Owner agents

An agent's role (`support` or `product_owner`) decides what `runPipeline`
does. A Product Owner knows one product from its GitHub repository:

- **When it answers:** only when someone mentions the bot, top-level or in a
  thread (step 2). Its reply mode, follow-up and headline settings are
  ignored; it never stays silent on purpose. Outcomes are `answered`,
  `no_answer` (escalation message or silence, as for support agents) and
  `error`.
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
  GitHub), an installation token for that one repository, with `contents:
read` and `issues: read`, cached until 5 minutes before it expires.
  Without the App, or when the App is not installed on the repository,
  public repositories are read anonymously (GitHub's limit is 60 requests
  per hour per address).
- **Prompt:** the agent's instructions, its context files (default
  `docs/VISION.md` and `CONTEXT.md`; a path ending in `/` is a folder),
  about 60,000 characters in all with a note where they were cut, the
  passages of its knowledge sources if it has any (the message is the
  query), and the conversation.
- **Tools** (`agent/repo-tools.ts`, `agent/tool-loop.ts`): read-only and
  limited to the agent's own repository: `list_files`, `search_code`,
  `read_file` (at most 400 lines or 40,000 characters, numbered) and
  `search_issues`. Paths that are absolute, contain `..` or are not in the
  snapshot are refused. The loop runs until the model calls `final_answer`,
  with at most 12 tool calls and 150 seconds; then a last request offers
  only `final_answer`. The fallback model takes over as for support agents.
- **Links:** every file range read gets a ref (`F1`, `F2`, …), every issue
  found one (`I12` for issue #12). The posted links come from the cited
  refs: permalinks to the lines at the snapshot's commit
  (`https://github.com/{owner}/{repo}/blob/{sha}/{path}#L{a}-L{b}`) and
  issue URLs. Links in the answer stay links only when their URL appears in
  the files or issues the agent read, or in its instructions.

A run of all saved tests (`modules/test-runs.ts`) gets its `test_runs` row
first; four tests run at a time, each finished one adds to the row's counts,
and the end stores every test's verdict (question, outcome, failure, whether
the expected page was found and cited and the evidence found; no answers) to
compare runs later. An answer test passes when it cites the expected page or
says every phrase of `mustSay` (`judge` in `modules/agents.ts`); `evidence`
only counts whether the search gave the model the answer.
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
model answers in text.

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
Messages older than 15 minutes get no late answer (step 2).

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
- **Logs and error reports** carry identifiers, never message texts or keys.
- **Model providers** receive the question, the thread and the passages
  found; for Product Owners also the repository's files and issues the agent
  reads. Choose providers your organization allows for that data.
- **Prompt injection:** retrieved passages and Slack messages are marked as
  data. They can still influence search queries and answers. A support
  agent's model cannot choose a search destination or run other tools.
  Limit each source to material its Slack audience may read.
- **Prompt injection, Product Owners:** a repository's files and issues are
  written by whoever can push or open issues, and the tools' results are
  marked as data, but they can still steer the answer: what the agent
  reads, says and links. The tools only read, and only the agent's own
  repository (an installation token scoped to it; issue searches are
  limited to it), so injected text cannot write anywhere or reach other
  repositories; links still come only from what the agent read. Anyone who
  can mention the bot in the agent's channels can read, through it, what
  the repository holds: give a Product Owner only channels whose members
  may read the repository, and keep secrets out of repositories.

## Sign-in and roles

Better Auth with one OpenID Connect provider; no passwords. Nobody can sign
up: people sign in once an admin added their email address, and addresses in
`ADMIN_EMAILS` are always active admins (first setup and recovery).
Admins manage everything; editors manage agents, tests and the
conversation log, but not providers, keys, Slack, users or settings.

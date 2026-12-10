# Admin guide

How to set up and run agents in the admin interface. The overview page shows
the bot's state, the setup steps still open, the last 24 hours and recent
errors.

Providers, knowledge sources, Slack, GitHub, agents and the settings can also be set
on the server, without a browser
([Settings from the command line](deployment.md#settings-from-the-command-line)).
The audit log shows those changes with the actor `operator` and the command.

## Roles

| Role   | Can                                                                                                           |
| ------ | ------------------------------------------------------------------------------------------------------------- |
| Admin  | Everything: Slack, GitHub, providers and API keys, knowledge sources, agents, users, settings, the audit log. |
| Editor | Agents (instructions, channels, models, knowledge), the test console and tests, the conversation log.         |

Add people on the **Users** page by email address; they sign in with the
organization's sign-in provider. Deactivating someone ends their sessions.

Editors can run searches on any configured knowledge source and read
conversations from all agents, including those in private Slack channels.
Give the editor role to people authorized to see that data.

## 1. Connect Slack

On the **Slack** page:

1. Enter the app's name and copy the manifest. In Slack, open
   [Create an app](https://api.slack.com/apps?new_app=1) → **From a
   manifest**, choose the workspace and paste it. The manifest turns on
   Socket Mode and interactivity (the buttons under issue drafts) and
   requests the scopes and events the bot needs. For an existing Slack app,
   paste the new manifest under **App Manifest** in the app's settings and
   save it; reinstall the app if Slack asks.
2. **Install to Workspace** and copy the **Bot User OAuth Token**
   (`xoxb-…`).
3. Under **Basic Information → App-Level Tokens**, create a token with the
   scope `connections:write` and copy it (`xapp-…`).
4. Paste both tokens, save, and **Check connection**.

Required scopes let the bot read channel messages and answer. Optional
scopes enable: reading screenshots (`files:read`), a name and icon per agent
(`chat:write.customize`), the 👀 reaction while it works
(`reactions:write`), and 👍/👎 feedback (`reactions:read`).

Invite the bot to every channel an agent watches: `/invite @<app name>`.
The bot only receives messages from channels it is a member of.

Optionally choose an **alert channel**: automatic test runs post their
result there too. When an agent fails (a model or a
knowledge source is unreachable), the bot posts there, at most once per agent
and error every 15 minutes.

## 2. Add a model provider

On the **Providers** page, add Anthropic, OpenAI or Mistral AI with an API
key, or an **OpenAI-compatible API** with its base URL (Azure OpenAI, a
self-hosted vLLM or Ollama; the key is optional there). **Test** sends a tiny
request to a model you choose.

Keys are stored encrypted and never shown again; the page shows their last
four characters. A provider in use by an agent cannot be deleted.

## 3. Add a knowledge source

On the **Knowledge sources** page, add the search API the agents should use
and test it with a query. [Knowledge sources](knowledge-sources.md)
describes the request, authentication and response mapping.

## 4. Connect GitHub (for Product Owners)

Product Owner agents read their product's GitHub repository. Public
repositories work without this step (anonymously, within GitHub's limit of 60
requests per hour per server address). For private repositories, and for a
higher limit, connect a GitHub App on the **GitHub** page:

1. On GitHub, open the settings of the organization that owns the
   repositories → **Developer settings → GitHub Apps → New GitHub App**.
   Give it a name and a homepage URL (any page, for example the admin
   interface's address), and turn off **Webhook → Active**.
2. Under **Repository permissions**, set **Contents: Read-only**, **Issues:
   Read and write**, **Pull requests: Read-only**, **Actions: Read-only**,
   **Deployments: Read-only** and **Metadata: Read-only**. Crew reads files,
   issues, pull requests, releases, workflow runs and deployments, and
   creates an issue only when someone clicks **Create issue** under a draft
   (a token with only that permission). An existing App that lacks one of
   these needs it added, and each installation must accept the new
   permissions (GitHub asks the organization's owners). Until then, Crew
   reads that kind of data of a public repository anonymously; for a
   private one, the tool tells the agent which permission is missing.
   Under
   **Where can this GitHub App be installed?**, choose **Only on this
   account**, then **Create GitHub App**.
3. On the App's page, note the **App ID**. Under **Private keys**, choose
   **Generate a private key**; GitHub downloads a `.pem` file.
4. **Install App** → the organization → **Only select repositories** → the
   products' repositories, including private ones a Product Owner reads
   besides its product's (for example a content or deployment repository).
   Install it only on repositories the Product Owners' channels may read:
   people there can learn what the repositories hold, and create issues in
   a product repository.
5. On the **GitHub** page, enter the App ID, paste the whole `.pem` file,
   save, and **Check**: it lists the repositories the App can read.

The key is stored encrypted; the page shows only its fingerprint
(`SHA256:…`), as GitHub lists it under **Private keys**, so you can tell
which key is in use. To change keys, generate a new one on GitHub, paste it
here, then delete the old one on GitHub. A repository the App is not
installed on is read anonymously if it is public.

Editors can point a Product Owner agent at any repository the App is
installed on, read it in the test console and answer from it in their
agent's channels. Install the App only on repositories that editors and
those channels may read.

## 5. Create an agent

On the **Agents** page:

- **Role:** **Support** answers questions in its channels from its
  knowledge sources (everything below). **Product Owner** knows one product
  from its GitHub repositories ([below](#product-owner-agents)).
- **Instructions:** what the agent helps with, what it leaves to people, its
  tone, and anything it should always say. They are part of every prompt.
  Name the language of the knowledge base if it differs from the questions
  ("The knowledge base is in German").
- **Model:** the provider and model, and optionally a **fallback** on another
  provider, used when the main model fails or refuses.
- **Channels:** the Slack channels the agent watches. A channel belongs to
  one agent.
- **Knowledge sources:** where the agent searches.
- **Replies:** answer questions without a mention, or only when mentioned.
  Thread replies always need a mention, unless "answer follow-ups in its
  threads" is on; then the person it answered gets an answer to their
  replies in that thread too, unless they mention someone else. Colleagues'
  replies there are for people.
- **When nothing answers the question:** post the escalation message (for
  example "I couldn't find this. Please ask @it-team.") or stay silent.
- **Wait for the request after a headline:** when a message only names a
  topic ("Question about the VPN") and the request follows in its thread,
  the agent answers the poster's replies there. It waits 30 seconds after
  each reply, so a request in several messages gets one answer, and stays
  out once a colleague replies in the thread. Under the headline it posts a
  message; the default asks to write the whole request in one message next
  time. Change it, or empty it to post nothing. Replies still waiting are
  lost when the bot restarts.
- **Messages addressed to colleagues:** the agent stays silent on them,
  unless the instructions say otherwise (for example "In this channel, a
  mention of IT staff is a normal request.").
- **Name and icon in Slack**, and whether the agent reads attached images.

A new agent starts disabled. Enable it once the test console answers well.

### Product Owner agents

A Product Owner answers questions about one product: what it does, why,
where something is in the code, what is planned and which issues exist. Set
up:

- **Repositories:** the product repository (`owner/name`, for example
  `example-org/example-app`; issue drafts go there) and up to 5 more, for
  example the product's content or deployment repository. The agent reads
  each default branch's newest commit. Each repository is a card: a saved
  agent shows the commit it read, how many text files it holds, and
  whether it reads through the GitHub App, anonymously, or not at all (and
  why). The card's menu changes the name, makes another repository the
  product repository, or removes it.
- **Context files**, per repository: files the agent always reads (default
  `docs/VISION.md` and `CONTEXT.md` in the product repository; a path
  ending in `/` means every text file in that folder), about 60,000
  characters for all repositories together. Each file shows whether the
  saved snapshot holds it (a folder: how many files); a missing one is
  marked. Put the product's vision, its users and its vocabulary there.
  Other files, issues, pull requests, releases, workflow runs and
  deployments the agent reads when a question needs them, with read-only
  tools. It knows today's date, so "what was deployed in the last 48
  hours" works.
- **Knowledge sources** are optional; the agent searches them with the
  message itself.
- **Instructions, model, channels, escalation message, name and icon** work
  as for support agents.

A Product Owner answers when someone mentions the bot, in a channel or in a
thread; the reply, follow-up and headline options don't apply. Its answer
links to the lines of the files it cites, at the commit it read, and to the
issues, pull requests, releases, runs and deployments it cites. Anyone who
can mention it in its channels can learn what the repositories hold through
it: give it only channels whose members may read every one of them.

**Watch threads** (on by default): the agent also reads each thread of its
channels once nobody wrote in it for 10 minutes, and adds one short note
when it can add something: product context, a conflict with the vision or
roadmap, related issues, how the product works today, or the offer to draft
an issue. Most threads get nothing. It never adds a note where it already
answered or was mentioned, and threads older than 7 days are not read.
Every thread that goes quiet is sent to the agent's model provider; turn
the setting off where that is not wanted.

**Issue drafts:** mention the bot and ask for an issue ("create an issue for
this", "make this a bug report", "Leg dafür ein Ticket an"). The agent first
looks for an existing issue and names it if there is one. Otherwise it
posts a draft: a feature request, bug report or documentation change, with
a title and an English description, and the buttons **Create issue** and
**Cancel**. Anyone in the channel can click them; the issue is created once,
in the agent's repository, public if the repository is. Email addresses
and phone numbers are removed, and links lead only into the repository;
check the draft for names and internal details before creating it. Without the GitHub App the
draft has no buttons: copy it by hand. When creating fails, the message
says why (for a missing permission, what an admin can do) and offers **Try
again**.

After the update that added these, paste the new Slack manifest into the
existing Slack app ([Connect Slack](#1-connect-slack)), grant the GitHub App
**Issues: Read and write** ([Connect GitHub](#4-connect-github-for-product-owners)),
and invite the bot to the agent's channels as before.

## 6. Test

The **Test** tab of an agent has a console: ask a question (optionally with
earlier thread messages, as a mention, or with screenshots) and see whether
the agent would answer, what it searched for, which passages it found and
cited, and the message it would post. The console uses the form's current
values, so you can test changes before saving them.

Save good questions as **tests**: "should answer" (optionally citing a
given page, a link to a section of it counts too, or saying the phrases under
**Must say**: either passes), "should stay silent" (thanks, chatter, requests for people),
"should wait for the request" (headlines), or "should leave it to a person"
(the pages don't cover it, or only a person can do it: the agent posts its
escalation message or nothing). For a Product Owner, the console and tests
run as in Slack: with **Treat as a mention** it answers or drafts an issue;
without, the question and earlier messages are read like a thread that went
quiet. Its tests can also expect "should post a note" and "should draft an
issue" (nothing is created on GitHub).
Run them after every change to the instructions or the knowledge.

**Run all** runs every saved test in the background, four at a time; the
button shows how far it got, and you can leave the page. Each run costs model
tokens, as answers in Slack do. **Run all automatically** (every week or
every month) lets the bot run them by itself and post the result to the alert
channel, with the change since the run before.

**Test runs** keeps every run of all saved tests (from Run all, the schedule
or the command line): when it ran, how many tests passed, the change since the
run before, and, for tests with an expected page, how often the search found
that page and how often the answer cited it. Not found points to the search or
the pages; found but not cited points to the answer. For tests with
**Evidence** (a sentence of the page that answers the question), it shows how
often a passage the model got contained it. Open a run to see which tests
newly fail or newly pass.

A larger test set, such as one a model wrote from the knowledge pages, is
saved at once with `cli tests import --agent <id>`, or runs once without being
saved with `cli tests run --agent <id> --stdin`
([deployment](deployment.md#tests-from-the-command-line)).

## Conversation log

**Conversations** lists every message an agent considered: the outcome
(answered, silent, waits for the request, no answer, error), the reason, the cited sources, how
many passages the search found, model, time and tokens, 👍/👎 feedback from Slack, and a link to the message.
Messages the agent never considered (in "mentions" mode, or replies between
people) are not recorded.

Unanswered and 👎 questions show where the knowledge base needs a page: with
0 passages found, the search found nothing; with passages found but no
answer, the pages don't hold the answer.

## Settings

- **Retention:** days the texts of questions and answers are kept (default
  90). Afterwards only outcome, sources, model, timing and tokens remain. 0
  stores no texts at all. Issue drafts keep their title and description at
  least a day, so that they can still be created.
- **Error message:** what agents post when they fail.
- **Working reaction:** the emoji added to a question while the agent works
  on it (empty for none).

Every change in the admin interface is listed in the **Audit log**, without
secrets.

## Showing Crew to others

**Hide data** at the top right blurs who people are and what they wrote:
names, email addresses and Slack users; questions, answers, reasons and
sources of conversations; saved tests and their last answers; the agents'
instructions and messages; the audit log's entries. Agents, channels,
outcomes and numbers stay readable. It stays on in this browser, also after
a reload and in other tabs, until it is switched off. It only changes what
the screen shows; the data is still in the page. A question asked under
**Test** and its answer are not blurred, so that a live test can be shown.

## Version

The overview page and **My settings → About** show the version that runs:
the commit it was built from. New versions arrive with deploys
([Deployment](deployment.md#upgrades)); the bot answers on through a deploy.

# Crew

ProjectTogether's open-source AI agents for Slack. Each agent has a role:

- **Support:** people ask questions in a support channel; the agent searches
  your knowledge base and answers in the thread, with links to the pages it
  used. When it doesn't know, it says who to ask instead, or stays silent and
  lets a person answer.
- **Product Owner:** the agent knows one product from its GitHub
  repositories. When someone mentions the bot, it reads the product's
  documents, code, issues, pull requests, releases and deployments and
  answers with links to what it used. It adds a
  short note to a quiet thread when it can add something, and drafts GitHub
  issues on request that anyone in the channel can create with one click.

Admins set everything up in a web interface: the model providers and their
API keys, where the knowledge comes from, and any number of agents, each
with its own instructions, Slack channels, model and knowledge. The same
settings can be set on the server with `cli settings`, without a browser.

```
#it-help ─── Slack (Socket Mode) ──▶ bot ──▶ 1. answer or stay silent?
                                         2. search the knowledge sources
                                         3. answer from what it found
                                         4. reply in the thread, with sources
admin interface ──▶ PostgreSQL ◀── bot reloads agents and settings on every change
```

## Features

- **Several agents**, each with a role, instructions, Slack channels, reply
  behavior (answer questions without a mention, or only when mentioned) and
  its own knowledge sources.
- **Product Owner agents** read their product's GitHub repositories (the
  product's and, for example, its content or deployment repository):
  context files such as `docs/VISION.md` always, and more with read-only
  tools (list, search and read files; search issues; list pull requests,
  releases, workflow runs and deployments since a date). Public
  repositories work without setup; private ones need a GitHub App.
- **Thread notes:** a Product Owner reads threads that went quiet and adds
  at most one note, only when it adds something (one cheap model call
  decides first).
- **Issue drafts:** asked for an issue, a Product Owner looks for an existing
  one, or drafts a feature request, bug report or documentation change.
  Anyone in the channel creates it with a button; it is created once, and
  only after that click.
- **Model providers:** Anthropic, OpenAI, Mistral AI, and any
  OpenAI-compatible API (Azure OpenAI, a self-hosted vLLM or Ollama). Each
  agent has a main model and an optional fallback model on another provider.
- **Knowledge sources** over HTTP: any search API that takes a query and
  returns passages with titles and URLs. Credentials live with the source, so
  the source decides what each agent may read
  ([Knowledge sources](docs/knowledge-sources.md)).
- **Grounded answers:** the agent answers only from the sources it found and
  links only to their URLs.
- **Screenshots:** agents can read images attached to questions.
- **Test console:** ask an agent a question in the admin interface, see what
  it searched, what it found and what it would post, also for unsaved
  changes. Saved test questions run on demand or every week or month; the
  runs are kept, so you can compare them over time.
- **Conversation log** with 👍/👎 feedback from Slack, and automatic removal
  of message texts after a retention period.
- **Built to stay up:** the bot runs as its own process and needs no public
  address. It keeps working when the admin interface is down, keeps the last
  good configuration when the database is unreachable, and exits for a
  restart when Slack stays unreachable. Errors go to an alert channel.
- **Deploys at any time:** a restart lets the answers in progress finish and
  takes up what it cut short, so no question is answered twice or lost.
- **Sign-in with OpenID Connect** (Keycloak, Microsoft Entra ID, Google, or
  "Sign in with Slack"); admins and editors.

## Documentation

- [Deployment](docs/deployment.md): run it on a Linux server (Debian,
  Ubuntu), settings from the command line, sign-in, upgrades, builds and
  deploys, backups.
- [Configuration](docs/configuration.md): every environment variable.
- [Admin guide](docs/admin-guide.md): connect Slack and GitHub, add
  providers and knowledge sources, set up and test agents.
- [Knowledge sources](docs/knowledge-sources.md): the search API contract.
- [Architecture](docs/architecture.md): how it works inside.
- [Contributing](CONTRIBUTING.md): development setup and checks.

Hono server, React admin app, PostgreSQL, one Docker image.

## Quick start (development)

```sh
docker compose -f compose.dev.yaml up -d   # PostgreSQL 18 and a Keycloak for sign-in
cp .env.example .env.local
npm ci
npm run dev
```

Open http://localhost:5173 and sign in as `ada@example.org` (password
`crew-dev`). The bot stays idle until a Slack app is connected on
the **Slack** page.

## License

Copyright 2026 ProjectTogether gGmbH

Licensed under the [Apache License 2.0](LICENSE).

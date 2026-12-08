# Contributing to RelayBoss

Thanks for helping. Bug reports, provider adapters, docs fixes and features from the [roadmap](ROADMAP.md) are all
welcome. By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- **Bugs:** open an issue with the bug report template. Include the RelayBoss version, provider(s) and what you
  expected. Remove phone numbers, email addresses, tokens and keys from logs.
- **Features and new providers:** open an issue first so we can agree on the shape before you write code.
- **Security issues:** do not open a public issue — see [SECURITY.md](SECURITY.md).

## Development setup

Requires [mise](https://mise.jdx.dev) (pins Node and pnpm) and Docker.

```sh
mise install
pnpm install
cp .env.example .env              # set SIGNING_SECRET; ADMIN_AUTH_DISABLED=true for local work
docker compose up -d              # Postgres + S3
pnpm dev:api                      # http://localhost:8080
pnpm dev:admin                    # http://localhost:5173
```

Use **pnpm** only; do not commit `package-lock.json` or `yarn.lock`.

## Project layout

```
apps/api            Hono + zod-openapi API, pg-boss workers, Drizzle schema + migrations, MCP endpoint
apps/admin          React + Vite + shadcn/ui admin UI
packages/providers  WhatsApp / SMS / email provider adapters
packages/shared     Routing, message content, SMS length, phone numbers
packages/email      React Email layout for text/Markdown email
```

## Making a change

1. Fork and create a branch from `main`.
2. Keep each pull request to one concern; small PRs are reviewed faster.
3. Add or update tests for behaviour changes (`apps/api/test`, `packages/*/test`).
4. After changing `apps/api/src/db/schema.ts`, run `pnpm db:generate` and commit the generated migration.
5. Update the README, `.env.example` and OpenAPI descriptions when you change configuration or the API.
6. Run the same checks as CI:

   ```sh
   pnpm lint && pnpm typecheck && pnpm test && pnpm build
   ```

### Conventions

- TypeScript strict mode; lint with oxlint (`pnpm lint`, warnings fail CI).
- The admin UI uses stock [shadcn/ui](https://ui.shadcn.com) components — add them with the shadcn CLI rather than
  hand-rolling new ones.
- Provider adapters implement the interfaces in `packages/providers/src/types.ts` and must not log message
  content, phone numbers or credentials.
- Use `example.com` addresses and placeholder numbers in docs and tests.

## Commit messages and pull requests

Write commit subjects in the imperative ("Add Meta template header media"). Describe what changed and why in the PR,
and link the issue it closes. CI must be green before review.

## License

By contributing you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).

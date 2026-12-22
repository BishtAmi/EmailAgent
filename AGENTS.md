# Repository Guidelines

## Project Structure

The Express backend lives in `apps/backend/`. Start with `src/index.ts` for route registration. Follow requests through `src/routes/` and `src/controllers/`. Gmail operations live in `src/services/gmail.services.ts`, and `src/config/` initializes external clients.

In `src/agents/`, the orchestrator selects classification, context, drafting, and safety tools for each email. Keep shared types in `src/types.ts`. Update `prisma/schema.prisma` and add a migration under `prisma/migrations/` when changing stored data.

## Development Commands

Create a root `.env` using the variables in `README.md`. Keep API keys, OAuth tokens, and real email content out of Git.

- From the repository root, run `docker compose up --build` to start PostgreSQL and the backend. Startup generates Prisma Client and applies migrations.
- Check `http://localhost:5000/` for `AI Email Agent Running`. Run `docker compose down` to stop both services.

Run these commands from `apps/backend/` for local development with Node.js.

- `npm ci` installs locked dependencies.
- `npm run build` compiles strict TypeScript into `dist/`.
- `npm start` runs the compiled server. Supply environment variables to the process and use `localhost` for the Compose database host when running outside Docker.

## Coding Style

Use two spaces, single quotes, and semicolons. Use PascalCase for classes and types, camelCase for functions and variables, and uppercase snake case for tool constants. Follow role-based filenames such as `safety.agent.ts` and `email.controller.ts`. Match surrounding formatting. No formatter or linter is configured.

## Testing

Run `npm test` to build and invoke Node's built-in test runner. To run one suite after building, use `node --test tests/sync.test.cjs`. Name suites `tests/*.test.cjs` and use `node:assert/strict`. Stub Gmail, OpenAI, and Prisma as needed. Cover failure paths and preserve manual approval before sending replies. No coverage threshold is configured.

## Commits and Pull Requests

Recent commits use short imperative subjects such as `feat: update safety agent logic` and `refactor: improve orchestrator agent flow`. In pull requests, describe the behavior change, link related issues, list checks run, and flag migration or environment changes.

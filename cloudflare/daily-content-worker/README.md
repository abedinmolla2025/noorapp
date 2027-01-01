# Noor App Daily Content Worker

Architecture B implementation for a future Cloudflare Worker that invokes an environment-selected Supabase `daily-content` endpoint and dispatches only an explicitly allowlisted rehearsal or Production poster workflow. The Worker never directly dispatches `publish_planned`.

## Scope and current state

The Worker preserves daily `plan_only`, retry/heal, poster rendering, QC, `set_poster`, publication and push safeguards owned by the existing downstream workflows. `fetch()` exposes no dispatch endpoint and returns `404`.

Prepared Cron schedules:

- `0 14 * * *` UTC — daily `plan_only`
- `*/15 * * * *` UTC — `retry_only + heal`

The schedules are configuration for review only. No Worker was deployed, no Cron Trigger was created or activated, no secret was provisioned or bound, and no Supabase or GitHub request was made.

## Environment-injected configuration

The following values are required at runtime and are never accepted from an external request:

- `WORKER_ENV`: exactly `rehearsal` or `production`.
- `SUPABASE_URL`: HTTPS endpoint for the selected environment.
- `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_REF`: fixed target for the selected environment.
- `POSTER_WORKFLOW`: one poster workflow filename from the fixed allowlist.
- `ALLOWED_POSTER_WORKFLOWS`: JSON array containing the explicitly permitted poster workflow filename(s).
- `DAILY_CONTENT_CRON_SECRET`: encrypted, environment-specific Supabase authentication secret.
- `GITHUB_ACTIONS_DISPATCH_TOKEN`: encrypted, environment-specific least-privilege GitHub Actions dispatch credential.

Missing, malformed or inconsistent bindings fail closed before any outbound request. Rehearsal rejects the Production Supabase host, the Production repository identity and workflow names containing `production`. External requests cannot override URL, owner, repository, ref, workflow, allowlist or environment.

## Rehearsal-only configuration procedure

1. Use the `[env.rehearsal]` section in `wrangler.toml` only as a placeholder template.
2. Replace placeholders with an owner-approved non-Production Supabase endpoint and a dedicated rehearsal repository/workflow target. Do not use the Production project, repository or workflow.
3. Provision `DAILY_CONTENT_CRON_SECRET` and `GITHUB_ACTIONS_DISPATCH_TOKEN` only through an explicitly approved encrypted rehearsal binding process. Do not place values in TOML, source, tests, logs or reports.
4. Use a rehearsal-only GitHub credential with only the minimum Actions dispatch/read permissions required by the approved rehearsal design.
5. Run static isolation checks and mock tests before any separate deployment approval. This repository change does not perform binding, deployment or activation.

The Production environment must be configured separately and approved separately. Production values are intentionally not stored in this repository.

## Deployment boundary

Any deployment from this directory must select the explicitly approved environment; for the current local rehearsal preparation the only permitted command shape is:

```bash
npx wrangler deploy --env rehearsal
```

Do not run an unqualified `wrangler deploy`, and do not deploy the base configuration. The `rehearsal` environment has `crons = []`, so this preparation does not activate a Cron schedule.

## Safety behavior

- Strict runtime validation of all target and secret bindings.
- Fixed poster-only workflow allowlist; publication workflow dispatch is prohibited.
- No externally callable dispatch endpoint; `fetch()` returns `404`.
- HTTP/JSON validation before any GitHub dispatch.
- Bounded Supabase retry for transient failures.
- GitHub dispatch timeout/unknown outcome is not blindly retried.
- Active poster-run check plus isolate-local deterministic dedupe guard.
- Deterministic HTTP 4xx responses fail closed.
- Logs contain only sanitized status and schedule metadata; secret values and authorization headers are never logged.

## Local validation

From the repository root:

```bash
node --check cloudflare/daily-content-worker/src/index.mjs
node --check cloudflare/daily-content-worker/test/worker.test.mjs
node cloudflare/daily-content-worker/test/worker.test.mjs
```

The suite uses mocks and static source/config assertions only. It does not contact Supabase, GitHub, Cloudflare or Production.

## Explicit no-deployment boundary

This remediation updates local source, configuration template, tests, documentation and the master report only. It does not create or bind secrets, deploy a Worker, create or activate Cron Triggers, invoke Supabase, dispatch GitHub workflows, modify Production workflows/functions, publish content, commit or push.

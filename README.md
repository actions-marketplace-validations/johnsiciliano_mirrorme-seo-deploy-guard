# MirrorMe SEO deploy guard

Compare a public preview deployment with production before it ships. MirrorMe
captures both sites and blocks accidental `noindex`, canonical changes,
structured-data loss, large main-content loss, redirects, and missing
production routes.

The action is dependency-free, runs on GitHub's Node.js 24 action runtime, and
writes a human-readable report to the job summary.

## Current monorepo usage

Public installation is not available yet. The dedicated
`johnsiciliano/mirrorme-seo-deploy-guard` repository and its `v1` tag have not
been published, so `johnsiciliano/mirrorme-seo-deploy-guard@v1` is not a
working installation target.

Add the action to a workflow. No checkout of this repository is required:

```yaml
- name: Check the preview for SEO regressions
  id: mirrorme
  uses: johnsiciliano/mirrorme-seo-deploy-guard@v1
  with:
    api-key: ${{ secrets.MIRRORME_API_KEY }}
    production-url: https://example.com
    preview-url: https://preview.example.dev
```

`@v1` follows compatible v1 security and
bug-fix releases. Production consumers should prefer the full 40-character
commit SHA of a published release when they require an immutable dependency,
and should not install from `main`.

## Create the secret

Create a dedicated MirrorMe API key with:

- role: `member`;
- scopes: `captures:read` and `captures:write` only;
- a descriptive name such as `github-seo-deploy-guard`.

Store the value as the GitHub Actions repository or environment secret
`MIRRORME_API_KEY`. Prefer an environment secret when only a protected
deployment environment should run the guard. Rotate the key on your normal CI
credential schedule and revoke it immediately if workflow logs or repository
settings expose it.

Never put the key directly in workflow YAML, repository variables, preview
URLs, or build artifacts.

## Manual workflow (recommended)

Start with a manually dispatched workflow. Its preview URL is an explicit
operator input, and `workflow_dispatch` is accepted by the action's default
event-provenance policy:

```yaml
name: SEO deploy guard

on:
  workflow_dispatch:
    inputs:
      preview-url:
        description: Public HTTPS URL for the preview deployment
        required: true
        type: string

permissions:
  contents: read

jobs:
  seo-guard:
    runs-on: ubuntu-latest
    timeout-minutes: 15

    steps:
      - name: Check out MirrorMe
        uses: actions/checkout@v4

      - name: Compare preview with production
        id: mirrorme
        uses: johnsiciliano/mirrorme-seo-deploy-guard@v1
        with:
          api-key: ${{ secrets.MIRRORME_API_KEY }}
          production-url: https://example.com
          preview-url: ${{ inputs.preview-url }}
          max-pages: "25"
          min-content-retention: "0.5"
          ignored-routes: |
            /health
            /preview-only
```

A copy-ready version is available at
[`examples/seo-deploy-guard.yml`](examples/seo-deploy-guard.yml).

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-key` | Yes | — | Member API key scoped to `captures:read` and `captures:write`. |
| `production-url` | Yes | — | Public HTTPS production URL used as the baseline. |
| `preview-url` | Yes | — | Different, public HTTPS preview deployment URL. |
| `api-base` | No | `https://api.mirrorme.cloud` | MirrorMe API base. Change only for a trusted self-hosted deployment. |
| `max-pages` | No | `25` | Maximum pages captured from each deployment, from 1 to 100. |
| `poll-timeout-seconds` | No | `600` | Capture timeout, from 30 to 3,600 seconds. |
| `min-content-retention` | No | `0.5` | Minimum preview-to-production word-count ratio, greater than 0 and at most 1. |
| `ignored-routes` | No | empty | Comma- or newline-separated paths beginning with `/`; maximum 100. |
| `allow-fork-previews` | No | `false` | Permit a fork PR event only after an explicit workflow trust review. |
| `allow-unverified-event` | No | `false` | Permit an event other than `workflow_dispatch` or a provenance-checked `pull_request`; requires an explicit trust review. |
| `fail-on-regression` | No | `true` | Fail the step when the comparison finds a regression. |

Both targets must be publicly reachable. This action does not send browser
sessions, target credentials, authorization headers, or cookies to either
site.

## Outputs

| Output | Values |
| --- | --- |
| `passed` | `true` only when all checks pass; otherwise `false`. |
| `conclusion` | `success`, `failure` for SEO regressions, or `error` when the action could not run. |
| `failed-checks` | Comma-separated check IDs such as `noindex,canonical`. |
| `finding-count` | Number of blocking findings. |
| `summary` | One-line result suitable for downstream workflow logic. |
| `production-capture-id` | Production capture ID when capture creation succeeded. |
| `preview-capture-id` | Preview capture ID when capture creation succeeded. |

With `fail-on-regression: "false"`, a regression leaves the step successful
while `passed` remains `false` and `conclusion` remains `failure`. Operational
errors always fail the action and use `conclusion=error`.

## Security boundary

`workflow_dispatch` and provenance-checked `pull_request` events are accepted
by default. Fork pull requests are rejected unless `allow-fork-previews` is
explicitly enabled, and unverifiable repository ownership fails closed.
`pull_request_target` is always blocked and cannot be enabled by any input.

Other triggers—including `deployment_status`, `push`, `workflow_run`, and
repository dispatches—are denied by default because this standalone action
cannot prove who supplied their preview URL. A reviewed automation may set
`allow-unverified-event: "true"` after it independently constrains the event,
URL source, workflow code, and secret access. The action emits a warning when
that override is used.

The API key is masked before requests begin. Remote error bodies are not copied
to logs unless the API returns an explicit JSON error field. Keep the default
`api-base`; changing it sends the API key to the configured host.

## Development

The checked-in `index.js` is the complete runtime package; it has no npm
dependencies or install step.

```bash
npm test
npm run check
```

This action is developed in the MirrorMe monorepo and published here. Report
issues against this repository.

## License

Apache License 2.0 — see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

This action is licensed separately from the MirrorMe application, which is
GPL-licensed. That is deliberate: consumers embed this action in their own CI
pipelines, and a copyleft licence on build tooling is a barrier to adoption the
action does not need. The separation is clean rather than nominal — the action
has no dependencies, imports no MirrorMe code, and reaches the service only
through its public HTTP API.

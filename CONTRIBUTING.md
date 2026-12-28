# Git Flow for ZotSeek-Core

Use English for changes and pull requests. See the [engineering rules](AGENTS.md) and [local build instructions](README.md#for-developers).

## Everyday changes

Start a short branch from the latest `develop`. Use `fix/`, `feature/`, `refactor/`, `perf/` or `docs/` with a descriptive name. Keep related code, tests and documentation together.

Open a pull request to `develop`. Describe the change and why it matters in one or two sentences. Link an issue when useful. Mention manual checks or gaps only when they add information beyond CI.

Both `develop` and `main` require a pull request and a merge commit. After merging, delete a temporary branch only when its tip is included in the target and no open PR still needs it. Keep all `release/*` branches and published tags.

## Releases and urgent fixes

1. When the scope is ready, branch from `develop` as `release/v<version>`. For an urgent fix to the published version, branch from `main` as `hotfix/<name>`.
2. Finalize the changelog and run `npm run release -- <version>` on that branch, omitting the leading `v` from the argument. Review the version changes and test the XPI in a disposable Zotero profile.
3. Merge the PR into `main` after the full checks pass. Tag the merge commit as `v<version>`. Build and package the XPI from that tag and publish it manually on GitHub. Mark preview versions as pre-releases.
4. Merge `main` back into `develop` by PR so the next cycle includes every release fix.

## Alpha checks

The [CI workflow](.github/workflows/ci.yml) runs a quick check on PRs into `develop` and the full release checks on PRs into `main` or manual runs. Pushes alone do not start a second run.

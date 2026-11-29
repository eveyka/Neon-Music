# Repository Branch Rulesets

This directory stores declarative GitHub repository ruleset definitions used to protect the default branch (`main`) of **Neon Music** (`eveyka/Neon-Music`).

## Included Rulesets

### `main.json`
Protects the `main` (`~DEFAULT_BRANCH`) branch with:
- **Prevent branch deletion** (`deletion`)
- **Block force pushes / non-fast-forward updates** (`non_fast_forward`)
- **Pull request workflow** (`pull_request`) allowing `merge`, `squash`, and `rebase`
- **Required CI status checks** (`required_status_checks`):
  - `verify` — Frontend TypeScript typecheck (`npm run typecheck`) and self-checks (`npm run check`)
  - `rust` — Rust unit tests (`cargo test` inside `src-tauri/`)

## Applying or Updating via GitHub CLI

You can apply `main.json` to the repository rulesets from **Repository Settings → Rules → Rulesets → Import a ruleset**, or via `gh api`:

```bash
gh api \
  --method POST \
  -H "Accept: application/vnd.github+json" \
  /repos/eveyka/Neon-Music/rulesets \
  --input .github/rulesets/main.json
```

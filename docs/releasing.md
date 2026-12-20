# Releases

Successful push CI runs on `main` trigger the release workflow. It releases only
the tested commit if it is still the tip of `main`. A later push needs its own
successful CI run. The workflow uses Bun 1.5.0 to match CI's bundle generation.

Semantic-release uses Conventional Commits since the latest Git tag: `fix:`
produces a patch release, `feat:` a minor release, and a breaking change a major
release. Other commits do not normally release. The existing baseline tag is
`v0.1.0`; manifest versions and manual changelog entries do not set the next
version. Do not move or create tags casually.

Before tagging, the workflow updates the package, plugin and server versions,
rebuilds `server/bundle/index.js`, updates the changelog and commits those
assets. It then creates a GitHub release. It does not publish to npm. The bundle
and its launcher must be committed to the repository before CI can pass.

The workflow's `GITHUB_TOKEN` needs permission to push commits and tags and
create releases. Branch protection or rulesets must allow the release bot to
push to `main`; otherwise the release fails. GitHub does not trigger a new
workflow for the bot's token-authenticated release commit. The input commit has
passed CI, and release preparation rebuilds the bundle, but the generated
release commit does not get a separate CI run. If a release fails, inspect the
Actions log and existing tag/release before retrying; semantic-release may have
already pushed some artifacts.

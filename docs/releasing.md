# Releasing

Every `v*` release tag is an annotated tag signed with the release bot's SSH key. GitHub and the GitLab mirror ([`gitlab.com/factory-components/droid-action`](https://gitlab.com/factory-components/droid-action)) both show these tags as **Verified**, and anyone can check them with `git verify-tag`.

Three pieces keep every release signed:

- The [Release workflow](../.github/workflows/release.yml) is the only way to create a release tag. It signs the tag, verifies it, pushes it, and opens a draft release.
- A tag ruleset restricts `refs/tags/v*` creation to the release deploy key, so the GitHub release form can no longer create an unsigned lightweight tag.
- The [Verify release tag workflow](../.github/workflows/verify-release-tag.yml) checks every `v*` tag push against [`.github/release-signers`](../.github/release-signers) and fails if the tag is not annotated, not signed, or signed by a key that isn't registered for the tagger email.

Tags are immutable in this repository (the "Immutable tags" ruleset blocks updates and deletions), so a bad tag cannot be fixed after it is pushed. That is why the ruleset blocks unsigned tags rather than relying on the check alone.

## Cutting a release

1. Open **Actions → Release → Run workflow**.
2. Enter the version (for example `v15`) and the branch or commit to release (defaults to `main`).
3. Approve the run if the `release` environment requires it.
4. When the run finishes, open the draft release on the Releases page, edit the notes, and publish it.
5. After the next mirror sync (at most 30 minutes), confirm the tag shows **Verified** under **Code → Tags** on GitLab.

## One-time setup

These steps need a repository admin.

### 1. Release bot identity

GitHub and GitLab only show **Verified** when the signing key belongs to an account whose verified email matches the tagger email.

1. Pick a release email, for example `releases@factory.ai`, that someone can receive verification mail at.
2. Create a GitHub user and a GitLab user that both have that email verified.
3. Generate the signing key: `ssh-keygen -t ed25519 -N '' -C releases@factory.ai -f release-signing`.
4. Add `release-signing.pub` to the GitHub user as an SSH **Signing Key**, and to the GitLab user as an SSH key with usage **Signing** (or **Authentication & Signing**).
5. Add a line to [`.github/release-signers`](../.github/release-signers) and merge it into the default branch:

   ```
   releases@factory.ai ssh-ed25519 AAAA...
   ```

### 2. Deploy key for pushing tags

Generate a second key, `ssh-keygen -t ed25519 -N '' -C droid-action-release-push -f release-push`, and add `release-push.pub` under **Settings → Deploy keys** with **Allow write access**. Keep this key separate from the signing key.

### 3. Environment, secrets and variables

Create an environment named `release` under **Settings → Environments**. Optionally require reviewers and limit it to the default branch. Then add:

| Kind     | Name                  | Value                                       |
| -------- | --------------------- | ------------------------------------------- |
| Secret   | `RELEASE_SIGNING_KEY` | Contents of `release-signing` (private key) |
| Secret   | `RELEASE_DEPLOY_KEY`  | Contents of `release-push` (private key)    |
| Variable | `RELEASE_GIT_NAME`    | Tagger name, for example `Factory Releases` |
| Variable | `RELEASE_GIT_EMAIL`   | The bot's verified email from step 1        |

Delete the local private key files once they are stored.

### 4. Tag creation ruleset

Add this ruleset after the steps above are done, since it blocks every other way of creating `v*` tags. Every deploy key with write access can bypass it, so the release deploy key should be the only one.

```sh
gh api -X POST repos/Factory-AI/droid-action/rulesets --input - <<'JSON'
{
  "name": "Release tags",
  "target": "tag",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["refs/tags/v*"], "exclude": [] } },
  "rules": [{ "type": "creation" }],
  "bypass_actors": [
    { "actor_id": null, "actor_type": "DeployKey", "bypass_mode": "always" }
  ]
}
JSON
```

## Verifying a release

Customers can check a tag from either remote:

```sh
git clone https://gitlab.com/factory-components/droid-action.git && cd droid-action
curl -fsSL https://gitlab.com/factory-components/droid-action/-/raw/dev/.github/release-signers > release-signers
scripts/verify-release-tag.sh v15 release-signers
```

Or with plain git: `git -c gpg.ssh.allowedSignersFile=release-signers verify-tag v15`.

## Rotating the signing key

Add the new key to both bot accounts and to `.github/release-signers`, merge, then replace the `RELEASE_SIGNING_KEY` secret. Keep the old key on the accounts and in the file. Removing it makes GitHub and GitLab show older tags as unverified, and `verify-release-tag.sh` would reject them.

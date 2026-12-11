# Releasing

Every `v*` release tag is an annotated tag signed with the release signing key, an SSH key that is used only for signing. GitHub and the GitLab mirror ([`gitlab.com/factory-components/droid-action`](https://gitlab.com/factory-components/droid-action)) both show these tags as **Verified**, and anyone can check them with `git verify-tag`.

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
   If the run fails after pushing the tag, run it again with the same version. It verifies the existing tag and only creates the missing draft.
5. After the next mirror sync (at most 30 minutes), confirm the tag shows **Verified** under **Code → Tags** on GitLab.

## One-time setup

These steps need a repository admin.

### 1. Signer identity

GitHub and GitLab only show **Verified** when the signing key belongs to an account whose verified email matches the tagger email. Release tags are signed as **Factory Droid `<droid@factory.ai>`**, Droid's commit identity, and two bot accounts own that email:

- **GitHub:** the [`factorydroid`](https://github.com/factorydroid) account. It needs no access to the repository.
- **GitLab:** the `factory-release-bot` service account (display name Factory Droid) in the `factory-components` group.

Each account holds the public signing key as a signing-only key (a GitHub **Signing Key**, a GitLab key with usage **Signing**), never as a login key, so the CI copy of the key can sign tags but cannot log in. The same key and email are listed in [`.github/release-signers`](../.github/release-signers).

To set up a signer from scratch:

1. Generate a key used only for release signing: `ssh-keygen -t ed25519 -N '' -C droid@factory.ai -f release-signing`.
2. Add `release-signing.pub` to the `factorydroid` GitHub account under **Settings → SSH and GPG keys → New SSH key**, key type **Signing Key**.
3. GitLab service accounts have no web login, so a group Owner adds the key through the API: create a short-lived token for the service account (`POST /groups/:id/service_accounts/:user_id/personal_access_tokens` with scope `api`), call `POST /user/keys` with that token and `usage_type=signing`, then revoke the token. The service account's email must be confirmed first.
4. Add a line to [`.github/release-signers`](../.github/release-signers) and merge it into the default branch:

   ```
   droid@factory.ai ssh-ed25519 AAAA...
   ```

### 2. Deploy key for pushing tags

Generate a second key, `ssh-keygen -t ed25519 -N '' -C droid-action-release-push -f release-push`, and add `release-push.pub` under **Settings → Deploy keys** with **Allow write access**. Keep this key separate from the signing key.

### 3. Environment, secrets and variables

Create an environment named `release` under **Settings → Environments**. Before adding any secret, set **Deployment branches and tags** to allow only the protected default branch (`dev`) and no tags. Without that, anyone who can push a branch can dispatch an edited copy of the workflow from it and read both private keys. The restriction only controls which workflow definition can use the keys; the `ref` input can still release any commit. Also add the release maintainers as required reviewers, so no release is signed without one of them approving the run. Then add:

| Kind     | Name                  | Value                                       |
| -------- | --------------------- | ------------------------------------------- |
| Secret   | `RELEASE_SIGNING_KEY` | Contents of `release-signing` (private key) |
| Secret   | `RELEASE_DEPLOY_KEY`  | Contents of `release-push` (private key)    |
| Variable | `RELEASE_GIT_NAME`    | `Factory Droid`                             |
| Variable | `RELEASE_GIT_EMAIL`   | `droid@factory.ai`                          |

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

Plain git, `git -c gpg.ssh.allowedSignersFile=release-signers verify-tag v15`, only checks that a listed key made the signature. It does not check that the key is registered for the tagger's email or that the tag was signed under the name `v15`; the script checks both.

## Rotating the signing key

Add the new key to both bot accounts (step 1) and to `.github/release-signers`, merge, then replace the `RELEASE_SIGNING_KEY` secret. Keep the old key on the accounts and in the file. Removing it makes GitHub and GitLab show older tags as unverified, and `verify-release-tag.sh` would reject them.

# Community mini apps

Made a mini app for AntiGem? Keep it in **your own GitHub repository** and list it here. This repository only holds a
small file that points at your app. AntiGem shows it in **Mini Apps → Get apps** next to the official apps, with your
name as the developer, and installs it straight from your repository.

Every listing is pinned to one commit of your repository. The catalog keeps your package's SHA-256 and your developer
key's fingerprint, and AntiGem refuses a download where either differs. So what people install is exactly what was
reviewed, and nothing you push later changes it until a new version is reviewed and merged.

## List your app

1. **Sign your app with your own developer key** (see *One-time setup: your developer key* in the
   [README](../README.md)): `node tools/agapp.mjs sign path/to/app-folder --key ~/you.agkey --out your-app.agapp`.
   Use the same key for every version, forever: phones only update an app to a package signed with the same key.
2. Commit the `.agapp` (and a square icon, optional) to a public GitHub repository, push, and copy the full commit id
   (40 characters).
3. Fork this repository and add **one file**, `community/<id>.json`, where `<id>` is your app's `id`:

   ```json
   {
     "id": "com.yourname.yourapp",
     "owner": "your-github-name",
     "repo": "your-github-name/your-repo",
     "commit": "0123456789abcdef0123456789abcdef01234567",
     "package": "dist/com.yourname.yourapp-1.0.0.agapp",
     "icon": "icon.png"
   }
   ```

   | Field | What it is |
   | --- | --- |
   | `id` | Your app's `id`, the same as in its manifest and in the file name (like `com.yourname.yourapp`). |
   | `owner` | Your GitHub user name. You open the pull request, and you own the listing from then on. |
   | `repo` | Your repository, `owner/name`. It must be under your account, or an organization you are a public member of. |
   | `commit` | The full commit to publish (not a branch or tag). |
   | `package` | The path of the signed `.agapp` file in your repository. |
   | `icon` | Optional: the path of a square png, jpg, webp or svg icon (at most 1 MB). |

4. Open a pull request with only that file. A check downloads your package at that commit, checks its signature and
   reports what it found (your key, the permissions the app asks for). Then a maintainer tries the app and reads the
   code and merges, or asks for changes. Every app and every update is reviewed by a person.

## Publish an update

Raise `version` in your manifest, sign it **with the same key**, commit the new `.agapp`, push, and open a pull request
that changes `commit` and `package` in your `community/<id>.json`. The check links the changes since the listed commit.

## Remove your app

Open a pull request that deletes your `community/<id>.json`. Copies already installed keep working; it just leaves the
catalog.

## Rules

- **One owner per listing.** The GitHub user who adds `community/<id>.json` owns it: only they can change or remove
  it, and `owner` never changes.
- **Only your files.** A pull request that lists an app may only add, change or remove `community/<id>.json` files its
  author owns. Send any other change in a separate pull request.
- **Unique ids.** An id is used once, by an official app or a community one.
- **Your own key.** Community apps are signed by their developer, never with the official AntiGem key, and an update
  keeps the same key and raises the version.
- **Every update is reviewed.**
- **Don't edit `antigem-mini-apps.json` or `dist/`.** They are written after the merge.
- An app that breaks these rules, or that does something its description doesn't say, is removed.

The check is `tools/community.mjs`. You can run it yourself before opening the pull request:
`node tools/community.mjs --check` (Node 18+, nothing to install).

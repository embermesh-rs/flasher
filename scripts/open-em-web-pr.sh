#!/usr/bin/env bash
# Puts a verified, re-vendored vendor/em-web/ on the branch bot/em-web-<tag> and opens (or updates)
# a pull request for review. Never touches main and never merges. Run from a checkout of main.
#
# Env (all required):
#   TAG           release tag the files came from (validated here; also read back from VENDOR.md)
#   FILES_DIR     directory holding the new vendor/em-web contents (the downloaded artifact)
#   GH_TOKEN      token for gh and git push (the workflow's GITHUB_TOKEN)
#   GITHUB_REPOSITORY  owner/name
# Env (optional): GITHUB_OUTPUT (receives pushed=true|false and branch=<name>)
#
# Idempotent: an unchanged tree opens nothing; an already pushed identical tree is not pushed again;
# an open PR for the branch is edited, not duplicated; a PR for this tag that was closed without
# merging is respected and nothing is recreated.
set -euo pipefail

: "${TAG:?}" "${FILES_DIR:?}" "${GH_TOKEN:?}" "${GITHUB_REPOSITORY:?}"
out="${GITHUB_OUTPUT:-/dev/null}"

if ! [[ "$TAG" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || [[ "$TAG" == *..* ]]; then
  echo "::error::tag is not tag-shaped"
  exit 1
fi
branch="bot/em-web-$TAG"
git check-ref-format --branch "$branch" > /dev/null

# The artifact is data: flat regular files only, and VENDOR.md must name the same tag.
if [ -n "$(find "$FILES_DIR" -mindepth 1 \( ! -type f -o -name '.*' \) -print -quit)" ] ||
  find "$FILES_DIR" -mindepth 1 -printf '%f\n' | grep -qvE '^[A-Za-z0-9][A-Za-z0-9._-]*$'; then
  echo "::error::artifact must hold only flat regular files with plain names"
  exit 1
fi
if ! grep -qxF "Release tag: $TAG" "$FILES_DIR/VENDOR.md"; then
  echo "::error::VENDOR.md does not record release tag $TAG"
  exit 1
fi
echo "pushed=false" >> "$out"

# Closed without merging means a reviewer said no to this tag; do not reopen it every hour. Only pull
# requests from this repository count: --head filters by branch name alone, and anyone can open and
# close one with this name from a fork.
state="$(gh pr list --repo "$GITHUB_REPOSITORY" --head "$branch" --state all --limit 1000 \
  --json state,isCrossRepository | node -e '
    const prs = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const own = prs.filter((p) => p.isCrossRepository === false).map((p) => p.state);
    console.log(own.includes("OPEN") ? "OPEN" : own.length > 0 ? "DONE" : "NONE");
  ')"
if [ "$state" = "DONE" ]; then
  echo "A pull request for $branch was closed or merged; leaving it alone."
  exit 0
fi

rm -rf vendor/em-web
mkdir -p vendor/em-web
cp -- "$FILES_DIR"/* vendor/em-web/
if [ -z "$(git status --porcelain -- vendor/em-web)" ]; then
  echo "vendor/em-web on main already matches $TAG; nothing to do."
  exit 0
fi

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git switch --create "$branch"
git add -- vendor/em-web
git commit --quiet --message "chore(vendor): em-web from $TAG"

# The checkout keeps no credentials, so the token goes to these git commands only.
auth="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::$auth"; fi
git_auth() { git -c "http.https://github.com/.extraheader=$auth" "$@"; }

lease="--force-with-lease=refs/heads/$branch:"
if git_auth fetch --quiet origin "refs/heads/$branch:refs/remotes/origin/$branch" 2> /dev/null; then
  if [ "$(git rev-parse "origin/$branch:vendor/em-web")" = "$(git rev-parse HEAD:vendor/em-web)" ]; then
    echo "$branch already carries these files; not pushing again."
  else
    git_auth push "$lease$(git rev-parse "origin/$branch")" origin "HEAD:refs/heads/$branch"
    echo "pushed=true" >> "$out"
  fi
else
  git_auth push origin "HEAD:refs/heads/$branch"
  echo "pushed=true" >> "$out"
fi
echo "branch=$branch" >> "$out"

body="$(mktemp)"
{
  echo "Re-vendors \`vendor/em-web/\` from the signed EmberMesh release \`$TAG\`:"
  echo "https://github.com/embermesh-rs/embermesh/releases/tag/$TAG"
  echo
  echo "The manifest signature, the pinned OTA key and every hash were verified by"
  echo "\`scripts/update-em-web.mjs\` against the keys in \`src/config/keys.ts\` before this branch was written."
  echo "Verification shows the files are what that release shipped; it does not show they are correct."
  echo
  echo "**Needs review before merging.** This is code the site runs in the browser. Read the diff of"
  echo "\`em_web.js\` and \`em_web.d.ts\`, and check that the source commit below is one you expect."
  echo
  echo "\`vendor/em-web/VENDOR.md\` as written:"
  echo
  echo '```'
  cat vendor/em-web/VENDOR.md
  echo '```'
  echo
  echo "Opened by the em-web-update workflow. It is updated in place while this PR is open."
} > "$body"

title="chore(vendor): em-web from $TAG"
if [ "$state" = "OPEN" ]; then
  gh pr edit "$branch" --repo "$GITHUB_REPOSITORY" --title "$title" --body-file "$body"
else
  gh pr create --repo "$GITHUB_REPOSITORY" --base main --head "$branch" \
    --title "$title" --body-file "$body"
fi

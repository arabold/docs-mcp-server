# Design: .gitignore filtering for local crawls

## Scope boundary: the indexed folder, not the repository

Git resolves ignore rules against the repository root and layers on
`.git/info/exclude` plus the user's global excludes. This change evaluates only
`.gitignore` files at or below the indexed folder.

The reason is the access policy. `file://` crawls are constrained to configured
allowed roots, and reading rule files from ancestor directories would read
outside the folder the user pointed at — a boundary the security model exists to
enforce. Silently widening it for the convenience of one option is the wrong
trade.

The cost is that indexing a subdirectory of a repository indexes files that
repository's own `.gitignore` excludes. That is the behaviour most likely to
surprise, so the crawl probes upward for a `.git` entry and logs a warning
naming the repository root when it finds one. The probe is an existence check
only — it never reads a file outside the indexed folder — and an ancestor it
cannot read is stepped over rather than ending the walk, so a diagnostic can
never fail a crawl.

## Rule evaluation: one root-relative matcher

Pattern syntax (whitespace, BOMs, globstars, escapes) is left to the `ignore`
package, pinned to one version because its patch releases have changed how
patterns match.

Each `.gitignore` sets a base directory for its patterns, but `ignore` checks a
path's parent directories against the same rules it matches the path with, so
nested files cannot simply get matchers of their own. Nested patterns are
instead rewritten into root-relative form and appended to the matcher inherited
from the parent directory, and ordering falls out of `ignore`'s last-match-wins
semantics, which is Git's rule. A directory without a `.gitignore` reuses its
parent's matcher, and each directory's matcher is cached for the crawl.

Git's "a re-include cannot resurrect a file under an excluded directory" rule
does not fall out of pattern ordering, so a directory excluded by its parent's
rules marks its whole subtree as ignored.

`gitignore.test.ts` checks all of this against `git ls-files --others
--exclude-standard`, over curated pattern forms and a generated corpus. It does
not cover symlinks, hidden files, archives or refresh, which the end-to-end
tests pin.

## Case sensitivity, `.git` and symlinks

Like Git's `core.ignoreCase`, matching is case-insensitive when the volume is:
the filter checks whether `.GITIGNORE` resolves to the same file as
`.gitignore`. `.git` is always ignored and matched case-insensitively, as Git
guards that spelling itself.

Git records a symlink as a blob, so a directory-only rule (`link/`) never
matches one. Links are tested as plain paths, which also means a gitignored link
is skipped without resolving its target. A followed link to a directory still
has its contents pruned by such a rule: Git lists the link and never descends,
while the crawler descends and indexes nothing, so the indexed files agree.

## Refresh semantics

The check lives in the strategy's `getExclusion` hook, which the crawl asks of
every link it admits and a refresh asks of every stored page before fetching it.
An indexed page that is now ignored is reported as excluded and deleted; a path
never indexed is never queued. An archive member follows its physical archive
file.

## Alternatives considered

**Shelling out to `git check-ignore`.** Exact by construction, but requires a
Git binary in every deployment including the container image, costs a process
per batch of paths, and answers a slightly different question than traversal
needs: `check-ignore` reports a trailing-slash directory form as ignored for
`dir/**` patterns, which would over-prune directories whose direct children Git
still lists.

**Folding the check into `shouldProcessUrl`.** That hook is synchronous and
shared with web strategies; rule evaluation needs filesystem reads and is
meaningless for HTTP URLs.

**Reading ancestor rules anyway.** Rejected on the access-policy grounds above.

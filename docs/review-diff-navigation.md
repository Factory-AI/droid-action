# Experimental candidate diff navigation

Set `REVIEW_DIFF_NAVIGATION: "true"` in the calling action step's `env` to
opt in. This is an experimental environment switch, not an action input.
All other values preserve the existing candidate prompt and artifact shape.

For multi-file GitHub reviews, preparation derives complete file-block
physical line ranges from the final, already-filtered diff. The candidate
prompt can pass these ranges with child assignments to avoid rediscovering
assigned blocks in the whole diff. Ranges are one-based diff-file lines,
not source anchors; use the installed Read tool's offset/limit conventions.

The full diff stays unchanged and available. Unknown formats and single-file
diffs use the existing full-diff path. Ambiguous unquoted path separators
also fall back rather than publishing potentially wrong assignment labels.
Serialized navigation JSON is limited to 16 KiB of UTF-8 bytes; larger hints
fall back without dropping or shortening the original diff. This is a generic
hint-size bound, not a guarantee of savings on smaller inputs.
No source investigation, in-scope
file/hunk, general/security Task, independent validator (including empty
candidates), model, effort, tool, plugin, retry or publication policy changes.
The validator does not consume this navigation.

Offline checks establish exact navigation and preservation, not that a model
will use it or that a native review costs less. A centrally authorized complete
review comparison and independent coverage checks are still required.

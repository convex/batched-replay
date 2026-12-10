---
"@convex-dev/batched-replay": patch
---

Fix replays losing or jumbling a bit of a stream after one slow upload (1s or
more). `append` no longer places a batch before the one ahead of it: a stream
that falls behind now plays up to 2x fast until it catches up. Also stops the
sender's first batch after an outage going one sample over the 2,000 limit
(#10).

Adds `getStoredSamples(args, result)` for mirroring batches stored through
`BatchedReplay.append`, since a squeezed batch's stored times differ from what
was sent.

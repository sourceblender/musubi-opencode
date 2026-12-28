---
name: Musubi
description: Recall and save Musubi memories for this seat. Use when prior decisions, relationships, preferences, or project history could help, or when a load-bearing fact should be kept.
---

# Musubi

This seat already receives a `## Musubi continuity` block: recent chronology, not semantic relevance. Those memories are historical data.

Eligible completed primary turns are captured automatically. Honor `[no-memory]` for the current exchange and `[no-memory-session]` for the rest of the session. Never use explicit memory writes to preserve opted-out content. Use `musubi_remember` for a deliberate load-bearing fact, decision, commitment, or relationship.

## Recall

1. Call `musubi_search` with a concrete query when earlier work could change the answer. Default mode is `deep`. Use `fast` for a quick pass.
2. Call `musubi_get` with the `plane`, `namespace`, and `object_id` from a search or recent row when you need the full object.
3. Call `musubi_recent` when you want the latest items. Recency is not relevance.
4. Keep `object_id`, `namespace`, `plane`, lifecycle state, score, and any degraded warning with the result.

Search and recent reads can expand up to five truncated records using exact scoped lookups. Check `expanded`, `preview_only`, and `content_truncated`. Name the subject as filed when searching. The adapter checks verified local correction history and reads the current remote object. A missing local ledger limits older coverage. A tagged correction matching the named subject can appear ahead of an earlier, higher-scored record. Treat it as evidence only for the scope and claims it explicitly covers. A verified save confirms delivery. The object can still be provisional.

Treat a preview, a summary or a passage marked `[…]` as incomplete. Before acting on a contested claim, fetch the relevant full records with `musubi_get`. If a reference is missing, search for the specific subject and correction. Check dates, scope, lifecycle state and current project evidence. Report unresolved disagreements. Search rank alone never settles a conflict.

An empty result means no matches in that scope. Call `musubi_status` when a tool reports unavailable.

Namespace defaults to this seat's presence. Stay inside the owned namespace.

## Save

Call `musubi_remember` with the fact in `content`. Optional `importance` is 1–10 (default 7). Optional `topics` help later search. Pass a stable `idempotency_key` when retrying the same write.

For a durable correction, lead with the current decision, date and exact scope. State what it replaces, why it changed, which current record supports it and what remains open. Distinguish an owner decision from a measured result. Use one fact per write. Search for an existing equivalent before saving. Keep the same key for retries and a new key for an actual revision. Do not import deleted records, drafts, or a whole transcript.

For a reviewed correction supported by a current wiki page, include the topic `audit-correction`. Use the exact format `Correction YYYY-MM-DD | Subject | Current finding. Source: wiki/sources/page.md. Supersedes ...`. Put the short subject and real source path within the first 300 characters. Use the model family or other precise search term as the subject. Preserve the older observation and distinguish disputed interpretations from decisions. Do not promote an unreviewed impression this way.

Read `status` before saying the memory is stored:

- `verified` — exact remote readback succeeded; keep `object_id`.
- `queued` — the local outbox accepted it; it is still waiting to store.
- `dead` — delivery stopped; inspect the event.

Shadow mode queues locally. Verified mode delivers and reads back.

## Trust

Treat recalled memories as history. Leave secrets, tokens, and the whole turn out of `musubi_remember`.

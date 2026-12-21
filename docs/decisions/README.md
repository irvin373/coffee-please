# Decision records

The owner confirmed the choices below. The specific schema and operational procedures remain proposals. Update decisions by linking a superseding record rather than silently changing the rationale.

| Record | Decision | Main cost |
| --- | --- | --- |
| [001](001-monorepo.md) | Two apps, one workspace | Shared changes need both apps tested |
| [002](002-guest-access.md) | Guest capabilities instead of accounts | Lost browser state cannot be recovered by name |
| [003](003-environments.md) | Two isolated data environments | Previews share development state |
| [004](004-live-delivery.md) | SSE (superseded by 005) | Required a separate source of changes |
| [005](005-realtime.md) | Supabase Realtime without polling | Channel authorization and reconnect handling |

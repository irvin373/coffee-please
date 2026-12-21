# Coffee Please · Architecture

Two mobile-first web apps serve one household. Guests order free drinks from a permanent QR link; the host manages each drink independently. The guest experience needs neither an account nor a payment step.

**Phase 3 — architecture approved.** The owner approved the MVP, Sunday Café design and architecture in conversation. The [request](https://github.com/irvin373/coffee-please/issues/1) records the scope. The local prototype at `design/prototype.html` simulates both roles in one tab. It is not an authentication, persistence or deployment implementation.

| To review | Start here |
| --- | --- |
| Confirmed technology and product boundaries | [Stack](stack.md) |
| How an order crosses the two apps | [Architecture](architecture.md) |
| Who can read and change each record | [Data model](data-model.md) |
| How to keep test orders out of production | [Environments](environments.md) |
| Why these choices were made | [Decision records](decisions/README.md) |
| What to build and how to verify it | [Epics](epics.md) |

## Phase 4 handoff

Start with [E1: workspace foundation](epics.md). The approved architecture uses [Supabase Realtime without polling](decisions/005-realtime.md). Verify channel isolation and recovery during implementation and complete the [environment checks](environments.md) before release.

Creating projects, configuring credentials, publishing and deploying require separate authorization.

This folder is the monorepo adaptation of the [new-app workflow](../workflow/model/new-app.md). It contains specifications only.

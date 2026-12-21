# Delivery roadmap

These are proposed work units, not created GitHub tickets. Each epic includes its own tests and documentation. Dependencies describe integration order; UI work can start against fixtures once the relevant contracts are agreed.

| Epic | Depends on | Deliverable | Acceptance evidence |
| --- | --- | --- | --- |
| E1 · Workspace | Architecture approval | Two app shells, shared UI and domain packages, test runners | Both apps build independently. Shared changes run both check sets. No server secrets in browser output. |
| E2 · Menu | E1 | All 12 recipes, Spanish controls, animated cup and local cart | Select by button, arrow or swipe. Edit two copies independently. Verify reduced motion, keyboard access and no overflow at 320 and 390 px. |
| E3 · Protected order storage | E1, approved data contract | Migrations, host authorization, private order access and state transitions | Two guests with the same name cannot read or cancel each other's drinks. Wrong host denied. Duplicate submission creates one order. |
| E4 · Guest checkout | E2, E3 | Review cart, enter name, submit, refresh and cancel | Closing service or disabling one selected drink blocks the entire submission without losing edits. A valid retry restores the same order. |
| E5 · Host operations | E3 | Google access, open/close, availability, per-drink queue | Host can prepare one drink while another waits. A guest cancellation racing preparation has exactly one winning transition. |
| E6 · Live pickup | E4, E5 | Private Realtime channels, reconnect and foreground alerts | Two browser contexts see matching state. One ready drink alerts once. Verify no timed order reads while idle. Test denied channel joins, a missed event and a network outage. Reconnecting restores current state without duplicate alerts; another guest sees nothing. |
| E7 · Privacy and reporting | E3, E5 | Name cleanup, anonymous history and metrics | Verify guest access immediately before expiry and denial at 24 hours, including active Realtime channels and delayed cleanup. Verify name removal separately. Check that anonymized history is available just before 90 days and removed at 90 days. Replay cleanup without losing or duplicating aggregate totals. Cancelled drinks do not count. |
| E8 · Release readiness | E1–E7 | Environment verification, smoke checks and rollback rehearsal | Demonstrate preview isolation and a complete two-drink journey with synthetic data. Release remains separately authorized. |

## Test strategy

- **Vitest:** table-driven checks for recipe constraints, state transitions, reporting calculations and expiry boundaries using a controlled clock.
- **React Testing Library:** verify accessible names, focus, selected states, closed-service messaging and per-item actions through the rendered UI.
- **Database integration:** exercise actual grants, row policies, retries and concurrent state changes in isolated test data. Mocked UI tests cannot prove access isolation.
- **Playwright:** use separate guest, second-guest and host browser contexts. Check checkout, partial readiness, cancellation, reload, disconnection and unauthorized access.

The local prototype's Chromium checks are design evidence only. They do not establish production authentication, cross-device delivery or persistence.

Review [the data model](data-model.md) and [environment plan](environments.md) before scheduling backend work.

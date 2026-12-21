# Technology and product boundaries

The following choices were confirmed during discovery and architecture planning. They describe the target, not installed dependencies. Version pins belong in the eventual workspace manifests and lockfile.

| Responsibility | Choice |
| --- | --- |
| Guest and host clients | Two mobile-first Next.js web apps, Spanish only. Both use TypeScript. |
| Workspace | One repository, pnpm workspaces, Turborepo, shared packages |
| UI | Tailwind CSS and Radix UI; Sunday Café visual identity with Material Design 3 interaction guidance |
| Animation | Reuse the prototype's custom SVG layers; no additional animation library |
| Backend | Supabase PostgreSQL and Supabase Auth with Google for the host |
| Live delivery | Supabase Realtime Broadcast for both apps, without scheduled polling; HTTP requests for writes |
| Hosting | Vercel, independently deployed apps, two isolated data environments |
| Testing | Vitest for rules, React Testing Library for components, Playwright for browser journeys |

## Menu contract

The 12 drinks are fixed in code. Each has an independent availability switch. Use stable keys rather than display positions. The host cannot create recipes.

| Group | Spanish menu labels |
| --- | --- |
| Hot | Latte · Espresso · Americano · Capuchino · Flat White |
| Cold | Cold Brew · Dalgona · Frappé pequeño · Milk Brew |
| Cold Brew variations | Cold Brew con agua con gas · Cold Brew con soda de pomelo · Cold Brew con jugo de naranja |

- Every drink: Sin azúcar / Poco / Medio / Alto. Cold drinks: Sin hielo / Poco / Normal / Extra. Offer an extra shot only for eligible recipes. Milk, when present, is lactose-free.
- Use the same recipe definition for controls, validation and illustrations. Layer values indicate cumulative heights, not milliliters: 30/62/82 draws 30% coffee, 32% milk and 20% foam. Keep visual proportions out of order quantities.
- Keep named selection buttons prominent and sweetness and ice secondary. Animate only changed ingredients. Ice levels show 0/2/4/6 cubes; only newly added cubes fall. Show bubbles on carbonated variants. Reduced motion renders final levels without animation.
- Guest screens emphasize the cup; the host queue emphasizes status, customizations and actions. Provide labels, visible focus, keyboard access and status text independent of color. Use visual alerts even when sound cannot play.

No payments, guest profiles, QR generation, rotating access codes, push notifications or dedicated staging environment. See [architecture](architecture.md) for the order flow.

import { DRINK_KEYS } from "@coffee-please/domain";
import { GuestShell } from "../components/guest-shell";
import { loadGuestMenu, readGuestRealtimePublicConfig } from "../lib/guest-http";

export const dynamic = "force-dynamic";

export default async function GuestHomePage({
  searchParams,
}: {
  searchParams: Promise<{ pedido?: string | string[] }>;
}) {
  const [menu, { pedido }] = await Promise.all([loadGuestMenu(), searchParams]);
  const initialOrderId = typeof pedido === "string" ? pedido : undefined;

  if (menu.status !== "ready") {
    const vercelEnv = process.env.VERCEL_ENV?.trim();
    const allowMenuPreview = !vercelEnv || vercelEnv === "development";
    const preview = allowMenuPreview &&
      menu.status === "unconfigured" &&
      process.env.COFFEE_PLEASE_MENU_PREVIEW === "1";
    return (
      <GuestShell
        checkoutEnabled={false}
        drinkCount={DRINK_KEYS.length}
        initialOrderId={initialOrderId}
        serviceStatus={preview ? "open" : "closed"}
      />
    );
  }

  return (
    <GuestShell
      availability={Object.fromEntries(
        menu.availability.drinks.map(({ recipeKey, available }) => [recipeKey, available]),
      )}
      checkoutEnabled
      drinkCount={DRINK_KEYS.length}
      initialOrderId={initialOrderId}
      realtimeConfig={readGuestRealtimePublicConfig()}
      serviceRevision={menu.availability.serviceRevision}
      serviceStatus={menu.availability.acceptingOrders ? "open" : "closed"}
    />
  );
}

import {
  SERVICE_STATUS_LABELS_ES,
  type ServiceStatus,
} from "@coffee-please/domain";
import { AppShell, StatusBadge, SurfaceCard } from "@coffee-please/ui";

export interface GuestShellProps {
  serviceStatus: ServiceStatus;
  drinkCount: number;
}

export function GuestShell({ serviceStatus, drinkCount }: GuestShellProps) {
  const statusLabel = `Servicio ${SERVICE_STATUS_LABELS_ES[serviceStatus].toLowerCase()}`;

  return (
    <AppShell
      brand="Coffee Please"
      subtitle="Café de casa para invitados"
      title="Carta de hoy"
      density="playful"
      status={
        <StatusBadge
          label={statusLabel}
          tone={serviceStatus === "open" ? "open" : "closed"}
        />
      }
      footerText="Todas las bebidas son cortesía de la casa. No necesitas cuenta."
    >
      <SurfaceCard title="Menú listo para empezar">
        <p>
          La carta incluye {drinkCount} bebidas configuradas con opciones de
          dulzor, hielo y shot extra según la receta.
        </p>
        <p>
          Cuando el servicio esté abierto podrás armar tu pedido y seguir cada
          vaso por separado.
        </p>
      </SurfaceCard>
    </AppShell>
  );
}

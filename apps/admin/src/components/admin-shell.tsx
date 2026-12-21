import {
  SERVICE_STATUS_LABELS_ES,
  type ServiceStatus,
} from "@coffee-please/domain";
import { AppShell, StatusBadge, SurfaceCard } from "@coffee-please/ui";

export interface AdminShellProps {
  serviceStatus: ServiceStatus;
  drinkCount: number;
  timezone: string;
  serverConfigured: boolean;
}

export function AdminShell({
  serviceStatus,
  drinkCount,
  timezone,
  serverConfigured,
}: AdminShellProps) {
  const statusLabel = `Servicio ${SERVICE_STATUS_LABELS_ES[serviceStatus].toLowerCase()}`;

  return (
    <AppShell
      brand="Coffee Please · Barra"
      subtitle="Operación del anfitrión"
      title="Panel de servicio"
      density="compact"
      status={
        <StatusBadge
          label={statusLabel}
          tone={serviceStatus === "open" ? "open" : "closed"}
        />
      }
      footerText={`Zona horaria de operación: ${timezone}.`}
    >
      <SurfaceCard title="Base operativa">
        <p>
          Catálogo fijo con {drinkCount} bebidas listas para gestionar
          disponibilidad y cola por bebida.
        </p>
        <p>
          {serverConfigured
            ? "Entorno del servidor listo para enlazar el respaldo en fases siguientes."
            : "Entorno local en modo base; las credenciales se configuran en fases siguientes."}
        </p>
      </SurfaceCard>
    </AppShell>
  );
}

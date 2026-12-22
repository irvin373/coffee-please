"use client";

import type { ReactNode } from "react";
import {
  SERVICE_STATUS_LABELS_ES,
  type ServiceStatus,
} from "@coffee-please/domain";
import {
  ActionButton,
  AppShell,
  StatusBadge,
  SurfaceCard,
  type RealtimePublicConfig,
} from "@coffee-please/ui";
import {
  DrinkAvailability,
  OperationButton,
  OrderQueue,
  ServiceControl,
} from "./admin-operations";
import { useAdminOperations } from "./admin-operations-state";

export interface AdminShellProps {
  serviceStatus: ServiceStatus;
  drinkCount: number;
  timezone: string;
  serverConfigured: boolean;
  authDenied?: boolean;
  realtimeConfig?: RealtimePublicConfig;
}

export function AdminShell({
  serviceStatus,
  drinkCount,
  timezone,
  serverConfigured,
  authDenied,
  realtimeConfig,
}: AdminShellProps) {
  if (!serverConfigured) {
    return (
      <AdminFrame serviceStatus={serviceStatus} timezone={timezone}>
        <SurfaceCard title="Base operativa">
          <p>Catálogo fijo con {drinkCount} bebidas.</p>
          <p>El entorno local no está configurado para operar el servicio.</p>
        </SurfaceCard>
      </AdminFrame>
    );
  }

  if (authDenied) {
    return <SignIn timezone={timezone} denied />;
  }

  return (
    <ConnectedAdminShell
      serviceStatus={serviceStatus}
      timezone={timezone}
      realtimeConfig={realtimeConfig}
    />
  );
}

function ConnectedAdminShell({
  serviceStatus,
  timezone,
  realtimeConfig,
}: Pick<AdminShellProps, "serviceStatus" | "timezone" | "realtimeConfig">) {
  const { snapshot, signedOut, busy, message, needsRefresh, liveStatus, newOrderAlert, run } =
    useAdminOperations(realtimeConfig);

  if (signedOut) {
    return <SignIn timezone={timezone} />;
  }

  const confirmedStatus = snapshot
    ? (snapshot.service.acceptingOrders ? "open" : "closed")
    : (busy ? serviceStatus : undefined);
  const controls = { blocked: busy || needsRefresh, write: run };

  return (
    <AdminFrame
      serviceStatus={confirmedStatus}
      timezone={timezone}
      headerAction={snapshot ? (
        <form action="/auth/logout" method="post">
          <ActionButton type="submit" variant="secondary">Cerrar sesión</ActionButton>
        </form>
      ) : undefined}
    >
      <div className="flex flex-wrap items-center gap-3">
        {snapshot ? <a className="underline underline-offset-4" href="/informes">Ver informes</a> : null}
        {snapshot || !busy ? (
          <OperationButton blocked={busy} variant="secondary" onClick={() => void run()}>
            Actualizar panel
          </OperationButton>
        ) : null}
        {busy ? (
          <p className="text-sm text-[var(--cp-ink-muted)]">
            {snapshot ? "Actualizando el panel…" : "Entorno del servidor listo. Cargando los datos del servicio…"}
          </p>
        ) : null}
      </div>
      {newOrderAlert ? (
        <p
          data-testid="host-new-order-alert"
          role="status"
          aria-live="polite"
          className="rounded-lg border border-[var(--cp-border)] bg-[var(--cp-status-open-bg)] px-3 py-2 text-sm font-semibold text-[var(--cp-status-open-ink)]"
        >
          {newOrderAlert}
        </p>
      ) : null}
      {liveStatus === "stale" ? (
        <p data-testid="host-live-status" role="status" className="text-xs font-semibold text-[var(--cp-ink-muted)]">
          Reconectando actualizaciones en vivo. Puedes usar Actualizar panel.
        </p>
      ) : liveStatus === "denied" ? (
        <p data-testid="host-live-status" role="status" className="text-xs font-semibold text-[var(--cp-ink-muted)]">
          Actualizaciones en vivo no disponibles. Usa Actualizar panel.
        </p>
      ) : null}
      {message ? (
        <p role="alert" className="rounded-lg bg-[var(--cp-status-info-bg)] px-3 py-2 text-sm text-[var(--cp-status-info-ink)]">
          {message}
        </p>
      ) : null}
      {snapshot ? (
        <>
          <ServiceControl acceptingOrders={snapshot.service.acceptingOrders} {...controls} />
          <OrderQueue orders={snapshot.orders} {...controls} />
          <DrinkAvailability drinks={snapshot.drinks} {...controls} />
        </>
      ) : null}
    </AdminFrame>
  );
}

function SignIn({ timezone, denied }: { timezone: string; denied?: boolean }) {
  return (
    <AdminFrame timezone={timezone}>
      <SurfaceCard title="Acceso a la barra">
        {denied ? (
          <p role="alert">No se pudo autorizar el acceso con esa cuenta.</p>
        ) : null}
        <p>Usa la cuenta de Google autorizada para gestionar el servicio.</p>
        <form action="/auth/login" method="post">
          <ActionButton type="submit">Iniciar sesión con Google</ActionButton>
        </form>
      </SurfaceCard>
    </AdminFrame>
  );
}

function AdminFrame({
  serviceStatus,
  timezone,
  headerAction,
  children,
}: {
  serviceStatus?: ServiceStatus;
  timezone: string;
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  return (
    <AppShell
      brand="Coffee Please · Barra"
      subtitle="Operación del anfitrión"
      title="Panel de servicio"
      density="compact"
      headerAction={headerAction}
      status={serviceStatus ? (
        <StatusBadge
          label={`Servicio ${SERVICE_STATUS_LABELS_ES[serviceStatus].toLowerCase()}`}
          tone={serviceStatus === "open" ? "open" : "closed"}
        />
      ) : undefined}
      footerText={`Zona horaria de operación: ${timezone}.`}
    >
      {children}
    </AppShell>
  );
}

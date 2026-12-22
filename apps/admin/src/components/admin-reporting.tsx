"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
  APP_TIMEZONE, ORDER_ITEM_STATUS_LABELS_ES, RECIPES, formatCustomizationSummaryEs,
} from "@coffee-please/domain";
import type { HostReport } from "@coffee-please/server";
import { ActionButton, AppShell, SurfaceCard } from "@coffee-please/ui";

type Range = { readonly from: string; readonly through: string };
type LoadResult =
  | { readonly report: HostReport }
  | { readonly message: string };

function preparationTime(seconds: number | null): string {
  if (seconds === null) return "Sin datos";
  const rounded = Math.round(seconds);
  const minutes = Math.floor(rounded / 60);
  const remainder = rounded % 60;
  return minutes ? `${minutes} min ${remainder} s` : `${remainder} s`;
}

async function loadReport(range: Range, signal: AbortSignal): Promise<LoadResult> {
  const response = await fetch("/api/admin/reporting?" + new URLSearchParams(range), {
    cache: "no-store", signal,
  });
  if (response.status === 401) return { message: "Inicia sesión en el panel para consultar el informe." };
  if (response.status === 400) return { message: "Elige un período válido de hasta 90 días." };
  if (!response.ok) return { message: "No se pudo cargar el informe. Vuelve a consultar." };
  const data = await response.json() as { report: HostReport };
  return { report: data.report };
}

export function AdminReporting({ initialRange }: { readonly initialRange: Range }) {
  const [range, setRange] = useState(initialRange);
  const [result, setResult] = useState<LoadResult | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void loadReport(range, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setResult(value); },
      () => {
        if (!controller.signal.aborted) setResult({ message: "No se pudo cargar el informe. Vuelve a consultar." });
      },
    );
    return () => controller.abort();
  }, [range]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setResult(null);
    setRange({ from: String(form.get("from")), through: String(form.get("through")) });
  }

  return (
    <AppShell brand="Coffee Please · Barra" title="Informes" subtitle="Actividad de la barra"
      density="compact" footerText={`Zona horaria de operación: ${APP_TIMEZONE}.`}
      headerAction={<a className="underline underline-offset-4" href="/">Volver al panel</a>}
    >
      <form className="flex flex-wrap items-end gap-3" onSubmit={submit}>
        <label className="grid gap-1">Desde
          <input name="from" type="date" className="rounded-md border p-2" defaultValue={initialRange.from} required />
        </label>
        <label className="grid gap-1">Hasta
          <input name="through" type="date" className="rounded-md border p-2" defaultValue={initialRange.through} required />
        </label>
        <ActionButton type="submit">Consultar informe</ActionButton>
      </form>
      {!result ? <p role="status">Cargando informe…</p> : null}
      {result && "message" in result ? <p role="alert">{result.message}</p> : null}
      {result && "report" in result ? <ReportLedger report={result.report} /> : null}
    </AppShell>
  );
}

function ReportLedger({ report }: { readonly report: HostReport }) {
  return (
    <>
      <SurfaceCard title="Resumen del período">
        <dl className="grid gap-3 sm:grid-cols-3">
          <div><dt>Pedidos completados</dt><dd className="text-xl tabular-nums">{report.fulfilledOrders}</dd></div>
          <div><dt>Bebidas listas</dt><dd className="text-xl tabular-nums">{report.servedDrinks}</dd></div>
          <div><dt>Preparación promedio</dt><dd className="text-xl tabular-nums">{preparationTime(report.averagePreparationSeconds)}</dd></div>
        </dl>
      </SurfaceCard>
      <SurfaceCard title="Bebidas por día">
        {report.breakdown.length ? (
          <ul className="grid divide-y">
            {report.breakdown.map((line) => (
              <li className="flex flex-wrap justify-between gap-2 py-2"
                key={[line.day, line.recipeKey, line.sweetness, line.ice, line.extraShot].join(",")}
              >
                <span><time dateTime={line.day}>{line.day}</time> · {RECIPES[line.recipeKey].labelEs} · {formatCustomizationSummaryEs(line.recipeKey, line)}</span>
                <span className="tabular-nums">{line.servedDrinks} listas · {preparationTime(line.averagePreparationSeconds)}</span>
              </li>
            ))}
          </ul>
        ) : <p>No hay bebidas listas en este período.</p>}
      </SurfaceCard>
      <SurfaceCard title="Historial anónimo">
        {report.history.length ? (
          <ol className="grid divide-y">
            {report.history.map(({ day, items }, index) => (
              <li className="py-2" key={`${day}-${index}`}>
                <time className="font-medium" dateTime={day}>{day}</time>
                <ul>
                  {items.map((item, position) => (
                    <li key={position}>
                      {RECIPES[item.recipeKey].labelEs} · {formatCustomizationSummaryEs(item.recipeKey, item)} · {ORDER_ITEM_STATUS_LABELS_ES[item.status]}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        ) : <p>No hay pedidos recientes para este período.</p>}
      </SurfaceCard>
    </>
  );
}

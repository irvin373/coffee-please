"use client";

import type { GuestOrderView } from "@coffee-please/server";
import {
  DRINK_KEYS,
  ICE_LEVELS,
  ICE_LEVEL_LABELS_ES,
  SERVICE_STATUS_LABELS_ES,
  SWEETNESS_LEVELS,
  SWEETNESS_LEVEL_LABELS_ES,
  TEMPERATURE_LABELS_ES,
  addCartItem,
  computeDrinkVisualLayers,
  formatCustomizationSummaryEs,
  getDefaultCustomization,
  getRecipe,
  getRecipesByTemperature,
  removeCartItem,
  stepRecipeInTemperature,
  updateCartItem,
  validateDrinkCustomization,
  type DrinkCustomization,
  type DrinkKey,
  type DrinkTemperature,
  type IceLevel,
  type LocalCartItem,
  type ServiceStatus,
  type SweetnessLevel,
} from "@coffee-please/domain";
import {
  ActionButton,
  AppShell,
  DrinkCup,
  DrinkLegend,
  SegmentedRadioGroup,
  StatusBadge,
  ToggleCheckboxPill,
  createSnapshotReconciler,
  subscribeRealtimeTopic,
  type RealtimePublicConfig,
  type SegmentedRadioOption,
} from "@coffee-please/ui";
import {
  type PointerEvent,
  type TouchEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { GuestCheckout, useGuestCheckout } from "./guest-checkout";
import { GuestTracking } from "./guest-tracking";

export interface GuestShellProps {
  serviceStatus?: ServiceStatus;
  serviceRevision?: number;
  drinkCount?: number;
  availability?: Partial<Record<DrinkKey, boolean>>;
  initialRecipeKey?: DrinkKey;
  checkoutEnabled?: boolean;
  initialOrderId?: string;
  realtimeConfig?: RealtimePublicConfig;
}

const TEMPERATURE_OPTIONS: readonly SegmentedRadioOption<DrinkTemperature>[] = [
  { value: "hot", label: TEMPERATURE_LABELS_ES.hot },
  { value: "cold", label: TEMPERATURE_LABELS_ES.cold },
];

const SWEETNESS_OPTIONS: readonly SegmentedRadioOption<SweetnessLevel>[] =
  SWEETNESS_LEVELS.map((level) => ({
    value: level,
    label: SWEETNESS_LEVEL_LABELS_ES[level],
  }));

const ICE_OPTIONS: readonly SegmentedRadioOption<IceLevel>[] = ICE_LEVELS.map(
  (level) => ({
    value: level,
    label: ICE_LEVEL_LABELS_ES[level],
  }),
);

const SUGAR_GRAIN_COUNTS: Record<SweetnessLevel, number> = {
  none: 0,
  low: 8,
  medium: 14,
  high: 20,
};

const SWIPE_THRESHOLD_PX = 44;
const EMPTY_AVAILABILITY: Partial<Record<DrinkKey, boolean>> = {};

export function GuestShell({
  serviceStatus = "open",
  serviceRevision = 0,
  drinkCount = DRINK_KEYS.length,
  availability = EMPTY_AVAILABILITY,
  initialRecipeKey = "latte",
  checkoutEnabled = true,
  initialOrderId,
  realtimeConfig,
}: GuestShellProps) {
  const [liveServiceStatus, setLiveServiceStatus] = useState<ServiceStatus>(serviceStatus);
  const [liveAvailability, setLiveAvailability] = useState<Partial<Record<DrinkKey, boolean>>>(availability);
  const highestServiceRevisionRef = useRef(serviceRevision);
  const prevPropsRef = useRef({ serviceStatus, serviceRevision, availability });

  useEffect(() => {
    const prev = prevPropsRef.current;
    if (
      prev.serviceStatus === serviceStatus &&
      prev.serviceRevision === serviceRevision &&
      prev.availability === availability
    ) {
      return;
    }
    prevPropsRef.current = { serviceStatus, serviceRevision, availability };
    if (serviceRevision >= highestServiceRevisionRef.current) {
      highestServiceRevisionRef.current = serviceRevision;
      setLiveServiceStatus(serviceStatus);
      setLiveAvailability(availability);
    }
  }, [serviceStatus, serviceRevision, availability]);

  useEffect(() => {
    if (!realtimeConfig) {
      return;
    }
    const reconciler = createSnapshotReconciler<{
      ok: true;
      acceptingOrders: boolean;
      serviceRevision: number;
      drinks: readonly { recipeKey: DrinkKey; available: boolean }[];
    }>({
      async read(signal) {
        const response = await fetch("/api/guest/menu", {
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          signal,
        });
        if (!response.ok) {
          throw new Error("Menu refresh failed");
        }
        const body = await response.json();
        if (body?.ok !== true || typeof body.serviceRevision !== "number" || !Array.isArray(body.drinks)) {
          throw new Error("Invalid menu snapshot");
        }
        return body;
      },
      accept(snapshot) {
        if (snapshot.serviceRevision < highestServiceRevisionRef.current) {
          return;
        }
        highestServiceRevisionRef.current = snapshot.serviceRevision;
        setLiveServiceStatus(snapshot.acceptingOrders ? "open" : "closed");
        setLiveAvailability(
          Object.fromEntries(snapshot.drinks.map(({ recipeKey, available }) => [recipeKey, available])),
        );
      },
    });
    const subscription = subscribeRealtimeTopic({
      publicConfig: realtimeConfig,
      topic: "coffee:menu",
      credentialUrl: "/api/guest/realtime/menu",
      onReconcile: () => {
        void reconciler.request();
      },
    });
    return () => {
      subscription.stop();
      reconciler.stop();
    };
  }, [realtimeConfig]);
  const [view, setView] = useState<"menu" | "cart" | "tracking">(
    initialOrderId ? "tracking" : "menu",
  );
  const [tracking, setTracking] = useState<{
    orderId: string;
    initialOrder?: GuestOrderView;
  } | null>(() => initialOrderId ? { orderId: initialOrderId } : null);
  const [selectedKey, setSelectedKey] = useState<DrinkKey>(initialRecipeKey);
  const [customization, setCustomization] = useState<DrinkCustomization>(() =>
    getDefaultCustomization(initialRecipeKey),
  );
  const [cart, setCart] = useState<LocalCartItem[]>([]);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [sweetnessGrainBurst, setSweetnessGrainBurst] = useState(0);
  const checkout = useGuestCheckout((order) => {
    window.history.replaceState(null, "", `/?${new URLSearchParams({ pedido: order.id })}`);
    setTracking({ orderId: order.id, initialOrder: order });
    setCart([]);
    setView("tracking");
  });

  const nextCartSeqRef = useRef(1);
  const hasMountedViewRef = useRef(false);
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const lastTouchHandledAtRef = useRef(0);

  useEffect(() => {
    if (!hasMountedViewRef.current) {
      hasMountedViewRef.current = true;
      return;
    }
    const heading = document.getElementById("contenido-principal");
    heading?.focus({ preventScroll: true });
  }, [view, editingItemId]);

  const recipe = getRecipe(selectedKey);
  const visibleRecipes = getRecipesByTemperature(recipe.temperature);
  const visualLayers = computeDrinkVisualLayers(selectedKey, customization);

  const isDrinkAvailable = (key: DrinkKey): boolean => liveAvailability[key] !== false;
  const isCurrentAvailable = isDrinkAvailable(selectedKey);
  const isServiceOpen = liveServiceStatus === "open";
  const canSaveOrAdd =
    isServiceOpen &&
    isCurrentAvailable &&
    validateDrinkCustomization(selectedKey, customization).valid;

  function chooseRecipe(nextKey: DrinkKey) {
    if (nextKey === selectedKey) {
      return;
    }
    setSelectedKey(nextKey);
    setCustomization(getDefaultCustomization(nextKey));
  }

  function handleTemperatureChange(nextTemp: DrinkTemperature) {
    if (nextTemp === recipe.temperature) {
      return;
    }
    const firstInGroup = getRecipesByTemperature(nextTemp)[0];
    if (firstInGroup) {
      chooseRecipe(firstInGroup.key);
    }
  }

  function stepDrink(delta: -1 | 1) {
    const nextKey = stepRecipeInTemperature(selectedKey, delta);
    chooseRecipe(nextKey);
  }

  function handleSweetnessChange(nextSweetness: SweetnessLevel) {
    setCustomization((prev) => ({
      ...prev,
      sweetness: nextSweetness,
    }));
    setSweetnessGrainBurst((prev) => prev + 1);
  }

  function handleIceChange(nextIce: IceLevel) {
    if (!recipe.allowsIce) {
      return;
    }
    setCustomization((prev) => ({
      ...prev,
      ice: nextIce,
    }));
  }

  function handleExtraShotChange(nextExtraShot: boolean) {
    if (!recipe.allowsExtraShot) {
      return;
    }
    setCustomization((prev) => ({
      ...prev,
      extraShot: nextExtraShot,
    }));
  }

  function handleSaveOrAdd() {
    if (!canSaveOrAdd) {
      return;
    }

    if (editingItemId === null) {
      const nextId = `local-drink-${nextCartSeqRef.current}`;
      nextCartSeqRef.current += 1;
      setCart((prev) =>
        addCartItem(prev, nextId, selectedKey, customization),
      );
    } else {
      const targetId = editingItemId;
      setCart((prev) =>
        updateCartItem(prev, targetId, selectedKey, customization),
      );
      setEditingItemId(null);
    }

    setView("cart");
  }

  function startBrowsingNewDrink() {
    if (view === "tracking") {
      window.history.replaceState(null, "", "/");
      setTracking(null);
    }
    setEditingItemId(null);
    setCustomization(getDefaultCustomization(selectedKey));
    setView("menu");
  }

  function openCartView() {
    setEditingItemId(null);
    setView("cart");
  }

  function beginEditingCartItem(itemId: string) {
    const target = cart.find((item) => item.id === itemId);
    if (!target) {
      return;
    }
    setEditingItemId(target.id);
    setSelectedKey(target.recipeKey);
    setCustomization({
      sweetness: target.customization.sweetness,
      ice: target.customization.ice,
      extraShot: target.customization.extraShot,
      ...(target.customization.iceCream ? { iceCream: target.customization.iceCream } : {}),
    });
    setView("menu");
  }

  function cancelEditingCartItem() {
    setEditingItemId(null);
    setView("cart");
  }

  function handleRemoveCartItem(itemId: string) {
    setCart((prev) => removeCartItem(prev, itemId));
  }

  function handleTouchStart(event: TouchEvent<HTMLDivElement>) {
    const touch = event.touches[0];
    if (!touch) {
      return;
    }
    swipeStartRef.current = { x: touch.clientX, y: touch.clientY };
  }

  function handleTouchEnd(event: TouchEvent<HTMLDivElement>) {
    const start = swipeStartRef.current;
    const touch = event.changedTouches[0];
    swipeStartRef.current = null;
    if (!start || !touch) {
      return;
    }
    const deltaX = touch.clientX - start.x;
    const deltaY = touch.clientY - start.y;
    if (
      Math.abs(deltaX) >= SWIPE_THRESHOLD_PX &&
      Math.abs(deltaX) > Math.abs(deltaY)
    ) {
      lastTouchHandledAtRef.current = Date.now();
      stepDrink(deltaX < 0 ? 1 : -1);
    }
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse") {
      return;
    }
    swipeStartRef.current = { x: event.clientX, y: event.clientY };
  }

  function handlePointerUp(event: PointerEvent<HTMLDivElement>) {
    if (
      event.pointerType === "mouse" ||
      Date.now() - lastTouchHandledAtRef.current < 250
    ) {
      return;
    }
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start) {
      return;
    }
    const deltaX = event.clientX - start.x;
    const deltaY = event.clientY - start.y;
    if (
      Math.abs(deltaX) >= SWIPE_THRESHOLD_PX &&
      Math.abs(deltaX) > Math.abs(deltaY)
    ) {
      stepDrink(deltaX < 0 ? 1 : -1);
    }
  }

  const statusLabel = `Servicio ${SERVICE_STATUS_LABELS_ES[liveServiceStatus].toLowerCase()}`;
  const pageTitle =
    view === "tracking"
      ? "Estado de tu pedido"
      : view === "cart"
        ? "Tu pedido"
        : editingItemId !== null
          ? "Editar bebida"
          : "Carta de hoy";

  const primaryCtaLabel = !isCurrentAvailable
    ? "No disponible"
    : editingItemId !== null
      ? "Guardar cambios"
      : "Agregar al pedido";

  return (
    <AppShell
      brand="Coffee Please"
      wordmark={true}
      subtitle={`${drinkCount} bebidas de casa para invitados`}
      title={pageTitle}
      density="playful"
      status={
        <StatusBadge
          label={statusLabel}
          tone={isServiceOpen ? "open" : "closed"}
        />
      }
      headerAction={
        view === "menu" ? (
          <ActionButton variant="secondary" onClick={openCartView}>
            Pedido · {cart.length}
          </ActionButton>
        ) : (
          <ActionButton
            variant="secondary"
            disabled={checkout.locked}
            onClick={startBrowsingNewDrink}
          >
            ← Volver a la carta
          </ActionButton>
        )
      }
      footerText="Todas las bebidas son cortesía de la casa. No necesitas cuenta."
    >
      {view === "menu" ? (
        <div className="grid gap-5 lg:grid-cols-[1.08fr_1fr] lg:items-start">
          <section
            aria-labelledby="bebida-seleccionada-heading"
            className="rounded-[var(--cp-radius-card)] border-2 border-[var(--cp-border)] bg-[var(--cp-surface)] p-3.5 sm:p-5"
          >
            <SegmentedRadioGroup
              name="temperatura"
              legend="Temperatura"
              hideLegend={true}
              value={recipe.temperature}
              options={TEMPERATURE_OPTIONS}
              onChange={handleTemperatureChange}
              columns="two"
              emphasis="primary"
            />

            <div
              data-testid="cup-swipe-stage"
              onTouchStart={handleTouchStart}
              onTouchEnd={handleTouchEnd}
              onPointerDown={handlePointerDown}
              onPointerUp={handlePointerUp}
              className="relative mt-2 flex items-center justify-between gap-1 touch-pan-y"
            >
              <button
                type="button"
                aria-label="Bebida anterior"
                onClick={() => stepDrink(-1)}
                className="cp-action-button cp-focus-ring z-10 inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-full border-2 border-[var(--cp-border)] bg-[var(--cp-surface)] text-2xl leading-none font-bold text-[var(--cp-ink)] hover:bg-[var(--cp-surface-subtle)]"
              >
                <span aria-hidden="true">‹</span>
              </button>

              <div className="min-w-0 flex-1">
                <DrinkCup
                  recipeKey={recipe.key}
                  temperature={recipe.temperature}
                  cumulativeLevels={visualLayers.cumulativeLevels}
                  middleColor={visualLayers.middleColor}
                  foamColor={visualLayers.foamColor}
                  iceCubeCount={selectedKey === "viennese_coffee" ? 0 : visualLayers.iceCubeCount}
                  sparkling={visualLayers.sparkling}
                  iceCream={customization.iceCream}
                  sweetnessGrainBurst={sweetnessGrainBurst}
                  sweetnessGrainCount={
                    SUGAR_GRAIN_COUNTS[customization.sweetness]
                  }
                  interactive={true}
                  size="hero"
                />
              </div>

              <button
                type="button"
                aria-label="Bebida siguiente"
                onClick={() => stepDrink(1)}
                className="cp-action-button cp-focus-ring z-10 inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-full border-2 border-[var(--cp-border)] bg-[var(--cp-surface)] text-2xl leading-none font-bold text-[var(--cp-ink)] hover:bg-[var(--cp-surface-subtle)]"
              >
                <span aria-hidden="true">›</span>
              </button>
            </div>

            <h2
              id="bebida-seleccionada-heading"
              data-testid="selected-drink-title"
              className={`cp-display-heading mt-1 text-center text-[var(--cp-ink)] ${
                recipe.group === "cold_brew_variation"
                  ? "text-xl sm:text-2xl"
                  : "text-2xl sm:text-3xl"
              }`}
            >
              {recipe.labelEs}
            </h2>

            {!isCurrentAvailable ? (
              <div className="mt-2 flex justify-center">
                <StatusBadge label="No disponible" tone="closed" />
              </div>
            ) : null}

            <div className="mt-2">
              <DrinkLegend segments={visualLayers.legendSegments} />
            </div>
          </section>

          <div className="space-y-4">
            {!isServiceOpen ? (
              <p
                role="status"
                className="rounded-2xl border-2 border-[var(--cp-border)] bg-[var(--cp-surface-subtle)] px-3.5 py-2.5 text-sm font-bold text-[var(--cp-ink)]"
              >
                Pedidos cerrados · Puedes explorar el menú.
              </p>
            ) : null}

            <div
              role="group"
              aria-label="Bebidas"
              className={
                recipe.temperature === "cold"
                  ? "grid grid-cols-2 gap-2"
                  : "flex flex-wrap justify-center gap-2"
              }
            >
              {visibleRecipes.map((item) => {
                const isSelected = item.key === selectedKey;
                const itemAvailable = isDrinkAvailable(item.key);
                const spanFullRow = item.group === "cold_brew_variation";

                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => chooseRecipe(item.key)}
                    className={`cp-action-button cp-focus-ring inline-flex items-center justify-center gap-1.5 rounded-2xl border-2 px-3 py-2 text-center text-sm leading-snug ${
                      spanFullRow ? "col-span-2" : ""
                    } ${
                      isSelected
                        ? "border-[var(--cp-ink)] bg-[var(--cp-ink)] font-bold text-[var(--cp-surface)]"
                        : "border-[var(--cp-border)] bg-[var(--cp-surface)] font-bold text-[var(--cp-ink)] hover:bg-[var(--cp-surface-subtle)]"
                    }`}
                  >
                    {isSelected ? (
                      <span aria-hidden="true" className="shrink-0">
                        ✓
                      </span>
                    ) : null}
                    <span>{item.labelEs}</span>
                    {!itemAvailable ? (
                      <span className="rounded-full bg-[var(--cp-surface-subtle)] px-2 py-0.5 text-xs font-bold text-[var(--cp-status-closed-ink)]">
                        No disponible
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            <div className="space-y-3 rounded-[var(--cp-radius-card)] border-2 border-[var(--cp-border)] bg-[var(--cp-surface)] p-3.5 sm:p-4">
              <SegmentedRadioGroup
                name="dulzor"
                legend="Dulzor"
                value={customization.sweetness}
                options={SWEETNESS_OPTIONS}
                onChange={handleSweetnessChange}
              />

              {recipe.allowsIce && selectedKey !== "viennese_coffee" ? (
                <SegmentedRadioGroup
                  name="hielo"
                  legend="Hielo"
                  value={customization.ice}
                  options={ICE_OPTIONS}
                  onChange={handleIceChange}
                />
              ) : null}

              {selectedKey === "viennese_coffee" ? (
                <SegmentedRadioGroup
                  name="helado"
                  legend="Helado"
                  value={customization.iceCream ?? "none"}
                  options={[
                    { value: "none", label: "Sin helado" },
                    { value: "chocolate", label: "Chocolate" },
                    { value: "vanilla", label: "Vainilla" },
                  ]}
                  onChange={(value) => setCustomization((prev) => {
                    const { iceCream: _iceCream, ...rest } = prev;
                    return value === "none" ? rest : { ...rest, iceCream: value as "chocolate" | "vanilla" };
                  })}
                />
              ) : null}

              {recipe.allowsExtraShot ? (
                <div className="pt-1">
                  <ToggleCheckboxPill
                    label="Shot extra"
                    checked={customization.extraShot}
                    onChange={handleExtraShotChange}
                  />
                </div>
              ) : null}

              {recipe.hasMilk ? (
                <p className="pt-0.5 text-xs font-semibold text-[var(--cp-ink-muted)] sm:text-sm">
                  Con leche sin lactosa
                </p>
              ) : null}
            </div>

            <div className="space-y-2">
              <ActionButton
                variant="primary"
                disabled={!canSaveOrAdd}
                onClick={handleSaveOrAdd}
                className="w-full py-3 text-base font-bold"
              >
                {primaryCtaLabel}
              </ActionButton>

              {editingItemId !== null ? (
                <ActionButton
                  variant="secondary"
                  onClick={cancelEditingCartItem}
                  className="w-full"
                >
                  Volver al pedido
                </ActionButton>
              ) : null}
            </div>
          </div>
        </div>
      ) : view === "tracking" && tracking ? (
        <GuestTracking key={tracking.orderId} {...tracking} realtimeConfig={realtimeConfig} />
      ) : (
        <div className="space-y-4">
          {!isServiceOpen && cart.length > 0 ? (
            <p
              role="status"
              className="rounded-2xl border-2 border-[var(--cp-border)] bg-[var(--cp-surface-subtle)] px-3.5 py-2.5 text-sm font-bold text-[var(--cp-ink)]"
            >
              Pedidos cerrados. Tu selección se conserva.
            </p>
          ) : null}

          {cart.length === 0 ? (
            <section className="space-y-3 rounded-[var(--cp-radius-card)] border-2 border-[var(--cp-border)] bg-[var(--cp-surface)] p-5 text-center">
              <p className="text-base font-semibold text-[var(--cp-ink)]">
                Tu pedido está vacío.
              </p>
              <ActionButton
                variant="primary"
                onClick={startBrowsingNewDrink}
                className="w-full py-3 text-base font-bold"
              >
                Ver bebidas
              </ActionButton>
            </section>
          ) : (
            <>
              <ul role="list" className="m-0 list-none space-y-3 p-0">
                {cart.map((item, index) => {
                  const itemRecipe = getRecipe(item.recipeKey);
                  const itemLayers = computeDrinkVisualLayers(
                    item.recipeKey,
                    item.customization,
                  );
                  const itemAvailable =
                    isDrinkAvailable(item.recipeKey) &&
                    !checkout.unavailableKeys.includes(item.recipeKey);
                  const copyNumber = index + 1;

                  return (
                    <li
                      key={item.id}
                      data-testid={`cart-item-${index}`}
                      className="rounded-[var(--cp-radius-card)] border-2 border-[var(--cp-border)] bg-[var(--cp-surface)] p-3.5 sm:p-4"
                    >
                      <div className="flex items-center gap-3">
                        <DrinkCup
                          recipeKey={item.recipeKey}
                          temperature={itemRecipe.temperature}
                          cumulativeLevels={itemLayers.cumulativeLevels}
                          middleColor={itemLayers.middleColor}
                          foamColor={itemLayers.foamColor}
                          iceCubeCount={item.recipeKey === "viennese_coffee" ? 0 : itemLayers.iceCubeCount}
                          sparkling={itemLayers.sparkling}
                          iceCream={item.customization.iceCream}
                          interactive={false}
                          size="thumb"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="cp-display-heading text-lg text-[var(--cp-ink)] sm:text-xl">
                              {itemRecipe.labelEs}
                            </h2>
                            <span className="rounded-full border border-[var(--cp-border-subtle)] bg-[var(--cp-bg)] px-2 py-0.5 text-xs font-bold text-[var(--cp-ink)]">
                              Bebida {copyNumber}
                            </span>
                          </div>
                          <p className="mt-1 text-xs font-medium text-[var(--cp-ink-muted)] sm:text-sm">
                            {formatCustomizationSummaryEs(
                              item.recipeKey,
                              item.customization,
                            )}
                          </p>
                          {!itemAvailable ? (
                            <div className="mt-1.5">
                              <StatusBadge
                                label="No disponible"
                                tone="closed"
                              />
                            </div>
                          ) : null}
                        </div>
                      </div>

                      <div className="mt-3 grid grid-cols-2 gap-2 border-t border-[var(--cp-border-subtle)] pt-3">
                        <ActionButton
                          variant="secondary"
                          disabled={checkout.locked}
                          onClick={() => beginEditingCartItem(item.id)}
                          className="w-full"
                        >
                          <span>Editar</span>
                          <span className="cp-visually-hidden">
                            {` ${itemRecipe.labelEs} (bebida ${copyNumber})`}
                          </span>
                        </ActionButton>
                        <ActionButton
                          variant="secondary"
                          disabled={checkout.locked}
                          onClick={() => handleRemoveCartItem(item.id)}
                          className="w-full"
                        >
                          <span>Quitar</span>
                          <span className="cp-visually-hidden">
                            {` ${itemRecipe.labelEs} (bebida ${copyNumber})`}
                          </span>
                        </ActionButton>
                      </div>
                    </li>
                  );
                })}
              </ul>

              <div className="space-y-2 pt-1">
                <ActionButton
                  variant={checkoutEnabled ? "secondary" : "primary"}
                  disabled={checkout.locked}
                  onClick={startBrowsingNewDrink}
                  className="w-full py-3 text-base font-bold"
                >
                  Agregar otra bebida
                </ActionButton>
                <p className="text-center text-xs font-medium text-[var(--cp-ink-muted)]">
                  Tu selección se conserva mientras eliges tus bebidas.
                </p>
              </div>
              {checkoutEnabled ? (
                <GuestCheckout
                  checkout={checkout}
                  cart={cart}
                  available={isServiceOpen && cart.every((item) => isDrinkAvailable(item.recipeKey))}
                />
              ) : null}
            </>
          )}
        </div>
      )}
    </AppShell>
  );
}

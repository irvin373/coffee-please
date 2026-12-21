import {
  PICKUP_NAME_MAX_LENGTH,
  validatePickupName,
  type DrinkKey,
  type LocalCartItem,
} from "@coffee-please/domain";
import type { GuestOrderView } from "@coffee-please/server";
import { ActionButton } from "@coffee-please/ui";
import { useId, useRef, useState, type FormEvent } from "react";

type Attempt = Readonly<{ path: string; body: string }>;

type CheckoutResponse =
  | { ok: true; order: GuestOrderView }
  | { ok: false; code: string; unavailableRecipeKeys?: readonly DrinkKey[] };

type CheckoutState =
  | { phase: "idle" }
  | { phase: "sending"; retrying: boolean }
  | { phase: "uncertain"; attempt: Attempt }
  | { phase: "rejected" | "unresolved"; message: string };

const CHECKOUT_ERRORS: Readonly<Record<string, string>> = {
  SERVICE_CLOSED: "El servicio está cerrado. Tu selección se conserva.",
  DRINKS_UNAVAILABLE: "Algunas bebidas ya no están disponibles. Revisa tu selección y vuelve a confirmar.",
  TOO_MANY_ITEMS: "Hay demasiadas bebidas en el pedido. Quita alguna y vuelve a confirmar.",
  INVALID_CUSTOMIZATION: "Hay una personalización que no podemos aceptar. Revisa tus bebidas y vuelve a confirmar.",
  INVALID_PICKUP_NAME: "Revisa el nombre para retirar y vuelve a confirmar.",
};

const SEND_FAILED = "No se pudo enviar el pedido. Vuelve a confirmar.";
const CHECKOUT_UNCERTAIN = "No pudimos confirmar si tu pedido se recibió. Reintenta el mismo envío sin cambiar tu selección.";
const EXISTING_ORDER_UNRESOLVED = "No podemos recuperar este envío. Consulta si tu pedido se recibió antes de volver a pedir.";

function postCheckout(path: string, body: string) {
  return fetch(path, {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

export function useGuestCheckout(onOrdered: (order: GuestOrderView) => void) {
  const [state, setState] = useState<CheckoutState>({ phase: "idle" });
  const [pickupName, setPickupName] = useState("");
  const [unavailableKeys, setUnavailableKeys] = useState<readonly DrinkKey[]>([]);
  const sending = useRef(false);

  async function send(payload: string | Attempt) {
    if (sending.current) return;
    const retry = typeof payload !== "string";
    sending.current = true;
    setState({ phase: "sending", retrying: retry });
    let submitted = retry ? payload : undefined;

    try {
      const attempt = retry ? payload : {
        path: `/api/guest/checkout/${crypto.randomUUID()}`,
        body: payload,
      };

      if (!retry) {
        const prepared = await postCheckout(`${attempt.path}/prepare`, "{}");
        if (!prepared.ok || (await prepared.json()).ok !== true) {
          setState({ phase: "rejected", message: SEND_FAILED });
          return;
        }
      }

      // From here a lost response may mean the order was committed.
      submitted = attempt;
      const response = await postCheckout(attempt.path, attempt.body);
      if (response.status >= 500) {
        setState({ phase: "uncertain", attempt });
        return;
      }

      const result: CheckoutResponse = await response.json();
      if (response.ok && result.ok && typeof result.order?.id === "string") {
        setState({ phase: "idle" });
        setUnavailableKeys([]);
        setPickupName("");
        onOrdered(result.order);
      } else if (result.ok === false && Object.hasOwn(CHECKOUT_ERRORS, result.code)) {
        setUnavailableKeys(result.unavailableRecipeKeys ?? []);
        setState({ phase: "rejected", message: CHECKOUT_ERRORS[result.code]! });
      } else if (result.ok === false && (
        result.code === "SUBMISSION_PAYLOAD_CONFLICT" ||
        result.code === "ORDER_ACCESS_EXPIRED" ||
        result.code === "ORDER_ACCESS_REVOKED" ||
        (retry && result.code === "ATTEMPT_REQUIRED")
      )) {
        setState({ phase: "unresolved", message: EXISTING_ORDER_UNRESOLVED });
      } else if (result.ok === false && !retry && response.status >= 400) {
        setState({ phase: "rejected", message: SEND_FAILED });
      } else {
        setState({ phase: "uncertain", attempt });
      }
    } catch {
      setState(submitted
        ? { phase: "uncertain", attempt: submitted }
        : { phase: "rejected", message: SEND_FAILED });
    } finally {
      sending.current = false;
    }
  }

  return {
    state,
    pickupName,
    setPickupName,
    unavailableKeys,
    locked: state.phase === "sending" || state.phase === "uncertain" || state.phase === "unresolved",
    confirm: (normalizedName: string, cart: readonly LocalCartItem[]) =>
      send(JSON.stringify({
        pickupName: normalizedName,
        items: cart.map(({ recipeKey, customization }) => ({ recipeKey, customization })),
      })),
    retry: () => state.phase === "uncertain"
      ? send(state.attempt)
      : undefined,
  };
}

export function GuestCheckout({
  checkout,
  cart,
  available,
}: {
  checkout: ReturnType<typeof useGuestCheckout>;
  cart: readonly LocalCartItem[];
  available: boolean;
}) {
  const [invalidName, setInvalidName] = useState(false);
  const nameId = useId();
  const invalidNameId = `${nameId}-error`;
  const headingId = `${nameId}-heading`;
  const { state } = checkout;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.phase === "uncertain") {
      void checkout.retry();
      return;
    }
    if (checkout.locked || !available) return;
    const name = validatePickupName(checkout.pickupName);
    if (!name.valid) {
      setInvalidName(true);
      event.currentTarget.querySelector("input")?.focus();
      return;
    }
    void checkout.confirm(name.normalizedName, cart);
  }

  const isBusy = state.phase === "sending";
  const retrying = state.phase === "uncertain" || (isBusy && state.retrying);
  const requestMessage = state.phase === "uncertain"
    ? CHECKOUT_UNCERTAIN
    : state.phase === "rejected" || state.phase === "unresolved"
      ? state.message
      : null;

  return (
    <form
      aria-labelledby={headingId}
      method="post"
      onSubmit={handleSubmit}
      className="space-y-3 rounded-[var(--cp-radius-card)] border-2 border-[var(--cp-border)] bg-[var(--cp-surface)] p-4 sm:p-5"
    >
      <h2 id={headingId} className="cp-display-heading text-xl">Confirma tu pedido</h2>
      <div className="space-y-1.5">
        <label htmlFor={nameId} className="block text-sm font-bold">Nombre para retirar (obligatorio)</label>
        <input
          id={nameId}
          name="pickupName"
          type="text"
          autoComplete="given-name"
          enterKeyHint="send"
          required
          maxLength={PICKUP_NAME_MAX_LENGTH}
          readOnly={checkout.locked}
          aria-invalid={invalidName || undefined}
          aria-describedby={invalidName ? invalidNameId : undefined}
          className="cp-focus-ring w-full rounded-xl border-2 border-[var(--cp-border)] bg-[var(--cp-bg)] px-3 py-2 text-base user-invalid:border-[var(--cp-status-closed-ink)] aria-invalid:border-[var(--cp-status-closed-ink)]"
          value={checkout.pickupName}
          onInvalid={() => setInvalidName(true)}
          onChange={(event) => {
            checkout.setPickupName(event.target.value);
            setInvalidName(false);
          }}
        />
        {invalidName ? (
          <p id={invalidNameId} role="alert" className="text-sm font-semibold">
            Escribe un nombre válido de hasta {PICKUP_NAME_MAX_LENGTH} caracteres.
          </p>
        ) : null}
      </div>

      {requestMessage ? <p role="alert" className="text-sm font-semibold">{requestMessage}</p> : null}
      {isBusy ? <p role="status" className="text-sm">Enviando tu pedido…</p> : null}
      <ActionButton
        type="submit"
        disabled={isBusy || state.phase === "unresolved" || (!available && !retrying)}
        className="w-full py-3 text-base font-bold"
      >
        {retrying ? "Reintentar envío" : "Confirmar pedido"}
      </ActionButton>
    </form>
  );
}

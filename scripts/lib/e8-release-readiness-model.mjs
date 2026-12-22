function hasNoStore(headerValue) {
  return (
    typeof headerValue === "string" &&
    headerValue
      .toLowerCase()
      .split(",")
      .map((part) => part.trim())
      .includes("no-store")
  );
}

function collectRawStrings(value, out, seen = new Set()) {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (!value || typeof value !== "object") {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectRawStrings(item, out, seen);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    out.push(key);
    collectRawStrings(entry, out, seen);
  }
}

function findPickupNameLeaks(knownPickupNames, inspectable) {
  if (!Array.isArray(knownPickupNames) || knownPickupNames.length === 0) {
    return ["knownPickupNames must be a non-empty array of synthetic names"];
  }
  const rawStrings = [];
  collectRawStrings(inspectable, rawStrings);
  let serialized = "";
  try {
    serialized = JSON.stringify(inspectable) ?? "";
  } catch {
    serialized = "";
  }
  const lowerStrings = rawStrings.map((s) => s.toLowerCase());
  const lowerSerialized = serialized.toLowerCase();

  const errors = [];
  for (const candidate of knownPickupNames) {
    if (typeof candidate !== "string" || candidate.trim().length === 0) {
      errors.push("knownPickupNames entries must be non-empty strings");
      continue;
    }
    const normalized = candidate.trim().toLowerCase();
    const jsonEscaped = JSON.stringify(normalized).slice(1, -1);
    const leakedRaw = lowerStrings.some(
      (entry) => entry.includes(normalized) || (jsonEscaped.length > 0 && entry.includes(jsonEscaped)),
    );
    const leakedSerialized =
      lowerSerialized.includes(normalized) ||
      (jsonEscaped.length > 0 && lowerSerialized.includes(jsonEscaped));
    if (leakedRaw || leakedSerialized) {
      errors.push("Anonymized reporting or evidence leaked a synthetic pickup name");
      break;
    }
  }
  return errors;
}

function validateSingleStackSmoke(stack, expectedLabel) {
  const errors = [];
  const prefix = `smoke[${expectedLabel}]`;
  if (!stack || typeof stack !== "object") {
    return [`${prefix}: missing smoke evidence object`];
  }
  if (stack.guestHomeStatus !== 200) {
    errors.push(`${prefix}: guestHomeStatus expected 200, received ${stack.guestHomeStatus}`);
  }
  if (stack.adminHomeStatus !== 200) {
    errors.push(`${prefix}: adminHomeStatus expected 200, received ${stack.adminHomeStatus}`);
  }
  if (stack.guestMenuStatus !== 200) {
    errors.push(`${prefix}: guestMenuStatus expected 200, received ${stack.guestMenuStatus}`);
  }
  if (!hasNoStore(stack.guestMenuCacheControl)) {
    errors.push(`${prefix}: guestMenuCacheControl (Cache-Control) must include no-store`);
  }
  if (stack.guestMenuDrinkCount !== 12) {
    errors.push(`${prefix}: guestMenuDrinkCount expected 12, received ${stack.guestMenuDrinkCount}`);
  }
  if (stack.unauthAdminOperationsStatus !== 401) {
    errors.push(
      `${prefix}: unauthAdminOperationsStatus expected 401, received ${stack.unauthAdminOperationsStatus}`,
    );
  }
  if (!hasNoStore(stack.unauthAdminOperationsCacheControl)) {
    errors.push(`${prefix}: unauthAdminOperationsCacheControl (Cache-Control) must include no-store`);
  }
  if (stack.unauthAdminReportingStatus !== 401) {
    errors.push(
      `${prefix}: unauthAdminReportingStatus expected 401, received ${stack.unauthAdminReportingStatus}`,
    );
  }
  if (!hasNoStore(stack.unauthAdminReportingCacheControl)) {
    errors.push(`${prefix}: unauthAdminReportingCacheControl (Cache-Control) must include no-store`);
  }
  if (stack.unauthAdminRealtimeStatus !== 401) {
    errors.push(
      `${prefix}: unauthAdminRealtimeStatus expected 401, received ${stack.unauthAdminRealtimeStatus}`,
    );
  }
  if (stack.crossOriginGuestCheckoutStatus !== 403) {
    errors.push(
      `${prefix}: crossOriginGuestCheckoutStatus expected 403, received ${stack.crossOriginGuestCheckoutStatus}`,
    );
  }
  if (stack.crossOriginAdminLoginStatus !== 403) {
    errors.push(
      `${prefix}: crossOriginAdminLoginStatus expected 403, received ${stack.crossOriginAdminLoginStatus}`,
    );
  }
  if (stack.adminLoginRedirectStatus !== 303) {
    errors.push(
      `${prefix}: adminLoginRedirectStatus expected 303, received ${stack.adminLoginRedirectStatus}`,
    );
  }
  if (
    typeof stack.expectedAdminCallbackUrl !== "string" ||
    stack.expectedAdminCallbackUrl.length === 0 ||
    stack.adminLoginCallbackUrl !== stack.expectedAdminCallbackUrl
  ) {
    errors.push(
      `${prefix}: OAuth callback mismatch (${stack.adminLoginCallbackUrl} !== ${stack.expectedAdminCallbackUrl})`,
    );
  }
  if (String(stack.adminLoginPkceMethod ?? "").toLowerCase() !== "s256") {
    errors.push(`${prefix}: adminLoginPkceMethod expected s256`);
  }
  if (stack.menuRealtimeStatus !== 200) {
    errors.push(`${prefix}: menuRealtimeStatus expected 200, received ${stack.menuRealtimeStatus}`);
  }
  if (!hasNoStore(stack.menuRealtimeCacheControl)) {
    errors.push(`${prefix}: menuRealtimeCacheControl (Cache-Control) must include no-store`);
  }
  if (stack.menuRealtimeTopic !== "coffee:menu") {
    errors.push(`${prefix}: menuRealtimeTopic expected coffee:menu, received ${stack.menuRealtimeTopic}`);
  }
  if (stack.retentionOverdueNames !== 0 || stack.retentionOverdueOrders !== 0) {
    errors.push(
      `${prefix}: expected 0 overdue retention rows, received names=${stack.retentionOverdueNames}, orders=${stack.retentionOverdueOrders}`,
    );
  }
  return errors;
}

export function evaluateSmokeSuite(evidence) {
  if (!evidence || typeof evidence !== "object") {
    return { ok: false, errors: ["Smoke suite evidence must be an object"] };
  }
  const errors = [
    ...validateSingleStackSmoke(evidence.development, "development"),
    ...validateSingleStackSmoke(evidence.production, "production"),
  ];
  return { ok: errors.length === 0, errors };
}

export function evaluatePreviewIsolation(evidence) {
  if (!evidence || typeof evidence !== "object") {
    return { ok: false, errors: ["Preview isolation evidence must be an object"] };
  }
  const errors = [];
  const mis = evidence.misconfiguredPreview;
  if (!mis || typeof mis !== "object") {
    errors.push("misconfiguredPreview probe evidence is required");
  } else {
    if (mis.guestPrepareStatus !== 503) {
      errors.push(
        `misconfiguredPreview.guestPrepareStatus expected 503, received ${mis.guestPrepareStatus}`,
      );
    }
    if (mis.guestMenuRealtimeStatus !== 503) {
      errors.push(
        `misconfiguredPreview.guestMenuRealtimeStatus expected 503, received ${mis.guestMenuRealtimeStatus}`,
      );
    }
    if (mis.guestCheckoutEnabledInHtml !== false) {
      errors.push("misconfiguredPreview.guestCheckoutEnabledInHtml expected false");
    }
    if (mis.prodOrdersAfterProbe !== 0) {
      errors.push(
        `misconfiguredPreview.prodOrdersAfterProbe expected 0, received ${mis.prodOrdersAfterProbe}`,
      );
    }
  }

  if (!Number.isInteger(evidence.devOrdersCount) || evidence.devOrdersCount < 1) {
    errors.push(`devOrdersCount expected integer >= 1, received ${evidence.devOrdersCount}`);
  }
  if (evidence.prodOrdersCount !== 0) {
    errors.push(`prodOrdersCount expected 0, received ${evidence.prodOrdersCount}`);
  }
  if (evidence.prodPickupNamesCount !== 0) {
    errors.push(`prodPickupNamesCount expected 0, received ${evidence.prodPickupNamesCount}`);
  }
  if (evidence.prodHostActiveQueueCount !== 0) {
    errors.push(
      `prodHostActiveQueueCount expected 0, received ${evidence.prodHostActiveQueueCount}`,
    );
  }
  if (evidence.crossEnvGuestOrderReadStatus !== 404) {
    errors.push(
      `crossEnvGuestOrderReadStatus expected 404, received ${evidence.crossEnvGuestOrderReadStatus}`,
    );
  }
  if (evidence.crossEnvGuestOrderReadCode !== "GUEST_ACCESS_DENIED") {
    errors.push(
      `crossEnvGuestOrderReadCode expected GUEST_ACCESS_DENIED, received ${evidence.crossEnvGuestOrderReadCode}`,
    );
  }
  if (evidence.crossEnvGuestRealtimeCredStatus !== 404) {
    errors.push(
      `crossEnvGuestRealtimeCredStatus expected 404, received ${evidence.crossEnvGuestRealtimeCredStatus}`,
    );
  }
  if (evidence.crossEnvAdminOperationsStatus !== 401) {
    errors.push(
      `crossEnvAdminOperationsStatus expected 401, received ${evidence.crossEnvAdminOperationsStatus}`,
    );
  }
  if (evidence.crossEnvAdminReportingStatus !== 401) {
    errors.push(
      `crossEnvAdminReportingStatus expected 401, received ${evidence.crossEnvAdminReportingStatus}`,
    );
  }
  if (evidence.crossEnvAdminRealtimeStatus !== 401) {
    errors.push(
      `crossEnvAdminRealtimeStatus expected 401, received ${evidence.crossEnvAdminRealtimeStatus}`,
    );
  }
  if (evidence.wrongHostOnProdRedirectedDenied !== true) {
    errors.push("wrongHostOnProdRedirectedDenied expected true");
  }
  if (evidence.wrongHostOnProdOperationsStatus !== 401) {
    errors.push(
      `wrongHostOnProdOperationsStatus expected 401, received ${evidence.wrongHostOnProdOperationsStatus}`,
    );
  }

  for (const key of [
    "devTokenOnProdRealtimeOrderStatus",
    "devTokenOnProdRealtimeHostStatus",
    "devTokenOnProdRealtimeMenuStatus",
  ]) {
    if (evidence[key] === "SUBSCRIBED" || evidence[key] !== "CHANNEL_ERROR") {
      errors.push(
        `Cross-environment Realtime isolation failed for ${key}: expected CHANNEL_ERROR, received ${evidence[key]}`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

function isNonDefaultCustomization(drink) {
  if (!drink || typeof drink !== "object") {
    return false;
  }
  return (
    drink.extraShot === true ||
    drink.sweetness === "medium" ||
    drink.sweetness === "high" ||
    drink.sweetness === "none" ||
    drink.ice === "low" ||
    drink.ice === "extra" ||
    drink.ice === "none"
  );
}

export function evaluateTwoDrinkJourney(evidence) {
  if (!evidence || typeof evidence !== "object") {
    return { ok: false, errors: ["Two-drink journey evidence must be an object"] };
  }
  const errors = [];

  if (!Array.isArray(evidence.customizedDrinks) || evidence.customizedDrinks.length !== 2) {
    errors.push("customizedDrinks must contain exactly two drinks for the two-drink journey");
  } else {
    const [first, second] = evidence.customizedDrinks;
    if (!first?.recipeKey || !second?.recipeKey || first.recipeKey === second.recipeKey) {
      errors.push("customizedDrinks must exercise two distinct recipes");
    }
    if (!isNonDefaultCustomization(first) || !isNonDefaultCustomization(second)) {
      errors.push("Both drinks in customizedDrinks must exercise explicit customization options");
    }
  }

  if (evidence.cartSummariesDistinct !== true) {
    errors.push("cartSummariesDistinct expected true");
  }
  if (evidence.availabilityToggleObservedLive !== true) {
    errors.push("availabilityToggleObservedLive expected true");
  }
  if (evidence.sameNameSecondGuestDeniedHttpStatus !== 404) {
    errors.push(
      `sameNameSecondGuestDeniedHttpStatus expected 404, received ${evidence.sameNameSecondGuestDeniedHttpStatus}`,
    );
  }
  if (evidence.sameNameSecondGuestDeniedRealtimeStatus !== "CHANNEL_ERROR") {
    errors.push(
      `sameNameSecondGuestDeniedRealtimeStatus expected CHANNEL_ERROR, received ${evidence.sameNameSecondGuestDeniedRealtimeStatus}`,
    );
  }
  if (evidence.sameNameSecondGuestSawReadyAlert !== false) {
    errors.push("sameNameSecondGuestSawReadyAlert expected false");
  }
  if (evidence.cueCountAfterFirstReady !== 1) {
    errors.push(
      `cueCountAfterFirstReady expected 1, received ${evidence.cueCountAfterFirstReady}`,
    );
  }
  if (evidence.cueCountAfterVisibilityReconcile !== 1) {
    errors.push(
      `cueCountAfterVisibilityReconcile expected 1, received ${evidence.cueCountAfterVisibilityReconcile}`,
    );
  }
  if (evidence.reloadEmittedHistoricalAlert !== false) {
    errors.push("reloadEmittedHistoricalAlert expected false");
  }

  const idle = evidence.idleReads;
  if (
    !idle ||
    idle.guestA !== 0 ||
    idle.guestB !== 0 ||
    idle.host !== 0
  ) {
    errors.push(
      `Expected zero idle HTTP reads across guestA/guestB/host, received ${JSON.stringify(idle)}`,
    );
  }

  if (evidence.outageReconnectBannerObserved !== true) {
    errors.push("outageReconnectBannerObserved expected true");
  }
  if (evidence.cueCountAfterReconnectReady !== 2) {
    errors.push(
      `cueCountAfterReconnectReady expected 2, received ${evidence.cueCountAfterReconnectReady}`,
    );
  }
  if (evidence.reconnectDuplicatedFirstDrinkAlert !== false) {
    errors.push("reconnectDuplicatedFirstDrinkAlert expected false");
  }

  const exp = evidence.expiryBoundary;
  if (!exp || typeof exp !== "object") {
    errors.push("expiryBoundary evidence is required");
  } else {
    if (exp.beforeExpiryGetStatus !== 200) {
      errors.push(`expiryBoundary.beforeExpiryGetStatus expected 200, received ${exp.beforeExpiryGetStatus}`);
    }
    if (exp.atExpiryGetStatus !== 404) {
      errors.push(`expiryBoundary.atExpiryGetStatus expected 404, received ${exp.atExpiryGetStatus}`);
    }
    if (exp.atExpiryRealtimeStatus !== 404) {
      errors.push(
        `expiryBoundary.atExpiryRealtimeStatus expected 404, received ${exp.atExpiryRealtimeStatus}`,
      );
    }
    if (exp.atExpiryCancelStatus !== 404) {
      errors.push(`expiryBoundary.atExpiryCancelStatus expected 404, received ${exp.atExpiryCancelStatus}`);
    }
    if (exp.retainedNamesBeforeCleanup !== 1) {
      errors.push(
        `expiryBoundary.retainedNamesBeforeCleanup expected 1, received ${exp.retainedNamesBeforeCleanup}`,
      );
    }
    if (exp.postExpiryRealtimeMessagesDelivered !== 0) {
      errors.push(
        `expiryBoundary.postExpiryRealtimeMessagesDelivered expected 0, received ${exp.postExpiryRealtimeMessagesDelivered}`,
      );
    }
  }

  const rep = evidence.reporting;
  if (!rep || typeof rep !== "object") {
    errors.push("reporting evidence is required");
  } else {
    if (rep.status !== 200 || !hasNoStore(rep.cacheControl)) {
      errors.push("reporting endpoint must return 200 with Cache-Control including no-store");
    }
    if (!Number.isInteger(rep.fulfilledOrders) || rep.fulfilledOrders < 1) {
      errors.push(`reporting.fulfilledOrders expected integer >= 1, received ${rep.fulfilledOrders}`);
    }
    if (!Number.isInteger(rep.servedDrinks) || rep.servedDrinks < 2) {
      errors.push(`reporting.servedDrinks expected integer >= 2, received ${rep.servedDrinks}`);
    }
    if (!Number.isInteger(rep.timedDrinks) || rep.timedDrinks !== rep.servedDrinks) {
      errors.push(
        `reporting.timedDrinks expected ${rep.servedDrinks}, received ${rep.timedDrinks}`,
      );
    }
    if (typeof rep.averagePreparationSeconds !== "number" || !Number.isFinite(rep.averagePreparationSeconds) || rep.averagePreparationSeconds < 0) {
      errors.push(
        `reporting.averagePreparationSeconds expected finite >= 0, received ${rep.averagePreparationSeconds}`,
      );
    }
    const customizedKeys = Array.isArray(evidence.customizedDrinks)
      ? evidence.customizedDrinks.map((d) => d?.recipeKey).filter(Boolean)
      : [];
    for (const key of customizedKeys) {
      if (!Array.isArray(rep.breakdownRecipes) || !rep.breakdownRecipes.includes(key)) {
        errors.push(`reporting.breakdownRecipes missing customized recipe ${key}`);
      }
    }
  }

  errors.push(...findPickupNameLeaks(evidence.knownPickupNames, evidence.inspectedPayloads ?? {}));
  return { ok: errors.length === 0, errors };
}

export function assertReleaseReadinessVerdict(label, verdict) {
  if (!verdict || verdict.ok !== true) {
    const details = Array.isArray(verdict?.errors) ? verdict.errors.join("; ") : "unknown verdict error";
    throw new Error(`E8 release-readiness ${label} verification failed: ${details}`);
  }
}

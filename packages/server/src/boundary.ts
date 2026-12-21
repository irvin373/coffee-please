import "server-only";

export const SERVER_ONLY_BOUNDARY_MARKER =
  "__COFFEE_PLEASE_SERVER_ONLY_BOUNDARY__" as const;

export function assertServerOnly(): void {
  if (typeof globalThis !== "undefined" && "window" in globalThis) {
    throw new Error(
      "Attempted to execute @coffee-please/server in a browser runtime. This module is server-only.",
    );
  }
}

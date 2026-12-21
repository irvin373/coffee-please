export function readAdminOrigin(raw: string): URL {
  const url = new URL(raw);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.origin !== raw || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
    throw new Error("Invalid admin application origin.");
  }
  return url;
}

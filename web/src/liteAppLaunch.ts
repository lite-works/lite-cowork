export function readLiteAppLaunchLocation(href: string) {
  const url = new URL(href);
  const ticket = url.searchParams.get("launch") || "";
  url.searchParams.delete("launch");
  const localToken = new URLSearchParams(url.hash.slice(1)).get("local") || "";
  return {
    ticket,
    localToken,
    cleanLocation: `${url.pathname}${url.search}${url.hash}`,
  };
}

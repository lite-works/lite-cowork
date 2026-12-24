export function withLocalPdfCMaps<T extends { data: Uint8Array | ArrayBuffer }>(options: T) {
  return {
    ...options,
    cMapUrl: `${import.meta.env.BASE_URL}cmaps/`,
    cMapPacked: true,
  };
}

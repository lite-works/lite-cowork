import type { Lang } from "./viewers/language";

export const miniAppLanguageKey = (appId: string) => `lile-miniapp-lang:${appId}`;

export function miniAppLanguage(appId: string, libraryLanguage: Lang, storage: Pick<Storage, "getItem">): Lang {
  const saved = storage.getItem(miniAppLanguageKey(appId));
  if (saved === "zh" || saved === "zh-CN") return "zh";
  if (saved === "en") return "en";
  return appId === "ordering" || appId === "news" ? "zh" : libraryLanguage;
}

export function saveMiniAppLanguage(appId: string, language: Lang, storage: Pick<Storage, "setItem">): void {
  storage.setItem(miniAppLanguageKey(appId), language);
}

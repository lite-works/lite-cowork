import { createContext, useCallback, useContext } from 'react';

export type Lang = 'en' | 'zh';
export const EditorLanguage = createContext<Lang>('en');

export function initialLanguage(): Lang {
  const saved = localStorage.getItem('lile-lang');
  if (saved === 'zh' || saved === 'zh-CN') return 'zh';
  if (saved === 'en') return 'en';
  const windows = (window as Window & { lileSystemLanguage?: string }).lileSystemLanguage;
  return /^zh(?:-|$)/i.test(windows || navigator.language) ? 'zh' : 'en';
}

export function useEditorText() {
  const lang = useContext(EditorLanguage);
  return useCallback((english: string, chinese: string) => lang === 'zh' ? chinese : english, [lang]);
}

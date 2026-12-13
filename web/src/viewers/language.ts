import { createContext, useContext } from 'react';

export const EditorLanguage = createContext<'en' | 'zh'>('en');

export function useEditorText() {
  const lang = useContext(EditorLanguage);
  return (english: string, chinese: string) => lang === 'zh' ? chinese : english;
}

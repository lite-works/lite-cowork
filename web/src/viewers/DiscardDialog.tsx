import { useId, useLayoutEffect, useRef } from 'react';
import { FilePenLine } from 'lucide-react';
import { useEditorText } from './language';

export function DiscardDialog({ path, closing, cancel, discard }: {
  path: string;
  closing: boolean;
  cancel: () => void;
  discard: () => void;
}) {
  const t = useEditorText();
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog className="discard-dialog" ref={dialog} aria-labelledby={id} aria-describedby={id + '-detail'}
    onCancel={event => { event.preventDefault(); cancel(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if ((event.ctrlKey || event.metaKey) && ['s', 'k', '/', 'f'].includes(event.key.toLowerCase())) event.preventDefault();
    }}>
    <div className="discard-file"><FilePenLine size={16} aria-hidden="true"/><bdi title={path}>{path.split(/[\\/]/).pop() || path}</bdi></div>
    <h2 id={id}>{closing ? t('Close without saving?', '关闭且不保存？') : t('Discard changes?', '放弃修改？')}</h2>
    <p id={id + '-detail'}>{t('Your unsaved changes to this file will be lost.', '此文件中尚未保存的修改将丢失。')}</p>
    <div className="discard-actions">
      <button type="button" onClick={cancel}>{t('Keep editing', '继续编辑')}</button>
      <button type="button" className="discard-accept" onClick={discard}>{t('Discard changes', '放弃修改')}</button>
    </div>
  </dialog>;
}

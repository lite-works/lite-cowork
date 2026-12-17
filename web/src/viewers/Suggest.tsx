import { useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useEditorText } from './language';
import './suggest.css';

type Selection = {
  documentId: string;
  selection: string;
  kind: 'text' | 'number' | 'explain';
  onAccept?: (text: string) => void;
};

// Highlight the smallest contiguous replacement, keeping Unicode characters intact.
function replacementPreview(before: string, after: string) {
  const a = Array.from(before), b = Array.from(after);
  let left = 0, right = 0;
  const limit = Math.min(a.length, b.length);
  while (left < limit && a[left] === b[left]) left++;
  while (right < limit - left && a[a.length - 1 - right] === b[b.length - 1 - right]) right++;
  const render = (chars: string[]) => {
    const end = chars.length - right;
    return <>{chars.slice(0, left).join('')}{left < end && <mark>{chars.slice(left, end).join('')}</mark>}{chars.slice(end).join('')}</>;
  };
  return { before: render(a), after: render(b) };
}

// The parent keys this component by target. A different selection cancels
// the active request and removes any previous edit from review.
export function Suggest({ documentId, selection, kind, onAccept }: Selection) {
  const t = useEditorText();
  const [open, setOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [proposal, setProposal] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const explain = kind === 'explain';
  const [uncertain, setUncertain] = useState<{ requestId: string; revision: string } | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    setUncertain(null);
    setProposal(null);
    setPending(false);
    setError('');
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [documentId, selection, kind]);

  function close() {
    request.current?.abort();
    request.current = null;
    setPending(false);
    setInstruction('');
    setUncertain(null);
    setError('');
    setProposal(null);
    setOpen(false);
  }

  async function send() {
    if (request.current || !instruction.trim() || !selection.trim()) return;
    const active = new AbortController();
    const { revision, requestId } = uncertain ?? { revision: crypto.randomUUID(), requestId: crypto.randomUUID() };
    let received = false;
    request.current = active;
    setPending(true);
    setError('');
    try {
      const response = await fetch('/api/documents/suggest', {
        method: 'POST', credentials: 'same-origin', signal: active.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ documentId, revision, requestId, ...(uncertain && { reconcileOnly: true }), selection, kind, instruction: instruction.trim(), consent: true }),
      });
      const result = await response.json();
      if (active.signal.aborted) return;
      received = true;
      setUncertain(null);
      if (!response.ok) throw new Error(result.error || t('No suggestion available.', '暂无建议。'));
      if (result.requestId !== requestId || result.revision !== revision || typeof result.replacement !== 'string' ||
          !result.replacement.trim() || (kind === 'number' && !Number.isFinite(Number(result.replacement)))) {
        throw new Error(t('The suggestion was invalid. Your document is unchanged.', '建议无效，文档未更改。'));
      }
      setProposal(result.replacement);
    } catch (cause) {
      if (!active.signal.aborted) {
        if (!received) {
          setUncertain({ requestId, revision });
          setError(t('Response lost. Check the previous request before sending a new one.', '响应丢失。请先查询上次请求的结果。'));
          return;
        }
        const message = cause instanceof Error ? cause.message : '';
        setError(/document changed|different suggestion/.test(message)
          ? t('The document changed. Reopen the file before asking again.', '文档已更改。请重新打开后再试。')
          : /not configured|credential|401|api key|encrypted.*key/i.test(message)
          ? t('Configure the AI service in Settings.', '请在设置中配置 AI 服务。')
          : /credit|402/i.test(message) ? t('Insufficient credits.', '余额不足。')
          : /429|rate limit/i.test(message) ? t('Request limit reached. Try later.', '请求过于频繁，请稍后重试。')
          : t('No change was made. Check your connection or try again later.', '内容未更改。请检查网络或稍后重试。'));
      }
    } finally {
      if (request.current === active) {
        request.current = null;
        setPending(false);
      }
    }
  }

  if (!selection.trim()) return null;
  const preview = !explain && proposal !== null ? replacementPreview(selection, proposal) : null;
  return <div className="selection-assist" onKeyDown={event => {
    if (open && event.key === 'Escape') { event.stopPropagation(); close(); }
  }}>
    {!open ? <button data-testid="suggest-open" type="button" onClick={() => setOpen(true)}>
      <Sparkles size={14}/>{explain ? t('Explain formula', '解释公式') : t('Suggest an edit', 'AI 修改建议')}
    </button> : <>
      {proposal !== null && <div className="selection-request">
        <strong>{t('Your request', '你的要求')}</strong> {instruction.trim()}
      </div>}
      <div className="selection-compare">
        <div><strong>{t('Current selection', '当前选区')}</strong><p>{preview?.before ?? selection}</p></div>
        {proposal !== null && <div role="status"><strong>{explain ? t('Explanation', '解释') : t('Proposed edit', '建议修改')}</strong><p>{preview?.after ?? proposal}</p></div>}
      </div>
      {preview && <small>{proposal === selection
        ? t('The suggestion matches your selection.', '建议与原文相同。')
        : t('Applying changes the draft only. Save to update the file.', '应用后只修改草稿，保存才会写入文件。')}</small>}
      {proposal === null ? <>
        <label>{explain ? t('What would you like to understand?', '希望了解什么？') : t('What would you like to change?', '希望怎样修改？')}
          <input data-testid="suggest-instruction" autoFocus maxLength={1024} value={instruction} disabled={pending || !!uncertain}
            onChange={event => setInstruction(event.target.value)}/>
        </label>
        <small>{t('Only the selection above and your instruction will be sent to the AI service. Charges may apply.',
          '仅将以上选区和指令发送至 AI 服务，可能产生费用。')}</small>
        {error && <div role="alert">{error}</div>}
        <div className="selection-actions">
          <button data-testid="suggest-send" type="button" disabled={pending || !instruction.trim()} onClick={() => void send()}>
            {pending ? t('Waiting…', '等待中…') : uncertain ? t('Check previous request', '查询上次请求') : t('Send to AI service', '发送至 AI 服务')}
          </button>
          <button data-testid="suggest-cancel" type="button" onClick={close}>{t('Cancel', '取消')}</button>
        </div>
      </> : <div className="selection-actions">
        {!explain && onAccept && <button type="button" disabled={proposal === selection} data-testid="suggest-accept" onClick={() => { onAccept(proposal); close(); }}>
          {t('Apply to draft', '应用到草稿')}
        </button>}
        <button type="button" data-testid="suggest-reject" onClick={close}>{explain ? t('Close', '关闭') : t('Reject', '拒绝')}</button>
      </div>}
    </>}
  </div>;
}

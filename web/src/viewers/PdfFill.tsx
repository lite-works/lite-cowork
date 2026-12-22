import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { X } from 'lucide-react';
import type { PageViewport, PDFDocumentProxy } from 'pdfjs-dist';
import { PDFDocument, degrees } from 'pdf-lib';
import { useEditorText } from './language';

export type Ink = { src: string; ratio: number };
export type Stamp = Ink & {
  id: number;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  viewport: PageViewport;
};
export type Widget = {
  id: string;
  fieldName: string;
  alternativeText?: string;
  fieldType: string;
  rect: number[];
  fieldValue: string | string[];
  readOnly: boolean;
  hidden: boolean;
  annotationFlags: number;
  checkBox?: boolean;
  radioButton?: boolean;
  exportValue?: string;
  buttonValue?: string;
  multiLine?: boolean;
  maxLen?: number;
  password?: boolean;
  multiSelect?: boolean;
  combo?: boolean;
  options?: { exportValue: string; displayValue: string }[];
};
type Value = string | string[];
export type Changes = Map<string, Value>;

export async function exportPdf(
  proxy: PDFDocumentProxy,
  data: Uint8Array,
  changes: Changes,
  stamps: Stamp[],
) {
  if (changes.size) {
    const fields = await proxy.getFieldObjects();
    for (const [name, value] of changes) {
      const group = fields?.[name] as { id: string; type: string; exportValues?: string }[] | undefined;
      if (!group?.length) throw new Error('Missing PDF field: ' + name);
      for (const field of group) {
        const button = field.type === 'checkbox' || field.type === 'radiobutton';
        proxy.annotationStorage.setValue(field.id, { value: button ? field.exportValues === value : value });
      }
    }
    data = await proxy.saveDocument();
  }
  if (!stamps.length) return data;
  const doc = await PDFDocument.load(data);
  for (const { src, page, x, y, w, h, viewport: v } of stamps) {
    const [left, bottom] = v.convertToPdfPoint(x * v.width, (y + h) * v.height);
    doc.getPage(page - 1).drawImage(await doc.embedPng(src), {
      x: left,
      y: bottom,
      width: (w * v.width) / v.scale,
      height: (h * v.height) / v.scale,
      rotate: degrees(v.rotation),
    });
  }
  return doc.save({ updateFieldAppearances: false });
}

export function Field({
  field: f,
  viewport: v,
  value,
  change,
}: {
  field: Widget;
  viewport: PageViewport;
  value?: Value;
  change: (value: Value) => void;
}) {
  if (f.hidden || f.annotationFlags & 35 || f.readOnly || f.password || !f.fieldName) return null;
  const [x, y, r, b] = v.convertToViewportRectangle(f.rect);
  const height = Math.abs(b - y);
  const props = {
    className: 'pdf-field',
    'aria-label': f.alternativeText || f.fieldName,
    title: f.fieldName,
    style: {
      left: Math.min(x, r),
      top: Math.min(y, b),
      width: Math.abs(r - x),
      height,
      fontSize: Math.min(height * 0.72, 13 * v.scale),
    },
  };
  const current = value ?? f.fieldValue ?? '';
  if (f.checkBox || f.radioButton) {
    const option = f.buttonValue ?? f.exportValue ?? 'Yes';
    return (
      <input
        {...props}
        type={f.radioButton ? 'radio' : 'checkbox'}
        name={f.fieldName}
        checked={current === option}
        onChange={(e) => change(e.target.checked ? option : 'Off')}
      />
    );
  }
  if (f.fieldType === 'Ch') {
    const values = Array.isArray(current) ? current : [current];
    return (
      <select
        {...props}
        multiple={!!f.multiSelect}
        value={f.multiSelect ? values : (values[0] ?? '')}
        onChange={(e) =>
          change(f.multiSelect ? Array.from(e.target.selectedOptions, (o) => o.value) : e.target.value)
        }
      >
        {!values[0] && <option value="" />}
        {f.options?.map((o) => (
          <option key={o.exportValue} value={o.exportValue}>
            {o.displayValue}
          </option>
        ))}
      </select>
    );
  }
  if (f.fieldType !== 'Tx') return null;
  const Input = f.multiLine ? 'textarea' : 'input';
  return (
    <Input
      {...props}
      maxLength={f.maxLen || undefined}
      autoComplete="off"
      spellCheck={false}
      value={current}
      onChange={(e) => change(e.target.value)}
    />
  );
}

export function SignaturePad({ close, useInk }: { close: () => void; useInk: (ink: Ink) => void }) {
  const t = useEditorText();
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  function stroke(e: PointerEvent<HTMLCanvasElement>) {
    const c = e.currentTarget;
    if (!e.isPrimary) return;
    const start = e.type === 'pointerdown';
    if (start) c.setPointerCapture(e.pointerId);
    else if (!c.hasPointerCapture(e.pointerId)) return;
    const rect = c.getBoundingClientRect();
    const ctx = c.getContext('2d')!;
    const x = ((e.clientX - rect.left) * c.width) / rect.width;
    const y = ((e.clientY - rect.top) * c.height) / rect.height;
    if (start) {
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineCap = ctx.lineJoin = 'round';
      ctx.lineWidth = 5;
      ctx.strokeStyle = '#14294c';
    }
    ctx.lineTo(x, y);
    ctx.stroke();
    setDrawn(true);
  }
  function submit() {
    const c = canvas.current!;
    const pixels = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let left = c.width,
      top = c.height,
      right = 0,
      bottom = 0;
    for (let i = 3; i < pixels.length; i += 4) {
      if (!pixels[i]) continue;
      const x = (i >> 2) % c.width,
        y = Math.floor((i >> 2) / c.width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    if (right < left) return;
    const crop = document.createElement('canvas');
    crop.width = right - left + 9;
    crop.height = bottom - top + 9;
    crop.getContext('2d')!.drawImage(c, 4 - left, 4 - top);
    useInk({ src: crop.toDataURL(), ratio: crop.width / crop.height });
  }
  return (
    <dialog className="pdf-pad" ref={dialog} onCancel={close} aria-label={t('Draw signature', '手写签名')}>
      <strong>{t('Draw your signature', '请手写签名')}</strong>
      <p>
        {t(
          'Use a mouse, pen or finger. Your signature stays on this device.',
          '可使用鼠标、触控笔或手指。签名仅在本机处理。',
        )}
      </p>
      <canvas ref={canvas} width={1080} height={360} onPointerDown={stroke} onPointerMove={stroke} />
      <footer>
        <button
          onClick={() => {
            canvas.current!.width = 1080;
            setDrawn(false);
          }}
        >
          {t('Clear', '清空')}
        </button>
        <button onClick={close}>{t('Cancel', '取消')}</button>
        <button className="pdf-editor-add" data-testid="pdf-use-signature" disabled={!drawn} onClick={submit}>
          {t('Use signature', '使用签名')}
        </button>
      </footer>
    </dialog>
  );
}

const clamp = (x: number, max: number) => Math.max(0, Math.min(x, max));
export function placeInk(ink: Ink, page: number, v: PageViewport, x: number, y: number): Stamp {
  const aspect = v.width / v.height / ink.ratio;
  const w = Math.min(0.26, 0.18 / aspect),
    h = w * aspect;
  return {
    ...ink,
    id: Date.now(),
    page,
    viewport: v,
    w,
    h,
    x: clamp(x - w / 2, 1 - w),
    y: clamp(y - h / 2, 1 - h),
  };
}

export function Signature({ stamp: s, update }: { stamp: Stamp; update: (next?: Stamp) => void }) {
  const t = useEditorText();
  const drag = useRef<{ x: number; y: number; start: Stamp; resize: boolean }>();
  return (
    <div
      className="pdf-signature"
      style={{ left: s.x * 100 + '%', top: s.y * 100 + '%', width: s.w * 100 + '%', height: s.h * 100 + '%' }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, y: e.clientY, start: s, resize: e.target !== e.currentTarget };
      }}
      onPointerMove={(e) => {
        if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const { x, y, start, resize } = drag.current;
        const bounds = e.currentTarget.parentElement!.getBoundingClientRect();
        const dx = (e.clientX - x) / bounds.width,
          dy = (e.clientY - y) / bounds.height;
        if (resize) {
          const ratio = start.h / start.w;
          const w = clamp(Math.max(0.03, start.w + dx), Math.min(1 - start.x, (1 - start.y) / ratio));
          update({ ...s, w, h: w * ratio });
        } else update({ ...s, x: clamp(start.x + dx, 1 - s.w), y: clamp(start.y + dy, 1 - s.h) });
      }}
    >
      <img src={s.src} alt={t('Signature', '签名')} draggable={false} />
      <button
        aria-label={t('Remove signature', '删除签名')}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => update()}
      >
        <X size={12} />
      </button>
      <span className="pdf-resize" title={t('Drag to resize', '拖动调整大小')} />
    </div>
  );
}

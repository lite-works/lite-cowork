import { useEffect, useMemo, useRef, useState } from 'react';
import Papa from 'papaparse';
import { ArrowDown, ArrowUp, Search } from 'lucide-react';
import { useEditorText } from './language';
export function CSVViewer({ content }: { content: string }) {
  const t = useEditorText();
  const tableWrap = useRef<HTMLDivElement>(null);
  const result = useMemo(() => Papa.parse<string[]>(content, { skipEmptyLines: true }), [content]);
  const parsed = result.data;
  const headers = parsed[0] || [];
  const [query, setQuery] = useState(''); const [sort, setSort] = useState<{ col: number; desc: boolean } | null>(null); const [scrollTop,setScrollTop]=useState(0); const [height,setHeight]=useState(480);
  const rows = useMemo(() => {
    let result = parsed.slice(1).filter(row => !query || row.some(cell => cell?.toLowerCase().includes(query.toLowerCase())));
    if (sort) result = [...result].sort((a, b) => (a[sort.col] || '').localeCompare(b[sort.col] || '', undefined, { numeric: true }) * (sort.desc ? -1 : 1));
    return result;
  }, [parsed, query, sort]);
  const parseError = result.errors[0];
  const parseErrorText = parseError && ({
    MissingQuotes: t('A quoted field was not closed.', '引号字段未闭合。'),
    UndetectableDelimiter: t('The delimiter could not be detected.', '无法识别分隔符。'),
    TooFewFields: t('A row has fewer fields than expected.', '某行的字段数少于预期。'),
    TooManyFields: t('A row has more fields than expected.', '某行的字段数多于预期。'),
  } as Record<string, string>)[parseError.code] || parseError?.message;
  useEffect(() => { if (tableWrap.current) tableWrap.current.scrollTop = 0; setScrollTop(0); }, [query, sort]);
  const rowHeight=31; const overscan=10; const start=Math.min(rows.length,Math.max(0,Math.floor(scrollTop/rowHeight)-overscan)); const count=Math.ceil(height/rowHeight)+overscan*2; const visible=rows.slice(start,start+count);
  return <div className="csv-viewer"><div className="csv-toolbar"><span>{t(`${rows.length.toLocaleString()} rows`, `${rows.length.toLocaleString()} 行`)} <i>·</i> {t(`${headers.length} columns`, `${headers.length} 列`)}</span><label className="csv-search"><Search size={14}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder={t('Filter rows…', '筛选行…')} aria-label={t('Filter rows', '筛选行')} /></label></div>{parseErrorText && <div className="table-note" role="status">{t('Some rows could not be parsed', '部分行无法解析')}: {parseErrorText}</div>}<div className="csv-table-wrap" ref={tableWrap} onScroll={e=>{setScrollTop(e.currentTarget.scrollTop);setHeight(e.currentTarget.clientHeight);}}>{!headers.length || !rows.length ? <div className="table-note">{!content.trim() ? t('This CSV file is empty.', '此 CSV 文件为空。') : query ? t('No rows match this filter.', '没有符合此筛选条件的行。') : t('This CSV has no data rows.', '此 CSV 没有数据行。')}</div> : <table className="csv-table"><thead><tr>{headers.map((head, i) => <th key={i} onClick={() => setSort(prev => ({ col: i, desc: prev?.col === i ? !prev.desc : false }))}>{head || t(`Column ${i + 1}`, `列 ${i + 1}`)} {sort?.col === i && (sort.desc ? <ArrowDown size={12}/> : <ArrowUp size={12}/>)}</th>)}</tr></thead><tbody>{start>0&&<tr aria-hidden="true"><td colSpan={headers.length} style={{height:start*rowHeight,padding:0,border:0}}/></tr>}{visible.map((row, ri) => <tr key={start+ri}>{headers.map((_, ci) => <td key={ci} title={row[ci]}>{row[ci]}</td>)}</tr>)}{start+visible.length<rows.length&&<tr aria-hidden="true"><td colSpan={headers.length} style={{height:(rows.length-start-visible.length)*rowHeight,padding:0,border:0}}/></tr>}</tbody></table>}</div></div>;
}

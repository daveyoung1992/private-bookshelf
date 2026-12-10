import type { TxtCleanupRule } from '@/services/privateBookshelf';

export type CleanupRuleRow = { key: number; rule: TxtCleanupRule };

const newRule: TxtCleanupRule = {
  name: '', find: '', replacement: '', target: 'text', chapter_ordinal: null,
  regex: false, multiline: false, crossline: false, enabled: true,
};

function appendCleanupRule(rows: CleanupRuleRow[], rule: TxtCleanupRule = newRule) {
  return [...rows, {
    key: Math.max(0, ...rows.map(({ key }) => key)) + 1,
    rule: { ...rule },
  }];
}

export function TxtCleanupRules({ rows, chapters, onChange }: {
  rows: CleanupRuleRow[];
  chapters?: { ordinal: number; title: string }[];
  onChange: (rows: CleanupRuleRow[]) => void;
}) {
  function update(index: number, patch: Partial<TxtCleanupRule>) {
    onChange(rows.map((row, position) => position === index ? { ...row, rule: { ...row.rule, ...patch } } : row));
  }

  function move(index: number, direction: -1 | 1) {
    const reordered = [...rows];
    const position = index + direction;
    [reordered[index], reordered[position]] = [reordered[position]!, reordered[index]!];
    onChange(reordered);
  }

  return (
    <>
      <p className='cleanup-description'>规则从上到下执行。每条规则处理上一条的输出。{chapters && '上传原件完整保留。'}</p>
      <ol className='cleanup-list'>
        {rows.map(({ key, rule }, index) => (
          <li key={key} className='cleanup-rule'>
            <div className='cleanup-actions'>
              <strong>规则 {index + 1}{rule.name.trim() ? ` · ${rule.name}` : ''}</strong>
              <div className='cleanup-actions'>
                <button type='button' aria-label={`上移规则 ${index + 1}`} disabled={index === 0}
                  onClick={() => move(index, -1)}>上移</button>
                <button type='button' aria-label={`下移规则 ${index + 1}`} disabled={index === rows.length - 1}
                  onClick={() => move(index, 1)}>下移</button>
                <button type='button' aria-label={`删除规则 ${index + 1}`}
                  onClick={() => onChange(rows.filter((row) => row.key !== key))}>删除</button>
              </div>
            </div>
            <div className='cleanup-fields'>
              <label>规则名称<input value={rule.name} required maxLength={80}
                onChange={(event) => update(index, { name: event.target.value })} /></label>
              <label>查找文本<textarea value={rule.find} required rows={2} maxLength={300}
                onChange={(event) => update(index, { find: event.target.value })} /></label>
              <label>替换文本<textarea value={rule.replacement} rows={2} maxLength={1000} placeholder='留空即删除'
                onChange={(event) => update(index, { replacement: event.target.value })} /></label>
              <label>作用内容<select value={rule.target} onChange={(event) => {
                const target = event.target.value === 'title' ? 'title' : 'text';
                update(index, { target });
              }}><option value='text'>正文</option><option value='title'>章节标题和目录</option></select></label>
              {chapters && <label>作用范围<select value={rule.chapter_ordinal ?? ''} onChange={(event) => update(index, {
                chapter_ordinal: event.target.value ? Number(event.target.value) : null,
              })}>
                <option value=''>全书</option>
                {chapters.map(({ ordinal, title }) => <option key={ordinal} value={ordinal}>{ordinal}. {title}</option>)}
              </select></label>}
            </div>
            <div className='cleanup-flags'>
              <label><input type='checkbox' checked={rule.enabled}
                onChange={(event) => update(index, { enabled: event.target.checked })} /> 启用</label>
              <label><input type='checkbox' checked={rule.regex} onChange={(event) => update(index, {
                regex: event.target.checked, multiline: false,
              })} /> 正则表达式</label>
              <label><input type='checkbox' checked={rule.multiline} disabled={!rule.regex}
                onChange={(event) => update(index, { multiline: event.target.checked })} /> 按行匹配</label>
              <label><input type='checkbox' checked={rule.crossline}
                onChange={(event) => update(index, { crossline: event.target.checked })} /> 跨行匹配</label>
            </div>
          </li>
        ))}
      </ol>
      <div className='cleanup-actions'>
        <button type='button' disabled={rows.length >= 20} onClick={() => onChange(appendCleanupRule(rows))}>新增规则</button>
        <button type='button' disabled={rows.length >= 20} onClick={() => onChange(appendCleanupRule(rows, {
          ...newRule, name: '合并多余空行', find: '\\n{3,}', replacement: '\n\n', regex: true, crossline: true,
        }))}>追加空行清理示例</button>
      </div>
      {rows.length >= 20 && <p className='cleanup-description'>每次清理最多配置 20 条规则。</p>}
      <style jsx>{`
        .cleanup-description { margin: 0; color: #536157; }
        .cleanup-list { display: grid; gap: 12px; padding: 0; margin: 0; list-style: none; }
        .cleanup-rule { display: grid; gap: 12px; border: 1px solid #dfe3d9; border-radius: 10px; padding: 14px; }
        .cleanup-actions { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
        .cleanup-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
        .cleanup-fields label { display: grid; align-content: start; gap: 4px; min-width: 0; }
        input:not([type=checkbox]), select, textarea { padding: 8px; width: 100%; min-width: 0;
          border: 1px solid #cdd5c9; border-radius: 8px; background: #fffefa; color: #202c26;
          font: inherit; font-size: max(16px, 1em); }
        textarea { resize: vertical; }
        .cleanup-flags { display: flex; flex-wrap: wrap; gap: 8px 14px; }
        .cleanup-flags label { display: inline-flex; align-items: center; gap: 4px; }
        button { justify-self: start; padding: 6px 12px; min-height: 36px; background: #fffefa;
          color: #254f3e; border: 1px solid #cdd5c9; border-radius: 8px; cursor: pointer; font: inherit; }
        button:disabled { opacity: .55; cursor: default; }
        @media(max-width: 520px) { .cleanup-fields { grid-template-columns: 1fr; } }
      `}</style>
    </>
  );
}

// 规程语言 (.dpl) 词法分析
// 标识符：字母/数字/下划线/中文，冒号、点号作为独立符号；# 起始为注释
import { Codes, DplError } from '../core/errors.mjs';

const IDENT_RE = /[\p{L}\p{N}_-]/u;

export function tokenize(source, file = '<procedure>') {
  const tokens = [];
  const lines = source.split(/\r?\n/);
  for (let lineNo = 1; lineNo <= lines.length; lineNo++) {
    const line = lines[lineNo - 1];
    let i = 0;
    let atLineStart = true;
    while (i < line.length) {
      const ch = line[i];
      if (ch === '#') break; // 行注释
      if (ch === ' ' || ch === '\t') { i++; continue; }
      if (ch === '{' || ch === '}' || ch === ',' || ch === ':' || ch === '(' || ch === ')') {
        tokens.push({ type: ch, value: ch, line: lineNo });
        atLineStart = false;
        i++;
        continue;
      }
      if (IDENT_RE.test(ch)) {
        let start = i;
        i++;
        while (i < line.length && IDENT_RE.test(line[i])) i++;
        const value = line.slice(start, i);
        tokens.push({ type: 'word', value, line: lineNo, indent: atLineStart ? start : undefined });
        atLineStart = false;
        continue;
      }
      throw new DplError(Codes.SYNTAX, `${file} 第 ${lineNo} 列 ${i + 1} 出现无法识别的字符 “${ch}”`,
        { file, line: lineNo, column: i + 1 });
    }
    tokens.push({ type: 'NEWLINE', value: '\n', line: lineNo });
  }
  tokens.push({ type: 'EOF', value: '', line: lines.length + 1 });
  return tokens;
}

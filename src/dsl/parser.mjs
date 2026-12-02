// 规程语言 (.dpl) 递归下降解析器，产出与具体模型解耦的中间表示 (IR)
import { Codes, DplError } from '../core/errors.mjs';
import { tokenize } from './lexer.mjs';

const BLOCK_KEYWORDS = new Set(['module', 'station', 'rule', 'stock', 'zone', 'plan']);

class Parser {
  constructor(tokens, file) {
    this.tokens = tokens;
    this.pos = 0;
    this.file = file;
  }

  peek(offset = 0) { return this.tokens[this.pos + offset]; }
  next() { return this.tokens[this.pos++]; }

  skipNewlines() {
    while (this.peek().type === 'NEWLINE') this.pos++;
  }

  expect(type) {
    const token = this.peek();
    if (token.type !== type) {
      throw new DplError(Codes.SYNTAX,
        `${this.file} 第 ${token.line} 行：期望 ${type === 'NEWLINE' ? '换行' : '“' + type + '”'}，实际遇到 “${token.value}”`,
        { file: this.file, line: token.line });
    }
    return this.next();
  }

  expectWord(value) {
    const token = this.peek();
    if (token.type !== 'word' || (value !== undefined && token.value !== value)) {
      throw new DplError(Codes.SYNTAX,
        `${this.file} 第 ${token.line} 行：期望关键字 “${value}”，实际遇到 “${token.value}”`,
        { file: this.file, line: token.line });
    }
    return this.next();
  }

  // 读取限定名，如 release:bolt、same:clip
  readQualified() {
    const first = this.expect('word');
    if (this.peek().type === ':') {
      this.next();
      const second = this.expect('word');
      return `${first.value}:${second.value}`;
    }
    return first.value;
  }

  // 读取到行尾的词表（逗号可选）
  readList() {
    const items = [this.readQualified()];
    while (this.peek().type === ',') {
      this.next();
      if (this.peek().type === 'NEWLINE' || this.peek().type === 'EOF') break;
      items.push(this.readQualified());
    }
    return items;
  }

  parseProgram() {
    const ir = {
      module: null,
      fasteners: {},
      stations: {},
      rules: {},
      stock: {},
      zones: [],
      plans: [],
      allowImplicitNodes: false,
    };
    this.skipNewlines();
    while (this.peek().type !== 'EOF') {
      const keyword = this.peek();
      if (keyword.type !== 'word') {
        throw new DplError(Codes.SYNTAX,
          `${this.file} 第 ${keyword.line} 行：块必须以 module/station/rule/stock/zone/plan 或 fastener 开头`,
          { file: this.file, line: keyword.line });
      }
      if (keyword.value === 'fastener') {
        this.parseFastener(ir);
      } else if (BLOCK_KEYWORDS.has(keyword.value)) {
        this.parseBlock(ir);
      } else {
        throw new DplError(Codes.SYNTAX,
          `${this.file} 第 ${keyword.line} 行：未知顶层声明 “${keyword.value}”`,
          { file: this.file, line: keyword.line });
      }
      this.skipNewlines();
    }
    return ir;
  }

  parseFastener(ir) {
    const line = this.next().line; // fastener
    const id = this.expect('word').value;
    const kindToken = this.expect('word');
    if (kindToken.value !== 'reusable' && kindToken.value !== 'consumable') {
      throw new DplError(Codes.SYNTAX,
        `${this.file} 第 ${line} 行：紧固件必须声明为 reusable（可复原）或 consumable（取下即耗尽）`,
        { file: this.file, line });
    }
    ir.fasteners[id] = kindToken.value;
  }

  parseBlock(ir) {
    const keyword = this.next().value;
    const idToken = this.peek();
    if (idToken.type !== 'word') {
      throw new DplError(Codes.SYNTAX,
        `${this.file} 第 ${idToken.line} 行：${keyword} 块缺少标识`,
        { file: this.file, line: idToken.line });
    }
    const id = this.next().value;
    this.expect('{');
    this.skipNewlines();
    const body = [];
    // 各块允许的语句起始关键字；node/part 等内部修饰词不在此列
    const STARTS_BY_BLOCK = {
      module: new Set(['part', 'noSubstitute', 'node']),
      station: new Set(['tool']),
      rule: new Set(['require']),
      stock: new Set(), // 库存每行一条
      zone: new Set(['part', 'heldBy', 'recoverable']),
      plan: new Set(['route']),
    };
    const statementStarts = STARTS_BY_BLOCK[keyword] ?? new Set();
    let words = [];
    const flush = () => {
      if (words.length) {
        body.push({ words, line: idToken.line });
        words = [];
      }
    };
    while (this.peek().type !== '}') {
      if (this.peek().type === 'EOF') {
        throw new DplError(Codes.SYNTAX, `${this.file}：缺少与 ${keyword} ${id} 配对的 “}”`);
      }
      const token = this.peek();
      if (token.type === 'NEWLINE') { this.next(); flush(); continue; }
      if (token.type === ',') { this.next(); continue; }
      // 同一行出现新的语句起始关键字，先结算上一条语句
      if (token.type === 'word' && statementStarts.has(token.value) && words.length) {
        flush();
      }
      if (token.type === ':') {
        this.next();
        const suffix = this.expect('word').value;
        words[words.length - 1] = `${words[words.length - 1]}:${suffix}`;
        continue;
      }
      words.push(this.next().value);
    }
    flush();
    this.expect('}');
    this.ingest(ir, keyword, id, body);
  }

  ingest(ir, keyword, id, body) {
    const fail = (line, msg) => {
      throw new DplError(Codes.SYNTAX, `${this.file} 第 ${line} 行（${keyword} ${id}）：${msg}`,
        { file: this.file, line });
    };
    if (keyword === 'module') {
      if (ir.module) throw new DplError(Codes.SYNTAX, `${this.file}：module 只能声明一次`);
      const mod = { id, serials: {}, noSubstitute: [], structure: [] };
      for (const { words, line } of body) {
        if (words[0] === 'part' && words[2] === 'serial') {
          mod.serials[words[1]] = words[3];
        } else if (words[0] === 'noSubstitute') {
          mod.noSubstitute.push(words[1]);
        } else if (words[0] === 'node') {
          const node = { id: words[1], heldBy: null, opens: [] };
          for (let i = 2; i < words.length; i++) {
            if (words[i] === 'heldBy') node.heldBy = words[++i];
            else if (words[i] === 'opens') { while (i + 1 < words.length) node.opens.push(words[++i]); }
            else fail(line, `node 声明中无法理解 “${words[i]}”`);
          }
          mod.structure.push(node);
        } else {
          fail(line, `module 块只接受 part/noSubstitute/node 声明`);
        }
      }
      ir.module = mod;
    } else if (keyword === 'station') {
      const tools = [];
      for (const { words, line } of body) {
        if (words[0] !== 'tool' || words.length !== 2) fail(line, '站点块使用 tool <release|replace>:<fastener>');
        const [action, fastener] = words[1].split(':');
        if (!['release', 'replace'].includes(action) || !fastener) {
          fail(line, `工具动作 “${words[1]}” 必须是 release:<紧固件> 或 replace:<紧固件>`);
        }
        tools.push(words[1]);
      }
      ir.stations[id] = { tools };
    } else if (keyword === 'rule') {
      const requires = [];
      for (const { words, line } of body) {
        if (words[0] !== 'require' || words.length !== 2) fail(line, '规则块使用 require <same|new>:<部件或紧固件>');
        const [kind, ref] = words[1].split(':');
        if (!['same', 'new'].includes(kind) || !ref) fail(line, `承诺 “${words[1]}” 必须是 same:<引用> 或 new:<引用>`);
        requires.push(words[1]);
      }
      ir.rules[id] = { requires };
    } else if (keyword === 'stock') {
      const stock = {};
      for (const { words, line } of body) {
        if (words.length < 2) fail(line, '库存声明格式：<紧固件类型> <序号...>');
        const [fastener, ...serials] = words;
      (stock[fastener] ??= []).push(...serials);
      }
      ir.stock[id] = stock;
    } else if (keyword === 'zone') {
      const zone = { id, part: null, heldBy: null, recoverable: false };
      for (const { words, line } of body) {
        if (words[0] === 'part') zone.part = words[1];
        else if (words[0] === 'heldBy') zone.heldBy = words[1];
        else if (words[0] === 'recoverable') zone.recoverable = true;
        else fail(line, '分区块只接受 part/heldBy/recoverable');
      }
      ir.zones.push(zone);
    } else if (keyword === 'plan') {
      const routes = [];
      for (const { words, line } of body) {
        if (words[0] !== 'route' || words[2] !== 'to' || words.length !== 4) {
          fail(line, '计划块使用 route <部件> to <实物位置>');
        }
        routes.push({ part: words[1], location: words[3] });
      }
      ir.plans.push({ id, routes });
    }
  }
}

export function parseDpl(source, file = '<procedure>') {
  const tokens = tokenize(source, file);
  return new Parser(tokens, file).parseProgram();
}

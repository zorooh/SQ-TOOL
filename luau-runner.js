/* IB Luau Runner
 * مفسّر Luau جزئي يعمل داخل المتصفح بدون eval ودون الوصول إلى window أو fetch.
 * يحاكي كائنات GUI من Roblox (Instance.new, Position, Size, Parent, ScrollingFrame...)
 * ويرسم النتيجة كأشكال حقيقية على الصفحة، والسكرول يظهر كصندوق تمرير لا كنص.
 * ليس Roblox نفسه: يدعم جزءاً من اللغة و API الواجهات فقط.
 */
(function (global) {
  'use strict';

  class LuaError extends Error {
    constructor(msg, line) {
      super(line ? 'سطر ' + line + ': ' + msg : msg);
      this.name = 'LuaError';
    }
  }

  // ================= Lexer =================
  const KW = new Set(['and','break','do','else','elseif','end','false','for','function','if','in',
    'local','nil','not','or','repeat','return','then','true','until','while']);
  const OPS = ['...', '..', '==', '~=', '<=', '>=', '//', '+=', '-=', '*=', '/=', '%='];
  const SINGLE = '+-*/%^#<>=(){}[];:,.?';

  function lex(src) {
    const toks = [];
    let i = 0, line = 1;
    const n = src.length;
    const fail = m => { throw new LuaError(m, line); };
    while (i < n) {
      const c = src[i];
      if (c === '\n') { line++; i++; continue; }
      if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
      if (src.startsWith('--', i)) {
        const m = /^--\[(=*)\[/.exec(src.slice(i, i + 64));
        if (m) {
          const close = ']' + m[1] + ']';
          let j = src.indexOf(close, i + m[0].length);
          if (j < 0) fail('تعليق طويل غير مغلق');
          line += (src.slice(i, j).match(/\n/g) || []).length;
          i = j + close.length;
        } else {
          while (i < n && src[i] !== '\n') i++;
        }
        continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1, s = '';
        const esc = { n: '\n', t: '\t', r: '\r', '0': '\0' };
        while (j < n && src[j] !== c) {
          if (src[j] === '\n') fail('نص غير مغلق');
          if (src[j] === '\\') { j++; s += esc[src[j]] ?? src[j]; }
          else s += src[j];
          j++;
        }
        if (j >= n) fail('نص غير مغلق');
        toks.push({ t: 'str', v: s, line });
        i = j + 1;
        continue;
      }
      if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
        const m = /^(0[xX][0-9a-fA-F]+|(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?)/.exec(src.slice(i, i + 80));
        toks.push({ t: 'num', v: Number(m[0]), line });
        i += m[0].length;
        continue;
      }
      const w = /^[A-Za-z_]\w*/.exec(src.slice(i, i + 200));
      if (w) {
        const word = w[0];
        toks.push(KW.has(word) ? { t: word, v: word, line } : { t: 'name', v: word, line });
        i += word.length;
        continue;
      }
      const op = OPS.find(o => src.startsWith(o, i)) || (SINGLE.includes(c) ? c : null);
      if (!op) fail('رمز غير معروف: ' + c);
      toks.push({ t: 'op', v: op, line });
      i += op.length;
    }
    toks.push({ t: 'eof', v: '<eof>', line });
    return toks;
  }

  // ================= Parser =================
  const BIN = {
    'or': [1, 1], 'and': [2, 2],
    '<': [3, 3], '>': [3, 3], '<=': [3, 3], '>=': [3, 3], '~=': [3, 3], '==': [3, 3],
    '..': [5, 4], '+': [6, 6], '-': [6, 6],
    '*': [7, 7], '/': [7, 7], '//': [7, 7], '%': [7, 7],
    '^': [10, 9]
  };

  function parse(src) {
    const T = lex(src);
    let p = 0;
    const at = v => { const t = T[p]; return t.t === v || (t.t === 'op' && t.v === v); };
    const eat = v => { if (at(v)) { p++; return true; } return false; };
    const expect = v => { if (!eat(v)) throw new LuaError("متوقع '" + v + "'", T[p].line); };
    const name = () => {
      if (T[p].t !== 'name') throw new LuaError('متوقع اسم', T[p].line);
      return T[p++].v;
    };
    const skipType = () => { if (eat(':')) { name(); eat('?'); } };
    const ends = () => at('end') || at('else') || at('elseif') || at('until') || at('eof');

    function block() {
      const body = [];
      while (!ends()) {
        if (at('return')) {
          const line = T[p].line; p++;
          let exprs = [];
          if (!ends() && !at(';')) exprs = exprlist();
          eat(';');
          body.push({ k: 'return', exprs, line });
          break;
        }
        const s = stat();
        if (s) body.push(s);
      }
      return body;
    }

    function stat() {
      const line = T[p].line;
      if (eat(';')) return null;
      if (eat('if')) {
        const clauses = [];
        const c = expr(); expect('then'); clauses.push({ cond: c, body: block() });
        let els = null;
        for (;;) {
          if (eat('elseif')) { const c2 = expr(); expect('then'); clauses.push({ cond: c2, body: block() }); }
          else if (eat('else')) { els = block(); expect('end'); break; }
          else { expect('end'); break; }
        }
        return { k: 'if', clauses, els, line };
      }
      if (eat('while')) { const cond = expr(); expect('do'); const body = block(); expect('end'); return { k: 'while', cond, body, line }; }
      if (eat('do')) { const body = block(); expect('end'); return { k: 'do', body, line }; }
      if (eat('repeat')) { const body = block(); expect('until'); const cond = expr(); return { k: 'repeat', body, cond, line }; }
      if (eat('for')) {
        const n1 = name();
        if (eat('=')) {
          const start = expr(); expect(','); const stop = expr();
          let step = null; if (eat(',')) step = expr();
          expect('do'); const body = block(); expect('end');
          return { k: 'fornum', name: n1, start, stop, step, body, line };
        }
        const names = [n1];
        while (eat(',')) names.push(name());
        expect('in'); const exprs = exprlist(); expect('do');
        const body = block(); expect('end');
        return { k: 'forin', names, exprs, body, line };
      }
      if (eat('function')) {
        let fname = name();
        let target = { k: 'var', name: fname, line };
        let isMethod = false;
        while (at('.') || at(':')) {
          const sep = T[p].v; p++;
          const key = name();
          fname += sep + key;
          target = { k: 'index', obj: target, key: { k: 'const', v: key }, line };
          if (sep === ':') { isMethod = true; break; }
        }
        const f = funcBody(isMethod, fname);
        return { k: 'assign', targets: [target], exprs: [f], line };
      }
      if (eat('local')) {
        if (eat('function')) {
          const nm = name();
          return { k: 'localfn', name: nm, f: funcBody(false, nm), line };
        }
        const names = [];
        do { names.push(name()); skipType(); } while (eat(','));
        let exprs = [];
        if (eat('=')) exprs = exprlist();
        return { k: 'local', names, exprs, line };
      }
      if (eat('break')) return { k: 'break', line };
      const e = suffixed();
      if (at('=') || at(',')) {
        const targets = [e];
        while (eat(',')) targets.push(suffixed());
        expect('=');
        const exprs = exprlist();
        for (const t of targets) if (t.k !== 'var' && t.k !== 'index') throw new LuaError('هدف إسناد غير صالح', line);
        return { k: 'assign', targets, exprs, line };
      }
      const c = T[p];
      if (c.t === 'op' && ['+=', '-=', '*=', '/=', '%='].includes(c.v)) {
        p++;
        return { k: 'compound', target: e, op: c.v[0], rhs: expr(), line };
      }
      if (e.k !== 'call' && e.k !== 'mcall') throw new LuaError('تعبير غير صالح كجملة', line);
      return { k: 'exprstat', e, line };
    }

    function funcBody(isMethod, fname) {
      const line = T[p].line;
      expect('(');
      const params = isMethod ? ['self'] : [];
      if (!at(')')) {
        do { params.push(name()); skipType(); } while (eat(','));
      }
      expect(')');
      if (at(':')) { p++; name(); }
      const body = block();
      expect('end');
      return { k: 'func', params, body, line, name: fname || 'anonymous' };
    }

    function exprlist() {
      const list = [expr()];
      while (eat(',')) list.push(expr());
      return list;
    }

    function expr(limit = 0) {
      let left;
      const t = T[p];
      if (t.t === 'not' || (t.t === 'op' && (t.v === '-' || t.v === '#'))) {
        p++;
        left = { k: 'un', op: t.t === 'not' ? 'not' : t.v, e: expr(8), line: t.line };
      } else {
        left = simple();
      }
      for (;;) {
        const o = T[p];
        const key = (o.t === 'op' || o.t === 'and' || o.t === 'or') ? o.v : null;
        const pr = key && BIN[key];
        if (!pr || pr[0] <= limit) break;
        p++;
        const right = expr(pr[1]);
        left = { k: 'bin', op: key, a: left, b: right, line: o.line };
      }
      return left;
    }

    function simple() {
      const t = T[p], line = t.line;
      if (t.t === 'num' || t.t === 'str') { p++; return { k: 'const', v: t.v, line }; }
      if (t.t === 'nil') { p++; return { k: 'const', v: undefined, line }; }
      if (t.t === 'true') { p++; return { k: 'const', v: true, line }; }
      if (t.t === 'false') { p++; return { k: 'const', v: false, line }; }
      if (t.t === 'function') { p++; return funcBody(false, 'anonymous'); }
      if (at('{')) return tablecons();
      return suffixed();
    }

    function primary() {
      const t = T[p];
      if (t.t === 'name') { p++; return { k: 'var', name: t.v, line: t.line }; }
      if (eat('(')) { const e = expr(); expect(')'); return { k: 'paren', e, line: t.line }; }
      throw new LuaError('تعبير غير متوقع', t.line);
    }

    function callArgs() {
      const t = T[p];
      if (t.t === 'str') { p++; return [{ k: 'const', v: t.v }]; }
      if (at('{')) return [tablecons()];
      expect('(');
      let args = [];
      if (!at(')')) args = exprlist();
      expect(')');
      return args;
    }

    function suffixed() {
      let e = primary();
      for (;;) {
        const line = T[p].line;
        if (eat('.')) e = { k: 'index', obj: e, key: { k: 'const', v: name() }, line };
        else if (eat('[')) { const key = expr(); expect(']'); e = { k: 'index', obj: e, key, line }; }
        else if (eat(':')) { const m = name(); e = { k: 'mcall', obj: e, name: m, args: callArgs(), line }; }
        else if (at('(') || at('str') || at('{')) e = { k: 'call', fn: e, args: callArgs(), line };
        else return e;
      }
    }

    function tablecons() {
      const line = T[p].line;
      expect('{');
      const items = [];
      while (!at('}')) {
        if (eat('[')) { const k = expr(); expect(']'); expect('='); items.push({ kind: 'kv', k, v: expr() }); }
        else if (T[p].t === 'name' && T[p + 1].t === 'op' && T[p + 1].v === '=') {
          const k = name(); p++;
          items.push({ kind: 'kv', k: { k: 'const', v: k }, v: expr() });
        } else items.push({ kind: 'pos', v: expr() });
        if (!eat(',') && !eat(';')) break;
      }
      expect('}');
      return { k: 'table', items, line };
    }

    const ast = block();
    if (!at('eof')) throw new LuaError('نهاية غير متوقعة', T[p].line);
    return ast;
  }

  // ================= Runtime values =================
  class Env { constructor(p) { this.v = new Map(); this.p = p; } }
  class LTable {
    constructor() { this.h = new Map(); }
    len() { let n = 0; while (this.h.has(n + 1)) n++; return n; }
  }
  class LFunc { constructor(node, env) { this.node = node; this.env = env; } }
  class V { constructor(type, f) { this.type = type; Object.assign(this, f); } }   // UDim2, Color3, ...
  const UD = (sx, ox, sy, oy) => new V('UDim2', { sx, ox, sy, oy });
  const RGB = (r, g, b) => new V('Color3', { r, g, b });

  function defaults(cls) {
    const d = {
      Name: cls, Visible: true, Position: UD(0, 0, 0, 0), Size: UD(0, 100, 0, 100),
      BackgroundColor3: RGB(163, 162, 165), BackgroundTransparency: 0, ZIndex: 1
    };
    if (/^(TextLabel|TextButton|TextBox)$/.test(cls) || /^Image(Label|Button)$/.test(cls)) {
      Object.assign(d, { Text: '', TextColor3: RGB(0, 0, 0), TextSize: 14, Font: 'SourceSans',
        TextXAlignment: 'Center', TextYAlignment: 'Center' });
    }
    if (cls === 'TextBox') d.PlaceholderText = '';
    if (/^Image(Label|Button)$/.test(cls)) d.Image = '';
    if (cls === 'ScrollingFrame') d.CanvasSize = UD(0, 0, 0, 0);
    if (cls === 'UICorner') d.CornerRadius = new V('UDim', { sx: 0, ox: 0 });
    return d;
  }

  class Inst {
    constructor(cls) {
      this.cls = cls;
      this.props = Object.assign(Object.create(null), defaults(cls));
      this.kids = [];
      this.parent = null;
    }
  }

  // ================= Interpreter =================
  function createRuntime(out) {
    let steps = 0;
    const MAX_STEPS = 3e6;
    const tick = () => { if (++steps > MAX_STEPS) throw new LuaError('تجاوز الحد المسموح من الخطوات (ربما حلقة لا نهائية)'); };
    const G = new Env(null);
    const truthy = v => v !== undefined && v !== null && v !== false;
    const tostr = v => {
      if (v === undefined || v === null) return 'nil';
      if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return String(v);
      if (v instanceof Inst) return String(v.props.Name);
      if (v instanceof LTable) return 'table';
      if (v instanceof V) return v.type;
      return 'function';
    };
    const tonum = (v, line) => {
      if (typeof v === 'number') return v;
      if (typeof v === 'string' && v.trim() !== '' && !isNaN(+v)) return +v;
      throw new LuaError('قيمة ليست رقماً: ' + tostr(v), line);
    };
    const findEnv = (env, name) => { for (let e = env; e; e = e.p) if (e.v.has(name)) return e; return null; };
    const mk = o => { const t = new LTable(); for (const k of Object.keys(o)) t.h.set(k, o[k]); return t; };
    const n = (v, d = 0) => (v === undefined ? d : tonum(v));

    // ---- Instances ----
    function reparent(o, par) {
      if (o.parent) o.parent.kids = o.parent.kids.filter(c => c !== o);
      o.parent = par instanceof Inst ? par : null;
      if (o.parent) o.parent.kids.push(o);
    }

    const services = {};
    const game = new Inst('DataModel');
    ['Players', 'ReplicatedStorage', 'RunService', 'Workspace', 'StarterGui'].forEach(name => {
      const s = new Inst(name); services[name] = s; reparent(s, game);
    });
    const player = new Inst('Player');
    const playerGui = new Inst('PlayerGui');
    reparent(playerGui, player);
    services.Players.props.LocalPlayer = player;

    const METHODS = Object.assign(Object.create(null), {
      Destroy: s => { reparent(s, null); },
      ClearAllChildren: s => { s.kids.forEach(k => { k.parent = null; }); s.kids = []; },
      FindFirstChild: (s, nm) => s.kids.find(c => c.props.Name === nm),
      WaitForChild: (s, nm) => s.kids.find(c => c.props.Name === nm),
      GetChildren: s => { const t = new LTable(); s.kids.forEach((c, i) => t.h.set(i + 1, c)); return t; },
      GetService: (s, nm) => {
        if (services[nm]) return services[nm];
        throw new LuaError('خدمة غير مدعومة في المحاكي: ' + nm);
      }
    });

    function index(o, k) {
      if (o instanceof LTable) return o.h.get(k);
      if (o instanceof Inst) {
        if (k in o.props) return o.props[k];
        if (k in METHODS) return METHODS[k];
        return o.kids.find(c => c.props.Name === k);
      }
      if (o instanceof V) return o[k];
      if (typeof o === 'string') return strLib.h.get(k);
      throw new LuaError('محاولة فهرسة قيمة لا تقبل ذلك');
    }

    function setIndex(o, k, v) {
      if (o instanceof LTable) { if (v === undefined) o.h.delete(k); else o.h.set(k, v); return; }
      if (o instanceof Inst) { if (k === 'Parent') reparent(o, v); else o.props[k] = v; return; }
      throw new LuaError('محاولة تعيين قيمة على شيء لا يقبل ذلك');
    }

    // ---- Calls ----
    function call(f, args, line) {
      tick();
      if (typeof f === 'function') { const r = f(...args); return Array.isArray(r) ? r : [r]; }
      if (f instanceof LFunc) {
        const env = new Env(f.env);
        f.node.params.forEach((pn, i) => env.v.set(pn, args[i]));
        const sig = execBlock(f.node.body, env);
        return sig && sig.ret ? sig.ret : [];
      }
      throw new LuaError('محاولة استدعاء قيمة ليست دالة', line);
    }

    function evalMulti(e, env) {
      if (e.k === 'call') {
        const f = evalE(e.fn, env);
        return call(f, evalList(e.args, env, -1), e.line);
      }
      if (e.k === 'mcall') {
        const o = evalE(e.obj, env);
        const f = index(o, e.name);
        return call(f, [o, ...evalList(e.args, env, -1)], e.line);
      }
      return [evalE(e, env)];
    }

    function evalList(exprs, env, cnt) {
      const out = [];
      exprs.forEach((e, i) => {
        if (i === exprs.length - 1 && (e.k === 'call' || e.k === 'mcall')) out.push(...evalMulti(e, env));
        else out.push(evalE(e, env));
      });
      if (cnt >= 0) { while (out.length < cnt) out.push(undefined); return out.slice(0, cnt); }
      return out;
    }

    function arith(op, a, b, line) {
      const x = tonum(a, line), y = tonum(b, line);
      switch (op) {
        case '+': return x + y;
        case '-': return x - y;
        case '*': return x * y;
        case '/': return x / y;
        case '//': return Math.floor(x / y);
        case '%': return x - Math.floor(x / y) * y;
        case '^': return x ** y;
      }
      throw new LuaError('عملية غير معروفة: ' + op, line);
    }

    function binop(e, env) {
      const op = e.op;
      if (op === 'and') { const a = evalE(e.a, env); return truthy(a) ? evalE(e.b, env) : a; }
      if (op === 'or') { const a = evalE(e.a, env); return truthy(a) ? a : evalE(e.b, env); }
      const a = evalE(e.a, env), b = evalE(e.b, env);
      switch (op) {
        case '==': return a === b;
        case '~=': return a !== b;
        case '..': return tostr(a) + tostr(b);
        case '<': case '>': case '<=': case '>=': {
          const ok = (typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string');
          if (!ok) throw new LuaError('مقارنة غير صالحة', e.line);
          return op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : a >= b;
        }
        default: return arith(op, a, b, e.line);
      }
    }

    function evalE(e, env) {
      tick();
      switch (e.k) {
        case 'const': return e.v;
        case 'var': {
          const f = findEnv(env, e.name);
          return f ? f.v.get(e.name) : undefined;
        }
        case 'paren': return evalE(e.e, env);
        case 'index': return index(evalE(e.obj, env), evalE(e.key, env));
        case 'call': case 'mcall': return evalMulti(e, env)[0];
        case 'func': return new LFunc(e, env);
        case 'table': {
          const t = new LTable();
          let i = 1;
          e.items.forEach((it, idx) => {
            if (it.kind === 'kv') {
              const v = evalE(it.v, env);
              if (v !== undefined) t.h.set(evalE(it.k, env), v);
            } else if (idx === e.items.length - 1 && (it.v.k === 'call' || it.v.k === 'mcall')) {
              evalMulti(it.v, env).forEach(v => { if (v !== undefined) t.h.set(i, v); i++; });
            } else {
              const v = evalE(it.v, env);
              if (v !== undefined) t.h.set(i, v);
              i++;
            }
          });
          return t;
        }
        case 'un': {
          const v = evalE(e.e, env);
          if (e.op === 'not') return !truthy(v);
          if (e.op === '-') return -tonum(v, e.line);
          if (e.op === '#') {
            if (typeof v === 'string') return v.length;
            if (v instanceof LTable) return v.len();
            throw new LuaError('الطول يعمل على النصوص والجداول فقط', e.line);
          }
          break;
        }
        case 'bin': return binop(e, env);
      }
      throw new LuaError('تعبير غير معروف', e.line);
    }

    function assignTo(t, v, env) {
      if (t.k === 'var') {
        const f = findEnv(env, t.name);
        (f || G).v.set(t.name, v);
        return;
      }
      setIndex(evalE(t.obj, env), evalE(t.key, env), v);
    }

    // ---- Statements ----
    function execBlock(body, env) {
      for (const s of body) { const sig = exec(s, env); if (sig) return sig; }
      return null;
    }
    const sub = (body, env) => execBlock(body, new Env(env));

    function exec(s, env) {
      tick();
      switch (s.k) {
        case 'local': {
          const vals = evalList(s.exprs, env, s.names.length);
          s.names.forEach((nm, i) => env.v.set(nm, vals[i]));
          return null;
        }
        case 'localfn':
          env.v.set(s.name, undefined);
          env.v.set(s.name, new LFunc(s.f, env));
          return null;
        case 'assign': {
          const vals = evalList(s.exprs, env, s.targets.length);
          s.targets.forEach((t, i) => assignTo(t, vals[i], env));
          return null;
        }
        case 'compound': {
          const cur = evalE(s.target, env);
          assignTo(s.target, arith(s.op, cur, evalE(s.rhs, env), s.line), env);
          return null;
        }
        case 'exprstat': evalMulti(s.e, env); return null;
        case 'if': {
          for (const c of s.clauses) if (truthy(evalE(c.cond, env))) return sub(c.body, env);
          if (s.els) return sub(s.els, env);
          return null;
        }
        case 'while': {
          while (truthy(evalE(s.cond, env))) {
            tick();
            const sig = sub(s.body, env);
            if (sig) { if (sig.brk) break; return sig; }
          }
          return null;
        }
        case 'repeat': {
          for (;;) {
            tick();
            const e2 = new Env(env);
            const sig = execBlock(s.body, e2);
            if (sig) { if (sig.brk) break; return sig; }
            if (truthy(evalE(s.cond, e2))) break;
          }
          return null;
        }
        case 'do': return sub(s.body, env);
        case 'fornum': {
          const a = tonum(evalE(s.start, env), s.line);
          const b = tonum(evalE(s.stop, env), s.line);
          const st = s.step ? tonum(evalE(s.step, env), s.line) : 1;
          if (st === 0) throw new LuaError('خطوة الحلقة لا يمكن أن تكون صفراً', s.line);
          for (let i = a; st > 0 ? i <= b : i >= b; i += st) {
            tick();
            const e2 = new Env(env);
            e2.v.set(s.name, i);
            const sig = execBlock(s.body, e2);
            if (sig) { if (sig.brk) break; return sig; }
          }
          return null;
        }
        case 'forin': {
          const [f, state, first] = evalList(s.exprs, env, 3);
          let ctl = first;
          for (;;) {
            const rs = call(f, [state, ctl], s.line);
            if (rs[0] === undefined) break;
            ctl = rs[0];
            const e2 = new Env(env);
            s.names.forEach((nm, i) => e2.v.set(nm, rs[i]));
            const sig = execBlock(s.body, e2);
            if (sig) { if (sig.brk) break; return sig; }
          }
          return null;
        }
        case 'break': return { brk: true };
        case 'return': return { ret: evalList(s.exprs, env, -1) };
      }
      throw new LuaError('جملة غير معروفة', s.line);
    }

    // ---- Globals ----
    const set = (k, v) => G.v.set(k, v);
    const scriptInst = new Inst('Script');
    reparent(scriptInst, services.Workspace);

    set('game', game);
    set('workspace', services.Workspace);
    set('script', scriptInst);
    set('Instance', mk({ new: cls => {
      if (typeof cls !== 'string') throw new LuaError('اسم الكلاس يجب أن يكون نصاً');
      return new Inst(cls);
    } }));
    set('UDim2', mk({
      new: (a, b, c, d) => UD(n(a), n(b), n(c), n(d)),
      fromOffset: (x, y) => UD(0, n(x), 0, n(y)),
      fromScale: (x, y) => UD(n(x), 0, n(y), 0)
    }));
    set('UDim', mk({ new: (s, o) => new V('UDim', { sx: n(s), ox: n(o) }) }));
    set('Vector2', mk({ new: (x, y) => new V('Vector2', { x: n(x), y: n(y) }) }));
    set('Color3', mk({
      new: (r, g, b) => RGB(n(r) * 255, n(g) * 255, n(b) * 255),
      fromRGB: (r, g, b) => RGB(n(r), n(g), n(b))
    }));
    const enumOf = names => mk(Object.fromEntries(names.map(x => [x, x])));
    set('Enum', mk({
      Font: enumOf(['Gotham', 'GothamBold', 'GothamSemibold', 'SourceSans', 'SourceSansBold', 'Arcade', 'Fantasy', 'Legacy', 'Code', 'SciFi', 'Cartoon']),
      TextXAlignment: enumOf(['Left', 'Center', 'Right']),
      TextYAlignment: enumOf(['Top', 'Center', 'Bottom'])
    }));
    set('print', (...a) => { out.log(a.map(tostr).join('\t')); return []; });
    set('warn', (...a) => { out.warn(a.map(tostr).join(' ')); return []; });
    set('tostring', v => tostr(v));
    set('tonumber', v => (typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' && !isNaN(+v) ? +v : undefined)));
    set('type', v => v === undefined ? 'nil' : typeof v === 'boolean' ? 'boolean' : typeof v === 'number' ? 'number'
      : typeof v === 'string' ? 'string' : v instanceof LTable ? 'table' : v instanceof Inst ? 'Instance'
      : 'function');
    set('pairs', t => {
      if (!(t instanceof LTable)) throw new LuaError('pairs تحتاج جدولاً');
      const keys = [...t.h.keys()];
      let i = 0;
      return [() => {
        if (i >= keys.length) return [undefined];
        const k = keys[i++];
        return [k, t.h.get(k)];
      }, t, undefined];
    });
    set('ipairs', t => {
      if (!(t instanceof LTable)) throw new LuaError('ipairs تحتاج جدولاً');
      return [(_s, i) => {
        const k = i + 1, v = t.h.get(k);
        return v === undefined ? [undefined] : [k, v];
      }, t, 0];
    });
    set('wait', () => 0);
    set('task', mk({
      wait: () => 0,
      spawn: (f, ...a) => { call(f, a); return []; },
      delay: (_t, f) => { call(f, []); return []; }
    }));
    set('math', mk({
      floor: x => Math.floor(tonum(x)), ceil: x => Math.ceil(tonum(x)),
      abs: x => Math.abs(tonum(x)), sqrt: x => Math.sqrt(tonum(x)),
      min: (...a) => Math.min(...a.map(x => tonum(x))), max: (...a) => Math.max(...a.map(x => tonum(x))),
      random: (a, b) => {
        if (a === undefined) return Math.random();
        const lo = b === undefined ? 1 : tonum(a), hi = b === undefined ? tonum(a) : tonum(b);
        return Math.floor(Math.random() * (hi - lo + 1)) + lo;
      },
      huge: Infinity, pi: Math.PI
    }));
    const strLib = mk({
      len: s => String(s).length,
      upper: s => String(s).toUpperCase(),
      lower: s => String(s).toLowerCase(),
      rep: (s, c) => String(s).repeat(tonum(c)),
      format: (f, ...a) => String(f).replace(/%[dsf]/g, m => {
        const v = a.shift();
        return m === '%d' ? String(Math.trunc(tonum(v))) : tostr(v);
      })
    });
    set('string', strLib);
    set('table', mk({
      insert: (t, ...args) => {
        if (args.length === 1) { t.h.set(t.len() + 1, args[0]); return []; }
        const pos = tonum(args[0]), cnt = t.len();
        for (let i = cnt; i >= pos; i--) t.h.set(i + 1, t.h.get(i));
        t.h.set(pos, args[1]);
        return [];
      },
      remove: t => {
        const cnt = t.len();
        if (!cnt) return [undefined];
        const v = t.h.get(cnt);
        t.h.delete(cnt);
        return [v];
      }
    }));

    return {
      playerGui,
      run: ast => execBlock(ast, G)
    };
  }

  // ================= Renderer =================
  const GUI_RE = /(Frame|Label|Button|TextBox)$/;
  const XA = { Left: 'flex-start', Center: 'center', Right: 'flex-end' };
  const YA = { Top: 'flex-start', Center: 'center', Bottom: 'flex-end' };
  const rgba = (c, a) => 'rgba(' + c.r + ',' + c.g + ',' + c.b + ',' + a + ')';

  function ensureStyle() {
    if (document.getElementById('lr-style')) return;
    const st = document.createElement('style');
    st.id = 'lr-style';
    st.textContent =
      '.lr-stage{position:relative;overflow:hidden;background:#070b17;border-radius:12px;box-shadow:0 0 0 1px #1d2a4a;max-width:100%}' +
      '.lr-el{position:absolute;box-sizing:border-box;overflow:hidden;display:flex;min-width:0}' +
      '.lr-el>span{white-space:pre-wrap;overflow-wrap:anywhere;max-width:100%;pointer-events:none}' +
      '.lr-scroll{display:block!important;overflow:auto!important;scrollbar-width:thin;scrollbar-color:#2fb6ff #0d1528}' +
      '.lr-scroll::-webkit-scrollbar{width:10px}' +
      '.lr-scroll::-webkit-scrollbar-thumb{background:#2fb6ff;border-radius:8px}' +
      '.lr-scroll::-webkit-scrollbar-track{background:#0d1528;border-radius:8px}' +
      '.lr-inner{position:relative;flex:none}';
    document.head.appendChild(st);
  }

  function drawNode(inst, parentEl, pw, ph) {
    if (!GUI_RE.test(inst.cls) || inst.props.Visible === false) return;
    const p = inst.props;
    const w = Math.max(0, p.Size.sx * pw + p.Size.ox);
    const h = Math.max(0, p.Size.sy * ph + p.Size.oy);
    const x = p.Position.sx * pw + p.Position.ox;
    const y = p.Position.sy * ph + p.Position.oy;
    const el = document.createElement('div');
    el.className = 'lr-el';
    el.dataset.cls = inst.cls;
    Object.assign(el.style, {
      left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px',
      zIndex: String(p.ZIndex | 0),
      background: rgba(p.BackgroundColor3, 1 - (p.BackgroundTransparency || 0))
    });

    const corner = inst.kids.find(k => k.cls === 'UICorner');
    if (corner) {
      const r = corner.props.CornerRadius;
      el.style.borderRadius = Math.max(0, r.ox + r.sx * Math.min(w, h)) + 'px';
    }

    if (/^(TextLabel|TextButton|TextBox)$/.test(inst.cls)) {
      el.style.justifyContent = XA[p.TextXAlignment] || 'center';
      el.style.alignItems = YA[p.TextYAlignment] || 'center';
      const s = document.createElement('span');
      const txt = inst.cls === 'TextBox' && !p.Text ? p.PlaceholderText : p.Text;
      s.textContent = txt == null ? '' : String(txt);
      s.style.color = rgba(p.TextColor3, 1);
      s.style.fontSize = (p.TextSize || 14) + 'px';
      s.style.fontFamily = /Code/.test(p.Font) ? 'monospace' : 'system-ui,sans-serif';
      el.appendChild(s);
    }

    if (/^Image(Label|Button)$/.test(inst.cls)) {
      const img = String(p.Image || '');
      if (/^https?:\/\//i.test(img)) {
        el.style.backgroundImage = 'url("' + img.replace(/["()\\]/g, '') + '")';
        el.style.backgroundSize = 'cover';
        el.style.backgroundPosition = 'center';
      } else {
        const s = document.createElement('span');
        s.textContent = 'صورة';
        s.style.opacity = '.6';
        el.appendChild(s);
      }
    }

    if (inst.cls === 'ScrollingFrame') {
      el.classList.add('lr-scroll');
      const cs = p.CanvasSize;
      const cw = Math.max(w, cs.sx * w + cs.ox);
      const ch = Math.max(h, cs.sy * h + cs.oy);
      const inner = document.createElement('div');
      inner.className = 'lr-inner';
      inner.style.width = cw + 'px';
      inner.style.height = ch + 'px';
      el.appendChild(inner);
      inst.kids.forEach(k => drawNode(k, inner, cw, ch));
    } else {
      inst.kids.forEach(k => drawNode(k, el, w, h));
    }
    parentEl.appendChild(el);
  }

  function render(playerGui, host, W, H) {
    ensureStyle();
    const stage = document.createElement('div');
    stage.className = 'lr-stage';
    stage.style.width = W + 'px';
    stage.style.height = H + 'px';
    playerGui.kids.forEach(c => {
      if (c.cls === 'ScreenGui') c.kids.forEach(k => drawNode(k, stage, W, H));
      else drawNode(c, stage, W, H);
    });
    host.replaceChildren(stage);
  }

  // ================= Public API =================
  function run(code, opts) {
    opts = opts || {};
    const logs = [];
    let error = null;
    const rt = createRuntime({
      log: s => logs.push(s),
      warn: s => logs.push('⚠ ' + s)
    });
    try {
      rt.run(parse(code));
    } catch (e) {
      error = e instanceof LuaError ? e.message : 'خطأ داخلي: ' + (e && e.message);
    }
    if (opts.host) render(rt.playerGui, opts.host, opts.width || 480, opts.height || 640);
    return { logs, error };
  }

  global.IBLuau = { run, parse, LuaError };
})(typeof window !== 'undefined' ? window : globalThis);

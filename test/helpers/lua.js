'use strict';
/**
 * Runs a Valkey script as Valkey would, in memory, so a test exercises the script the code defines and not a copy
 * of its logic: a small Lua 5.1 interpreter (the part a short counting script uses) and the commands it calls.
 *
 *   runScript(lua, keys, argv, data) → the reply a client receives (integers, strings, arrays, null)
 *   data: Map key → Map (a hash: field → string) | { bits: Set } (a bitmap); ttl: Map key → seconds
 *
 * Anything outside that part (functions, metatables, varargs, goto, an unknown command or global) throws, so a
 * script that grows past it fails loudly instead of being run differently.
 */

// ---- tokens ----
const KEYWORDS = new Set(['and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while']);
function tokenize(src) {
    const out = [];
    let i = 0; let line = 1;
    while (i < src.length) {
        const c = src[i];
        if (c === '\n') { line++; i++; continue; }
        if (/\s/.test(c)) { i++; continue; }
        if (src.startsWith('--[[', i)) throw new Error(`lua: line ${line}: block comments are not supported`);
        if (src.startsWith('--', i)) { while (i < src.length && src[i] !== '\n') i++; continue; }
        if (c === '\'' || c === '"') {
            let s = ''; i++;
            while (src[i] !== c) {
                if (i >= src.length || src[i] === '\n') throw new Error(`lua: line ${line}: unfinished string`);
                if (src[i] === '\\') { const e = src[i + 1]; s += e === 'n' ? '\n' : e === 't' ? '\t' : e; i += 2; } else s += src[i++];
            }
            i++; out.push({ t: 'str', v: s, line }); continue;
        }
        const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(src.slice(i));
        if (num) { out.push({ t: 'num', v: Number(num[0]), line }); i += num[0].length; continue; }
        const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
        if (name) { out.push({ t: KEYWORDS.has(name[0]) ? name[0] : 'name', v: name[0], line }); i += name[0].length; continue; }
        const op = ['==', '~=', '<=', '>=', '...', '..'].find((o) => src.startsWith(o, i)) || (/[-+*/%^#<>=(){}[\];:,.]/.test(c) ? c : null);
        if (!op) throw new Error(`lua: line ${line}: unexpected '${c}'`);
        if (op === '...') throw new Error(`lua: line ${line}: varargs are not supported`);
        out.push({ t: op, line }); i += op.length;
    }
    out.push({ t: 'eof', line });
    return out;
}

// ---- parser ----
function parse(src) {
    const tk = tokenize(src);
    let p = 0;
    const peek = () => tk[p];
    const next = () => tk[p++];
    const accept = (t) => (tk[p].t === t ? tk[p++] : null);
    const expect = (t) => { if (tk[p].t !== t) throw new Error(`lua: line ${tk[p].line}: expected '${t}', found '${tk[p].v ?? tk[p].t}'`); return tk[p++]; };
    const name = () => expect('name').v;

    function block(...ends) {
        const body = [];
        while (!ends.includes(peek().t)) {
            if (peek().t === 'return') {
                next();
                const values = [';', 'eof', ...ends].includes(peek().t) ? [] : exprlist();
                accept(';');
                body.push({ k: 'return', values });
                if (!ends.includes(peek().t)) throw new Error(`lua: line ${peek().line}: 'return' must end a block`);
                break;
            }
            const s = statement();
            if (s) body.push(s);
        }
        return body;
    }
    function statement() {
        const t = peek();
        if (accept(';')) return null;
        if (accept('local')) {
            if (peek().t === 'function') throw new Error(`lua: line ${t.line}: functions are not supported`);
            const names = [name()];
            while (accept(',')) names.push(name());
            return { k: 'local', names, values: accept('=') ? exprlist() : [] };
        }
        if (accept('if')) {
            const arms = [];
            let cond = expr(); expect('then');
            arms.push({ cond, body: block('elseif', 'else', 'end') });
            while (accept('elseif')) { cond = expr(); expect('then'); arms.push({ cond, body: block('elseif', 'else', 'end') }); }
            const otherwise = accept('else') ? block('end') : [];
            expect('end');
            return { k: 'if', arms, otherwise };
        }
        if (accept('for')) {
            const first = name();
            if (accept('=')) {
                const from = expr(); expect(','); const to = expr();
                const step = accept(',') ? expr() : { k: 'num', v: 1 };
                expect('do'); const body = block('end'); expect('end');
                return { k: 'fornum', v: first, from, to, step, body };
            }
            const names = [first];
            while (accept(',')) names.push(name());
            expect('in'); const iter = expr(); expect('do'); const body = block('end'); expect('end');
            return { k: 'forin', names, iter, body };
        }
        if (accept('while')) { const cond = expr(); expect('do'); const body = block('end'); expect('end'); return { k: 'while', cond, body }; }
        if (accept('do')) { const body = block('end'); expect('end'); return { k: 'do', body }; }
        if (accept('break')) return { k: 'break' };
        if (['function', 'repeat', 'goto'].includes(t.t)) throw new Error(`lua: line ${t.line}: '${t.t}' is not supported`);
        const target = suffixed();
        if (peek().t === '=' || peek().t === ',') {
            const targets = [target];
            while (accept(',')) targets.push(suffixed());
            for (const x of targets) if (x.k !== 'name' && x.k !== 'index') throw new Error(`lua: line ${t.line}: cannot assign to that`);
            expect('=');
            return { k: 'assign', targets, values: exprlist() };
        }
        if (target.k !== 'call') throw new Error(`lua: line ${t.line}: a statement must be a call or an assignment`);
        return { k: 'expr', e: target };
    }
    function exprlist() { const out = [expr()]; while (accept(',')) out.push(expr()); return out; }

    // Lua 5.1 precedence, lowest first; '..' and '^' are right associative.
    const BINARY = [['or'], ['and'], ['<', '>', '<=', '>=', '~=', '=='], ['..'], ['+', '-'], ['*', '/', '%']];
    function expr(level = 0) {
        if (level === BINARY.length) return unary();
        let left = expr(level + 1);
        while (BINARY[level].includes(peek().t)) {
            const op = next().t;
            const right = op === '..' ? expr(level) : expr(level + 1);
            left = { k: 'bin', op, left, right };
            if (op === '..') break;
        }
        return left;
    }
    function unary() {
        if (['not', '-', '#'].includes(peek().t)) { const op = next().t; return { k: 'un', op, e: unary() }; }
        return power();
    }
    function power() {
        const base = simple();
        if (accept('^')) return { k: 'bin', op: '^', left: base, right: unary() };
        return base;
    }
    function simple() {
        const t = peek();
        if (accept('num')) return { k: 'num', v: t.v };
        if (accept('str')) return { k: 'str', v: t.v };
        if (accept('nil')) return { k: 'nil' };
        if (accept('true')) return { k: 'bool', v: true };
        if (accept('false')) return { k: 'bool', v: false };
        if (accept('{')) {
            const items = [];
            while (!accept('}')) {
                if (peek().t === '[' || (peek().t === 'name' && tk[p + 1].t === '=')) throw new Error(`lua: line ${t.line}: keyed table fields are not supported`);
                items.push(expr());
                if (!accept(',') && !accept(';')) { expect('}'); break; }
            }
            return { k: 'table', items };
        }
        if (t.t === 'function') throw new Error(`lua: line ${t.line}: functions are not supported`);
        return suffixed();
    }
    function suffixed() {
        const t = peek();
        let e;
        if (accept('(')) { e = { k: 'paren', e: expr() }; expect(')'); } else e = { k: 'name', v: name() };
        for (;;) {
            if (accept('.')) e = { k: 'index', obj: e, key: { k: 'str', v: name() } };
            else if (accept('[')) { e = { k: 'index', obj: e, key: expr() }; expect(']'); } else if (accept('(')) {
                const args = peek().t === ')' ? [] : exprlist();
                expect(')');
                e = { k: 'call', fn: e, args };
            } else if (peek().t === ':' || peek().t === 'str' || peek().t === '{') throw new Error(`lua: line ${t.line}: that call form is not supported`);
            else return e;
        }
    }
    const body = block('eof');
    expect('eof');
    return body;
}

// ---- values ----
class Table {
    constructor(list = []) { this.map = new Map(); list.forEach((v, i) => { if (v !== undefined) this.map.set(i + 1, v); }); }
    get(k) { return this.map.get(k); }
    set(k, v) { if (v === undefined) this.map.delete(k); else this.map.set(k, v); }
    get length() { let n = 0; while (this.map.has(n + 1)) n++; return n; }
}
class LuaFunction { constructor(fn) { this.fn = fn; } }
const truthy = (v) => v !== undefined && v !== false;
const type = (v) => (v === undefined ? 'nil' : typeof v === 'boolean' ? 'boolean' : typeof v === 'number' ? 'number' : typeof v === 'string' ? 'string' : v instanceof Table ? 'table' : 'function');
function luaError(msg) { const e = new Error(msg); e.lua = true; return e; }
/** Lua 5.1 number → string ("%.14g"). */
function numberString(x) {
    if (Number.isNaN(x)) return x > 0 ? 'nan' : '-nan';
    if (!Number.isFinite(x)) return x > 0 ? 'inf' : '-inf';
    if (x === 0) return Object.is(x, -0) ? '-0' : '0';
    const exp = Math.floor(Math.log10(Math.abs(Number(x.toPrecision(14)))));
    if (exp < -4 || exp >= 14) {
        const [m, e] = x.toExponential(13).split('e');
        const mant = m.includes('.') ? m.replace(/\.?0+$/, '') : m;
        const n = Number(e);
        return `${mant}e${n < 0 ? '-' : '+'}${String(Math.abs(n)).padStart(2, '0')}`;
    }
    const s = x.toFixed(Math.max(0, 13 - exp));
    return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}
function toNumber(v) {
    if (typeof v === 'number') return v;
    if (typeof v !== 'string') return undefined;
    const s = v.trim();
    if (/^[-+]?0[xX][0-9a-fA-F]+$/.test(s)) return Number.parseInt(s, 16);
    if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(s)) return Number(s);
    return undefined;
}
function arith(v, op) {
    const n = toNumber(v);
    if (n === undefined) throw luaError(`attempt to perform arithmetic on a ${type(v)} value (${op})`);
    return n;
}
function toStringValue(v) {
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return numberString(v);
    return undefined;
}

// ---- interpreter ----
class Scope {
    constructor(parent = null) { this.parent = parent; this.vars = new Map(); }
    find(n) { for (let s = this; s; s = s.parent) if (s.vars.has(n)) return s; return null; }
}
const BREAK = Symbol('break');
function interpret(ast, globals) {
    function evalExpr(e, sc) {
        switch (e.k) {
        case 'num': case 'str': case 'bool': return e.v;
        case 'nil': return undefined;
        case 'paren': return evalExpr(e.e, sc);
        case 'table': {
            const vals = [];
            e.items.forEach((x, i) => { if (i === e.items.length - 1 && x.k === 'call') vals.push(...evalCall(x, sc)); else vals.push(evalExpr(x, sc)); });
            return new Table(vals);
        }
        case 'name': {
            const s = sc.find(e.v);
            if (s) return s.vars.get(e.v);
            if (!globals.has(e.v)) throw luaError(`Script attempted to access nonexistent global variable '${e.v}'`);
            return globals.get(e.v);
        }
        case 'index': {
            const obj = evalExpr(e.obj, sc);
            if (!(obj instanceof Table)) throw luaError(`attempt to index a ${type(obj)} value`);
            return obj.get(evalExpr(e.key, sc));
        }
        case 'call': return evalCall(e, sc)[0];
        case 'un': {
            const v = evalExpr(e.e, sc);
            if (e.op === 'not') return !truthy(v);
            if (e.op === '-') return -arith(v, '-');
            if (typeof v === 'string') return v.length;
            if (v instanceof Table) return v.length;
            throw luaError(`attempt to get length of a ${type(v)} value`);
        }
        case 'bin': {
            if (e.op === 'and') { const l = evalExpr(e.left, sc); return truthy(l) ? evalExpr(e.right, sc) : l; }
            if (e.op === 'or') { const l = evalExpr(e.left, sc); return truthy(l) ? l : evalExpr(e.right, sc); }
            const l = evalExpr(e.left, sc); const r = evalExpr(e.right, sc);
            switch (e.op) {
            case '+': return arith(l, '+') + arith(r, '+');
            case '-': return arith(l, '-') - arith(r, '-');
            case '*': return arith(l, '*') * arith(r, '*');
            case '/': return arith(l, '/') / arith(r, '/');
            case '%': { const a = arith(l, '%'); const b = arith(r, '%'); return a - Math.floor(a / b) * b; }
            case '^': return arith(l, '^') ** arith(r, '^');
            case '..': {
                const a = toStringValue(l); const b = toStringValue(r);
                if (a === undefined || b === undefined) throw luaError(`attempt to concatenate a ${type(a === undefined ? l : r)} value`);
                return a + b;
            }
            case '==': return l === r;
            case '~=': return l !== r;
            default: {
                if (!((typeof l === 'number' && typeof r === 'number') || (typeof l === 'string' && typeof r === 'string'))) throw luaError(`attempt to compare ${type(l)} with ${type(r)}`);
                return e.op === '<' ? l < r : e.op === '>' ? l > r : e.op === '<=' ? l <= r : l >= r;
            }
            }
        }
        default: throw new Error(`lua: cannot evaluate ${e.k}`);
        }
    }
    function evalList(list, sc) {
        const out = [];
        list.forEach((x, i) => { if (i === list.length - 1 && x.k === 'call') out.push(...evalCall(x, sc)); else out.push(evalExpr(x, sc)); });
        return out;
    }
    function evalCall(e, sc) {
        const fn = evalExpr(e.fn, sc);
        if (!(fn instanceof LuaFunction)) throw luaError(`attempt to call a ${type(fn)} value`);
        const r = fn.fn(...evalList(e.args, sc));
        return Array.isArray(r) ? r : [r];
    }
    function assign(target, value, sc) {
        if (target.k === 'name') {
            const s = sc.find(target.v);
            if (!s) throw luaError(`Script attempted to create global variable '${target.v}'`);
            s.vars.set(target.v, value);
            return;
        }
        const obj = evalExpr(target.obj, sc);
        if (!(obj instanceof Table)) throw luaError(`attempt to index a ${type(obj)} value`);
        obj.set(evalExpr(target.key, sc), value);
    }
    /** Runs a block: undefined, BREAK, or { values } for a return. */
    function run(body, parent) {
        const sc = new Scope(parent);
        for (const s of body) {
            switch (s.k) {
            case 'local': { const v = evalList(s.values, sc); s.names.forEach((n, i) => sc.vars.set(n, v[i])); break; }
            case 'assign': { const v = evalList(s.values, sc); s.targets.forEach((t, i) => assign(t, v[i], sc)); break; }
            case 'expr': evalCall(s.e, sc); break;
            case 'return': return { values: evalList(s.values, sc) };
            case 'break': return BREAK;
            case 'do': { const r = run(s.body, sc); if (r) return r; break; }
            case 'if': {
                const arm = s.arms.find((a) => truthy(evalExpr(a.cond, sc)));
                const r = run(arm ? arm.body : s.otherwise, sc);
                if (r) return r;
                break;
            }
            case 'while': {
                while (truthy(evalExpr(s.cond, sc))) { const r = run(s.body, sc); if (r === BREAK) break; if (r) return r; }
                break;
            }
            case 'fornum': {
                const from = arith(evalExpr(s.from, sc), 'for'); const to = arith(evalExpr(s.to, sc), 'for'); const step = arith(evalExpr(s.step, sc), 'for');
                for (let i = from; step > 0 ? i <= to : i >= to; i += step) {
                    const inner = new Scope(sc); inner.vars.set(s.v, i);
                    const r = run(s.body, inner);
                    if (r === BREAK) break;
                    if (r) return r;
                }
                break;
            }
            case 'forin': {
                const it = evalExpr(s.iter, sc);
                if (!it || !it.pairs) throw luaError('a generic for needs ipairs(t)');
                for (const pair of it.pairs()) {
                    const inner = new Scope(sc); s.names.forEach((n, i) => inner.vars.set(n, pair[i]));
                    const r = run(s.body, inner);
                    if (r === BREAK) break;
                    if (r) return r;
                }
                break;
            }
            default: throw new Error(`lua: cannot run ${s.k}`);
            }
        }
        return undefined;
    }
    const r = run(ast, null);
    return r && r !== BREAK ? r.values : [];
}

// ---- the commands and the conversions Valkey makes ----
function wrongType() { return luaError('WRONGTYPE Operation against a key holding the wrong kind of value'); }
function commands(data, ttl) {
    const hash = (k, create) => {
        const v = data.get(k);
        if (v === undefined) { if (!create) return null; const h = new Map(); data.set(k, h); return h; }
        if (!(v instanceof Map)) throw wrongType();
        return v;
    };
    const bitmap = (k, create) => {
        const v = data.get(k);
        if (v === undefined) { if (!create) return null; const b = { bits: new Set() }; data.set(k, b); return b; }
        if (!v || !(v.bits instanceof Set)) throw wrongType();
        return v;
    };
    const offset = (s) => { const n = Number(s); if (!Number.isInteger(n) || n < 0 || n >= 2 ** 32) throw luaError('ERR bit offset is not an integer or out of range'); return n; };
    const integer = (s) => { const n = Number(s); if (!/^-?\d+$/.test(String(s))) throw luaError('ERR value is not an integer or out of range'); return n; };
    return {
        HGET: (k, f) => { const h = hash(k, false); return h && h.has(f) ? h.get(f) : null; },
        HVALS: (k) => { const h = hash(k, false); return h ? [...h.values()] : []; },
        HSET: (k, ...fv) => {
            if (!fv.length || fv.length % 2) throw luaError('ERR wrong number of arguments for \'hset\' command');
            const h = hash(k, true); let added = 0;
            for (let i = 0; i < fv.length; i += 2) { if (!h.has(fv[i])) added++; h.set(fv[i], fv[i + 1]); }
            return added;
        },
        EXPIRE: (k, s) => { const n = integer(s); if (!data.has(k)) return 0; if (n <= 0) { data.delete(k); ttl.delete(k); } else ttl.set(k, n); return 1; },
        GETBIT: (k, o) => { const n = offset(o); const b = bitmap(k, false); return b && b.bits.has(n) ? 1 : 0; },
        SETBIT: (k, o, v) => {
            const n = offset(o);
            if (v !== '0' && v !== '1') throw luaError('ERR bit is not an integer or out of range');
            const b = bitmap(k, true); const old = b.bits.has(n) ? 1 : 0;
            if (v === '1') b.bits.add(n); else b.bits.delete(n);
            return old;
        },
    };
}
/** A command's reply as Lua sees it: integers as numbers, a nil reply as false, arrays as tables. */
function toLua(reply) {
    if (reply === null) return false;
    if (Array.isArray(reply)) return new Table(reply.map(toLua));
    return reply;
}
/** A script's value as the client receives it: numbers truncated to integers, nil/false as null, tables as arrays. */
function fromLua(v) {
    if (v === undefined || v === false) return null;
    if (v === true) return 1;
    if (typeof v === 'number') return Math.trunc(v);
    if (typeof v === 'string') return v;
    if (v instanceof Table) {
        if (v.get('err') !== undefined || v.get('ok') !== undefined) throw new Error('lua: status tables are not supported');
        const out = [];
        for (let i = 1; v.get(i) !== undefined; i++) out.push(fromLua(v.get(i)));
        return out;
    }
    throw new Error(`lua: cannot return a ${type(v)}`);
}

const cache = new Map();
function runScript(lua, keys, argv, data, ttl = new Map()) {
    if (!cache.has(lua)) cache.set(lua, parse(lua));
    const cmds = commands(data, ttl);
    const fn = (f) => new LuaFunction(f);
    const globals = new Map([
        ['KEYS', new Table(keys.map(String))],
        ['ARGV', new Table(argv.map(String))],
        ['redis', new Table()],
        ['tonumber', fn((v) => toNumber(v))],
        ['tostring', fn((v) => (v === undefined ? 'nil' : typeof v === 'boolean' ? String(v) : toStringValue(v) ?? type(v)))],
        ['type', fn((v) => type(v))],
        ['ipairs', fn((t) => {
            if (!(t instanceof Table)) throw luaError(`bad argument #1 to 'ipairs' (table expected, got ${type(t)})`);
            return { pairs: function* pairs() { for (let i = 1; t.get(i) !== undefined; i++) yield [i, t.get(i)]; } };
        })],
        ['math', new Table()],
    ]);
    const math = globals.get('math');
    math.set('max', fn((...xs) => Math.max(...xs.map((x) => arith(x, 'max')))));
    math.set('min', fn((...xs) => Math.min(...xs.map((x) => arith(x, 'min')))));
    math.set('floor', fn((x) => Math.floor(arith(x, 'floor'))));
    globals.get('redis').set('call', fn((name, ...args) => {
        const cmd = cmds[String(name).toUpperCase()];
        if (!cmd) throw new Error(`lua: the command ${name} is not supported here`);
        return toLua(cmd(...args.map((a) => {
            const s = toStringValue(a);
            if (s === undefined) throw luaError('ERR Lua redis lib command arguments must be strings or integers');
            return s;
        })));
    }));
    const values = interpret(cache.get(lua), globals);
    return fromLua(values[0]);
}

module.exports = { runScript, numberString };

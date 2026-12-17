// 罔两 · 记忆  v1.2  (TauriTavern / SillyTavern 通用)
// 借「柏宝书」的结构化摘要 / 分层压缩 / 时间线锚点 / 悬念簿，
// 但不做 LLM 摘要、不做向量检索 —— 记忆来源是预设已经产出的 <scene> / <state>。
// 无状态：每次从聊天数组全量重建。打开旧聊天立即生效，天然兼容删除 / 编辑 / swipe。
//
// 注入走两条路：优先 setExtensionPrompt；拿不到就退回 manifest 里的 generate_interceptor。

const MODULE = 'wgl_memory';

const DEFAULTS = {
    enabled: true,
    depth: 2,
    recent: 6,
    maxEntries: 80,
    fallbackChars: 36,
    checks: true,       // 检查提醒：连续性 / 冲突 / 重复 / 格式补齐
    cardAnchor: true,   // 自动读角色卡，生成【卡·不可改】
    cardBudget: 260,    // 卡锚点最多多少字
    facts: '',
};

/* ------------------------------------------------------------ ST 接口解析 */

let ST = null;
let resolved = false;
let useInterceptor = false;

async function resolveST() {
    if (resolved) return ST;
    resolved = true;

    const pairs = [
        ['../../../extensions.js', '../../../script.js'],
        ['/scripts/extensions.js', '/script.js'],
        ['./extensions.js', './script.js'],
    ];
    for (const [a, b] of pairs) {
        try {
            const E = await import(a);
            const S2 = await import(b);
            // SillyTavern（含 TauriTavern）：setExtensionPrompt / extension_prompt_roles
            // 都在 script.js，不在 extensions.js。以前只看 E，结果 role 传成 undefined。
            const setFn = typeof S2?.setExtensionPrompt === 'function' ? S2.setExtensionPrompt
                : typeof E?.setExtensionPrompt === 'function' ? E.setExtensionPrompt : null;
            if (setFn && S2?.getContext) {
                const roles = S2?.extension_prompt_roles ?? E?.extension_prompt_roles ?? null;
                const types = S2?.extension_prompt_types ?? E?.extension_prompt_types ?? null;
                ST = {
                    extension_settings: E?.extension_settings ?? S2?.extension_settings,
                    setExtensionPrompt: setFn,
                    posInChat: types?.IN_CHAT ?? 1,
                    roleSystem: Number.isFinite(roles?.SYSTEM) ? roles.SYSTEM : 0,
                    getContext: S2.getContext,
                    eventSource: S2.eventSource,
                    event_types: S2.event_types,
                    saveSettingsDebounced: S2.saveSettingsDebounced,
                };
                resolved = 'setExtensionPrompt';
                return ST;
            }
        } catch (err) { /* 试下一条路径 */ }
    }

    // 退路：SillyTavern 全局命名空间
    const g = globalThis.SillyTavern;
    if (g?.getContext) {
        ST = { getContext: g.getContext, setExtensionPrompt: null };
        resolved = 'global';
        return ST;
    }
    ST = null;
    return ST;
}

function ctx() {
    try { return ST?.getContext?.() ?? globalThis.SillyTavern?.getContext?.() ?? null; }
    catch { return null; }
}

function settingsStore() {
    const fromModule = ST?.extension_settings;
    if (fromModule) {
        if (!fromModule[MODULE]) fromModule[MODULE] = { ...DEFAULTS };
        return fromModule[MODULE];
    }
    const c = ctx();
    const es = c?.extensionSettings ?? c?.extension_settings ?? globalThis.extension_settings;
    if (!es) return { ...DEFAULTS };          // 只读兜底，不崩
    if (!es[MODULE]) es[MODULE] = { ...DEFAULTS };
    return es[MODULE];
}

function S() {
    const s = settingsStore();
    for (const k of Object.keys(DEFAULTS)) if (s[k] === undefined) s[k] = DEFAULTS[k];
    return s;
}

function persist() {
    try { ST?.saveSettingsDebounced?.(); } catch { /* noop */ }
}

/* ---------------------------------------------------------------- 提取 */

const RE_SCENE = /<scene>([\s\S]*?)<\/scene>/i;
const RE_STATE = /<state>([\s\S]*?)<\/state>/i;
const RE_FACT = /<fact>([\s\S]*?)<\/fact>/gi;
const RE_MEM = /<mem>([\s\S]*?)<\/mem>/gi;
const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();

function parseScene(raw) {
    const f = String(raw).split(/[｜|]/).map(clean).filter(Boolean);
    return { place: f[0] || '', time: f[1] || '', cast: f[2] || '', body: f.slice(3).join('｜') };
}

function parseState(raw) {
    const out = { base: '', axis: '', tension: '', hook: '' };
    const segs = String(raw).split(/[｜|]/).map(clean).filter(Boolean);
    if (!segs.length) return out;

    const labeled = segs.some((s) => /^\s*(?:基线|轴|紧度|钩|悬念)\s*[=：:]/.test(s));
    if (labeled) {
        for (const seg of segs) {
            const m = seg.match(/^\s*([^=：:]+)\s*[=：:]\s*(.+)$/);
            if (!m) continue;
            const k = clean(m[1]);
            const v = clean(m[2]);
            if (/钩|悬念/.test(k)) out.hook = v;
            else if (/基线/.test(k)) out.base = v;
            else if (/轴/.test(k)) out.axis = v;
            else if (/紧度/.test(k)) out.tension = v;
        }
        return out;
    }

    // V7.0 起模型常按位置写：<state>嘴硬｜身份｜松｜还没说走不走</state>
    const slots = ['base', 'axis', 'tension', 'hook'];
    for (let i = 0; i < slots.length && i < segs.length; i++) out[slots[i]] = segs[i];
    return out;
}

function readMessage(text) {
    const t = String(text || '');
    const ms = t.match(RE_SCENE);
    const st = t.match(RE_STATE);
    const sc = ms ? parseScene(ms[1]) : null;
    const sa = st ? parseState(st[1]) : null;

    if (sc || sa) {
        return {
            place: sc?.place || '', time: sc?.time || '', cast: sc?.cast || '', body: sc?.body || '',
            base: sa?.base || '', axis: sa?.axis || '', tension: sa?.tension || '', hook: sa?.hook || '',
            hasScene: !!ms, hasState: !!st,
        };
    }
    const flat = clean(t.replace(/<[^>]+>/g, ' '));
    return {
        place: '', time: '', cast: '', body: flat.slice(0, S().fallbackChars),
        base: '', axis: '', tension: '', hook: '',
        hasScene: false, hasState: false,
    };
}

function messageText(msg) {
    // ST 把每一版回复都存在 swipes[]，mes 只是当前显示的那一版。
    // 重新生成 / 左右滑动时，swipes 才是真相。
    if (Array.isArray(msg.swipes) && msg.swipes.length) {
        let i = msg.swipe_id;
        if (!Number.isInteger(i) || i < 0 || i >= msg.swipes.length) i = msg.swipes.length - 1;
        const v = msg.swipes[i];
        if (typeof v === 'string' && v.trim()) return v;
    }
    return msg.mes || '';
}

function collect() {
    const chat = ctx()?.chat ?? [];
    const out = [];
    let turn = 0;
    for (const msg of chat) {
        if (!msg || msg.is_user || msg.is_system) continue;
        turn += 1;
        const r = readMessage(messageText(msg));
        if (!r.body && !r.place && !r.time) continue;
        out.push({ turn, ...r });
    }
    return out.slice(-Math.max(4, S().maxEntries));
}

/* ------------------------------- 记忆块 <mem>：模型顺手产出的结构化分析 */

function parseMem(raw) {
    const out = { what: '', add: '', people: [], hooks: '', recognize: '', relation: '' };
    const segs = String(raw).replace(/\r/g, '').split(/\n|[｜|](?=\s*(?:事|增|人|钩|认|称)\s*[:：])/);
    for (const line of segs) {
        const m = line.match(/^\s*(事|增|人|钩|认|称)\s*[:：]\s*([\s\S]*)$/);
        if (!m) continue;
        const k = m[1];
        const v = clean(m[2]).replace(/^(?:事|增|人|钩|认|称)\s*[:：]\s*/, '');
        if (k === '事') out.what = v;
        else if (k === '增') out.add = v;
        else if (k === '人') out.people = v.split(/[；;]/).map(clean).filter(Boolean);
        else if (k === '钩') out.hooks = v;
        else if (k === '认') out.recognize = v;
        else if (k === '称') out.relation = v;
    }
    return out;
}

function collectMems() {
    const chat = ctx()?.chat ?? [];
    const out = [];
    let turn = 0;
    for (const msg of chat) {
        if (!msg || msg.is_user || msg.is_system) continue;
        turn += 1;
        RE_MEM.lastIndex = 0;
        let m; let buf = '';
        const txt = messageText(msg);
        while ((m = RE_MEM.exec(txt)) !== null) buf += m[1] + '\n';
        if (!buf.trim()) continue;
        out.push({ turn, ...parseMem(buf) });
    }
    return out;
}

const norm = (t) => String(t).replace(/[，。、；：""''！？·\s\-—()（）]/g, '');

function splitNames(v) {
    return String(v).split(/[、,，和与\/／]/).map(clean).filter(Boolean);
}

function rosterNames(entries, alias) {
    const set = [];
    for (const e of entries) {
        for (const n of splitNames(e.cast)) {
            const v = alias ? resolveName(n, alias) : n;
            if (v && !set.includes(v)) set.push(v);
        }
    }
    return set;
}

function buildTimeline() {
    const byTurn = new Map();
    for (const e of collect()) byTurn.set(e.turn, { ...e });
    for (const m of collectMems()) {
        const cur = byTurn.get(m.turn) || { turn: m.turn };
        cur.hasMem = true;
        cur.what = m.what || '';
        cur.add = m.add || '';
        cur.people = m.people || [];
        cur.hooks = m.hooks || '';
        byTurn.set(m.turn, cur);
    }
    return [...byTurn.values()].sort((a, b) => a.turn - b.turn);
}

function collectAliases(mems) {
    const map = new Map();          // 旧称 -> 新称
    const sup = (x) => clean(x).replace(/^[\s"“”‘’「」『』（）()]+|[\s"“”‘’「」『』（）()]+$/g, '');
    for (const m of mems) {
        const raw = m.recognize || '';
        if (!raw || /^无$/.test(raw)) continue;
        for (const seg of raw.split(/[｜|；;，,]/)) {
            const parts = seg.split(/[=＝]|→|->|=>/);
            if (parts.length < 2) continue;
            const from = sup(parts[0]);
            const to = sup(parts[parts.length - 1]);
            if (from && to && from !== to) map.set(from, to);
        }
    }
    // 链式：A＝B，B＝C → A＝C
    for (const k of [...map.keys()]) {
        let cur = map.get(k);
        let guard = 0;
        while (map.has(cur) && guard++ < 6) cur = map.get(cur);
        map.set(k, cur);
    }
    return map;
}

const PRONOUN = /^(她|他|它|对方|那个人|这人)$/;

/** 单人在场时把「她／他」消解成那个人；多人在场时保持原样（真的歧义，插件解不了） */
function resolvePronoun(name, cast) {
    if (!PRONOUN.test(name)) return name;
    const others = [...new Set(cast.filter((n) => n && !/^[我你]$/.test(n)))];
    return others.length === 1 ? others[0] : name;
}

const resolveName = (n, alias) => {
    const t = clean(n);
    return alias.has(t) ? alias.get(t) : t;
};

function mergeHooks(mems, maxTurn) {
    const list = [];   // { text, last }
    const NOISE = /可能|也许|是不是|要不要|不知道|或许|大概/;
    for (const m of mems) {
        if (!m.hooks || /^无$/.test(m.hooks)) continue;
        for (const seg of m.hooks.split(/[｜|]/)) {
            const t = clean(seg);
            if (!t) continue;
            const sign = t[0];
            const body = clean(t.slice(1));
            if (!body || NOISE.test(body)) continue;
            const nb = norm(body);
            const same = (x) => {
                const nx = norm(x.text);
                return nx === nb || nx.includes(nb) || nb.includes(nx) || nx.slice(0, 8) === nb.slice(0, 8);
            };
            const at = list.findIndex(same);
            if (sign === '+') {
                if (at >= 0) list[at].last = m.turn;
                else list.push({ text: body, last: m.turn });
            } else if (sign === '-') {
                if (at >= 0) list.splice(at, 1);
                else list.push({ text: body, last: m.turn, done: true });
            }
        }
    }
    // 8 轮没再被提起的钩子自动过期——比"永远挂着"可靠
    return list.filter((x) => !x.done && maxTurn - x.last <= 8).slice(-4).map((x) => x.text);
}

function mergePeople(mems, names, alias, castByTurn) {
    const map = new Map();
    for (const m of mems) {
        const cast = castByTurn.get(m.turn) || [];
        const others = [...new Set(cast.filter((n) => n && !/^[我你]$/.test(n)))];
        for (const raw of m.people) {
            const p = clean(raw);
            if (!p) continue;
            let name = names.find((n) => p.startsWith(n));
            if (!name) {
                const i = p.search(/[，,——：:（(]/);
                name = (i > 0 ? p.slice(0, i) : p.slice(0, 8)).trim();
            }
            const key = resolveName(resolvePronoun(name, cast), alias);
            // 只有多人在场时「她」才真的指不清；单人（哪怕就叫「她」）照留
            if (PRONOUN.test(key) && others.length > 1) continue;
            // 名字换了，行首的称呼也要跟着换，否则显示的还是「她——…」
            const shown = (key !== name && p.startsWith(name)) ? key + p.slice(name.length) : p;
            map.set(key, shown);   // 代词消解 → 别名归一 → 覆盖
        }
    }
    const ordered = [...map.entries()].sort((a, b) => (names.indexOf(a[0]) - names.indexOf(b[0])));
    return ordered.slice(0, 6).map(([, v]) => v);
}

/* --------------------------------------------------- 远史：分块 + 要点摘要 */

function compressFar(timeline, keepRecent, chunkSize = 8) {
    const old = timeline.slice(0, Math.max(0, timeline.length - keepRecent));
    if (!old.length) return [];

    const chunks = [];
    let cur = null;
    for (const e of old) {
        const key = e.place || '（未记地点）';
        if (!cur || cur.place !== key || cur.items.length >= chunkSize) {
            cur = { place: key, items: [e] };
            chunks.push(cur);
        } else {
            cur.items.push(e);
        }
    }

    return chunks.slice(-10).map((g) => {
        const a = g.items[0];
        const b = g.items[g.items.length - 1];
        const span = (a.time && b.time && a.time !== b.time) ? `${a.time} → ${b.time}` : (a.time || b.time || '');
        const head = [`第${a.turn}–${b.turn}轮`, g.place, span].filter(Boolean).join('｜');
        const beats = g.items.map((x) => x.what).filter(Boolean);
        const picks = beats.length <= 3 ? beats : [beats[0], beats[Math.floor(beats.length / 2)], beats[beats.length - 1]];
        const tail = picks.length ? picks.join(' / ') : (b.body || '—');
        return `${head}｜${tail}`;
    });
}


/* --------------------------------------------------- 角色卡：自动锚点 */

const CARD_STOP = /^\s*(?:<[/!]?[a-zA-Z]|【?(?:角色|身份|背景|设定|外貌|性格|关系|备注|注意|提示|简介|description)\b|---|===|\*\*\*)/i;
const CARD_FACT = /岁|身高|体重|职业|工作|身份|住在|家里|父母|爸|妈|兄|姐|弟|妹|妻|夫|孩子|喜欢|讨厌|害怕|习惯|口头禅|疤|痣|胎记|过敏|左|右|头发|眼睛|声音|说话/;

function stem(t, names) {
    let x = norm(t);
    for (const n of names || []) { const v = norm(n); if (v) x = x.split(v).join(''); }
    return x.replace(/^[她他它我你]/, '');
}

function activeCharacters(c) {
    try {
        if (c?.groupId && c?.groups?.[c.groupId]?.members) {
            return c.groups[c.groupId].members.map((m) => c.characters?.[m]).filter(Boolean);
        }
        if (Number.isInteger(c?.characterId) && c?.characters?.[c.characterId]) {
            return [c.characters[c.characterId]];
        }
    } catch { /* noop */ }
    return [];
}

function cardLines(text) {
    return String(text || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/\r/g, '')
        .split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
}

function pickFacts(lines, limit) {
    const out = [];
    const push = (t) => {
        const v = t.length > 48 ? t.slice(0, 48) + '…' : t;
        if (v.length >= 4 && !out.includes(v)) out.push(v);
    };
    for (const l of lines) {
        if (CARD_STOP.test(l) || l.length < 4 || l.length > 90) continue;
        if (!CARD_FACT.test(l)) continue;
        push(l);
        if (out.length >= limit) break;
    }
    if (out.length < 2) {                      // 抽不到就退回前几行
        for (const l of lines) {
            if (CARD_STOP.test(l) || l.length < 4) continue;
            push(l);
            if (out.length >= Math.min(limit, 3)) break;
        }
    }
    return out;
}

function bookFacts(ch) {
    const entries = ch?.data?.character_book?.entries;
    if (!Array.isArray(entries)) return [];
    const rows = [];
    for (const e of entries) {
        if (!e || e.enabled === false) continue;
        const first = String(e.content || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        if (!first) continue;
        rows.push({ text: first.length > 46 ? first.slice(0, 46) + '…' : first, constant: !!e.constant });
    }
    rows.sort((a, b) => (b.constant ? 1 : 0) - (a.constant ? 1 : 0));
    return rows.slice(0, 3).map((r) => r.text);
}

function readCard() {
    const c = ctx();
    const chars = activeCharacters(c);
    if (!chars.length) return null;

    const out = { names: chars.map((x) => clean(x.name)).filter(Boolean), facts: [] };
    for (const ch of chars) {
        const lines = cardLines(ch.description);
        out.facts.push(...pickFacts(lines, 6));
        const pers = cardLines(ch.personality).join('；');
        if (pers) out.facts.push('性格：' + (pers.length > 44 ? pers.slice(0, 44) + '…' : pers));
        out.facts.push(...bookFacts(ch));
    }
    out.facts = [...new Set(out.facts)].slice(0, 9);
    return (out.names.length || out.facts.length) ? out : null;
}

function buildCardBlock(card, budget) {
    if (!card) return '';
    const lines = [];
    if (card.names.length) lines.push('名字：' + card.names.join('、'));
    for (const f of card.facts) lines.push('· ' + f);

    let body = '';
    for (const l of lines) {
        if ((body + l).length > budget) break;
        body += l + '\n';
    }
    body = body.trim();
    if (!body) return '';
    return '【卡·不可改】（优先级最高：下面的记忆与这里冲突，一律以这里为准）\n' + body;
}

/* ------------------------------------------------------------ 称谓 / 上一轮末句 */

/** 称：称呼＝人名（别人叫她的称呼）。与「认」分开：不改写历史，只做显示映射。 */
function collectRelations(mems, alias) {
    const map = new Map();
    const sup = (x) => clean(x).replace(/^[\s"“”‘’「」『』（）()]+|[\s"“”‘’「」『』（）()]+$/g, '');
    for (const m of mems) {
        const raw = m.relation || '';
        if (!raw || /^无$/.test(raw)) continue;
        for (const seg of raw.split(/[｜|；;，,]/)) {
            const parts = seg.split(/[=＝]|→|->|=>/);
            if (parts.length < 2) continue;
            const from = sup(parts[0]);
            let to = sup(parts[parts.length - 1]);
            if (!from || !to || from === to) continue;
            to = resolveName(to, alias) || to;
            map.set(from, to);
        }
    }
    return map;
}

/** 上一轮最后一句引号 / 最后一句正文 + 说话人（字面找名字，找不到就不标） */
function buildLastLine(namesAll) {
    const prose = collectProse();
    if (!prose.length) return '';
    const t = clean(prose[prose.length - 1].text);
    if (!t) return '';

    const qs = [...t.matchAll(/[「“"]([^「」“”"]{1,120})[」”"]/g)];
    let line = '';
    let start = 0;
    for (const q of qs) { line = clean(q[1]); start = q.index ?? 0; }
    if (!line) {
        const segs = t.split(/[。！？!?]/).map(clean).filter(Boolean);
        line = (segs[segs.length - 1] || t).slice(0, 60);
        start = Math.max(0, t.length - line.length);
    }
    if (!line) return '';

    const look = t.slice(Math.max(0, start - 28), start);
    let who = '';
    for (const n of [...namesAll].sort((a, b) => b.length - a.length)) {
        if (n && n.length >= 2 && look.includes(n)) { who = n; break; }
    }
    return `【上一轮末句】「${line}」${who ? '——' + who : ''}`;
}

/* ------------------------------------------------------------ 检查与追踪 */

const CLOTH_RE = /穿|裙|裤|丝袜|袜子|袜|鞋|靴|帽|围裙|外套|风衣|雨衣|衬衫|衬衣|毛衣|衫|内衣|胸罩|内裤|袖|领口|领|扣|腰带|皮带|拉链|手套|围巾|睡衣|校服|制服|礼服|T恤|t恤|牛仔|兜/;

function parsePersonRaw(raw) {
    const t = clean(raw);
    const m = t.match(/^(.{1,12}?)\s*(?:——|—|：|:)\s*(.*)$/);
    if (m) return { name: m[1].trim(), desc: m[2].trim() };
    const j = t.search(/[，,]/);
    if (j > 0) return { name: t.slice(0, j).trim(), desc: t.slice(j + 1).trim() };
    return { name: t, desc: '' };
}

function personOf(raw, cast, names, alias) {
    const p = clean(raw);
    let name = names.find((n) => n && p.startsWith(n));
    let desc = '';
    if (name) desc = p.slice(name.length).replace(/^[\s——：:，,]+/, '');
    else { const r = parsePersonRaw(p); name = r.name; desc = r.desc; }
    name = resolveName(resolvePronoun(name, cast), alias);
    return { name, desc };
}

/* ⑤ 衣装：从「人」字段的穿着子句提取；没提就沿用上次，并标出多久没提 */

function buildClothing(mems, names, alias, castByTurn, maxTurn) {
    const state = new Map();
    for (const m of mems) {
        const cast = castByTurn.get(m.turn) || [];
        for (const raw of m.people) {
            const { name, desc } = personOf(raw, cast, names, alias);
            if (!name || !desc) continue;
            const parts = desc.split(/[，,、；;]/).map(clean).filter(Boolean);
            const cloth = parts.filter((x) => CLOTH_RE.test(x));
            if (!cloth.length) continue;
            const text = cloth.join('，');
            const st = state.get(name) || { text: '', at: 0, hist: [] };
            if (norm(text) !== norm(st.text)) {
                st.hist.push({ turn: m.turn, text });
                st.text = text;
            }
            st.at = m.turn;
            state.set(name, st);
        }
    }
    if (!state.size) return '';

    const lines = [];
    const changes = [];
    for (const [name, st] of state) {
        if (/^[我你]$/.test(name)) continue;
        const age = maxTurn - st.at;
        const fresh = age > 6 ? `第${st.at}轮写，已 ${age} 轮没提，可能已变` : `第${st.at}轮写`;
        lines.push(`· ${name}：${st.text}（${fresh}）`);
        if (st.hist.length >= 2) {
            const a = st.hist[st.hist.length - 2];
            const b = st.hist[st.hist.length - 1];
            changes.push(`· ${name}：第${a.turn}轮「${a.text}」→ 第${b.turn}轮「${b.text}」`);
        }
    }
    if (!lines.length && !changes.length) return '';
    let out = '【衣装·当前】（从「人」字段的穿着子句提取；某一轮没提到只是沿用上次，不代表没变）';
    if (lines.length) out += '\n' + lines.slice(0, 4).join('\n');
    if (changes.length) out += '\n换装：\n' + changes.slice(-3).join('\n');
    return out;
}

/* ① 连续性体检 */

const TIME_WORDS = [
    ['凌晨', 0], ['清晨', 1], ['早晨', 1], ['早上', 1], ['上午', 3], ['中午', 4],
    ['午后', 4], ['下午', 5], ['傍晚', 6], ['黄昏', 6], ['晚上', 7], ['入夜', 7],
    ['深夜', 8], ['午夜', 9], ['夜', 7], ['早', 2],
];

function timeRank(t) {
    const s = String(t || '');
    let day = null;
    const d = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})/);
    if (d) day = (+d[1]) * 400 + (+d[2]) * 31 + (+d[3]);
    let rank = -1;
    for (const [w, v] of TIME_WORDS) if (s.includes(w)) { rank = v; break; }
    return { day, rank };
}

function placeLike(a, b) {
    const x = norm(a), y = norm(b);
    if (!x || !y) return true;
    if (x === y || x.includes(y) || y.includes(x)) return true;
    let best = 0;
    for (let i = 0; i < x.length; i++) {
        for (let j = 0; j < y.length; j++) {
            let k = 0;
            while (i + k < x.length && j + k < y.length && x[i + k] === y[j + k]) k++;
            if (k > best) best = k;
        }
    }
    return best >= 3;   // 连续 3 个字相同就算同一地点（「旧书店里」vs「旧书店柜台与靠窗书架间」）
}

function lastUserText() {
    const chat = ctx()?.chat ?? [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m && m.is_user && !m.is_system) return String(m.mes || '');
    }
    return '';
}

function buildContinuity(timeline, alias, card, lastUser) {
    if (timeline.length < 2) return [];
    const cur = timeline[timeline.length - 1];
    const prev = timeline[timeline.length - 2];
    const out = [];

    const ct = timeRank(cur.time);
    const pt = timeRank(prev.time);
    const dayBack = pt.day != null && ct.day != null && ct.day < pt.day;
    const clockBack = (pt.day == null || ct.day == null || pt.day === ct.day) && pt.rank >= 0 && ct.rank >= 0 && ct.rank < pt.rank;
    if (dayBack || clockBack) {
        out.push(`本轮时间「${cur.time}」早于上一轮「${prev.time}」——除非是用户要求的时间倒流，改回去。`);
    }

    const moved = !!(norm(cur.place) && norm(prev.place)) && !placeLike(prev.place, cur.place);
    if (moved) out.push(`地点从「${prev.place}」换成「${cur.place}」——用户没点名换地方就留在原地；真换场要写出移动过程。`);

    const curCast = splitNames(cur.cast).map((n) => resolveName(n, alias));
    const prevCast = splitNames(prev.cast).map((n) => resolveName(n, alias));
    const seen = new Set();
    for (const e of timeline.slice(0, -1)) {
        for (const n of splitNames(e.cast)) seen.add(resolveName(n, alias));
        for (const raw of (e.people || [])) {
            const r = parsePersonRaw(raw);
            if (r.name) seen.add(resolveName(r.name, alias));
        }
    }
    const cardNames = card?.names || [];
    const curHasPronoun = curCast.some((n) => PRONOUN.test(n));
    for (const n of curCast) {
        if (!n || /^[我你]$/.test(n) || PRONOUN.test(n)) continue;
        if (seen.has(n) || cardNames.includes(n)) continue;
        if (lastUser && lastUser.includes(n)) continue;
        out.push(`「${n}」这一轮第一次出现——用户这句没提过，删掉，或换成在场的人。`);
    }
    if (!moved && !curHasPronoun) {
        for (const n of prevCast) {
            if (!n || /^[我你]$/.test(n) || PRONOUN.test(n)) continue;
            if (!curCast.includes(n)) out.push(`上一轮在场的「${n}」这一轮不见了——没写她离开就补一句，或让她还在场。`);
        }
    }
    return [...new Set(out)].slice(0, 4);
}

/* ② 卡锚冲突 */

function buildConflict(card, mems, timeline, alias) {
    if (!card) return [];
    const out = [];
    const cardText = (card.facts || []).join('\n');
    const names = card.names || [];

    for (const e of timeline) {
        for (const raw of splitNames(e.cast)) {
            const n = resolveName(raw, alias);
            if (!n || /^[我你]$/.test(n) || names.includes(n)) continue;
            const c = names.find((x) => x && x.length >= 2 && n.length >= 2 && (x.includes(n) || n.includes(x)));
            if (c) out.push(`称呼「${n}」和卡名「${c}」不一致——若是同一个人，统一用「${c}」。`);
        }
    }

    const uniq = (arr) => [...new Set(arr)];
    const cardAges = uniq([...cardText.matchAll(/(\d{1,3})\s*岁/g)].map((m) => m[1]));
    const memText = mems.map((m) => m.add || '').join('\n');
    const memAges = uniq([...memText.matchAll(/(\d{1,3})\s*岁/g)].map((m) => m[1]));
    if (cardAges.length && memAges.length && memAges.some((a) => !cardAges.includes(a))) {
        out.push(`卡写 ${cardAges.join('／')} 岁，记忆里写成 ${memAges.join('／')} 岁——以卡为准。`);
    }

    if (/独生|独女|独子|没有兄弟|没有姐妹|无兄弟|无姐妹/.test(cardText) && /弟弟|妹妹|哥哥|姐姐|兄弟|姐妹/.test(memText)) {
        out.push('卡里写的是独生，记忆里出现了兄弟姐妹——按卡，删掉。');
    }
    if (/父母双亡|父母早亡|孤儿|没有父母|父母已故/.test(cardText) && /她(?:爸|妈)|父亲|母亲/.test(memText)) {
        out.push('卡里写没有父母，记忆里出现了父母——按卡，删掉。');
    }
    return [...new Set(out)].slice(0, 4);
}

/* ③ 重复度：相邻两轮正文的 5-gram 重合 */

function collectProse() {
    const chat = ctx()?.chat ?? [];
    const out = [];
    let turn = 0;
    for (const msg of chat) {
        if (!msg || msg.is_user || msg.is_system) continue;
        turn += 1;
        let t = messageText(msg);
        t = t.replace(/<(scene|state|mem|fact|think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, ' ');
        t = t.replace(/<[^>]*>/g, ' ');
        out.push({ turn, text: t });
    }
    return out;
}

function ngramSet(t, n = 5) {
    const x = String(t).replace(/[\s，。、；：""''！？…—·（）()「」『』《》〈〉,.!?;:"]/g, '');
    const set = new Set();
    for (let i = 0; i + n <= x.length; i++) set.add(x.slice(i, i + n));
    return set;
}

function buildRepeatCheck() {
    const prose = collectProse();
    if (prose.length < 2) return '';
    const a = ngramSet(prose[prose.length - 2].text);
    const b = ngramSet(prose[prose.length - 1].text);
    if (!a.size || !b.size) return '';
    const common = [];
    for (const g of b) if (a.has(g)) common.push(g);
    const pct = Math.round((common.length / b.size) * 100);
    if (pct < 6) return '';
    const picks = common.filter((g) => !common.some((h) => h !== g && h.includes(g))).slice(0, 3);
    return '【重复提醒】上一轮和再上一轮有 ' + pct + '% 的句子重合（常态 2–4%）'
        + (picks.length ? '，重复片段：' + picks.map((x) => `「${x}」`).join('') : '')
        + '。这一轮换写法、换事，别把同样的句子再铺一遍。';
}

/* ⑦ 格式补齐 */

function autoFillTail(timeline) {
    if (timeline.length < 2) return;
    const cur = timeline[timeline.length - 1];
    const prev = timeline[timeline.length - 2];
    if (!cur.hasScene) {
        cur.place = cur.place || prev.place;
        cur.time = cur.time || prev.time;
        cur.cast = cur.cast || prev.cast;
    }
    if (!cur.hasState) {
        cur.base = cur.base || prev.base;
        cur.axis = cur.axis || prev.axis;
        cur.tension = cur.tension || prev.tension;
    }
}

function buildFormatGuard(timeline) {
    const cur = timeline[timeline.length - 1];
    if (!cur) return [];
    const miss = [];
    if (!cur.hasScene) miss.push('<scene>');
    if (!cur.hasState) miss.push('<state>');
    if (!cur.hasMem) miss.push('<mem>');
    else {
        if (!cur.what) miss.push('mem·事');
        if (!cur.people || !cur.people.length) miss.push('mem·人');
        if (!cur.hooks) miss.push('mem·钩');
    }
    if (!miss.length) return [];
    const carried = [];
    if (!cur.hasScene) carried.push(`地点=${cur.place || '—'}、时间=${cur.time || '—'}、在场=${cur.cast || '—'}`);
    if (!cur.hasState) carried.push(`基线=${cur.base || '—'}、紧度=${cur.tension || '—'}`);
    return [
        `第${cur.turn}轮缺 ${miss.join('、')}`
        + (carried.length ? `（缺的已按上一轮沿用：${carried.join('；')}）` : '')
        + '。这一轮按【输出头】写全，别漏。',
    ];
}

/* ------------------------------------------------------------ 组装注入 */

function buildBlock() {
    const s = S();
    const timeline = buildTimeline();
    autoFillTail(timeline);
    const parts = [];

    let card = null;
    if (s.cardAnchor) {
        try { card = readCard(); } catch (e) { console.warn('[罔两·记忆] 读角色卡失败', e); }
    }
    const cardFacts = card ? card.facts : [];
    const cardStems = cardFacts.map((f) => stem(f, card ? card.names : []));
    const cardBlock = buildCardBlock(card, Math.max(80, Number(s.cardBudget) || 260));
    if (cardBlock) parts.push(cardBlock);

    if (clean(s.facts)) parts.push('【设定·手动】\n' + String(s.facts).trim());

    const mems = collectMems();
    const alias = collectAliases(mems);
    const castByTurn = new Map(timeline.map((e) => [e.turn, splitNames(e.cast)]));
    const names = rosterNames(timeline, alias);

    if (mems.length) {
        const adds = [];
        for (const m of mems) {
            const v = m.add || '';
            if (!v || /^无$/.test(v)) continue;
            const nv = norm(v);
            const dup = adds.some((x) => {
                const nx = norm(x.text);
                return nx === nv || nx.includes(nv) || nv.includes(nx) || nx.slice(0, 8) === nv.slice(0, 8);
            });
            const nv0 = stem(v, card ? card.names : []);
            const onCard = nv0.length >= 5 && cardStems.some((nf) => nf.includes(nv0) || nv0.includes(nf));
            if (!dup && !onCard) adds.push({ turn: m.turn, text: v });
        }
        if (adds.length) {
            parts.push('【设定·已确立】（按轮次，同一件事以最早的为准）\n'
                + adds.slice(0, 12).map((a) => `第${a.turn}轮｜${a.text}`).join('\n'));
        }

        const ppl = mergePeople(mems, names, alias, castByTurn);
        if (ppl.length) parts.push('【人物·此刻】\n' + ppl.join('\n'));

        const rel = collectRelations(mems, alias);
        if (rel.size) {
            const lines = [...rel.entries()].slice(0, 8).map(([k, v]) => `· ${k}＝${v}`);
            parts.push('【称谓】（别人怎么称呼她；她本人开口一律自称「我」，不会用这些称呼自称）\n' + lines.join('\n'));
        }
    }

    if (s.checks !== false && mems.length && timeline.length) {
        const cloth = buildClothing(mems, names, alias, castByTurn, timeline[timeline.length - 1].turn);
        if (cloth) parts.push(cloth);
    }

    if (timeline.length) {
        const maxTurn = timeline[timeline.length - 1].turn;
        const recent = timeline.slice(-Math.max(1, s.recent));
        const lines = recent.map((e) => {
            const cast = splitNames(e.cast).map((n) => resolveName(n, alias)).join('、') || e.cast;
            const head = [`第${e.turn}轮`, e.time, e.place, cast].filter(Boolean).join('｜');
            const bits = [e.what, e.body, e.base && `基线=${e.base}`, e.tension && `紧度=${e.tension}`].filter(Boolean);
            return head + '｜' + bits.join('；');
        });
        parts.push(`【时间线·最近 ${recent.length} 轮】\n` + lines.join('\n'));

        const namesAll = [...new Set([
            ...(names || []),
            ...(card?.names || []),
            ...(alias ? [...alias.values()] : []),
        ])];
        const lastLine = buildLastLine(namesAll);
        if (lastLine) parts.push(lastLine);

        const far = compressFar(timeline, Math.max(1, s.recent));
        if (far.length) parts.push('【远史】\n' + far.join('\n'));

        const hooks = mergeHooks(mems, maxTurn);
        if (hooks.length) parts.push('【未了的事】\n' + hooks.map((h) => `· ${h}`).join('\n'));

        const newest = timeline[timeline.length - 1];
        if (newest.time) parts.push(`【当前故事时间】${newest.time}`);
    }

    if (s.checks !== false && timeline.length) {
        const conflict = buildConflict(card, mems, timeline, alias);
        if (conflict.length) parts.push('【冲突·以卡为准】\n' + conflict.map((x) => '· ' + x).join('\n'));

        const cont = buildContinuity(timeline, alias, card, lastUserText());
        if (cont.length) parts.push('【连续性提醒】\n' + cont.map((x) => '· ' + x).join('\n'));

        const rep = buildRepeatCheck();
        if (rep) parts.push(rep);

        const guard = buildFormatGuard(timeline);
        if (guard.length) parts.push('【格式补齐】\n' + guard.map((x) => '· ' + x).join('\n'));
    }

    if (!parts.length) return '';

    parts.push(
        '以上是已经发生过的事，续写必须与之一致：\n'
        + '· 设定里同一件事出现多条时，以轮次最早的那一条为准，不许改写它。\n'
        + '· 时间、地点、在场的人、衣着，不许推翻；走了的人不许凭空回来。\n'
        + '· 已经发生过的步骤不再重演，从上一条的落点往下接。\n'
        + '· 不许引入上面没出现过的人，不许另起一条线。\n'
        + '· 上面的人名是旁白用的称呼；引号里的台词由说话人自称「我」。',
    );
    return '【记忆·系统数据，不是正文】（插件整理的设定与事实，供保持连续；不是你要续写的正文，不要照抄它的措辞）\n\n'
        + parts.join('\n\n');
}

/* ----------------------------------------------------------------- 注入 */

let lastBlock = null;

async function refresh() {
    const st = await resolveST();
    const s = S();
    const entries = s.enabled ? collect() : [];
    const block = s.enabled ? buildBlock(entries) : '';
    lastBlock = block;   // 只用于状态显示，不再短路

    if (!st?.setExtensionPrompt) { useInterceptor = true; return; }

    try {
        st.setExtensionPrompt(
            MODULE, block, st.posInChat, Math.max(0, Number(s.depth) || 0), false,
            Number.isFinite(st.roleSystem) ? st.roleSystem : 0,
        );
        useInterceptor = false;
    } catch (err) {
        console.warn('[罔两·记忆] setExtensionPrompt 失败，改用 interceptor', err);
        useInterceptor = true;
    }
}

function setStatus() {
    const el = document.getElementById('wgl-status');
    if (!el) return;
    const mode = useInterceptor ? 'interceptor' : (ST?.setExtensionPrompt ? 'setExtensionPrompt' : '未连接');
    const n = (lastBlock || '').length;
    el.textContent = `状态：${mode} · 注入 ${n} 字 · 第 ${collect().length} 轮已收`;
    el.style.color = n ? '' : '#c66';
}

function bust() { lastBlock = null; refresh().then(setStatus); }

/* manifest 里声明的 generate_interceptor（拿不到 setExtensionPrompt 时兜底） */
globalThis.wgl_generateInterceptor = function (chat) {
    try {
        if (!useInterceptor || !S().enabled) return;
        const block = buildBlock(collect());
        if (!block) return;
        const idx = Math.max(0, chat.length - Math.max(0, Number(S().depth) || 0));
        chat.splice(idx, 0, {
            is_user: false, is_system: true, mes: block, name: '记忆', send_date: Date.now(),
            extra: { type: 'narrator' },
        });
    } catch (err) {
        console.error('[罔两·记忆] interceptor 失败', err);
    }
};

/* ----------------------------------------------------------------- 面板 */

const PANEL_ID = 'wgl-mem-panel';

function ensurePanel() {
    if (document.getElementById(PANEL_ID)) return;
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) { setTimeout(ensurePanel, 700); return; }

    const s = S();
    const wrap = document.createElement('div');
    wrap.id = PANEL_ID;
    wrap.innerHTML = `
<div class="wgl-mem">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>罔两 · 记忆</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <label class="checkbox_label"><input type="checkbox" id="wgl-enabled" ${s.enabled ? 'checked' : ''}><span>启用</span></label>
      <label class="checkbox_label"><input type="checkbox" id="wgl-card" ${s.cardAnchor ? 'checked' : ''}><span>自动读角色卡（卡内嵌世界书也读）</span></label>
      <label class="checkbox_label"><input type="checkbox" id="wgl-checks" ${s.checks !== false ? 'checked' : ''}><span>检查提醒（连续性／冲突／重复／格式补齐）</span></label>
      <label>注入深度 <input type="number" id="wgl-depth" class="text_pole" min="0" max="20" value="${s.depth}"></label>
      <label>逐条保留轮数 <input type="number" id="wgl-recent" class="text_pole" min="1" max="30" value="${s.recent}"></label>
      <label>扫描轮数上限 <input type="number" id="wgl-max" class="text_pole" min="8" max="400" value="${s.maxEntries}"></label>
      <label>固定设定（每轮注入，权重最高）
        <textarea id="wgl-facts" class="text_pole textarea_compact" rows="5" placeholder="林晚，27，旧书店店主。左手小指小时候骨折过，是弯的。目标：把店盘下来。">${s.facts}</textarea>
      </label>
      <div class="wgl-mem-row">
        <div class="menu_button" id="wgl-preview-btn">预览</div>
        <div class="menu_button" id="wgl-export-btn">导出</div>
        <div class="menu_button" id="wgl-import-btn">导入</div>
      </div>
      <input type="file" id="wgl-import-file" accept="application/json" style="display:none">
      <div class="wgl-mem-row">
        <div class="menu_button" id="wgl-reinject-btn">立即重注入</div>
      </div>
      <div id="wgl-status" class="wgl-status">状态：未注入</div>
      <pre id="wgl-preview" class="wgl-preview">（点「预览」查看当前会注入什么）</pre>
    </div>
  </div>
</div>`;
    host.appendChild(wrap);

    const on = (id, ev, fn) => document.getElementById(id)?.addEventListener(ev, fn);
    const bind = () => {
        on('wgl-enabled', 'change', (e) => { s.enabled = e.target.checked; persist(); bust(); });
        on('wgl-card', 'change', (e) => { s.cardAnchor = e.target.checked; persist(); bust(); });
        on('wgl-checks', 'change', (e) => { s.checks = e.target.checked; persist(); bust(); });
        on('wgl-depth', 'input', (e) => { s.depth = Number(e.target.value) || 0; persist(); bust(); });
        on('wgl-recent', 'input', (e) => { s.recent = Math.max(1, Number(e.target.value) || 6); persist(); bust(); });
        on('wgl-max', 'input', (e) => { s.maxEntries = Math.max(8, Number(e.target.value) || 80); persist(); bust(); });
        on('wgl-facts', 'input', (e) => { s.facts = e.target.value; persist(); bust(); });
        on('wgl-reinject-btn', 'click', async () => { await refresh(); setStatus(); });
        on('wgl-preview-btn', 'click', () => {
            const box = document.getElementById('wgl-preview');
            const b = buildBlock(collect());
            if (box) box.textContent = b || '（暂无记忆：确认预设输出里带 <scene> / <state>）';
        });
        on('wgl-export-btn', 'click', () => {
            const blob = new Blob(
                [JSON.stringify({ facts: s.facts, entries: collect() }, null, 2)],
                { type: 'application/json' },
            );
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `wgl-memory-${Date.now()}.json`;
            a.click();
            URL.revokeObjectURL(a.href);
        });
        on('wgl-import-btn', 'click', () => document.getElementById('wgl-import-file')?.click());
        on('wgl-import-file', 'change', async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            try {
                const data = JSON.parse(await file.text());
                if (typeof data.facts === 'string') {
                    s.facts = data.facts;
                    const ta = document.getElementById('wgl-facts');
                    if (ta) ta.value = data.facts;
                }
                persist(); bust();
                globalThis.toastr?.success?.('记忆已导入');
            } catch (err) {
                globalThis.toastr?.error?.('导入失败：' + err.message);
            }
        });
    };
    bind();
}

/* ----------------------------------------------------------------- 事件 */

async function boot() {
    await resolveST();
    S();
    ensurePanel();

    const es = ST?.eventSource;
    const et = ST?.event_types;
    const names = ['CHAT_CHANGED', 'MESSAGE_RECEIVED', 'MESSAGE_SENT', 'MESSAGE_DELETED',
                   'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE',
                   'GENERATION_STARTED', 'GENERATION_AFTER_COMMANDS', 'GENERATE_BEFORE_COMBINE_PROMPTS'];
    if (es && et) {
        for (const n of names) if (et[n] !== undefined) es.on(et[n], bust);
    }
    bust();
    setInterval(setStatus, 3000);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 300));
} else {
    setTimeout(boot, 300);
}

globalThis.WGLMemory = { collect, buildBlock, refresh, settings: S, ctx };

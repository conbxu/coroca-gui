// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// テスト・ベンチ用の合成プロジェクト生成器。
// 本物のScratch(scratch-vm の uid())と同じ「20文字・87種の文字」のランダムIDを使い、
// 影ブロック/メニュー/変数リポーター/カスタムブロック/コメント/SUBSTACK などを含む sb3 形式のJSONを作る。
// 注意: 合成データなので、圧縮率は実プロジェクトの目安にとどまる(ID由来の部分は実物と同じ性質)。

export function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SOUP = '!#%()*+,-./:;=?@[]^_`{|}~' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export class Synth {
  constructor(seed = 1) {
    this.rng = makeRng(seed);
    this.used = new Set();
  }
  r(n) {
    return Math.floor(this.rng() * n);
  }
  pick(a) {
    return a[this.r(a.length)];
  }
  uid() {
    let s;
    do {
      s = '';
      for (let i = 0; i < 20; i++) s += SOUP[this.r(SOUP.length)];
    } while (this.used.has(s));
    this.used.add(s);
    return s;
  }
  md5() {
    let s = '';
    for (let i = 0; i < 32; i++) s += '0123456789abcdef'[this.r(16)];
    return s;
  }
}

class TargetBuilder {
  constructor(S, vars, lists, broadcasts, procs) {
    this.S = S;
    this.vars = vars;
    this.lists = lists;
    this.bcs = broadcasts;
    this.procs = procs;
    this.blocks = {};
    this.comments = {};
    this.count = 0;
  }

  add(spec, parent, isTop, x, y, shadow = false) {
    const id = this.S.uid();
    const b = { opcode: spec.op, next: null, parent, inputs: {}, fields: {}, shadow, topLevel: !!isTop };
    if (isTop) {
      b.x = x;
      b.y = y;
    }
    if (spec.mutation) b.mutation = spec.mutation;
    this.blocks[id] = b;
    this.count++;
    for (const [n, f] of Object.entries(spec.fields || {})) b.fields[n] = f;
    for (const [n, inp] of Object.entries(spec.inputs || {})) {
      const v = this.input(inp, id);
      if (v) b.inputs[n] = v;
    }
    if (!shadow && this.S.r(100) === 0) this.comment(id);
    return id;
  }

  comment(blockId) {
    const cid = this.S.uid();
    this.comments[cid] = { blockId, x: this.S.r(500), y: this.S.r(500), width: 200, height: 200, minimized: false, text: 'メモ ' + this.S.r(1000) };
    this.blocks[blockId].comment = cid;
  }

  input(inp, parent) {
    if (inp.lit) return [1, inp.lit];
    if (inp.varref) return [3, [12, inp.varref.name, inp.varref.id], inp.shadow];
    if (inp.reporter) return [3, this.add(inp.reporter, parent, false), inp.shadow];
    if (inp.bool) return [2, this.add(inp.bool, parent, false)];
    if (inp.menu) return [1, this.add({ op: inp.menu.op, fields: { [inp.menu.field[0]]: [inp.menu.field[1], null] } }, parent, false, 0, 0, true)];
    if (inp.shadowBlock) return [1, this.add(inp.shadowBlock, parent, false, 0, 0, true)];
    if (inp.broadcast) return [1, [11, inp.broadcast.name, inp.broadcast.id]];
    if (inp.stack) {
      if (!inp.stack.length) return null;
      return [2, this.stack(inp.stack, parent, false)];
    }
    throw new Error('bad input spec');
  }

  stack(specs, parent, isTop, x, y) {
    let prev = null;
    let first = null;
    for (const spec of specs) {
      const id = this.add(spec, prev === null ? parent : prev, isTop && prev === null, x, y);
      if (prev !== null) this.blocks[prev].next = id;
      else first = id;
      prev = id;
    }
    return first;
  }
}

function exprs(S, tb) {
  const num = (d) => {
    const r = S.r(10);
    if (d >= 2 || r < 4) return { lit: [4, String(S.r(200) - 100)] };
    if (r < 6 && tb.vars.length) return { varref: S.pick(tb.vars), shadow: [4, '0'] };
    if (r < 9)
      return {
        reporter: { op: S.pick(['operator_add', 'operator_subtract', 'operator_multiply', 'operator_divide']), inputs: { NUM1: num(d + 1), NUM2: num(d + 1) } },
        shadow: [4, ''],
      };
    return { reporter: { op: 'operator_random', inputs: { FROM: { lit: [4, '1'] }, TO: { lit: [4, String(S.r(100) + 2)] } } }, shadow: [4, ''] };
  };
  const text = () => (S.r(3) === 0 && tb.vars.length ? { varref: S.pick(tb.vars), shadow: [10, ''] } : { lit: [10, S.pick(['Hello!', 'score', '', 'こんにちは', '42', 'game over'])] });
  const cond = (d) => {
    const r = S.r(6);
    if (d >= 2 || r < 3)
      return { bool: { op: S.pick(['operator_gt', 'operator_lt', 'operator_equals']), inputs: { OPERAND1: S.r(2) && tb.vars.length ? { varref: S.pick(tb.vars), shadow: [10, ''] } : { lit: [10, String(S.r(100))] }, OPERAND2: { lit: [10, String(S.r(100))] } } } };
    if (r < 5) return { bool: { op: S.pick(['operator_and', 'operator_or']), inputs: { OPERAND1: cond(d + 1), OPERAND2: cond(d + 1) } } };
    return { bool: { op: 'sensing_touchingobject', inputs: { TOUCHINGOBJECTMENU: { menu: { op: 'sensing_touchingobjectmenu', field: ['TOUCHINGOBJECTMENU', '_mouse_'] } } } } };
  };
  return { num, text, cond };
}

function stmt(S, tb, E, d) {
  const r = S.r(22);
  const v = () => S.pick(tb.vars);
  if (r < 4) return { op: 'motion_movesteps', inputs: { STEPS: E.num(0) } };
  if (r === 4) return { op: 'motion_turnright', inputs: { DEGREES: E.num(0) } };
  if (r === 5) return { op: 'motion_gotoxy', inputs: { X: E.num(0), Y: E.num(0) } };
  if (r === 6) return { op: 'motion_changexby', inputs: { DX: E.num(0) } };
  if (r === 7 || r === 8) {
    const x = v();
    return { op: 'data_setvariableto', fields: { VARIABLE: [x.name, x.id] }, inputs: { VALUE: S.r(2) ? E.num(0) : E.text() } };
  }
  if (r === 9) {
    const x = v();
    return { op: 'data_changevariableby', fields: { VARIABLE: [x.name, x.id] }, inputs: { VALUE: E.num(0) } };
  }
  if (r === 10) return { op: 'looks_say', inputs: { MESSAGE: E.text() } };
  if (r === 11 && tb.lists.length) {
    const l = S.pick(tb.lists);
    return { op: 'data_addtolist', fields: { LIST: [l.name, l.id] }, inputs: { ITEM: E.text() } };
  }
  if (r === 12) return { op: 'control_wait', inputs: { DURATION: { lit: [5, String(S.r(5) + 1)] } } };
  if (r === 13 && d < 3) return { op: 'control_if', inputs: { CONDITION: E.cond(0), SUBSTACK: { stack: body(S, tb, E, d + 1, 1 + S.r(3)) } } };
  if (r === 14 && d < 3)
    return { op: 'control_if_else', inputs: { CONDITION: E.cond(0), SUBSTACK: { stack: body(S, tb, E, d + 1, 1 + S.r(2)) }, SUBSTACK2: { stack: body(S, tb, E, d + 1, 1 + S.r(2)) } } };
  if (r === 15 && d < 3) return { op: 'control_repeat', inputs: { TIMES: { lit: [6, String(S.r(20) + 1)] }, SUBSTACK: { stack: body(S, tb, E, d + 1, 1 + S.r(3)) } } };
  if (r === 16) return { op: 'event_broadcast', inputs: { BROADCAST_INPUT: { broadcast: S.pick(tb.bcs) } } };
  if (r === 17) return { op: 'motion_goto', inputs: { TO: { menu: { op: 'motion_goto_menu', field: ['TO', S.pick(['_random_', '_mouse_']) ] } } } };
  if (r === 18 && tb.procs.length) {
    const p = S.pick(tb.procs);
    return { op: 'procedures_call', mutation: { tagName: 'mutation', children: [], proccode: p.proccode, argumentids: JSON.stringify([p.argId]), warp: 'false' }, inputs: { [p.argId]: E.text() } };
  }
  return { op: 'motion_movesteps', inputs: { STEPS: E.num(0) } };
}
function body(S, tb, E, d, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(stmt(S, tb, E, d));
  return out;
}

function buildScripts(S, tb, want) {
  const E = exprs(S, tb);
  let y = 0;
  while (tb.count < want) {
    const x = S.r(2000);
    y += 80 + S.r(400);
    const hr = S.r(8);
    let list = body(S, tb, E, 0, 2 + S.r(7));
    if (S.r(5) === 0) list = list.concat([{ op: 'control_forever', inputs: { SUBSTACK: { stack: body(S, tb, E, 1, 1 + S.r(3)) } } }]);
    if (hr < 3) list.unshift({ op: 'event_whenflagclicked' });
    else if (hr === 3) list.unshift({ op: 'event_whenkeypressed', fields: { KEY_OPTION: [S.pick(['space', 'a', 'up arrow']), null] } });
    else if (hr === 4) {
      const bc = S.pick(tb.bcs);
      list.unshift({ op: 'event_whenbroadcastreceived', fields: { BROADCAST_OPTION: [bc.name, bc.id] } });
    } else if (hr === 5) {
      const argId = S.uid();
      const proccode = 'proc' + tb.procs.length + ' %s';
      tb.procs.push({ proccode, argId });
      list.unshift({
        op: 'procedures_definition',
        inputs: {
          custom_block: {
            shadowBlock: {
              op: 'procedures_prototype',
              mutation: { tagName: 'mutation', children: [], proccode, argumentids: JSON.stringify([argId]), argumentnames: JSON.stringify(['x']), argumentdefaults: JSON.stringify(['']), warp: 'false' },
              inputs: { [argId]: { shadowBlock: { op: 'argument_reporter_string_number', fields: { VALUE: ['x', null] } } } },
            },
          },
        },
      });
    } else list.unshift({ op: 'event_whenthisspriteclicked' });
    tb.stack(list, null, true, x, y);
  }
}

function shuffleBlocks(S, blocks) {
  const ids = Object.keys(blocks);
  const tops = ids.filter((id) => blocks[id].topLevel);
  const rest = ids.filter((id) => !blocks[id].topLevel);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = S.r(i + 1);
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  const out = {};
  let t = 0;
  let q = 0;
  while (t < tops.length || q < rest.length) {
    const takeTop = t < tops.length && (q >= rest.length || S.r(rest.length + tops.length) < tops.length);
    const id = takeTop ? tops[t++] : rest[q++];
    out[id] = blocks[id];
  }
  return out;
}

/**
 * @param {{blocks?: number, sprites?: number, seed?: number, shuffle?: boolean, listItems?: number}} opt
 *   blocks: 全体のおおよそのブロック数 / shuffle: ブロック辞書を(トップレベルの相対順を保って)シャッフル
 */
export function makeProject({ blocks = 5000, sprites = 4, seed = 1, shuffle = false, listItems = 200 } = {}) {
  const S = new Synth(seed);
  const gvars = Array.from({ length: 6 }, (_, i) => ({ name: 'グローバル' + i, id: S.uid() }));
  const glists = [{ name: 'データ', id: S.uid() }];
  const bcs = ['go', 'stop', 'next level', 'game over'].map((name) => ({ name, id: S.uid() }));
  const procs = [];
  const per = Math.max(1, Math.floor(blocks / (sprites + 1)));
  const targets = [];
  const monitors = [];

  const mkAssets = (isStage) => ({
    costumes: [{ assetId: S.md5(), name: isStage ? '背景1' : 'コスチューム1', bitmapResolution: 1, dataFormat: 'svg', rotationCenterX: 240, rotationCenterY: 180 }],
    sounds: isStage ? [] : [{ assetId: S.md5(), name: 'ポン', dataFormat: 'wav', format: '', rate: 48000, sampleCount: 1123 }],
  });
  const finishAssets = (a) => {
    for (const c of [...a.costumes, ...a.sounds]) c.md5ext = c.assetId + '.' + c.dataFormat;
    return a;
  };

  for (let ti = 0; ti <= sprites; ti++) {
    const isStage = ti === 0;
    const locals = isStage ? [] : Array.from({ length: 3 }, (_, i) => ({ name: 'ローカル' + ti + '_' + i, id: S.uid() }));
    const llists = isStage ? [] : [{ name: 'リスト' + ti, id: S.uid() }];
    const tb = new TargetBuilder(S, [...gvars, ...locals], [...glists, ...llists], bcs, procs);
    buildScripts(S, tb, per);
    const blks = shuffle ? shuffleBlocks(S, tb.blocks) : tb.blocks;
    const variables = {};
    for (const v of isStage ? gvars : locals) variables[v.id] = [v.name, S.r(3) === 0 ? String(S.r(100)) : S.r(100)];
    const lists = {};
    for (const l of isStage ? glists : llists) {
      lists[l.id] = [l.name, Array.from({ length: isStage ? listItems : 3 }, (_, i) => (i % 5 === 0 ? 'item' + (i % 17) : String(S.r(1000))))];
    }
    const broadcasts = {};
    if (isStage) for (const b of bcs) broadcasts[b.id] = b.name;
    const assets = finishAssets(mkAssets(isStage));
    const t = {
      isStage,
      name: isStage ? 'Stage' : 'スプライト' + ti,
      variables,
      lists,
      broadcasts,
      blocks: blks,
      comments: tb.comments,
      currentCostume: 0,
      costumes: assets.costumes,
      sounds: assets.sounds,
      volume: 100,
      layerOrder: ti,
    };
    if (isStage) Object.assign(t, { tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null });
    else Object.assign(t, { visible: true, x: S.r(200) - 100, y: S.r(200) - 100, size: 100, direction: 90, draggable: false, rotationStyle: 'all around' });
    if (ti === 2) t.comments[S.uid()] = { blockId: null, x: 10, y: 10, width: 200, height: 200, minimized: false, text: 'ワークスペースのコメント' };
    targets.push(t);
    if (isStage && gvars[0]) monitors.push({ id: gvars[0].id, mode: 'default', opcode: 'data_variable', params: { VARIABLE: gvars[0].name }, spriteName: null, value: 0, width: 0, height: 0, x: 5, y: 5, visible: true, sliderMin: 0, sliderMax: 100, isDiscrete: true });
    if (!isStage && ti === 1) monitors.push({ id: locals[0].id, mode: 'large', opcode: 'data_variable', params: { VARIABLE: locals[0].name }, spriteName: t.name, value: 0, width: 0, height: 0, x: 5, y: 40, visible: true, sliderMin: 0, sliderMax: 100, isDiscrete: true });
  }
  monitors.push({ id: 'timer', mode: 'default', opcode: 'sensing_timer', params: {}, spriteName: null, value: 0, width: 0, height: 0, x: 5, y: 80, visible: false, sliderMin: 0, sliderMax: 100, isDiscrete: true });
  return { targets, monitors, extensions: [], meta: { semver: '3.0.0', vm: '0.2.0', agent: 'coroca-synth' } };
}

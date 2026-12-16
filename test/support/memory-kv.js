'use strict';

/**
 * In-memory stand-in for Upstash Redis, used by the tests only.
 * Implements the Redis commands the app uses, with the same result shapes as Upstash's REST API.
 */

const { KvError } = require('../../lib/kv');

function memory() {
  const db = new Map(); // key -> { t: 'str'|'hash'|'zset'|'set'|'list', v, exp }
  function entry(key, type, create) {
    let e = db.get(key);
    if (e && e.exp && e.exp <= Date.now()) {
      db.delete(key);
      e = undefined;
    }
    if (!e) {
      if (!create) return null;
      const init = { str: '', hash: new Map(), zset: new Map(), set: new Set(), list: [] }[type];
      e = { t: type, v: init, exp: 0 };
      db.set(key, e);
    }
    if (e.t !== type) throw new KvError(`WRONGTYPE ${key}`);
    return e;
  }

  const zsorted = (e, rev) =>
    [...e.v].sort((a, b) => (a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) * (rev ? -1 : 1));
  const range = (arr, start, stop) => {
    const n = arr.length;
    let s = Number(start);
    let t = Number(stop);
    if (s < 0) s = Math.max(0, n + s);
    if (t < 0) t = n + t;
    return arr.slice(s, t + 1);
  };
  const withScores = (pairs, flag) =>
    String(flag).toUpperCase() === 'WITHSCORES' ? pairs.flatMap(([m, s]) => [m, String(s)]) : pairs.map(([m]) => m);

  const commands = {
    GET: (k) => entry(k, 'str')?.v ?? null,
    SET: (k, v, ...opts) => {
      const o = opts.map((x) => String(x).toUpperCase());
      if (o.includes('NX') && entry(k, 'str') !== null) return null;
      const e = { t: 'str', v: String(v), exp: 0 };
      const ex = o.indexOf('EX');
      if (ex >= 0) e.exp = Date.now() + Number(opts[ex + 1]) * 1000;
      db.set(k, e);
      return 'OK';
    },
    DEL: (...keys) => keys.reduce((n, k) => n + (db.delete(k) ? 1 : 0), 0),
    PERSIST: (k) => {
      const e = db.get(k);
      if (!e || !e.exp) return 0;
      e.exp = 0;
      return 1;
    },
    EXPIRE: (k, secs) => {
      const e = db.get(k);
      if (!e) return 0;
      e.exp = Date.now() + Number(secs) * 1000;
      return 1;
    },
    TTL: (k) => {
      const e = db.get(k);
      if (!e || (e.exp && e.exp <= Date.now())) return -2;
      return e.exp ? Math.ceil((e.exp - Date.now()) / 1000) : -1;
    },
    HGET: (k, f) => entry(k, 'hash')?.v.get(String(f)) ?? null,
    HSET: (k, ...fv) => {
      const e = entry(k, 'hash', true);
      let added = 0;
      for (let i = 0; i < fv.length; i += 2) {
        if (!e.v.has(String(fv[i]))) added += 1;
        e.v.set(String(fv[i]), String(fv[i + 1]));
      }
      return added;
    },
    HSETNX: (k, f, v) => {
      const e = entry(k, 'hash', true);
      if (e.v.has(String(f))) return 0;
      e.v.set(String(f), String(v));
      return 1;
    },
    HGETALL: (k) => [...(entry(k, 'hash')?.v || [])].flat(),
    HDEL: (k, ...fs_) => {
      const e = entry(k, 'hash');
      return e ? fs_.reduce((n, f) => n + (e.v.delete(String(f)) ? 1 : 0), 0) : 0;
    },
    HLEN: (k) => entry(k, 'hash')?.v.size ?? 0,
    ZADD: (k, ...args) => {
      const flags = new Set();
      while (args.length && /^(NX|XX|CH|GT|LT)$/i.test(args[0])) flags.add(String(args.shift()).toUpperCase());
      const e = entry(k, 'zset', !flags.has('XX'));
      if (!e) return 0;
      let added = 0;
      let changed = 0;
      for (let i = 0; i < args.length; i += 2) {
        const member = String(args[i + 1]);
        const score = Number(args[i]);
        const exists = e.v.has(member);
        if ((flags.has('XX') && !exists) || (flags.has('NX') && exists)) continue;
        if (!exists) added += 1;
        else if (e.v.get(member) !== score) changed += 1;
        e.v.set(member, score);
      }
      return flags.has('CH') ? added + changed : added;
    },
    ZCOUNT: (k, min, max) => {
      const e = entry(k, 'zset');
      if (!e) return 0;
      const bound = (b, isMin) => {
        const t = String(b);
        if (t === '-inf') return [-Infinity, false];
        if (t === '+inf' || t === 'inf') return [Infinity, false];
        return t.startsWith('(') ? [Number(t.slice(1)), true] : [Number(t), false];
      };
      const [lo, loEx] = bound(min, true);
      const [hi, hiEx] = bound(max, false);
      let n = 0;
      for (const v of e.v.values()) if ((loEx ? v > lo : v >= lo) && (hiEx ? v < hi : v <= hi)) n += 1;
      return n;
    },
    ZREM: (k, ...ms) => {
      const e = entry(k, 'zset');
      return e ? ms.reduce((n, m) => n + (e.v.delete(String(m)) ? 1 : 0), 0) : 0;
    },
    ZCARD: (k) => entry(k, 'zset')?.v.size ?? 0,
    ZSCORE: (k, m) => {
      const v = entry(k, 'zset')?.v.get(String(m));
      return v === undefined ? null : String(v);
    },
    ZRANGE: (k, a, b, flag) => {
      const e = entry(k, 'zset');
      return e ? withScores(range(zsorted(e, false), a, b), flag) : [];
    },
    ZREVRANGE: (k, a, b, flag) => {
      const e = entry(k, 'zset');
      return e ? withScores(range(zsorted(e, true), a, b), flag) : [];
    },
    ZREVRANK: (k, m) => {
      const e = entry(k, 'zset');
      if (!e || !e.v.has(String(m))) return null;
      return zsorted(e, true).findIndex(([x]) => x === String(m));
    },
    SADD: (k, ...ms) => {
      const e = entry(k, 'set', true);
      const before = e.v.size;
      ms.forEach((m) => e.v.add(String(m)));
      return e.v.size - before;
    },
    SREM: (k, ...ms) => {
      const e = entry(k, 'set');
      return e ? ms.reduce((n, m) => n + (e.v.delete(String(m)) ? 1 : 0), 0) : 0;
    },
    SMEMBERS: (k) => [...(entry(k, 'set')?.v || [])],
    LPUSH: (k, ...vs) => {
      const e = entry(k, 'list', true);
      vs.forEach((v) => e.v.unshift(String(v)));
      return e.v.length;
    },
    LRANGE: (k, a, b) => {
      const e = entry(k, 'list');
      return e ? range(e.v, a, b) : [];
    },
    LTRIM: (k, a, b) => {
      const e = entry(k, 'list');
      if (e) e.v = range(e.v, a, b);
      return 'OK';
    },
    LREM: (k, count, v) => {
      const e = entry(k, 'list');
      if (!e) return 0;
      const before = e.v.length;
      e.v = e.v.filter((x) => x !== String(v));
      return before - e.v.length;
    },
  };

  return {
    kind: 'memory',
    async exec(cmds) {
      const out = cmds.map(([cmd, ...args]) => {
        const name = String(cmd).toUpperCase();
        const fn = commands[name];
        if (!fn) throw new KvError(`Commande non supportée : ${name}`);
        return fn(...args.map(String));
      });
      return out;
    },
  };
}

module.exports = { memory };

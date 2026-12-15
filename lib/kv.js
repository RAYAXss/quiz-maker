'use strict';

/**
 * Key-value backend speaking a small subset of Redis.
 * exec([[cmd, ...args], ...]) runs a pipeline and resolves to the raw results,
 * in the same shapes Upstash's REST API returns (strings, numbers, flat arrays, null).
 *
 *  - Upstash Redis (production / Vercel): set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN,
 *    or the KV_REST_API_URL + KV_REST_API_TOKEN pair that the Vercel integration injects.
 *  - In-memory (local dev, tests): used when no Redis is configured. Optionally snapshotted to a file.
 */

const fs = require('fs');
const path = require('path');

class KvError extends Error {}

function upstash(url, token) {
  const endpoint = `${url.replace(/\/$/, '')}/pipeline`;
  return {
    kind: 'upstash',
    async exec(cmds) {
      if (!cmds.length) return [];
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(cmds.map((c) => c.map(String))),
      });
      if (!res.ok) throw new KvError(`Redis a répondu ${res.status} : ${(await res.text()).slice(0, 200)}`);
      const out = await res.json();
      return out.map((r, i) => {
        if (r.error) throw new KvError(`Redis ${cmds[i][0]} : ${r.error}`);
        return r.result;
      });
    },
  };
}

function memory(file) {
  const db = new Map(); // key -> { t: 'str'|'hash'|'zset'|'set'|'list', v, exp }
  let saveTimer = null;

  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [k, e] of raw) {
        if (e.t === 'hash' || e.t === 'zset') e.v = new Map(e.v);
        if (e.t === 'set') e.v = new Set(e.v);
        db.set(k, e);
      }
    } catch {
      /* first run */
    }
  }

  function persist() {
    if (!file || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const dump = [...db].map(([k, e]) => [k, { ...e, v: e.v instanceof Map || e.v instanceof Set ? [...e.v] : e.v }]);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(dump));
      fs.renameSync(tmp, file);
    }, 200);
    saveTimer.unref?.();
  }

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

  const WRITES = new Set(['SET', 'DEL', 'EXPIRE', 'PERSIST', 'HSET', 'HSETNX', 'HDEL', 'ZADD', 'ZREM', 'SADD', 'SREM', 'LPUSH', 'LTRIM', 'LREM']);

  return {
    kind: 'memory',
    async exec(cmds) {
      let wrote = false;
      const out = cmds.map(([cmd, ...args]) => {
        const name = String(cmd).toUpperCase();
        const fn = commands[name];
        if (!fn) throw new KvError(`Commande non supportée : ${name}`);
        if (WRITES.has(name)) wrote = true;
        return fn(...args.map(String));
      });
      if (wrote) persist();
      return out;
    },
  };
}

function createKV({ file } = {}) {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) return upstash(url, token);
  if (process.env.VERCEL) {
    // Each serverless instance has its own memory: games would vanish between requests.
    return {
      kind: 'missing',
      async exec() {
        throw new KvError(
          'Base de données non configurée. Sur Vercel : Storage → Upstash Redis → Connect, puis redéployez.'
        );
      },
    };
  }
  return memory(file);
}

/** Flat [k1, v1, k2, v2] -> { k1: v1, ... } */
function pairs(flat) {
  const out = {};
  for (let i = 0; i < (flat || []).length; i += 2) out[flat[i]] = flat[i + 1];
  return out;
}

module.exports = { createKV, memory, upstash, pairs, KvError };

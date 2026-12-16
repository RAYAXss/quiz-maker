'use strict';

/**
 * Storage: Upstash Redis through its REST API (one HTTP request per pipeline).
 * exec([[cmd, ...args], ...]) runs a pipeline and resolves to the raw results.
 *
 * Credentials come from the Vercel Upstash integration (KV_REST_API_URL + KV_REST_API_TOKEN)
 * or from an Upstash console database (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN).
 */

class KvError extends Error {}

function upstash(url, token) {
  const endpoint = `${url.replace(/\/$/, '')}/pipeline`;
  return {
    kind: 'upstash',
    async exec(cmds) {
      if (!cmds.length) return [];
      let res;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(cmds.map((c) => c.map(String))),
        });
      } catch {
        throw new KvError('Upstash Redis injoignable : vérifiez KV_REST_API_URL (ou UPSTASH_REDIS_REST_URL).');
      }
      if (!res.ok) throw new KvError(`Redis a répondu ${res.status} : ${(await res.text()).slice(0, 200)}`);
      const out = await res.json();
      return out.map((r, i) => {
        if (r.error) throw new KvError(`Redis ${cmds[i][0]} : ${r.error}`);
        return r.result;
      });
    },
  };
}

function createKV() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) return upstash(url, token);
  // Serverless instances share no memory: without Redis nothing could work, so say what to do.
  return {
    kind: 'missing',
    async exec() {
      throw new KvError('Base de données non configurée. Sur Vercel : Storage → Upstash Redis → Connect, puis redéployez.');
    },
  };
}

/** Flat [k1, v1, k2, v2] -> { k1: v1, ... } */
function pairs(flat) {
  const out = {};
  for (let i = 0; i < (flat || []).length; i += 2) out[flat[i]] = flat[i + 1];
  return out;
}

module.exports = { createKV, upstash, pairs, KvError };

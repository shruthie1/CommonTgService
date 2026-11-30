/**
 * Redis is an edge (design 9.2): regression specs never reach a real Redis. installMemoryRedis() puts an in-memory
 * client in RedisClient's singleton slot before any call creates the real one. Supported: the string, counter, hash,
 * set, list and TTL commands RedisClient wraps. Any other command rejects loudly (`memory-redis: <cmd> not supported`).
 * Proxies are forced off (PROXY_ENABLED=false) so tg-config never calls the proxy API.
 */
import { RedisClient } from '../../utils/redisClient';

type Val = string | Map<string, string> | Set<string> | string[];

export function installMemoryRedis(): Map<string, Val> {
    process.env.PROXY_ENABLED = 'false';
    process.env.PROXY_HEALTH_CHECK_ENABLED = 'false';
    const data = new Map<string, Val>();
    const ok = <T>(v: T) => Promise.resolve(v);
    const num = (k: string, step: number) => { const n = Number(data.get(k) ?? 0) + step; data.set(k, String(n)); return ok(n); };
    const impl: Record<string, (...a: any[]) => Promise<unknown>> = {
        get: (k) => ok(typeof data.get(k) === 'string' ? data.get(k) : null),
        set: (k, v) => { data.set(k, String(v)); return ok('OK'); },
        setex: (k, _s, v) => { data.set(k, String(v)); return ok('OK'); },
        del: (...keys) => { let n = 0; for (const k of keys.flat()) if (data.delete(k)) n++; return ok(n); },
        exists: (...keys) => ok(keys.flat().filter((k) => data.has(k)).length),
        expire: (k) => ok(data.has(k) ? 1 : 0),
        ttl: (k) => ok(data.has(k) ? -1 : -2),
        incr: (k) => num(k, 1), incrby: (k, s) => num(k, Number(s)), decr: (k) => num(k, -1), decrby: (k, s) => num(k, -Number(s)),
        hset: (k, ...rest) => {
            const h = (data.get(k) as Map<string, string>) ?? new Map<string, string>(); data.set(k, h);
            const pairs = rest.length === 1 && typeof rest[0] === 'object' ? Object.entries(rest[0]) : rest.reduce((a: any[], v, i) => (i % 2 ? a : [...a, [v, rest[i + 1]]]), []);
            for (const [f, v] of pairs) h.set(String(f), String(v));
            return ok(pairs.length);
        },
        hget: (k, f) => ok((data.get(k) as Map<string, string> | undefined)?.get(f) ?? null),
        hgetall: (k) => ok(Object.fromEntries((data.get(k) as Map<string, string> | undefined) ?? [])),
        sadd: (k, ...m) => { const s = (data.get(k) as Set<string>) ?? new Set<string>(); data.set(k, s); const b = s.size; m.flat().forEach((x) => s.add(String(x))); return ok(s.size - b); },
        smembers: (k) => ok([...((data.get(k) as Set<string> | undefined) ?? [])]),
        rpush: (k, ...v) => { const l = (data.get(k) as string[]) ?? []; data.set(k, l); l.push(...v.flat().map(String)); return ok(l.length); },
        lrange: (k, a, b) => { const l = (data.get(k) as string[]) ?? []; return ok(l.slice(a, b === -1 ? undefined : b + 1)); },
        ping: () => ok('PONG'),
        quit: () => ok('OK'),
    };
    const client = new Proxy({ status: 'ready', on: () => client, once: () => client, disconnect: () => undefined } as any, {
        get(target, prop: string) {
            if (prop in target) return target[prop];
            if (prop in impl) return impl[prop];
            if (prop === 'then') return undefined;
            return () => Promise.reject(new Error(`memory-redis: ${prop} not supported`));
        },
    });
    (RedisClient as any).instance = client;
    return data;
}

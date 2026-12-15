import Redis from 'ioredis';
import { createHash } from 'crypto';

// Lazily created — if REDIS_URL isn't set (e.g. a stripped-down local dev setup),
// the blacklist becomes a silent no-op instead of crashing the server. Redis is
// already part of the production stack (docker-compose.prod.yml) for this purpose.
let client: Redis | null = null;
let triedConnecting = false;

function getRedis(): Redis | null {
  if (client) return client;
  if (triedConnecting) return null;
  triedConnecting = true;

  const url = process.env.REDIS_URL;
  if (!url) return null;

  client = new Redis(url, { maxRetriesPerRequest: 1, lazyConnect: false });
  client.on('error', (err) => console.error('Redis connection error:', err.message));
  return client;
}

// Tokens aren't stored verbatim — only their hash — so a Redis-level compromise
// doesn't hand over live session tokens.
function tokenKey(token: string): string {
  return `blacklist:${createHash('sha256').update(token).digest('hex')}`;
}

export async function blacklistToken(token: string, expiresInSeconds: number): Promise<void> {
  const redis = getRedis();
  if (!redis || expiresInSeconds <= 0) return;
  try {
    await redis.set(tokenKey(token), '1', 'EX', expiresInSeconds);
  } catch (err: any) {
    console.error('Failed to blacklist token:', err.message);
  }
}

// Chave/valor JSON com expiração — usado pelo código de acesso por WhatsApp do portal do
// fornecedor. Sem Redis (dev local), cai num Map em memória com a mesma semântica de TTL.
const memoryKv = new Map<string, { value: string; expiresAt: number }>();

export async function kvSetJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  const json = JSON.stringify(value);
  const redis = getRedis();
  if (redis) {
    await redis.set(key, json, 'EX', ttlSeconds);
    return;
  }
  memoryKv.set(key, { value: json, expiresAt: Date.now() + ttlSeconds * 1000 });
}

export async function kvGetJson<T>(key: string): Promise<{ value: T; ttlSeconds: number } | null> {
  const redis = getRedis();
  if (redis) {
    const [json, ttl] = await Promise.all([redis.get(key), redis.ttl(key)]);
    if (!json) return null;
    return { value: JSON.parse(json) as T, ttlSeconds: Math.max(ttl, 1) };
  }
  const hit = memoryKv.get(key);
  if (!hit) return null;
  const left = Math.ceil((hit.expiresAt - Date.now()) / 1000);
  if (left <= 0) { memoryKv.delete(key); return null; }
  return { value: JSON.parse(hit.value) as T, ttlSeconds: left };
}

export async function kvDel(key: string): Promise<void> {
  const redis = getRedis();
  if (redis) { await redis.del(key); return; }
  memoryKv.delete(key);
}

export async function isTokenBlacklisted(token: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  try {
    return (await redis.get(tokenKey(token))) === '1';
  } catch (err: any) {
    console.error('Failed to check token blacklist:', err.message);
    return false; // fail open — a Redis hiccup shouldn't lock everyone out
  }
}

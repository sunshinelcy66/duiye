import { createCipher, sha256 } from './security.mjs';

export class StoreConflict extends Error {
  constructor() { super('store_conflict'); this.code = 'store_conflict'; }
}

function copy(value) {
  return value === undefined ? undefined : structuredClone(value);
}

export class MemoryStore {
  #rows = new Map();

  async get(kind, id) {
    return copy(this.#rows.get(`${kind}:${id}`) || null);
  }

  async insert(row) {
    const key = `${row.kind}:${row.id}`;
    if (this.#rows.has(key)) throw new StoreConflict();
    this.#rows.set(key, copy(row));
    return copy(row);
  }

  async compareAndSwap(row) {
    const key = `${row.kind}:${row.id}`;
    const current = this.#rows.get(key);
    if (!current || current.revision !== row.expectedRevision) throw new StoreConflict();
    const next = {
      id: row.id,
      kind: row.kind,
      revision: row.expectedRevision + 1,
      payload: copy(row.payload),
      updated_at: row.updated_at,
      expires_at: row.expires_at ?? null,
    };
    this.#rows.set(key, next);
    return copy(next);
  }

  async list(kind, limit = 1000) {
    return Array.from(this.#rows.values()).filter(row => row.kind === kind)
      .sort((left, right) => left.updated_at.localeCompare(right.updated_at))
      .slice(0, limit).map(copy);
  }

  async delete(kind, id) {
    this.#rows.delete(`${kind}:${id}`);
    return true;
  }

  // Test/diagnostic access returns only encrypted generic rows.
  async snapshot() {
    return Array.from(this.#rows.values(), copy);
  }
}

// The platform client exposes the reviewed private app schema. No browser token
// or service-role key is accepted here. All writes include kind/id predicates;
// updates additionally fence on revision and return the affected row.
export class SupabaseStore {
  constructor(db) {
    if (!db || typeof db.from !== 'function') throw new Error('database_not_configured');
    this.db = db;
  }

  #table() { return this.db.from('records'); }

  static #unwrap(result) {
    if (result?.error) {
      if (result.error.code === '23505' || result.error.status === 409) throw new StoreConflict();
      const error = new Error('database_unavailable');
      error.code = 'database_unavailable';
      throw error;
    }
    return result?.data ?? null;
  }

  async get(kind, id) {
    const rows = SupabaseStore.#unwrap(await this.#table()
      .select('id,kind,revision,payload,updated_at,expires_at')
      .eq('kind', kind).eq('id', id).limit(1));
    return rows?.[0] || null;
  }

  async insert(row) {
    const record = {
      id: row.id, kind: row.kind, revision: row.revision || 1, payload: row.payload,
      updated_at: row.updated_at, expires_at: row.expires_at ?? null,
    };
    const rows = SupabaseStore.#unwrap(await this.#table().insert(record)
      .select('id,kind,revision,payload,updated_at,expires_at'));
    if (!rows?.length) throw new StoreConflict();
    return rows[0];
  }

  async compareAndSwap(row) {
    const rows = SupabaseStore.#unwrap(await this.#table().update({
      revision: row.expectedRevision + 1,
      payload: row.payload,
      updated_at: row.updated_at,
      expires_at: row.expires_at ?? null,
    }).eq('kind', row.kind).eq('id', row.id).eq('revision', row.expectedRevision)
      .select('id,kind,revision,payload,updated_at,expires_at'));
    if (!rows?.length) throw new StoreConflict();
    return rows[0];
  }

  async list(kind, limit = 1000) {
    return SupabaseStore.#unwrap(await this.#table()
      .select('id,kind,revision,payload,updated_at,expires_at')
      .eq('kind', kind).order('updated_at', { ascending: true }).limit(limit)) || [];
  }

  async delete(kind, id) {
    SupabaseStore.#unwrap(await this.#table().delete().eq('kind', kind).eq('id', id).select('id'));
    return true;
  }
}

export async function createRepository(store, encryptionKey) {
  const cipher = await createCipher(encryptionKey);
  const aad = (kind, id) => `duiye:${kind}:${id}`;
  return {
    store,
    async get(kind, id) {
      const row = await store.get(kind, id);
      if (!row) return null;
      return { ...row, payload: await cipher.decrypt(row.payload, aad(kind, id)) };
    },
    async insert(kind, id, payload, expiresAt, now) {
      const row = {
        kind, id, revision: 1, payload: await cipher.encrypt(payload, aad(kind, id)),
        updated_at: now, expires_at: expiresAt || null,
      };
      const inserted = await store.insert(row);
      return { ...inserted, payload };
    },
    async compareAndSwap(row, payload, now, expiresAt = row.expires_at) {
      const next = {
        kind: row.kind, id: row.id, expectedRevision: row.revision,
        payload: await cipher.encrypt(payload, aad(row.kind, row.id)),
        updated_at: now, expires_at: expiresAt || null,
      };
      const updated = await store.compareAndSwap(next);
      return { ...updated, payload };
    },
    async list(kind, limit = 1000) {
      const rows = await store.list(kind, limit);
      return Promise.all(rows.map(async row => ({ ...row, payload: await cipher.decrypt(row.payload, aad(kind, row.id)) })));
    },
    async delete(kind, id) { return store.delete(kind, id); },
  };
}

// Recovery is deliberately delete-first: restored rows matching a deletion
// manifest are removed before any serving index can be rebuilt.
export function replayDeletionManifest(restoredRows, deletionRows) {
  const deleted = new Set();
  for (const row of deletionRows) {
    const payload = row.payload || row;
    if (payload.targetKind && payload.targetId) deleted.add(`${payload.targetKind}:${payload.targetId}`);
  }
  return restoredRows.filter(row => !deleted.has(`${row.kind}:${row.id}`));
}

export async function enqueueDeletion(repo, { targetKind, targetId, role = null, field = null, targetVersion = null }, now, purgeAt) {
  const id = await sha256(JSON.stringify({ targetKind, targetId, role, field, targetVersion }));
  const existing = await repo.get('deletion', id);
  if (existing) return existing;
  const payload = { targetKind, targetId, role, field, targetVersion, purgeAt, doneAt: null };
  try { return await repo.insert('deletion', id, payload, null, now); }
  catch (error) {
    if (error instanceof StoreConflict || error?.code === 'store_conflict') return repo.get('deletion', id);
    throw error;
  }
}

export async function runDeletionQueue(repo, now, nowMs) {
  const jobs = await repo.list('deletion');
  let completed = 0;
  for (const job of jobs) {
    const data = job.payload;
    if (data.doneAt || Date.parse(data.purgeAt) > nowMs) continue;
    if (data.field) {
      const room = await repo.get(data.targetKind, data.targetId);
      if (room && (!data.targetVersion || room.payload.seats?.[data.role]?.entryVersion === data.targetVersion)) {
        const next = structuredClone(room.payload);
        const seat = next.seats?.[data.role];
        if (seat && data.field === 'entry') { seat.entry = null; seat.analysis = null; }
        if (seat && data.field === 'analysis') seat.analysis = null;
        try { await repo.compareAndSwap(room, next, now); } catch { /* A later cleanup pass can retry. */ }
      }
    } else {
      await repo.delete(data.targetKind, data.targetId);
    }
    const current = await repo.get('deletion', job.id);
    if (current && !current.payload.doneAt) {
      try { await repo.compareAndSwap(current, { ...current.payload, doneAt: now }, now); completed += 1; } catch { /* idempotent retry */ }
    }
  }
  return { completed, pending: jobs.filter(job => !job.payload.doneAt && Date.parse(job.payload.purgeAt) > nowMs).length };
}

export async function cleanupExpiredRooms(repo, now, nowMs) {
  const rooms = await repo.list('room');
  let changed = 0;
  for (const room of rooms) {
    if (Date.parse(room.expires_at) <= nowMs) {
      const [publications, comments, references, credentials] = await Promise.all([
        repo.list('publication'), repo.list('comment'), repo.list('ref'), repo.list('auth'),
      ]);
      const publicationIds = new Set(publications.filter(item => item.payload.roomId === room.id).map(item => item.id));
      for (const comment of comments) {
        if (publicationIds.has(comment.payload.publicationId)) await repo.delete('comment', comment.id);
      }
      for (const publication of publications) {
        if (publicationIds.has(publication.id)) await repo.delete('publication', publication.id);
      }
      for (const reference of references) {
        if (reference.payload.roomId === room.id) await repo.delete('ref', reference.id);
      }
      for (const credential of credentials) {
        if (credential.payload.roomId === room.id) await repo.delete('auth', credential.id);
      }
      await repo.delete('room', room.id);
      changed += 1;
      continue;
    }
    const next = structuredClone(room.payload);
    let dirty = false;
    for (const role of ['A', 'B']) {
      const seat = next.seats[role];
      if (seat.entry && Date.parse(seat.entry.expiresAt) <= nowMs) {
        seat.entry = null;
        if (seat.analysis) seat.analysis = null;
        dirty = true;
      }
      if (seat.analysis?.expiresAt && Date.parse(seat.analysis.expiresAt) <= nowMs) { seat.analysis = null; dirty = true; }
    }
    if (dirty) {
      try { await repo.compareAndSwap(room, next, now); changed += 1; } catch { /* safe to retry */ }
    }
  }
  return { changed };
}

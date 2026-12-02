import {
  createRepository, MemoryStore, StoreConflict, enqueueDeletion,
} from './store.mjs';
import {
  containsSensitiveDetail, containsUnsafeAdvice, emptyPrivateAnalysis, randomPhrase,
  randomToken, safetyRisk, sanitizeSensitiveText, hasUngeneralizableContent,
  sha256, splitSentences, textLength,
} from './security.mjs';
import {
  createQwenAdapter, ModelError, PRIVATE_SYSTEM_PROMPT, JOINT_SYSTEM_PROMPT,
  validateJointReport, validatePrivateAnalysis, validatePublicPayload, validateAction,
} from './model.mjs';

const DAY = 24 * 60 * 60 * 1000;
const ROOM_TTL = 7 * DAY;
const PRIVATE_TTL = DAY;
const INVITE_TTL = 30 * 60 * 1000;
const COOKIE_NAME = 'duiye_session';
const TAGS = new Set(['提前告知', '给出选择', '先确认理解']);
const OUTCOMES = new Set(['helpful', 'adjust', 'no_opportunity', '试过，有用', '试过，要改', '还没机会']);

class HttpError extends Error {
  constructor(code, status, details = {}) { super(code); this.code = code; this.status = status; this.details = details; }
}

const fail = (code, status, details) => { throw new HttpError(code, status, details); };
const iso = milliseconds => new Date(milliseconds).toISOString();
const clone = value => structuredClone(value);
const roleOf = role => role === 'A' || role === 'B' ? role : null;
const otherRole = role => role === 'A' ? 'B' : 'A';

export function normalizePathname(pathname) {
  const match = pathname.match(/^\/(?:functions\/v1\/)?(?:app|app-d[0-9a-f]{32})(\/.*)?$/);
  return match ? (match[1] || '/') : null;
}

function response(data, status = 200, cookie = null) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, private' };
  if (cookie) headers['Set-Cookie'] = cookie;
  return new Response(JSON.stringify(data), { status, headers });
}

function modelStatus(code) {
  return code === 'service_not_configured' ? 503
    : code === 'model_timeout' ? 504
      : ['model_rate_limited', 'model_busy', 'budget_exceeded'].includes(code) ? 429
        : code === 'model_invalid' ? 502 : 503;
}

async function readJson(request, allowed) {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) fail('invalid_input', 400);
  if (!request.body) fail('invalid_input', 400);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) { await reader.cancel(); fail('payload_too_large', 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('invalid_input', 400); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_input', 400);
  for (const key of Object.keys(value)) {
    // Client role/seat values are deliberately ignored, never used for authz.
    if (key === 'role' || key === 'seat') continue;
    if (!allowed.includes(key)) fail('invalid_input', 400);
  }
  return value;
}

function requiredString(value, max, min = 1) {
  if (typeof value !== 'string') fail('invalid_input', 400);
  const result = value.normalize('NFC').trim();
  const length = textLength(result);
  if (length < min || length > max) fail('invalid_input', 400);
  return result;
}

function expectedRevision(body, actual) {
  if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1) fail('invalid_input', 400);
  if (body.expectedRevision !== actual) fail('revision_conflict', 409);
}

function emptySeat(joined = false) {
  return {
    joined, sessionHash: null, recoveryHash: null, confirmed: false,
    entryVersion: 0, entry: null, analysis: null, analysisCorrections: null, analysisClaimCorrections: null, analysisCardDraft: null, card: null,
  };
}

function currentCorrections(seat) {
  return seat.analysisCorrections?.entryVersion === seat.entryVersion
    ? seat.analysisCorrections.removed : [];
}

function currentCardDraft(seat) {
  return seat.analysisCardDraft?.entryVersion === seat.entryVersion
    ? seat.analysisCardDraft.card : null;
}

function currentClaimCorrections(seat) {
  return seat.analysisClaimCorrections?.entryVersion === seat.entryVersion
    ? seat.analysisClaimCorrections.items : [];
}

function stripCorrectionTerms(value, terms) {
  let result = value;
  for (const term of terms) result = result.split(term).join('');
  return result
    .replace(/[、，,]?\s*(?:和|与|及)\s*([。！？!?；;]?)$/u, '$1')
    .replace(/^[和与及、]\s*/u, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([，。！？；：])/gu, '$1')
    .trim();
}

function analysisProjection(analysis, corrections, claimCorrections = []) {
  if (!analysis) return null;
  const removed = new Set(corrections.map(item => item.maybe));
  const claimMap = new Map(claimCorrections.map(item => [item.statement, item]));
  const result = {
    ...analysis,
    feelings: (analysis.feelings || []).filter(item => !removed.has(item.maybe)),
    claims: (analysis.claims || []).flatMap(item => {
      const correction = claimMap.get(item.statement);
      if (!correction) return [item];
      if (correction.action === 'delete' || correction.action === 'skip') return [];
      return [{ ...item, statement: correction.correction, originalStatement: item.statement }];
    }),
  };
  if (result.proposedCard) {
    result.proposedCard = { ...result.proposedCard };
    for (const key of ['event', 'impact', 'need']) {
      result.proposedCard[key] = stripCorrectionTerms(result.proposedCard[key] || '', corrections.flatMap(item => item.terms));
    }
  }
  return result;
}

function publicCard(card) {
  return card ? { id: card.id, owner: card.owner, version: card.version, event: card.event, impact: card.impact, need: card.need } : null;
}

function cardActive(seat) {
  return Boolean(seat.card && !seat.card.revokedAt && seat.card.sourceEntryVersion === seat.entryVersion);
}

function bothCardsActive(room) {
  return room.pairConfirmed && !room.paused && !room.closedAt && cardActive(room.seats.A) && cardActive(room.seats.B);
}

function sharingKey(room) {
  if (!bothCardsActive(room)) return null;
  return [room.sharingEpoch, room.seats.A.card.id, room.seats.A.card.version,
    room.seats.B.card.id, room.seats.B.card.version].join(':');
}

function currentJoint(room) {
  const key = sharingKey(room);
  if (!key || !room.joint || room.joint.inputKey !== key) return null;
  return room.joint;
}

function agreementDto(agreement) {
  if (!agreement) return null;
  const signatures = Object.keys(agreement.signatures || {}).sort();
  return {
    id: agreement.id, version: agreement.version, action: agreement.action,
    signatures, accepts: Object.fromEntries(signatures.map(role => [role, true])),
    state: agreement.effectiveAt ? 'effective' : 'draft', effectiveAt: agreement.effectiveAt || null,
  };
}

function reflectionDto(reflection) {
  return {
    id: reflection.id, from: reflection.from, to: reflection.to,
    author: reflection.from, recipient: reflection.to, text: reflection.text,
    decision: reflection.decision, correction: reflection.correction, status: reflection.status,
    revision: reflection.revision, sourceRevision: reflection.sourceRevision,
  };
}

function publicationSummary(publication) {
  return publication ? {
    id: publication.id, state: publication.state, rehearsal: publication.rehearsal,
    contentHash: publication.contentHash,
    consents: Object.keys(publication.consents || {}).sort(),
  } : null;
}

function privateSafety() {
  return {
    message: '你可以先离开这次复盘，联系信任的人或当地紧急援助。无需向对方解释。',
    canExit: true,
  };
}

function project(roomRow, role, publications = [], serverTime = roomRow.updated_at) {
  const room = roomRow.payload;
  const ownSeat = room.seats[role];
  const otherSeat = room.seats[otherRole(role)];
  const active = bothCardsActive(room);
  const joint = currentJoint(room);
  const ownEntry = ownSeat.entry && Date.parse(ownSeat.entry.expiresAt) > Date.parse(serverTime) ? ownSeat.entry : null;
  const ownAnalysis = (ownSeat.entry && !ownEntry) || (ownSeat.analysis?.expiresAt && Date.parse(ownSeat.analysis.expiresAt) <= Date.parse(serverTime))
    ? null : ownSeat.analysis;
  let state = 'writing';
  if (room.closedAt) state = 'closed';
  else if (room.paused) state = 'paused';
  else if (!room.seats.B.joined || !room.pairConfirmed) state = 'pairing';
  else if (active && room.agreement?.effectiveAt && room.agreement.authKey === sharingKey(room)) state = 'agreement_active';
  else if (active && room.agreement?.authKey === sharingKey(room)) state = 'agreement_draft';
  else if (active) state = 'joint';
  const effectiveAt = room.agreement?.effectiveAt ? Date.parse(room.agreement.effectiveAt) : Date.parse(room.createdAt);
  const checkins = room.closedAt ? [] : (room.checkins || []).filter(item => item.role === role)
    .map(item => ({ id: item.id, outcome: item.outcome, shareOptIn: item.shareOptIn, createdAt: item.createdAt }));
  return {
    roomId: roomRow.id, role, revision: roomRow.revision, state,
    pairConfirmed: room.pairConfirmed, pairPhrase: room.pairConfirmed ? null : room.phrase, paused: room.paused,
    seats: {
      A: { joined: room.seats.A.joined, confirmed: room.seats.A.confirmed, sealed: cardActive(room.seats.A) },
      B: { joined: room.seats.B.joined, confirmed: room.seats.B.confirmed, sealed: cardActive(room.seats.B) },
    },
    own: {
      entryVersion: ownSeat.entryVersion,
      aiConsent: Boolean(ownSeat.entry?.consentAt),
      sanitizedText: ownEntry?.text || null,
      sourceSentences: ownEntry?.sentences.map(item => ({ id: item.id, text: item.text })) || [],
      analysis: ownAnalysis?.state === 'succeeded' ? analysisProjection(ownAnalysis.result, currentCorrections(ownSeat), currentClaimCorrections(ownSeat)) : null,
      analysisCorrections: currentCorrections(ownSeat),
      claimCorrections: currentClaimCorrections(ownSeat),
      analysisState: ownAnalysis?.state || 'idle', analysisError: ownAnalysis?.error || null,
      card: publicCard(ownSeat.card),
      cardDraft: cardActive(ownSeat) ? null : currentCardDraft(ownSeat),
      safety: room.paused && room.pausedBy === role ? privateSafety() : null,
      checkins, checkinDue: !room.closedAt && !room.paused && effectiveAt + DAY <= Date.parse(serverTime),
    },
    other: { card: active ? publicCard(otherSeat.card) : null },
    sharedCheckins: active && !room.closedAt ? (room.checkins || []).filter(item => item.shareOptIn)
      .map(item => ({ role: item.role, outcome: item.outcome, createdAt: item.createdAt })) : [],
    joint: active && joint?.state === 'succeeded' ? joint.result : null,
    jointState: active ? (joint?.state || 'idle') : 'unavailable',
    jointError: active && joint?.state === 'failed' ? joint.error : null,
    reflections: active ? room.reflections.filter(item => item.status !== 'withdrawn').map(reflectionDto) : [],
    agreement: active && room.agreement?.authKey === sharingKey(room) ? agreementDto(room.agreement) : null,
    publication: publicationSummary(publications.find(item => item.roomId === roomRow.id) || null),
    expiresAt: room.expiresAt, serverTime,
  };
}

function validateCardInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_input', 400);
  const allowed = ['event', 'impact', 'need', 'id', 'owner', 'version'];
  if (Object.keys(value).some(key => !allowed.includes(key))) fail('invalid_input', 400);
  const card = {
    event: requiredString(value.event, 240), impact: requiredString(value.impact || '', 240, 0), need: requiredString(value.need, 240),
  };
  if (containsSensitiveDetail(JSON.stringify(card)) || containsUnsafeAdvice(JSON.stringify(card)) || safetyRisk(JSON.stringify(card))) {
    fail('unsafe_card', 422);
  }
  return card;
}

function validateCardDraft(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['event', 'impact', 'need'].includes(key))) fail('invalid_input', 400);
  const card = {
    event: requiredString(value.event, 240, 0),
    impact: requiredString(value.impact, 240, 0),
    need: requiredString(value.need, 240, 0),
  };
  if (containsSensitiveDetail(JSON.stringify(card)) || containsUnsafeAdvice(JSON.stringify(card)) || safetyRisk(JSON.stringify(card))) {
    fail('unsafe_card', 422);
  }
  return card;
}

function privateLeak(candidate, room) {
  const raw = JSON.stringify(candidate);
  for (const role of ['A', 'B']) {
    const seat = room.seats[role];
    const privateStrings = [];
    if (seat.entry?.text) privateStrings.push(...splitSentences(seat.entry.text, role).map(item => item.text));
    if (seat.analysis?.result) {
      const walk = value => {
        if (typeof value === 'string') privateStrings.push(value);
        else if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') Object.values(value).forEach(walk);
      };
      walk(seat.analysis.result);
    }
    if (privateStrings.some(text => textLength(text) >= 4 && raw.includes(text))) return true;
  }
  return false;
}

function validConsents(publication, room) {
  const key = sharingKey(room);
  if (!key || publication.authKey !== key || publication.contentHash.length !== 64) return false;
  return ['A', 'B'].every(role => publication.consents?.[role]?.contentHash === publication.contentHash
    && publication.consents?.[role]?.authKey === key);
}

function commentIsForbidden(body) {
  return containsUnsafeAdvice(body) || safetyRisk(body) || containsSensitiveDetail(body)
    || /(?:站队|支持[ABab方]|对方.{0,6}(?:错|渣)|三观不正|劝分|分手吧)/u.test(body);
}

export function createApplication({
  store = new MemoryStore(), encryptionKey, modelAdapter, env = {}, clock = { now: () => Date.now() },
  production = true, userModeratorIds,
} = {}) {
  const ready = createRepository(store, encryptionKey || env.APP_ENCRYPTION_KEY);
  const adapter = modelAdapter || createQwenAdapter({ env });
  const realPublications = env.REAL_PUBLICATIONS_ENABLED === 'true';
  const realComments = env.REAL_COMMENTS_ENABLED === 'true';
  const moderators = new Set(userModeratorIds || String(env.MODERATOR_USER_IDS || '').split(',').filter(Boolean));
  const roomDailyLimit = Number.parseInt(env.MODEL_ROOM_DAILY_LIMIT || '12', 10);
  const siteDailyLimit = Number.parseInt(env.MODEL_SITE_DAILY_BUDGET || '200', 10);
  const maxConcurrency = Number.parseInt(env.MODEL_MAX_CONCURRENCY || '4', 10);
  const timeoutMs = Number.parseInt(env.MODEL_TIMEOUT_MS || '20000', 10);
  let activeModels = 0;

  const nowMs = () => Number(clock.now());
  const now = () => iso(nowMs());
  const cookie = token => `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${production ? '; Secure' : ''}`;

  async function authIndex(token, type, allowExpired = false) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) fail('not_found', 404);
    const hash = await sha256(token);
    const index = await (await ready).get('auth', hash);
    if (!index || index.payload.type !== type) fail('not_found', 404);
    if (!allowExpired && index.payload.expiresAt && Date.parse(index.payload.expiresAt) <= nowMs()) fail('not_found', 404);
    return { hash, index };
  }

  async function insertAuth(hash, payload, expiresAt) {
    return (await ready).insert('auth', hash, payload, expiresAt, now());
  }

  async function authorized(request, roomId, allowClosed = true) {
    const cookieHeader = request.headers.get('cookie') || '';
    let token = null;
    for (const part of cookieHeader.split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === COOKIE_NAME) token = rest.join('=');
    }
    if (!token) fail('not_found', 404);
    const { index, hash: sessionHash } = await authIndex(token, 'session', true);
    if (index.payload.roomId !== roomId) fail('not_found', 404);
    const room = await (await ready).get('room', roomId);
    if (!room) fail('not_found', 404);
    const role = roleOf(index.payload.role);
    if (!role || room.payload.seats[role].sessionHash !== sessionHash) fail('not_found', 404);
    if (Date.parse(room.payload.expiresAt) <= nowMs()) fail('room_expired', 410);
    if (room.payload.closedAt && !allowClosed) fail('not_found', 404);
    return { room, role, sessionHash };
  }

  async function optionalMember(request, roomId) {
    try { return await authorized(request, roomId); } catch { return null; }
  }

  async function save(room, next) {
    return (await ready).compareAndSwap(room, next, now());
  }

  function invalidateShared(room) {
    room.sharingEpoch += 1;
    room.joint = null;
    if (room.agreement) {
      room.agreement.signatures = {};
      room.agreement.effectiveAt = null;
    }
  }

  function requireActiveRoom(auth) {
    if (auth.room.payload.closedAt) fail('not_found', 404);
    if (!auth.room.payload.pairConfirmed) fail('pair_not_confirmed', 409);
    return auth;
  }

  function requireCards(auth) {
    requireActiveRoom(auth);
    if (auth.room.payload.paused) fail('room_paused', 409);
    if (!bothCardsActive(auth.room.payload)) fail('cards_not_ready', 409);
  }

  async function consumeRoomAttempt(roomId) {
    const repo = await ready;
    const day = now().slice(0, 10);
    for (let tries = 0; tries < 4; tries += 1) {
      const room = await repo.get('room', roomId);
      if (!room || room.payload.closedAt || Date.parse(room.payload.expiresAt) <= nowMs()) fail('not_found', 404);
      const usage = room.payload.usage?.day === day ? room.payload.usage : { day, count: 0 };
      if (usage.count >= roomDailyLimit) fail('budget_exceeded', 429);
      const next = clone(room.payload);
      next.usage = { day, count: usage.count + 1 };
      try { await save(room, next); return; } catch (error) { if (!(error instanceof StoreConflict)) throw error; }
    }
    fail('revision_conflict', 409);
  }

  async function consumeSiteAttempt() {
    const repo = await ready;
    const day = now().slice(0, 10);
    for (let tries = 0; tries < 5; tries += 1) {
      const current = await repo.get('budget', day);
      if (current) {
        if (current.payload.count >= siteDailyLimit) fail('budget_exceeded', 429);
        try { await save(current, { count: current.payload.count + 1 }); return; }
        catch (error) { if (!(error instanceof StoreConflict)) throw error; }
      } else {
        if (siteDailyLimit < 1) fail('budget_exceeded', 429);
        try { await repo.insert('budget', day, { count: 1 }, iso(nowMs() + 2 * DAY), now()); return; }
        catch (error) { if (!(error instanceof StoreConflict)) throw error; }
      }
    }
    fail('budget_exceeded', 429);
  }

  async function modelCall({ system, input }) {
    await consumeSiteAttempt();
    if (activeModels >= maxConcurrency) fail('model_busy', 429);
    activeModels += 1;
    try { return await adapter.complete({ system, input, timeoutMs, model: env.QWEN_MODEL || 'qwen-plus' }); }
    finally { activeModels -= 1; }
  }

  function parseJson(raw) {
    if (typeof raw !== 'string') throw new ModelError('model_invalid', true);
    try { return JSON.parse(raw); } catch { throw new ModelError('model_invalid', true); }
  }

  async function markPrivateFailed(roomId, role, runKey, code) {
    const repo = await ready;
    const room = await repo.get('room', roomId);
    if (!room || room.payload.seats[role].analysis?.runKey !== runKey) return;
    const next = clone(room.payload);
    next.seats[role].analysis = {
      ...next.seats[role].analysis, state: 'failed', error: code, result: null,
    };
    try { await save(room, next); } catch { /* The caller still receives a safe error. */ }
  }

  async function runPrivate(roomId, role, runKey) {
    let room = await (await ready).get('room', roomId);
    const initialSeat = room?.payload.seats[role];
    if (!room || !initialSeat?.entry || initialSeat.analysis?.runKey !== runKey) fail('not_found', 404);
    const input = { sentences: initialSeat.entry.sentences };
    let lastError;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await consumeRoomAttempt(roomId);
        const raw = await modelCall({
          system: PRIVATE_SYSTEM_PROMPT + (attempt === 2 ? '\n上次输出格式或引用无效，请仅修正格式和引用，不添加事实。' : ''),
          input: attempt === 2 ? { ...input, formatRepair: true } : input,
        });
        const result = validatePrivateAnalysis(parseJson(raw), new Set(input.sentences.map(item => item.id)));
        room = await (await ready).get('room', roomId);
        const seat = room?.payload.seats[role];
        if (!room || room.payload.paused || !seat?.entry || seat.entry.version !== initialSeat.entry.version
          || seat.analysis?.runKey !== runKey || Date.parse(seat.entry.expiresAt) <= nowMs()) {
          fail('not_found', 404);
        }
        const next = clone(room.payload);
        next.seats[role].analysis = {
          state: 'succeeded', runKey, entryVersion: seat.entry.version, result,
          expiresAt: iso(nowMs() + PRIVATE_TTL),
        };
        await save(room, next);
        return result;
      } catch (error) {
        if (error instanceof HttpError) {
          if (['budget_exceeded', 'model_busy'].includes(error.code)) {
            await markPrivateFailed(roomId, role, runKey, error.code);
            fail(error.code, error.status, { template: emptyPrivateAnalysis() });
          }
          throw error;
        }
        lastError = error instanceof ModelError ? error : new ModelError('model_unavailable');
        if (!lastError.retryableFormat || attempt === 2) break;
      }
    }
    await markPrivateFailed(roomId, role, runKey, lastError.code);
    fail(lastError.code, modelStatus(lastError.code), { template: emptyPrivateAnalysis() });
  }

  async function markJointFailed(roomId, runKey, code) {
    const room = await (await ready).get('room', roomId);
    if (!room || room.payload.joint?.runKey !== runKey) return;
    const next = clone(room.payload);
    next.joint = { ...next.joint, state: 'failed', error: code, result: null };
    try { await save(room, next); } catch { /* Safe failure remains retryable. */ }
  }

  async function runJoint(roomId, runKey) {
    let room = await (await ready).get('room', roomId);
    if (!room || room.payload.joint?.runKey !== runKey || !bothCardsActive(room.payload)) return { state: 'cancelled' };
    const joint = room.payload.joint;
    const cards = [publicCard(room.payload.seats.A.card), publicCard(room.payload.seats.B.card)];
    let lastError;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await consumeRoomAttempt(roomId);
        const raw = await modelCall({
          system: JOINT_SYSTEM_PROMPT + (attempt === 2 ? '\n上次输出格式或引用无效，请仅返回契约 JSON。' : ''),
          input: attempt === 2 ? { cards, formatRepair: true } : { cards },
        });
        const result = validateJointReport(parseJson(raw), new Set(cards.map(card => card.id)));
        room = await (await ready).get('room', roomId);
        if (!room || room.payload.paused || room.payload.closedAt || room.payload.joint?.runKey !== runKey
          || sharingKey(room.payload) !== joint.inputKey || Date.parse(room.payload.expiresAt) <= nowMs()) {
          return { state: 'cancelled' };
        }
        const next = clone(room.payload);
        next.joint = { ...next.joint, state: 'succeeded', result, error: null };
        await save(room, next);
        return { state: 'succeeded' };
      } catch (error) {
        if (error instanceof HttpError) {
          if (['budget_exceeded', 'model_busy'].includes(error.code)) {
            await markJointFailed(roomId, runKey, error.code);
            return { state: 'failed', error: error.code };
          }
          if (error.status === 404 || error.status === 410) return { state: 'cancelled' };
          throw error;
        }
        lastError = error instanceof ModelError ? error : new ModelError('model_unavailable');
        if (!lastError.retryableFormat || attempt === 2) break;
      }
    }
    await markJointFailed(roomId, runKey, lastError.code);
    return { state: 'failed', error: lastError.code };
  }

  async function roomPublications(roomId) {
    const publications = await (await ready).list('publication');
    return publications.map(row => ({ ...row.payload, revision: row.revision, row })).filter(item => item.roomId === roomId);
  }

  async function latestStatus(auth) {
    const publications = await roomPublications(auth.room.id);
    return project(auth.room, auth.role, publications, now());
  }

  async function createRoom(request) {
    const body = await readJson(request, ['accepted']);
    if (body.accepted !== true) fail('consent_required', 400);
    const repo = await ready;
    const created = nowMs();
    const roomId = crypto.randomUUID();
    const sessionToken = randomToken();
    const inviteToken = randomToken();
    const recoveryToken = randomToken();
    const [sessionHash, inviteHash, recoveryHash] = await Promise.all([sha256(sessionToken), sha256(inviteToken), sha256(recoveryToken)]);
    const expiresAt = iso(created + ROOM_TTL);
    const room = {
      createdAt: iso(created), expiresAt, closedAt: null, paused: false, pausedBy: null,
      pairConfirmed: false, phrase: randomPhrase(), inviteHash, sharingEpoch: 0,
      seats: { A: emptySeat(true), B: emptySeat(false) },
      joint: null, reflections: [], agreement: null, checkins: [], usage: { day: now().slice(0, 10), count: 0 },
    };
    room.seats.A.sessionHash = sessionHash;
    room.seats.A.recoveryHash = recoveryHash;
    await repo.insert('room', roomId, room, expiresAt, now());
    await insertAuth(sessionHash, { type: 'session', roomId, role: 'A', expiresAt }, expiresAt);
    await insertAuth(inviteHash, { type: 'invite', roomId, role: 'B', expiresAt: iso(created + INVITE_TTL) }, iso(created + INVITE_TTL));
    await insertAuth(recoveryHash, { type: 'recovery', roomId, role: 'A', expiresAt }, expiresAt);
    return response({
      roomId, role: 'A', inviteToken, recoveryToken, phrase: room.phrase, expiresAt,
    }, 201, cookie(sessionToken));
  }

  async function joinRoom(request) {
    const body = await readJson(request, ['token']);
    const { hash, index } = await authIndex(requiredString(body.token, 100), 'invite');
    const repo = await ready;
    const room = await repo.get('room', index.payload.roomId);
    if (!room || room.payload.inviteHash !== hash || room.payload.seats.B.joined || room.payload.closedAt
      || Date.parse(room.payload.expiresAt) <= nowMs()) fail('not_found', 404);
    const sessionToken = randomToken();
    const recoveryToken = randomToken();
    const [sessionHash, recoveryHash] = await Promise.all([sha256(sessionToken), sha256(recoveryToken)]);
    const expiresAt = room.payload.expiresAt;
    await insertAuth(sessionHash, { type: 'session', roomId: room.id, role: 'B', expiresAt }, expiresAt);
    await insertAuth(recoveryHash, { type: 'recovery', roomId: room.id, role: 'B', expiresAt }, expiresAt);
    const next = clone(room.payload);
    next.inviteHash = null;
    next.seats.B = { ...emptySeat(true), sessionHash, recoveryHash };
    try { await save(room, next); }
    catch (error) {
      await repo.delete('auth', sessionHash); await repo.delete('auth', recoveryHash); throw error;
    }
    await repo.delete('auth', hash);
    return response({ roomId: room.id, role: 'B', recoveryToken, phrase: room.payload.phrase }, 200, cookie(sessionToken));
  }

  async function renewInvite(request, roomId) {
    await readJson(request, []);
    const auth = await authorized(request, roomId, false);
    if (auth.role !== 'A' || auth.room.payload.seats.B.joined) fail('not_found', 404);
    const token = randomToken();
    const hash = await sha256(token);
    const expiresAt = iso(nowMs() + INVITE_TTL);
    await insertAuth(hash, { type: 'invite', roomId, role: 'B', expiresAt }, expiresAt);
    const next = clone(auth.room.payload);
    const oldHash = next.inviteHash;
    next.inviteHash = hash;
    try { await save(auth.room, next); }
    catch (error) { await (await ready).delete('auth', hash); throw error; }
    if (oldHash) await (await ready).delete('auth', oldHash);
    return response({ inviteToken: token, expiresAt });
  }

  async function confirmPair(request, roomId) {
    const body = await readJson(request, ['phrase']);
    const phrase = requiredString(body.phrase, 40);
    const auth = await authorized(request, roomId, false);
    if (phrase !== auth.room.payload.phrase || !auth.room.payload.seats.B.joined) fail('pair_confirmation_failed', 409);
    if (auth.room.payload.seats[auth.role].confirmed) return response({ pairConfirmed: auth.room.payload.pairConfirmed, revision: auth.room.revision });
    const next = clone(auth.room.payload);
    next.seats[auth.role].confirmed = true;
    next.pairConfirmed = next.seats.A.confirmed && next.seats.B.confirmed;
    const saved = await save(auth.room, next);
    return response({ pairConfirmed: saved.payload.pairConfirmed, revision: saved.revision });
  }

  async function recoverSession(request) {
    const body = await readJson(request, ['recoveryToken']);
    const { hash, index } = await authIndex(requiredString(body.recoveryToken, 100), 'recovery');
    const repo = await ready;
    const room = await repo.get('room', index.payload.roomId);
    const role = roleOf(index.payload.role);
    if (!room || !role || room.payload.seats[role].recoveryHash !== hash || Date.parse(room.payload.expiresAt) <= nowMs()) fail('not_found', 404);
    const sessionToken = randomToken();
    const recoveryToken = randomToken();
    const [sessionHash, recoveryHash] = await Promise.all([sha256(sessionToken), sha256(recoveryToken)]);
    const expiresAt = room.payload.expiresAt;
    await insertAuth(sessionHash, { type: 'session', roomId: room.id, role, expiresAt }, expiresAt);
    await insertAuth(recoveryHash, { type: 'recovery', roomId: room.id, role, expiresAt }, expiresAt);
    const next = clone(room.payload);
    const oldSession = next.seats[role].sessionHash;
    next.seats[role].sessionHash = sessionHash;
    next.seats[role].recoveryHash = recoveryHash;
    try { await save(room, next); }
    catch (error) { await repo.delete('auth', sessionHash); await repo.delete('auth', recoveryHash); throw error; }
    await repo.delete('auth', hash);
    if (oldSession) await repo.delete('auth', oldSession);
    return response({ roomId: room.id, role, recoveryToken, phrase: room.payload.phrase }, 200, cookie(sessionToken));
  }

  async function putEntry(request, roomId) {
    const body = await readJson(request, ['sanitizedText', 'version', 'consent', 'expectedRevision']);
    if (typeof body.sanitizedText !== 'string' || !Number.isInteger(body.version) || body.version < 1 || typeof body.consent !== 'boolean') fail('invalid_input', 400);
    const auth = await authorized(request, roomId, false);
    if (auth.room.payload.paused && body.sanitizedText) {
      // A new entry may resume only after an explicit safety acknowledgement is absent;
      // keeping paused is safer than silently restarting shared suggestions.
    }
    const text = sanitizeSensitiveText(body.sanitizedText);
    if (textLength(text) < 1 || textLength(text) > 1200) fail('invalid_text_length', 400);
    if (hasUngeneralizableContent(text)) fail('sensitive_content', 422);
    const seat = auth.room.payload.seats[auth.role];
    if (seat.entry?.version === body.version && seat.entry.text === text) return response(await latestStatus(auth));
    expectedRevision(body, auth.room.revision);
    if (body.version !== seat.entryVersion + 1) fail('version_conflict', 409);
    const next = clone(auth.room.payload);
    const nextSeat = next.seats[auth.role];
    nextSeat.entryVersion = body.version;
    nextSeat.entry = {
      text, version: body.version, sentences: splitSentences(text, auth.role),
      consentAt: body.consent ? now() : null, expiresAt: iso(nowMs() + PRIVATE_TTL),
    };
    nextSeat.analysis = null;
    nextSeat.analysisCorrections = null;
    nextSeat.analysisClaimCorrections = null;
    nextSeat.analysisCardDraft = null;
    nextSeat.card = null;
    invalidateShared(next);
    if (safetyRisk(text)) { next.paused = true; next.pausedBy = auth.role; }
    const saved = await save(auth.room, next);
    const freshAuth = { room: saved, role: auth.role };
    return response(await latestStatus(freshAuth));
  }

  async function deleteEntry(request, roomId, expectedBody = null) {
    const auth = await authorized(request, roomId, false);
    if (expectedBody) expectedRevision(expectedBody, auth.room.revision);
    const seat = auth.room.payload.seats[auth.role];
    if (!seat.entry && !seat.analysis && !seat.card) return response(await latestStatus(auth));
    const next = clone(auth.room.payload);
    const nextSeat = next.seats[auth.role];
    nextSeat.entryVersion += 1;
    nextSeat.entry = null; nextSeat.analysis = null; nextSeat.analysisCorrections = null; nextSeat.analysisClaimCorrections = null; nextSeat.analysisCardDraft = null; nextSeat.card = null;
    invalidateShared(next);
    const saved = await save(auth.room, next);
    await enqueueDeletion(await ready, {
      targetKind: 'room', targetId: roomId, role: auth.role, field: 'entry', targetVersion: nextSeat.entryVersion,
    }, now(), iso(nowMs() + DAY));
    return response(await latestStatus({ room: saved, role: auth.role }));
  }

  async function analyze(request, roomId) {
    await readJson(request, []);
    const auth = requireActiveRoom(await authorized(request, roomId, false));
    if (auth.room.payload.paused) fail('room_paused', 409, { safety: auth.role === auth.room.payload.pausedBy ? privateSafety() : undefined });
    const seat = auth.room.payload.seats[auth.role];
    if (!seat.entry || Date.parse(seat.entry.expiresAt) <= nowMs()) fail('entry_not_found', 404);
    if (!seat.entry.consentAt) fail('consent_required', 403);
    if (seat.analysis?.state === 'succeeded' && seat.analysis.entryVersion === seat.entry.version) {
      const corrections = currentCorrections(seat);
      const claimCorrections = currentClaimCorrections(seat);
      return response({ analysis: analysisProjection(seat.analysis.result, corrections, claimCorrections), corrections, claimCorrections, state: 'succeeded' });
    }
    if (adapter.configured === false) fail('service_not_configured', 503, { template: emptyPrivateAnalysis() });
    const runKey = await sha256(`private:${roomId}:${auth.role}:${seat.entry.version}`);
    const next = clone(auth.room.payload);
    next.seats[auth.role].analysis = { state: 'running', runKey, entryVersion: seat.entry.version, result: null };
    const saved = await save(auth.room, next);
    const result = await runPrivate(roomId, auth.role, runKey);
    const corrections = currentCorrections(seat);
    const claimCorrections = currentClaimCorrections(seat);
    return response({ analysis: analysisProjection(result, corrections, claimCorrections), corrections, claimCorrections, state: 'succeeded', revision: saved.revision });
  }

  async function getAnalysis(request, roomId) {
    const auth = requireActiveRoom(await authorized(request, roomId));
    const analysis = auth.room.payload.seats[auth.role].analysis;
    if (analysis?.expiresAt && Date.parse(analysis.expiresAt) <= nowMs()) {
      return response({ analysis: null, state: 'expired', template: emptyPrivateAnalysis() });
    }
    const corrections = currentCorrections(auth.room.payload.seats[auth.role]);
    const claimCorrections = currentClaimCorrections(auth.room.payload.seats[auth.role]);
    return response({
      analysis: analysis?.state === 'succeeded' ? analysisProjection(analysis.result, corrections, claimCorrections) : null,
      corrections, claimCorrections,
      state: analysis?.state || 'idle', error: analysis?.error || null, template: emptyPrivateAnalysis(),
    });
  }

  async function correctAnalysis(request, roomId) {
    const body = await readJson(request, ['entryVersion', 'removedFeelings', 'claimCorrections', 'cardDraft', 'expectedRevision']);
    const auth = requireActiveRoom(await authorized(request, roomId, false));
    if (auth.room.payload.paused) fail('room_paused', 409);
    const seat = auth.room.payload.seats[auth.role];
    if (!Number.isInteger(body.entryVersion) || body.entryVersion !== seat.entryVersion) fail('version_conflict', 409);
    if (seat.analysis?.state !== 'succeeded' || seat.analysis.entryVersion !== seat.entryVersion) fail('analysis_not_ready', 409);
    if (cardActive(seat)) fail('card_sealed', 409);
    expectedRevision(body, auth.room.revision);
    if (!Array.isArray(body.removedFeelings) || body.removedFeelings.length > 20) fail('invalid_correction', 422);
    const feelings = seat.analysis.result.feelings || [];
    const seen = new Set();
    const removed = body.removedFeelings.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).some(key => !['maybe', 'terms'].includes(key))) fail('invalid_correction', 422);
      const maybe = requiredString(item.maybe, 240);
      const feeling = feelings.find(candidate => candidate.maybe === maybe);
      if (!feeling || seen.has(maybe) || !Array.isArray(item.terms) || item.terms.length < 1 || item.terms.length > 8) fail('invalid_correction', 422);
      seen.add(maybe);
      const terms = [...new Set(item.terms.map(term => requiredString(term, 24)))];
      if (terms.some(term => !feeling.maybe.includes(term) && !feeling.check.includes(term))) fail('invalid_correction', 422);
      return { maybe, terms };
    });
    const existing = currentCorrections(seat);
    const claims = seat.analysis.result.claims || [];
    if (body.claimCorrections !== undefined && (!Array.isArray(body.claimCorrections) || body.claimCorrections.length > 20)) fail('invalid_correction', 422);
    const claimCorrections = (body.claimCorrections || currentClaimCorrections(seat)).map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).some(key => !['statement', 'action', 'correction'].includes(key))) fail('invalid_correction', 422);
      const statement = requiredString(item.statement, 240);
      if (!claims.some(claim => claim.statement === statement) || !['edit', 'delete', 'skip'].includes(item.action)) fail('invalid_correction', 422);
      if (item.action === 'edit') return { statement, action: item.action, correction: requiredString(item.correction, 240) };
      return { statement, action: item.action };
    });
    const cardDraft = body.cardDraft === undefined ? currentCardDraft(seat) : validateCardDraft(body.cardDraft);
    if (JSON.stringify(existing) === JSON.stringify(removed)
      && JSON.stringify(currentClaimCorrections(seat)) === JSON.stringify(claimCorrections)
      && JSON.stringify(currentCardDraft(seat)) === JSON.stringify(cardDraft)) {
      return response({ analysis: analysisProjection(seat.analysis.result, existing, claimCorrections), corrections: existing, claimCorrections, cardDraft, revision: auth.room.revision });
    }
    const next = clone(auth.room.payload);
    next.seats[auth.role].analysisCorrections = { entryVersion: seat.entryVersion, removed };
    next.seats[auth.role].analysisClaimCorrections = { entryVersion: seat.entryVersion, items: claimCorrections };
    next.seats[auth.role].analysisCardDraft = { entryVersion: seat.entryVersion, card: cardDraft };
    const saved = await save(auth.room, next);
    return response({ analysis: analysisProjection(seat.analysis.result, removed, claimCorrections), corrections: removed, claimCorrections, cardDraft, revision: saved.revision });
  }

  async function seal(request, roomId) {
    const body = await readJson(request, ['card', 'expectedRevision']);
    const cardInput = validateCardInput(body.card);
    const auth = requireActiveRoom(await authorized(request, roomId, false));
    if (auth.room.payload.paused) fail('room_paused', 409);
    const seat = auth.room.payload.seats[auth.role];
    if (cardActive(seat) && seat.card.event === cardInput.event && seat.card.impact === cardInput.impact
      && seat.card.need === cardInput.need && seat.card.sourceEntryVersion === seat.entryVersion) {
      return response({ sealed: true, revision: auth.room.revision, jointState: currentJoint(auth.room.payload)?.state || 'idle' });
    }
    expectedRevision(body, auth.room.revision);
    const next = clone(auth.room.payload);
    const nextSeat = next.seats[auth.role];
    nextSeat.card = {
      ...cardInput, id: seat.card?.id || crypto.randomUUID(), owner: auth.role,
      version: (seat.card?.version || 0) + 1, sourceEntryVersion: seat.entryVersion, sealedAt: now(), revokedAt: null,
    };
    invalidateShared(next);
    const saved = await save(auth.room, next);
    let jointResult = { state: 'idle' };
    if (bothCardsActive(saved.payload)) {
      const key = sharingKey(saved.payload);
      const runKey = await sha256(`joint:${roomId}:${key}`);
      const running = clone(saved.payload);
      running.joint = { state: 'running', runKey, inputKey: key, result: null, error: null };
      const started = await save(saved, running);
      jointResult = await runJoint(roomId, runKey);
      return response({ sealed: true, revision: started.revision, jointState: jointResult.state, error: jointResult.error || null });
    }
    return response({ sealed: true, revision: saved.revision, jointState: 'idle' });
  }

  async function retryJoint(request, roomId) {
    await readJson(request, []);
    const auth = await authorized(request, roomId, false);
    requireCards(auth);
    const existing = currentJoint(auth.room.payload);
    if (existing?.state === 'running' || existing?.state === 'succeeded') return response({ jointState: existing.state });
    if (adapter.configured === false) fail('service_not_configured', 503);
    const key = sharingKey(auth.room.payload);
    const runKey = await sha256(`joint:${roomId}:${key}:${auth.room.revision}`);
    const next = clone(auth.room.payload);
    next.joint = { state: 'running', runKey, inputKey: key, result: null, error: null };
    await save(auth.room, next);
    const result = await runJoint(roomId, runKey);
    return response({ jointState: result.state, error: result.error || null });
  }

  async function getJoint(request, roomId) {
    const auth = await authorized(request, roomId);
    const joint = currentJoint(auth.room.payload);
    const active = bothCardsActive(auth.room.payload);
    return response({
      roomId, revision: auth.room.revision, state: active ? (joint?.state || 'idle') : 'unavailable',
      joint: active && joint?.state === 'succeeded' ? joint.result : null,
      cards: active ? { A: publicCard(auth.room.payload.seats.A.card), B: publicCard(auth.room.payload.seats.B.card) } : null,
      error: active && joint?.state === 'failed' ? joint.error : null,
    });
  }

  async function createReflection(request, roomId) {
    const body = await readJson(request, ['text', 'sourceRevision']);
    const text = requiredString(body.text, 500);
    const auth = await authorized(request, roomId, false);
    requireCards(auth);
    if (!Number.isInteger(body.sourceRevision) || body.sourceRevision !== auth.room.revision) fail('revision_conflict', 409);
    if (containsUnsafeAdvice(text)) fail('unsafe_reflection', 422);
    const next = clone(auth.room.payload);
    if (safetyRisk(text)) {
      next.paused = true; next.pausedBy = auth.role; invalidateShared(next);
      const saved = await save(auth.room, next);
      return response({ paused: true, safety: privateSafety(), revision: saved.revision });
    }
    const reflection = {
      id: crypto.randomUUID(), from: auth.role, to: otherRole(auth.role), text,
      sourceRevision: auth.room.revision, status: 'sent', decision: null, correction: null, revision: 1,
    };
    next.reflections.push(reflection);
    const saved = await save(auth.room, next);
    await (await ready).insert('ref', reflection.id, { type: 'reflection', roomId }, auth.room.payload.expiresAt, now());
    return response({ reflection: reflectionDto(reflection), revision: saved.revision }, 201);
  }

  async function patchReflection(request, reflectionId) {
    const body = await readJson(request, ['decision', 'correction', 'revision']);
    if (!['accept', 'correct', 'skip', 'reject', '接近我的意思', '我想换个说法', '先跳过'].includes(body.decision)) fail('invalid_input', 400);
    const correction = body.decision === 'correct' || body.decision === '我想换个说法'
      ? requiredString(body.correction, 500) : (body.correction === undefined ? null : requiredString(body.correction, 500, 0));
    const link = await (await ready).get('ref', reflectionId);
    if (!link || link.payload.type !== 'reflection') fail('not_found', 404);
    const auth = await authorized(request, link.payload.roomId, false);
    requireCards(auth);
    const reflection = auth.room.payload.reflections.find(item => item.id === reflectionId);
    if (!reflection || reflection.status === 'withdrawn' || reflection.to !== auth.role) fail('not_found', 404);
    if (body.revision !== undefined && (!Number.isInteger(body.revision) || body.revision !== reflection.revision)) fail('revision_conflict', 409);
    if (reflection.decision === body.decision && reflection.correction === correction) return response({ reflection: reflectionDto(reflection) });
    const next = clone(auth.room.payload);
    const target = next.reflections.find(item => item.id === reflectionId);
    target.decision = body.decision;
    target.correction = correction;
    target.revision += 1;
    target.status = ['correct', '我想换个说法'].includes(body.decision) ? 'corrected' : 'closed';
    await save(auth.room, next);
    return response({ reflection: reflectionDto(target) });
  }

  async function putAgreement(request, roomId) {
    const body = await readJson(request, ['action', 'expectedRevision']);
    let action;
    try { action = validateAction(body.action); } catch { fail('invalid_input', 400); }
    const auth = await authorized(request, roomId, false);
    requireCards(auth);
    if (auth.room.payload.agreement && JSON.stringify(auth.room.payload.agreement.action) === JSON.stringify(action)
      && auth.room.payload.agreement.authKey === sharingKey(auth.room.payload)) {
      return response({ agreement: agreementDto(auth.room.payload.agreement), revision: auth.room.revision });
    }
    expectedRevision(body, auth.room.revision);
    const next = clone(auth.room.payload);
    const previous = next.agreement;
    const id = previous?.id || crypto.randomUUID();
    const agreement = {
      id, version: (previous?.version || 0) + 1, action, actionHash: await sha256(JSON.stringify(action)),
      authKey: sharingKey(next), signatures: {}, effectiveAt: null,
    };
    next.agreement = agreement;
    const saved = await save(auth.room, next);
    if (!previous) await (await ready).insert('ref', id, { type: 'agreement', roomId }, next.expiresAt, now());
    return response({ agreement: agreementDto(agreement), revision: saved.revision }, previous ? 200 : 201);
  }

  async function acceptAgreement(request, agreementId) {
    const body = await readJson(request, ['version']);
    if (!Number.isInteger(body.version) || body.version < 1) fail('invalid_input', 400);
    const link = await (await ready).get('ref', agreementId);
    if (!link || link.payload.type !== 'agreement') fail('not_found', 404);
    const auth = await authorized(request, link.payload.roomId, false);
    requireCards(auth);
    const agreement = auth.room.payload.agreement;
    if (!agreement || agreement.id !== agreementId || agreement.version !== body.version
      || agreement.authKey !== sharingKey(auth.room.payload)) fail('version_conflict', 409);
    const signature = { version: agreement.version, actionHash: agreement.actionHash, authKey: agreement.authKey };
    if (agreement.signatures[auth.role]
      && JSON.stringify(agreement.signatures[auth.role]) === JSON.stringify(signature)) {
      return response({ agreement: agreementDto(agreement) });
    }
    const next = clone(auth.room.payload);
    next.agreement.signatures[auth.role] = signature;
    const signatures = next.agreement.signatures;
    next.agreement.effectiveAt = ['A', 'B'].every(role => signatures[role]?.actionHash === next.agreement.actionHash
      && signatures[role]?.version === next.agreement.version && signatures[role]?.authKey === next.agreement.authKey)
      ? now() : null;
    await save(auth.room, next);
    return response({ agreement: agreementDto(next.agreement) });
  }

  async function checkin(request, roomId) {
    const body = await readJson(request, ['outcome', 'shareOptIn']);
    if (!OUTCOMES.has(body.outcome) || typeof body.shareOptIn !== 'boolean') fail('invalid_input', 400);
    const auth = await authorized(request, roomId, false);
    if (auth.room.payload.paused) fail('room_paused', 409);
    const base = auth.room.payload.agreement?.effectiveAt ? Date.parse(auth.room.payload.agreement.effectiveAt) : Date.parse(auth.room.payload.createdAt);
    if (nowMs() < base + DAY) fail('checkin_too_early', 409);
    const next = clone(auth.room.payload);
    const item = { id: crypto.randomUUID(), role: auth.role, outcome: body.outcome, shareOptIn: body.shareOptIn, createdAt: now() };
    next.checkins = [...next.checkins.filter(entry => entry.role !== auth.role), item].slice(-2);
    await save(auth.room, next);
    return response({ checkin: { id: item.id, outcome: item.outcome, shareOptIn: item.shareOptIn, createdAt: item.createdAt } }, 201);
  }

  async function createPublication(request, roomId) {
    const body = await readJson(request, ['payload', 'rehearsal']);
    const rehearsal = body.rehearsal === true;
    if (!realPublications && !rehearsal) fail('community_disabled', 503);
    if (body.rehearsal !== undefined && typeof body.rehearsal !== 'boolean') fail('invalid_input', 400);
    const auth = await authorized(request, roomId, false);
    requireCards(auth);
    let payload;
    try { payload = validatePublicPayload(body.payload); } catch { fail('invalid_publication', 422); }
    if (privateLeak(payload, auth.room.payload)) fail('private_detail', 422);
    const contentHash = await sha256(JSON.stringify(payload));
    const key = sharingKey(auth.room.payload);
    const id = await sha256(`${roomId}:${key}:${contentHash}`);
    const repo = await ready;
    const existing = await repo.get('publication', id);
    if (existing) {
      if (existing.payload.roomId !== roomId) fail('not_found', 404);
      return response({ publication: { ...publicationSummary(existing.payload), payload } });
    }
    const publication = {
      id, roomId, payload, contentHash, state: 'draft', rehearsal, authKey: key,
      consents: {}, createdAt: now(), reviewedAt: null, reports: [],
    };
    await repo.insert('publication', id, publication, auth.room.payload.expiresAt, now());
    return response({ publication: { ...publicationSummary(publication), payload } }, 201);
  }

  async function consentPublication(request, publicationId) {
    const body = await readJson(request, ['contentHash']);
    const contentHash = requiredString(body.contentHash, 64);
    const repo = await ready;
    const publicationRow = await repo.get('publication', publicationId);
    if (!publicationRow) fail('not_found', 404);
    const auth = await authorized(request, publicationRow.payload.roomId, false);
    requireCards(auth);
    const publication = publicationRow.payload;
    if (!publication.rehearsal && !realPublications) fail('community_disabled', 503);
    if (publication.state === 'withdrawn' || publication.contentHash !== contentHash
      || publication.authKey !== sharingKey(auth.room.payload)) fail('consent_invalidated', 409);
    if (publication.consents[auth.role]?.contentHash === contentHash
      && publication.consents[auth.role]?.authKey === publication.authKey) {
      return response({ publication: publicationSummary(publication) });
    }
    const next = clone(publication);
    next.consents[auth.role] = { contentHash, authKey: publication.authKey, at: now() };
    if (validConsents(next, auth.room.payload)) next.state = 'pending_review';
    await save(publicationRow, next);
    return response({ publication: publicationSummary(next) });
  }

  function requireModerator(user) {
    if (!user?.id || !moderators.has(user.id)) fail('not_found', 404);
  }

  async function moderatePublication(request, publicationRow, body) {
    if (!['approve', 'reject', 'hide', 'restore', 'request_changes'].includes(body.decision)) fail('invalid_input', 400);
    const repo = await ready;
    const room = await repo.get('room', publicationRow.payload.roomId);
    if (!room) fail('not_found', 404);
    const publication = publicationRow.payload;
    if (publication.state === 'withdrawn') return response({ publication: publicationSummary(publication) });
    const next = clone(publication);
    if (body.decision === 'request_changes') {
      try { next.payload = validatePublicPayload(body.payload); }
      catch { fail('invalid_publication', 422); }
      if (privateLeak(next.payload, room.payload)) fail('private_detail', 422);
      next.contentHash = await sha256(JSON.stringify(next.payload));
      next.consents = {};
      next.state = 'rejected';
      next.reviewedAt = now();
      if (body.reason !== undefined) next.reviewReason = requiredString(body.reason, 240);
      const comments = await repo.list('comment', 500);
      for (const commentRow of comments) {
        if (commentRow.payload.publicationId !== publication.id || commentRow.payload.state === 'withdrawn') continue;
        const comment = clone(commentRow.payload);
        comment.state = 'hidden';
        comment.reviewedAt = now();
        comment.reviewReason = '投稿已改稿，原版本点评不再公开。';
        await save(commentRow, comment);
      }
      await save(publicationRow, next);
      return response({ publication: publicationSummary(next) });
    }
    if (body.payload !== undefined) fail('invalid_input', 400);
    if (body.decision === 'approve') {
      if ((!publication.rehearsal && !realPublications) || publication.state !== 'pending_review'
        || !validConsents(publication, room.payload) || room.payload.paused || room.payload.closedAt
        || Date.parse(room.payload.expiresAt) <= nowMs()) fail('consent_invalidated', 409);
      next.state = 'published';
    } else if (body.decision === 'restore') {
      if ((!publication.rehearsal && !realPublications) || !validConsents(publication, room.payload)
        || room.payload.paused || room.payload.closedAt || Date.parse(room.payload.expiresAt) <= nowMs()) fail('consent_invalidated', 409);
      next.state = 'published';
    } else if (body.decision === 'reject' || body.decision === 'request_changes') next.state = 'rejected';
    else next.state = 'hidden';
    next.reviewedAt = now();
    if (body.reason !== undefined) next.reviewReason = requiredString(body.reason, 240);
    await save(publicationRow, next);
    return response({ publication: publicationSummary(next) });
  }

  async function moderateComment(request, commentRow, body) {
    if (!['approve', 'reject', 'hide', 'restore'].includes(body.decision)) fail('invalid_input', 400);
    const comment = commentRow.payload;
    if (comment.state === 'withdrawn') return response({ comment: { id: comment.id, state: 'withdrawn' } });
    const publication = await (await ready).get('publication', comment.publicationId);
    if (!publication) fail('not_found', 404);
    const next = clone(comment);
    if (body.decision === 'approve' || body.decision === 'restore') {
      if (publication.payload.state !== 'published') fail('not_found', 404);
      next.state = 'published';
    } else next.state = 'hidden';
    next.reviewedAt = now();
    if (body.reason !== undefined) next.reviewReason = requiredString(body.reason, 240);
    await save(commentRow, next);
    return response({ comment: { id: comment.id, state: next.state } });
  }

  async function moderationQueue(user) {
    requireModerator(user);
    const [publications, comments] = await Promise.all([
      (await ready).list('publication', 200), (await ready).list('comment', 500),
    ]);
    const items = [];
    for (const row of publications) {
      const publication = row.payload;
      if (!['pending_review', 'rejected', 'hidden'].includes(publication.state)) continue;
      items.push({
        id: publication.id, kind: '公共投稿', state: publication.state,
        rehearsal: publication.rehearsal, payload: publication.payload,
        reason: publication.reports?.at(-1)?.reason || publication.reviewReason || null,
        createdAt: publication.createdAt,
      });
    }
    const rehearsalByPublication = new Map(publications.map(row => [row.id, row.payload.rehearsal]));
    for (const row of comments) {
      const comment = row.payload;
      if (!['pending_review', 'hidden'].includes(comment.state)) continue;
      items.push({
        id: comment.id, kind: comment.appeals?.length ? '点评申诉' : '点评或举报',
        state: comment.state,
        rehearsal: rehearsalByPublication.get(comment.publicationId) !== false, body: comment.body, tag: comment.tag,
        reason: comment.appeals?.at(-1)?.reason || comment.reports?.at(-1)?.reason || comment.reviewReason || null,
        createdAt: comment.createdAt,
      });
    }
    return response({ items });
  }

  async function moderate(request, objectId, user) {
    requireModerator(user);
    const body = await readJson(request, ['decision', 'reason', 'payload']);
    const repo = await ready;
    const publication = await repo.get('publication', objectId);
    if (publication) return moderatePublication(request, publication, body);
    const comment = await repo.get('comment', objectId);
    if (comment) return moderateComment(request, comment, body);
    fail('not_found', 404);
  }

  async function publicDto(publicationRow, request, rehearsalRequested, user = null) {
    const publication = publicationRow.payload;
    if (publication.rehearsal !== rehearsalRequested || publication.state !== 'published') return null;
    const repo = await ready;
    const room = await repo.get('room', publication.roomId);
    if (!room || !validConsents(publication, room.payload) || room.payload.paused || room.payload.closedAt
      || Date.parse(room.payload.expiresAt) <= nowMs()) return null;
    if (rehearsalRequested) {
      const member = await optionalMember(request, publication.roomId);
      if (!member && !(user?.id && moderators.has(user.id))) return null;
    }
    const comments = await repo.list('comment');
    const visible = comments.filter(row => row.payload.publicationId === publication.id && row.payload.state === 'published')
      .sort((left, right) => left.payload.createdAt.localeCompare(right.payload.createdAt))
      .map(row => ({ id: row.id, body: row.payload.body, tag: row.payload.tag, ownedByMe: Boolean(user?.id && user.id === row.payload.authorRef) }));
    return {
      id: publication.id, situation: publication.payload.situation,
      needOne: publication.payload.needOne, needTwo: publication.payload.needTwo,
      question: publication.payload.question,
      state: publication.rehearsal ? 'rehearsal' : 'published', comments: visible,
    };
  }

  async function listExercises(request, specificId = null, user = null) {
    const url = new URL(request.url);
    const rehearsal = url.searchParams.get('rehearsal') === 'true';
    if (rehearsal && user?.id && moderators.has(user.id)) {
      // Moderators may inspect only the same public candidate DTO below.
    }
    const repo = await ready;
    if (specificId) {
      const publication = await repo.get('publication', specificId);
      if (!publication) fail('not_found', 404);
      const dto = await publicDto(publication, request, rehearsal, user);
      if (!dto) fail('not_found', 404);
      return response(dto);
    }
    const publications = await repo.list('publication', 200);
    const dtos = [];
    for (const publication of publications) {
      const dto = await publicDto(publication, request, rehearsal, user);
      if (dto) dtos.push(dto);
    }
    return response({ exercises: dtos, commentsEnabled: realComments });
  }

  async function ownComments(user) {
    if (!user?.id) fail('authentication_required', 401);
    const comments = await (await ready).list('comment', 500);
    return response({ comments: comments.filter(row => row.payload.authorRef === user.id && row.payload.state !== 'withdrawn')
      .map(row => ({ id: row.id, publicationId: row.payload.publicationId, body: row.payload.body,
        tag: row.payload.tag, state: row.payload.state, createdAt: row.payload.createdAt })) });
  }

  async function createComment(request, publicationId, user) {
    if (!realComments) fail('community_disabled', 503);
    if (!user?.id) fail('authentication_required', 401);
    const body = await readJson(request, ['body', 'tag']);
    const text = requiredString(body.body, 120);
    if (!TAGS.has(body.tag) || commentIsForbidden(text)) fail('comment_rejected', 422);
    const repo = await ready;
    const publication = await repo.get('publication', publicationId);
    if (!publication || publication.payload.state !== 'published') fail('not_found', 404);
    const dto = await publicDto(publication, request, publication.payload.rehearsal, user);
    if (!dto) fail('not_found', 404);
    const id = crypto.randomUUID();
    const comment = {
      id, publicationId, authorRef: user.id, body: text, tag: body.tag,
      state: 'pending_review', createdAt: now(), reports: [], appeals: [],
    };
    await repo.insert('comment', id, comment, publication.expires_at, now());
    return response({ comment: { id, state: 'pending_review' } }, 201);
  }

  async function report(request, publicationId, user) {
    const body = await readJson(request, ['commentId', 'reason', 'appeal']);
    const reason = body.reason === undefined ? 'reported' : requiredString(body.reason, 240);
    const repo = await ready;
    if (body.commentId !== undefined) {
      const commentRow = await repo.get('comment', requiredString(body.commentId, 64));
      if (!commentRow || commentRow.payload.publicationId !== publicationId) fail('not_found', 404);
      if (body.appeal === true && (!user?.id || user.id !== commentRow.payload.authorRef)) fail('not_found', 404);
      const next = clone(commentRow.payload);
      if (body.appeal === true) next.appeals.push({ reason, at: now() });
      else { next.state = 'hidden'; next.reports.push({ reason, at: now() }); }
      await save(commentRow, next);
      return response({ state: body.appeal === true ? 'appealed' : 'hidden' });
    }
    const publicationRow = await repo.get('publication', publicationId);
    if (!publicationRow || publicationRow.payload.state === 'withdrawn') fail('not_found', 404);
    const next = clone(publicationRow.payload);
    next.state = 'hidden'; next.reports.push({ reason, at: now() });
    await save(publicationRow, next);
    return response({ state: 'hidden' });
  }

  async function deleteComment(request, commentId, user) {
    const repo = await ready;
    const commentRow = await repo.get('comment', commentId);
    if (!commentRow) fail('not_found', 404);
    if (!user?.id || (commentRow.payload.authorRef !== user.id && !moderators.has(user.id))) fail('not_found', 404);
    if (commentRow.payload.state !== 'withdrawn') {
      const next = clone(commentRow.payload);
      next.state = 'withdrawn'; next.withdrawnAt = now();
      await save(commentRow, next);
    }
    return response({ id: commentId, state: 'withdrawn' });
  }

  async function withdrawPublications(roomId, targetId = null) {
    const publications = await roomPublications(roomId);
    let changed = false;
    for (const publication of publications) {
      if (targetId && publication.id !== targetId) continue;
      if (publication.state === 'withdrawn') { changed = true; continue; }
      const next = clone(publication);
      next.state = 'withdrawn'; next.withdrawnAt = now();
      try { await save(publication.row, next); changed = true; }
      catch (error) { if (!(error instanceof StoreConflict)) throw error; }
    }
    if (targetId && !changed) fail('not_found', 404);
  }

  async function closeRoom(auth) {
    await withdrawPublications(auth.room.id);
    if (!auth.room.payload.closedAt) {
      const next = clone(auth.room.payload);
      next.closedAt = now();
      next.paused = false; next.pausedBy = null;
      next.inviteHash = null;
      for (const role of ['A', 'B']) {
        next.seats[role].entry = null; next.seats[role].analysis = null; next.seats[role].analysisCorrections = null; next.seats[role].analysisClaimCorrections = null; next.seats[role].analysisCardDraft = null; next.seats[role].card = null;
      }
      next.joint = null;
      if (next.agreement) { next.agreement.signatures = {}; next.agreement.effectiveAt = null; }
      await save(auth.room, next);
      await enqueueDeletion(await ready, { targetKind: 'room', targetId: auth.room.id }, now(), iso(nowMs() + DAY));
    }
    return response({ roomId: auth.room.id, state: 'closed', deletion: 'logical_withdrawal_complete' });
  }

  async function revoke(request, roomId) {
    const body = await readJson(request, ['scope', 'targetId']);
    if (!['card', 'entry', 'analysis', 'reflection', 'agreement', 'publication', 'safety', 'room', 'all'].includes(body.scope)) fail('invalid_input', 400);
    const auth = await authorized(request, roomId, false);
    if (body.scope === 'room' || body.scope === 'all') return closeRoom(auth);
    if (body.scope === 'entry') return deleteEntry(request, roomId);
    if (body.scope === 'publication') {
      await withdrawPublications(roomId, body.targetId || null);
      return response({ revoked: true, scope: 'publication' });
    }
    const next = clone(auth.room.payload);
    const seat = next.seats[auth.role];
    if (body.scope === 'card') {
      if (!seat.card) return response({ revoked: true, scope: 'card' });
      seat.card = null; invalidateShared(next);
    } else if (body.scope === 'analysis') {
      if (!seat.analysis) return response({ revoked: true, scope: 'analysis' });
      seat.analysis = null;
      seat.analysisCorrections = null;
      seat.analysisClaimCorrections = null;
      seat.analysisCardDraft = null;
    } else if (body.scope === 'agreement') {
      if (!next.agreement?.signatures[auth.role]) return response({ revoked: true, scope: 'agreement' });
      delete next.agreement.signatures[auth.role]; next.agreement.effectiveAt = null;
    } else if (body.scope === 'reflection') {
      const reflection = next.reflections.find(item => item.id === body.targetId && item.from === auth.role);
      if (!reflection) fail('not_found', 404);
      if (reflection.status === 'withdrawn') return response({ revoked: true, scope: 'reflection' });
      reflection.status = 'withdrawn';
    } else if (body.scope === 'safety') {
      next.paused = true; next.pausedBy = auth.role; invalidateShared(next);
    }
    await save(auth.room, next);
    return response({ revoked: true, scope: body.scope, paused: next.paused });
  }

  async function route(context) {
    const request = context.request || context;
    const user = context.user || null;
    const path = normalizePathname(new URL(request.url).pathname);
    if (!path) fail('not_found', 404);
    if (path === '/api/health' && request.method === 'GET') return response({ ok: true });
    if (path === '/api/rooms' && request.method === 'POST') return createRoom(request);
    if (path === '/api/join' && request.method === 'POST') return joinRoom(request);
    if (path === '/api/sessions/recover' && request.method === 'POST') return recoverSession(request);
    if (path === '/api/exercises' && request.method === 'GET') return listExercises(request, null, user);
    let match = path.match(/^\/api\/exercises\/([^/]+)$/);
    if (match && request.method === 'GET') return listExercises(request, match[1], user);
    if (match && request.method === 'POST') fail('method_not_allowed', 405);
    match = path.match(/^\/api\/exercises\/([^/]+)\/comments$/);
    if (match && request.method === 'POST') return createComment(request, match[1], user);
    match = path.match(/^\/api\/exercises\/([^/]+)\/reports$/);
    if (match && request.method === 'POST') return report(request, match[1], user);
    match = path.match(/^\/api\/comments\/([^/]+)$/);
    if (match && request.method === 'DELETE') return deleteComment(request, match[1], user);
    if (path === '/api/comments/mine' && request.method === 'GET') return ownComments(user);
    match = path.match(/^\/api\/moderation\/([^/]+)\/decision$/);
    if (match && request.method === 'POST') return moderate(request, match[1], user);
    if (path === '/api/moderation' && request.method === 'GET') return moderationQueue(user);
    match = path.match(/^\/api\/publications\/([^/]+)\/consents$/);
    if (match && request.method === 'POST') return consentPublication(request, match[1]);
    match = path.match(/^\/api\/reflections\/([^/]+)$/);
    if (match && request.method === 'PATCH') return patchReflection(request, match[1]);
    match = path.match(/^\/api\/agreements\/([^/]+)\/accept$/);
    if (match && request.method === 'POST') return acceptAgreement(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/invites$/);
    if (match && request.method === 'POST') return renewInvite(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/pair\/confirm$/);
    if (match && request.method === 'POST') return confirmPair(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/me\/entry$/);
    if (match && request.method === 'PUT') return putEntry(request, match[1]);
    if (match && request.method === 'DELETE') return deleteEntry(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/me\/analyze$/);
    if (match && request.method === 'POST') return analyze(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/me\/analysis\/corrections$/);
    if (match && request.method === 'PUT') return correctAnalysis(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/me\/analysis$/);
    if (match && request.method === 'GET') return getAnalysis(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/me\/seal$/);
    if (match && request.method === 'POST') return seal(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/joint\/retry$/);
    if (match && request.method === 'POST') return retryJoint(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/joint$/);
    if (match && request.method === 'GET') return getJoint(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/status$/);
    if (match && request.method === 'GET') {
      const auth = await authorized(request, match[1]);
      return response(await latestStatus(auth));
    }
    match = path.match(/^\/api\/rooms\/([^/]+)\/reflections$/);
    if (match && request.method === 'POST') return createReflection(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/agreement$/);
    if (match && request.method === 'PUT') return putAgreement(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/checkins$/);
    if (match && request.method === 'POST') return checkin(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/publications$/);
    if (match && request.method === 'POST') return createPublication(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)\/revoke$/);
    if (match && request.method === 'POST') return revoke(request, match[1]);
    match = path.match(/^\/api\/rooms\/([^/]+)$/);
    if (match && request.method === 'DELETE') {
      const auth = await authorized(request, match[1], false);
      return closeRoom(auth);
    }
    fail('not_found', 404);
  }

  const handler = async context => {
    try { return await route(context); }
    catch (error) {
      if (error instanceof HttpError) return response({ error: error.code, ...error.details }, error.status);
      if (error instanceof StoreConflict || error?.code === 'store_conflict') return response({ error: 'revision_conflict' }, 409);
      if (error instanceof ModelError) return response({ error: error.code }, modelStatus(error.code));
      if (['encryption_not_configured', 'record_decode_failed'].includes(error?.message)) return response({ error: 'service_not_configured' }, 503);
      if (error?.code === 'database_unavailable') return response({ error: 'database_unavailable' }, 503);
      return response({ error: 'internal_error' }, 500);
    }
  };
  handler.ready = ready;
  handler.normalizePathname = normalizePathname;
  return handler;
}

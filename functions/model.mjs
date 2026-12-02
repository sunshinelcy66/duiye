import { containsUnsafeAdvice, containsSensitiveDetail, safetyRisk, textLength } from './security.mjs';

export class ModelError extends Error {
  constructor(code, retryableFormat = false) {
    super(code);
    this.code = code;
    this.retryableFormat = retryableFormat;
  }
}

function object(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ModelError('model_invalid', true);
  const keys = Object.keys(value).sort();
  const expected = Object.keys(fields).sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) throw new ModelError('model_invalid', true);
  return value;
}

function string(value, max = 500, min = 0) {
  if (typeof value !== 'string' || textLength(value.trim()) < min || textLength(value) > max) throw new ModelError('model_invalid', true);
  return value.trim();
}

function array(value, max) {
  if (!Array.isArray(value) || value.length > max) throw new ModelError('model_invalid', true);
  return value;
}

function refs(value, allowed) {
  const values = array(value, 12);
  if (new Set(values).size !== values.length || values.some(ref => typeof ref !== 'string' || !allowed.has(ref))) {
    throw new ModelError('model_invalid', true);
  }
  return [...values];
}

function scanSafe(value) {
  // refs are server-issued opaque IDs validated separately above. Running PII
  // regexes over them makes random UUID digit sequences look like credentials.
  const raw = JSON.stringify(value, (key, nested) => key === 'refs' ? undefined : nested);
  if (containsUnsafeAdvice(raw) || containsSensitiveDetail(raw) || safetyRisk(raw)) throw new ModelError('model_invalid', true);
  return value;
}

const CLAIM_KINDS = new Set(['事件', '影响', '动机', 'event', 'impact', 'motive']);
const SUPPORT = new Set(['这段叙述有具体依据', '有线索，仍缺信息', '目前是猜测', 'supported', 'needs_information', 'guess']);

export function validatePrivateAnalysis(value, allowedRefs) {
  const input = object(value, { claims: true, feelings: true, reasoning: true, proposedCard: true });
  const result = {
    claims: array(input.claims, 8).map(item => {
      const claim = object(item, { statement: true, kind: true, support: true, refs: true, gap: true, question: true });
      if (!CLAIM_KINDS.has(claim.kind) || !SUPPORT.has(claim.support)) throw new ModelError('model_invalid', true);
      return {
        statement: string(claim.statement, 240, 1), kind: claim.kind, support: claim.support,
        refs: refs(claim.refs, allowedRefs), gap: string(claim.gap, 300), question: string(claim.question, 240),
      };
    }),
    feelings: array(input.feelings, 2).map(item => {
      const feeling = object(item, { maybe: true, refs: true, check: true });
      return { maybe: string(feeling.maybe, 240, 1), refs: refs(feeling.refs, allowedRefs), check: string(feeling.check, 240) };
    }),
    reasoning: array(input.reasoning, 4).map(item => {
      const reason = object(item, { reading: true, alternative: true, refs: true, check: true });
      return {
        reading: string(reason.reading, 240, 1), alternative: string(reason.alternative, 240, 1),
        refs: refs(reason.refs, allowedRefs), check: string(reason.check, 240),
      };
    }),
    proposedCard: (() => {
      const card = object(input.proposedCard, { event: true, impact: true, need: true });
      return { event: string(card.event, 240), impact: string(card.impact, 240), need: string(card.need, 240) };
    })(),
  };
  for (const claim of result.claims) {
    if (claim.refs.length === 0) throw new ModelError('model_invalid', true);
  }
  for (const feeling of result.feelings) {
    if (feeling.refs.length === 0) throw new ModelError('model_invalid', true);
  }
  for (const reason of result.reasoning) {
    if (reason.refs.length === 0) throw new ModelError('model_invalid', true);
  }
  return scanSafe(result);
}

export function validateAction(value) {
  const action = object(value, { trigger: true, actor: true, step: true, say: true, fallback: true, reviewAfterHours: true });
  if (!Number.isInteger(action.reviewAfterHours) || action.reviewAfterHours < 1 || action.reviewAfterHours > 168) {
    throw new ModelError('model_invalid', true);
  }
  return {
    trigger: string(action.trigger, 240, 1), actor: string(action.actor, 120, 1),
    step: string(action.step, 400, 1), say: string(action.say, 400),
    fallback: string(action.fallback, 400, 1), reviewAfterHours: action.reviewAfterHours,
  };
}

export function validateJointReport(value, cardIds) {
  const input = object(value, { overlap: true, differences: true, openQuestion: true, actions: true });
  if (!(cardIds instanceof Set) || cardIds.size !== 2) throw new ModelError('model_invalid', true);
  const result = {
    overlap: array(input.overlap, 6).map(item => {
      const entry = object(item, { text: true, refs: true });
      const sources = refs(entry.refs, cardIds);
      if (sources.length !== 2) throw new ModelError('model_invalid', true);
      return { text: string(entry.text, 300, 1), refs: sources };
    }),
    differences: array(input.differences, 6).map(item => {
      const entry = object(item, { sideA: true, sideB: true, refs: true });
      const sources = refs(entry.refs, cardIds);
      if (sources.length !== 2) throw new ModelError('model_invalid', true);
      return { sideA: string(entry.sideA, 300, 1), sideB: string(entry.sideB, 300, 1), refs: sources };
    }),
    openQuestion: string(input.openQuestion, 300),
    actions: array(input.actions, 2).map(validateAction),
  };
  if (result.actions.length < 1) throw new ModelError('model_invalid', true);
  return scanSafe(result);
}

export function validatePublicPayload(value) {
  const input = object(value, { situation: true, needOne: true, needTwo: true, question: true });
  const result = {
    situation: string(input.situation, 300, 1), needOne: string(input.needOne, 240, 1),
    needTwo: string(input.needTwo, 240, 1), question: string(input.question, 240, 1),
  };
  if (containsSensitiveDetail(JSON.stringify(result)) || containsUnsafeAdvice(JSON.stringify(result)) || safetyRisk(JSON.stringify(result))) {
    throw new ModelError('model_invalid');
  }
  return result;
}

export const PRIVATE_SYSTEM_PROMPT = `你帮助一位作者检查叙述中的事实、影响与推测。只使用输入中该作者的句子，使用第二人称和试探性语气，不揣测缺席者真实动机，不诊断、不裁决责任。refs 只能使用输入句 ID；没有依据就留空。只返回严格 JSON：{"claims":[{"statement":"...","kind":"事件|影响|动机","support":"这段叙述有具体依据|有线索，仍缺信息|目前是猜测","refs":["A1"],"gap":"...","question":"..."}],"feelings":[{"maybe":"...","refs":["A1"],"check":"..."}],"reasoning":[{"reading":"...","alternative":"...","refs":["A1"],"check":"..."}],"proposedCard":{"event":"...","impact":"...","need":"..."}}。不要输出其他字段或 Markdown。`;

export const JOINT_SYSTEM_PROMPT = `你只根据两位作者批准的卡片指出共同点和分歧，并提出可拒绝、低成本、可逆的小实验。共同点和分歧必须同时引用两张卡 ID。不得诊断、站队、裁决责任、推断已达共识或提出检查手机、定位、强制回复等控制行为。只返回严格 JSON：{"overlap":[{"text":"...","refs":["CA","CB"]}],"differences":[{"sideA":"...","sideB":"...","refs":["CA","CB"]}],"openQuestion":"...","actions":[{"trigger":"...","actor":"...","step":"...","say":"...","fallback":"...","reviewAfterHours":24}]}。不要输出其他字段或 Markdown。`;

export function createQwenAdapter({ env = {}, fetchImpl = globalThis.fetch } = {}) {
  const apiKey = env.QWEN_API_KEY;
  const configured = typeof apiKey === 'string' && apiKey.length > 0 && typeof fetchImpl === 'function';
  const base = env.QWEN_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  let endpoint = null;
  if (configured) {
    try {
      const url = new URL(base);
      const defaultHost = url.hostname === 'dashscope.aliyuncs.com';
      if (url.protocol !== 'https:' || url.username || url.password || (!defaultHost && env.QWEN_ALLOW_CUSTOM_ENDPOINT !== 'true')) {
        throw new Error('endpoint_not_allowed');
      }
      url.hash = ''; url.search = '';
      url.pathname = `${url.pathname.replace(/\/$/g, '')}/chat/completions`;
      endpoint = url.toString();
    } catch { endpoint = null; }
  }
  return {
    configured: Boolean(endpoint),
    async complete({ system, input, model = env.QWEN_MODEL || 'qwen-plus', timeoutMs = 20000 }) {
      if (!endpoint) throw new ModelError('service_not_configured');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model, temperature: 0.2, response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }],
          }),
          signal: controller.signal,
        });
        if (response.status === 429) throw new ModelError('model_rate_limited');
        if (!response.ok) throw new ModelError('model_unavailable');
        const body = await response.json().catch(() => { throw new ModelError('model_invalid', true); });
        const content = body?.choices?.[0]?.message?.content;
        if (typeof content !== 'string') throw new ModelError('model_invalid', true);
        return content;
      } catch (error) {
        if (error instanceof ModelError) throw error;
        if (controller.signal.aborted || error?.name === 'AbortError') throw new ModelError('model_timeout');
        throw new ModelError('model_unavailable');
      } finally { clearTimeout(timer); }
    },
  };
}

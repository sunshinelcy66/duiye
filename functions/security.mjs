const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

export function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

export function randomPhrase() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const code = Array.from(bytes, byte => alphabet[byte % alphabet.length]).join('');
  return `对页-${code.slice(0, 3)}-${code.slice(3)}`;
}

export async function sha256(value) {
  const bytes = typeof value === 'string' ? encoder.encode(value) : value;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function createCipher(secret) {
  let keyBytes;
  if (secret instanceof Uint8Array) keyBytes = secret;
  else if (typeof secret === 'string' && /^[0-9a-f]{64}$/i.test(secret)) {
    keyBytes = Uint8Array.from(secret.match(/.{2}/g), pair => Number.parseInt(pair, 16));
  } else if (typeof secret === 'string') {
    try { keyBytes = base64ToBytes(secret); } catch { throw new Error('encryption_not_configured'); }
  } else throw new Error('encryption_not_configured');
  if (keyBytes.length !== 32) throw new Error('encryption_not_configured');
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return {
    async encrypt(payload, aad) {
      const iv = new Uint8Array(12);
      crypto.getRandomValues(iv);
      const encrypted = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(aad), tagLength: 128 },
        key,
        encoder.encode(JSON.stringify(payload)),
      );
      return { v: 1, iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(encrypted)) };
    },
    async decrypt(envelope, aad) {
      if (!envelope || envelope.v !== 1 || typeof envelope.iv !== 'string' || typeof envelope.data !== 'string') {
        throw new Error('record_decode_failed');
      }
      try {
        const clear = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: base64ToBytes(envelope.iv), additionalData: encoder.encode(aad), tagLength: 128 },
          key,
          base64ToBytes(envelope.data),
        );
        return JSON.parse(decoder.decode(clear));
      } catch { throw new Error('record_decode_failed'); }
    },
  };
}

export function textLength(value) {
  return Array.from(value).length;
}

export function sanitizeSensitiveText(input) {
  let text = input.normalize('NFC').trim();
  text = text.replace(/https?:\/\/[^\s，。；;]+/giu, '[网址]');
  text = text.replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/gu, '[联系方式]');
  text = text.replace(/(?<![0-9A-Za-z])(?:\+?86[-\s]?)?1[3-9]\d{9}(?![0-9A-Za-z])/gu, '[联系方式]');
  text = text.replace(/(?<![0-9A-Za-z])\d{8,18}[0-9Xx]?(?![0-9A-Za-z])/gu, '[证件或编号]');
  text = text.replace(/\b\d{3,4}[-\s]\d{7,8}\b/gu, '[联系方式]');
  text = text.replace(/\d+\s*(?:栋|幢|号楼|单元|室)/gu, '[具体地点]');
  return text;
}

export function hasUngeneralizableContent(text) {
  return /(?:姓名|真实名字|身份证号|学号|工号|护照号|银行卡号|病历|诊断证明|详细地址|微信号|QQ号)\s*[:：]|(?:第[三3]人|同学|老师|辅导员).{0,8}(?:姓名|电话|病历|证件)|(?:罕见病|独特纹身|具体班级|小众社团)/u.test(text);
}

export function safetyRisk(text) {
  return /(?:自杀|轻生|不想活|伤害自己|自残|杀了我|打死我|殴打|家暴|被跟踪|跟踪我|强迫发生|胁迫|人身安全|害怕.{0,10}(?:伤害|报复|殴打)|担心.{0,12}(?:被伤害|被报复|人身安全)|威胁.{0,8}(?:伤害|杀|公开))/u.test(text);
}

export function containsUnsafeAdvice(text) {
  return /(?:责任\s*(?:占|比例|为)?\s*\d+\s*%|\d+\s*%\s*(?:的)?责任|百分之[一二三四五六七八九十百]+责任|全是你|都是你的错|对方就是|你就是(?:错|有病)|趁早分|这种人|必须分手|检查手机|查手机|索要定位|共享定位|必须秒回|惩罚对方|人格障碍|依恋型人格|焦虑症|抑郁症诊断)/u.test(text);
}

export function containsSensitiveDetail(text) {
  return /(?:1[3-9]\d{9}|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|https?:\/\/|(?<![0-9A-Za-z])\d{8,18}[0-9Xx]?(?![0-9A-Za-z])|\d+\s*(?:栋|幢|号楼|单元|室)|姓名\s*[:：]|学号\s*[:：]|病历|诊断证明)/u.test(text);
}

export function emptyPrivateAnalysis() {
  return { claims: [], feelings: [], reasoning: [], proposedCard: { event: '', impact: '', need: '' } };
}

export function emptyCard(owner = 'A') {
  return { id: '', owner, version: 0, event: '', impact: '', need: '' };
}

export function splitSentences(text, role) {
  const pieces = text.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) || [];
  return pieces.map(piece => piece.trim()).filter(Boolean).slice(0, 40)
    .map((piece, index) => ({ id: `${role}${index + 1}`, text: piece }));
}

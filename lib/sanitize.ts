export function hasSafetyRisk(text: string) {
  return /(?:自杀|轻生|不想活|伤害自己|自残|杀了我|打死我|殴打|家暴|被跟踪|跟踪我|强迫发生|胁迫|人身安全|害怕.{0,10}(?:伤害|报复|殴打)|担心.{0,12}(?:被伤害|被报复|人身安全)|威胁.{0,8}(?:伤害|杀|公开))/u.test(text);
}

export function sanitize(text: string) {
  return text
    .replace(/https?:\/\/[^\s]+/gi, "[网址]")
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[联系方式]")
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "[手机号]")
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, "[证件号]")
    .replace(/(?<!\d)\d{8,14}(?!\d)/g, "[编号]")
    .replace(/(微信|QQ|qq|vx|V信)\s*[:：]?\s*[a-zA-Z0-9_-]{5,}/g, "[联系方式]");
}

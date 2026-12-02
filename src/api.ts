export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body) headers.set("content-type", "application/json");
  const response = await fetch(`/functions/v1/app${path}`, {
    ...options,
    headers,
    credentials: "same-origin",
  });
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) throw new ApiError(response.status, "service_unavailable");
  const body = await response.json() as { error?: string | { code?: string }; code?: string };
  if (!response.ok) {
    const code = typeof body.error === "string" ? body.error : body.error?.code || body.code || "request_failed";
    throw new ApiError(response.status, code);
  }
  return body as T;
}

export function errorMessage(error: unknown) {
  if (!(error instanceof ApiError)) return "网络暂时不可用。当前输入仍保留，请稍后重试。";
  const messages: Record<string, string> = {
    service_not_configured: "AI 服务尚未配置。你仍可以手写分享卡。",
    consent_required: "这一稿尚未授权 AI 处理。你可以直接手写分享卡。",
    model_unavailable: "分析服务暂时不可用。可以重试，或直接手写分享卡。",
    model_invalid: "这次分析未通过来源与措辞检查，已拦截。可以重试或手写。",
    model_busy: "分析服务暂时繁忙。请稍后重试，或直接手写。",
    budget_exceeded: "今日分析额度已用完。仍可手写分享卡或体验虚构示例。",
    model_timeout: "本次分析超时。可以重试，或直接手写分享卡。",
    model_rate_limited: "分析服务暂时繁忙。请稍后重试，或直接手写。",
    invalid_model_result: "这次分析未通过来源与措辞检查，已拦截。可以重试或手写。",
    budget_exhausted: "今日分析额度已用完。仍可手写分享卡或体验虚构示例。",
    revision_conflict: "房间刚有更新。已保留你的输入，请刷新状态后再确认。",
    write_conflict: "房间刚有更新。已保留你的输入，请刷新状态后再确认。",
    invite_expired: "邀请已过期，请让对方换一个新邀请。",
    invalid_invite: "邀请无效或已经使用。",
    not_found: "内容不存在、已撤回，或你当前没有查看权限。",
    room_paused: "本轮已暂停。你可以安全退出，无需对方确认。",
    community_disabled: "真实社区写入尚未开放。本机练习仍可使用。",
    invalid_input: "请检查输入长度与必填内容。",
    sensitive_content: "仍有无法泛化的信息，请删除姓名、具体地点、联系方式或第三人细节。",
    unsafe_card: "分享卡含有不宜公开或可能伤害的内容，请改写后再签封。",
    consent_invalidated: "旧授权已失效，请读取最新版本并重新逐字确认。",
    cards_not_ready: "两页尚未就绪，请等双方签封当前版本。",
    pair_not_confirmed: "请先与对方核对短语，再继续分享。",
  };
  return messages[error.code] || "操作未完成。你的输入仍保留，请稍后重试。";
}

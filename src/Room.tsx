import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, errorMessage } from "./api";
import { hasSafetyRisk, sanitize } from "../lib/sanitize";
import { SharePreview } from "./SharePreview";

type Role = "A" | "B";
type Card = { event: string; impact: string; need: string; id?: string; owner?: string; version?: number };
type Analysis = {
  claims?: { statement: string; originalStatement?: string; kind: string; support: string; refs: string[]; gap: string; question: string }[];
  feelings?: { maybe: string; refs: string[]; check: string }[];
  reasoning?: { reading: string; alternative: string; refs: string[]; check: string }[];
  proposedCard?: Card;
};
type FeelingCorrection = { maybe: string; terms: string[] };
type ClaimCorrection = { statement: string; action: "edit" | "delete" | "skip"; correction?: string };
type RoomStatus = {
  roomId: string; role: Role; revision: number; state: string; pairConfirmed: boolean; pairPhrase?: string | null; paused: boolean;
  seats: Record<Role, { joined: boolean; confirmed: boolean; sealed: boolean }>;
  own: { entryVersion?: number; aiConsent?: boolean; analysis?: Analysis | null; analysisCorrections?: FeelingCorrection[]; claimCorrections?: ClaimCorrection[]; sourceSentences?: { id: string; text: string }[]; cardDraft?: Card | null; analysisState?: string; analysisError?: string | null; card?: Card | null; sanitizedText?: string };
  other: { card?: Card | null }; joint?: Joint | null; jointState?: string; jointError?: string | null; reflections?: Reflection[];
  agreement?: Agreement | null; publication?: Publication | null; expiresAt: string; serverTime?: string;
};
type Joint = { overlap?: { text: string; refs: string[] }[]; differences?: { sideA: string; sideB: string; refs: string[] }[]; openQuestion?: string; actions?: Action[]; status?: string; error?: string };
type Action = { trigger: string; actor: string; step: string; say: string; fallback: string; reviewAfterHours: number };
type Reflection = { id: string; author: Role; recipient: Role; text: string; status: string; decision?: string | null; correction?: string; revision?: number; sourceRevision?: number };
type Agreement = { id: string; version: number; action: Action; accepts?: Record<Role, boolean>; acceptedBy?: Role[]; state?: string; status?: string; reviewAt?: string };
type Publication = { id: string; state: string; contentHash?: string; consents?: Record<Role, string | boolean>; payload?: PublicPayload };
type PublicPayload = { situation: string; needOne: string; needTwo: string; question: string };

const emptyCard: Card = { event: "", impact: "", need: "" };
const emptyAction: Action = { trigger: "任何一方发现原计划可能变化", actor: "先发现变化的一方", step: "", say: "", fallback: "做不到时，可以提前说明，另一方可以安排自己的时间。", reviewAfterHours: 24 };

function longestSharedText(left: string, right: string) {
  let previous = Array(right.length + 1).fill(0);
  let best = "";
  for (let i = 1; i <= left.length; i += 1) {
    const current = Array(right.length + 1).fill(0);
    for (let j = 1; j <= right.length; j += 1) {
      if (left[i - 1] !== right[j - 1]) continue;
      current[j] = previous[j - 1] + 1;
      if (current[j] > best.length) best = left.slice(i - current[j], i);
    }
    previous = current;
  }
  return best;
}

function feelingTerms(feeling: NonNullable<Analysis["feelings"]>[number], card: Card) {
  const quoted = Array.from(feeling.check.matchAll(/[“"'‘']([^”"'’']{1,24})[”"'’']/g), match => match[1].trim()).filter(Boolean);
  const emotions = Array.from(feeling.maybe.matchAll(/尴尬|失落|担心|害怕|焦虑|愤怒|难过|失望|孤独|委屈|压力|烦闷|不安|紧张|羞耻|后悔|嫉妒|怀疑|期待|心累|难受|烦躁|郁闷|担忧|惧怕|惶恐|沮丧|苦涩|麻木|愧疚|歉意/gu), match => match[0]);
  const shared = [card.event, card.impact, card.need].map(value => longestSharedText(feeling.maybe, value))
    .filter(term => term.length >= 2 && !/^(?:可能|也许|你|我|当时|一点|有一点|有些|这个|那个|一种|觉得|感觉|提到|被晾着)$/u.test(term));
  const terms = [...new Set([...quoted, ...emotions, ...shared])].sort((left, right) => right.length - left.length);
  if (terms.length) return terms.slice(0, 8);
  const core = feeling.maybe.split(/[，,。！!？?]/).find(part => !/删除|不像|分享/.test(part)) || feeling.maybe;
  return [core.replace(/^(?:你提到|你可能|你|可能|也许|或许|感觉|觉得|有一点|有点|有些|有)+/, "")].filter(Boolean);
}

function withoutFeeling(value: string, terms: string[]) {
  let result = value;
  for (const term of terms) {
    if (!term) continue;
    result = result.split(term).join("");
  }
  return result
    .replace(/[、，,]?\s*(?:和|与|及)\s*([。！？!?；;]?)$/u, "$1")
    .replace(/^[和与及、]\s*/u, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([，。！？；：])/gu, "$1")
    .trim();
}

function removeFeelingFromCard(card: Card, feeling: NonNullable<Analysis["feelings"]>[number], aiCard?: Card): Card {
  if (!aiCard) return card;
  const terms = feelingTerms(feeling, aiCard);
  return {
    ...card,
    event: card.event === aiCard.event ? withoutFeeling(card.event, terms) : card.event,
    impact: card.impact === aiCard.impact ? withoutFeeling(card.impact, terms) : card.impact,
    need: card.need === aiCard.need ? withoutFeeling(card.need, terms) : card.need,
  };
}

function audience(room: RoomStatus | null, own: string, other = "等待两页就绪") {
  return <div className="audience-strip"><span className="dot private" />{own}<span className="audience-divider" /><span className="dot shared" />{other}</div>;
}

export function Room({ navigate, roomId }: { navigate: (path: string) => void; roomId?: string }) {
  const [accepted, setAccepted] = useState({ adult: false, notice: false, ai: false });
  const [inviteInput, setInviteInput] = useState(() => new URLSearchParams((window.location.hash || "").split("?")[1] || window.location.search).get("invite") || "");
  const [status, setStatus] = useState<RoomStatus | null>(null);
  const [credentials, setCredentials] = useState<{ inviteToken?: string; recoveryToken?: string; phrase?: string }>({});
  const [recoveryToken, setRecoveryToken] = useState("");
  const [phrase, setPhrase] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [needsRecovery, setNeedsRecovery] = useState(false);
  const [drafts, setDrafts] = useState({ event: "", reading: "", wish: "" });
  const [preview, setPreview] = useState("");
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [corrections, setCorrections] = useState<FeelingCorrection[]>([]);
  const [claimCorrections, setClaimCorrections] = useState<ClaimCorrection[]>([]);
  const [claimDrafts, setClaimDrafts] = useState<Record<string, string>>({});
  const [editingClaim, setEditingClaim] = useState("");
  const [annotationOpen, setAnnotationOpen] = useState(false);
  const [shareMode, setShareMode] = useState(false);
  const [followup, setFollowup] = useState<"joint" | "reflect" | "agreement">("joint");
  const [generating, setGenerating] = useState(false);
  const analysisRequest = useRef(0);
  const [card, setCard] = useState<Card>(emptyCard);
  const [sealPreview, setSealPreview] = useState(false);
  const [joint, setJoint] = useState<Joint | null>(null);
  const [reflectionText, setReflectionText] = useState("");
  const [correction, setCorrection] = useState("");
  const [action, setAction] = useState<Action>(emptyAction);
  const [publicPayload, setPublicPayload] = useState<PublicPayload>({ situation: "两人约好做一件事，其中一人的计划临时发生变化。", needOne: "一方希望能安排接下来的时间。", needTwo: "另一方希望能给出自己做得的信息。", question: "如果只能先发一句话，怎样给对方一个选择？" });
  const [showPublication, setShowPublication] = useState(false);
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [checkin, setCheckin] = useState("还没机会");
  const loadedAnalysisFor = useRef("");
  const loadedEntryFor = useRef("");

  const load = useCallback(async (quiet = false) => {
    if (!roomId) return;
    if (!quiet) setLoading(true);
    try {
      const next = await api<RoomStatus>(`/api/rooms/${roomId}/status`);
      setStatus(next);
      setNeedsRecovery(false);
      setError("");
      if (next.pairPhrase) setCredentials((old) => ({ ...old, phrase: next.pairPhrase || undefined }));
      if (next.own.aiConsent) setAccepted((old) => old.ai ? old : { ...old, ai: true });
      const entryKey = `${next.roomId}:${next.own.entryVersion || 0}`;
      if (loadedEntryFor.current !== entryKey) {
        loadedEntryFor.current = entryKey;
        analysisRequest.current += 1;
        setGenerating(false);
        setAnalysis(null);
        setCorrections([]);
        setClaimCorrections([]);
        setClaimDrafts({});
        setEditingClaim("");
        setAnnotationOpen(false);
        setShareMode(false);
        setFollowup("joint");
        setCard(next.own.cardDraft || next.own.card || emptyCard);
      }
      setCorrections(next.own.analysisCorrections || []);
      setClaimCorrections(next.own.claimCorrections || []);
      if (next.own.card && !sealPreview) setCard(next.own.card);
      const analysisKey = entryKey;
      if (next.own.analysis && loadedAnalysisFor.current !== analysisKey) {
        setAnalysis(next.own.analysis);
        if (next.own.analysis.proposedCard) setCard(next.own.cardDraft || { ...emptyCard, ...next.own.analysis.proposedCard, impact: "" });
        loadedAnalysisFor.current = analysisKey;
      }
      if (next.joint) setJoint(next.joint);
      else if (!next.seats.A.sealed || !next.seats.B.sealed) setJoint(null);
      if (next.agreement?.action) setAction(next.agreement.action);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 404) setNeedsRecovery(true);
      if (!quiet) setError(errorMessage(caught));
    } finally { if (!quiet) setLoading(false); }
  }, [roomId, sealPreview]);

  useEffect(() => { if (roomId) void load(); }, [roomId]);
  useEffect(() => {
    if (!roomId) return;
    const timer = window.setInterval(() => void load(true), 3000);
    const focus = () => void load(true);
    window.addEventListener("focus", focus);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", focus); };
  }, [roomId, load]);

  const run = async (operation: () => Promise<unknown>, success?: string) => {
    setLoading(true); setError(""); setNotice("");
    try { await operation(); if (success) setNotice(success); await load(true); }
    catch (caught) { setError(errorMessage(caught)); }
    finally { setLoading(false); }
  };

  const createRoom = () => run(async () => {
    const result = await api<{ roomId: string; inviteToken: string; recoveryToken: string; phrase: string }>("/api/rooms", { method: "POST", body: JSON.stringify({ accepted: true }) });
    setCredentials(result);
    window.history.replaceState({}, "", `#/room/${result.roomId}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, "房间已创建。请私下发送邀请，并保存一次性恢复凭据。");

  const joinRoom = () => run(async () => {
    let token = inviteInput.trim();
    if (/^https?:\/\//i.test(token)) {
      const inviteUrl = new URL(token);
      token = inviteUrl.searchParams.get("invite") || "";
    }
    if (!token) throw new ApiError(400, "invalid_invite");
    const result = await api<{ roomId: string; recoveryToken: string; phrase: string }>("/api/join", { method: "POST", body: JSON.stringify({ token }) });
    setCredentials(result);
    window.history.replaceState({}, "", `#/room/${result.roomId}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, "已加入。邀请已从地址栏移除。");

  const submitEntry = () => run(async () => {
    if (!status) return;
    await api(`/api/rooms/${status.roomId}/me/entry`, { method: "PUT", body: JSON.stringify({ sanitizedText: preview, version: (status.own.entryVersion || 0) + 1, consent: accepted.ai, expectedRevision: status.revision }) });
    setPreview("");
    setDrafts({ event: "", reading: "", wish: "" });
  }, "脱敏稿已私密保存，另一席仍看不到内容。 ");

  const analyze = async () => {
    if (!status || generating) return;
    const requestId = ++analysisRequest.current;
    setGenerating(true);
    setError("");
    setNotice("");
    setAnalysis(null);
    try {
      const result = await api<{ analysis?: Analysis; corrections?: FeelingCorrection[]; claimCorrections?: ClaimCorrection[] }>(`/api/rooms/${status.roomId}/me/analyze`, { method: "POST", body: "{}" });
      if (requestId !== analysisRequest.current) return;
      if (result.analysis) {
        setAnalysis(result.analysis);
        setCorrections(result.corrections || []);
        setClaimCorrections(result.claimCorrections || []);
        setAnnotationOpen(false);
        if (result.analysis.proposedCard) setCard(status.own.cardDraft || { ...emptyCard, ...result.analysis.proposedCard, impact: "" });
        loadedAnalysisFor.current = `${status.roomId}:${status.own.entryVersion || 0}`;
        setNotice("私有分析已更新。请逐条校正，只有你可以看到。");
      }
    } catch (caught) {
      if (requestId === analysisRequest.current) setError(errorMessage(caught));
    } finally {
      if (requestId === analysisRequest.current) setGenerating(false);
    }
  };

  const seal = () => run(async () => {
    if (!status) return;
    await api(`/api/rooms/${status.roomId}/me/seal`, { method: "POST", body: JSON.stringify({ card, expectedRevision: status.revision }) });
    setSealPreview(false);
  }, "这一页已签封。两席都签封后才会开放共同页。 ");

  const requestJoint = () => run(async () => {
    if (!status) return;
    if (status.jointState === "failed") {
      const result = await api<{ joint?: Joint | null; jointState?: string }>(`/api/rooms/${status.roomId}/joint/retry`, { method: "POST", body: "{}" });
      setJoint(result.joint || null);
    } else {
      const result = await api<{ joint: Joint | null }>(`/api/rooms/${status.roomId}/joint`);
      setJoint(result.joint);
    }
  });

  const updateDraft = (key: keyof typeof drafts, value: string) => {
    const next = { ...drafts, [key]: value };
    setDrafts(next);
    setPreview("");
    if (hasSafetyRisk(Object.values(next).join("\n"))) setSafetyOpen(true);
  };
  const combinedLength = `${drafts.event}\n${drafts.reading}\n${drafts.wish}`.trim().length;
  const bothSealed = !!status?.seats.A.sealed && !!status?.seats.B.sealed;
  const canReflect = bothSealed && !status?.paused;
  const agreementAccepted = (side: Role) => !!status?.agreement && (status.agreement.accepts?.[side] || status.agreement.acceptedBy?.includes(side));

  const updateClaim = (claim: NonNullable<Analysis["claims"]>[number], action: "edit" | "delete" | "skip") => {
    if (!status) return;
    const statement = claim.originalStatement || claim.statement;
    const next = [
      ...claimCorrections.filter(item => item.statement !== statement),
      ...(action === "edit" ? [{ statement, action, correction: claimDrafts[statement] ?? claim.statement } as ClaimCorrection] : [{ statement, action } as ClaimCorrection]),
    ];
    setEditingClaim("");
    void run(async () => {
      const result = await api<{ analysis?: Analysis | null; claimCorrections?: ClaimCorrection[] }>(`/api/rooms/${status.roomId}/me/analysis/corrections`, {
        method: "PUT",
        body: JSON.stringify({ entryVersion: status.own.entryVersion, removedFeelings: corrections, claimCorrections: next, cardDraft: card, expectedRevision: status.revision }),
      });
      setClaimCorrections(result.claimCorrections || next);
      if (result.analysis) setAnalysis(result.analysis);
    }, action === "edit" ? "页边批注已按你的说法更新。" : "这条批注已从当前分析视图移除。");
  };

  if (!roomId) return <div className="app-shell"><RoomHeader navigate={navigate} title="开启双人复盘" onSafety={() => setSafetyOpen(true)} /><main className="entry-main"><section className="entry-intro"><p className="eyebrow">两个设备，各持一席</p><h1>先确认边界，再写第一页。</h1><p>面向已经冷静下来的成年人。原稿只留在当前页面；只有你确认的脱敏稿会交给服务端和模型处理。</p><ul className="boundary-list"><li>私密稿与分析最晚 24 小时清除，房间 7 天到期</li><li>对方只能看到你签封的分享卡、主动发送的复述和约定</li><li>可以跳过、撤回、暂停或退出，不需要对方同意</li><li>清理 Cookie 后需用一次性恢复凭据找回席位</li></ul><div className="processing-note"><strong>处理说明</strong><p>运营主体与投诉联系方式、实际模型服务商和地域需在公开部署前由团队补齐。当前为虚构数据验收环境，请勿输入真实个人或第三人信息。</p></div></section><section className="paper entry-card"><h2>我想开始一轮复盘</h2><label className="check-row"><input type="checkbox" checked={accepted.adult} onChange={(e) => setAccepted({ ...accepted, adult: e.target.checked })} /><span>我已满 18 岁，自愿使用，全部输入均为虚构测试内容</span></label><label className="check-row"><input type="checkbox" checked={accepted.notice} onChange={(e) => setAccepted({ ...accepted, notice: e.target.checked })} /><span>我已阅读可见范围、保存期限与撤回方式</span></label><label className="check-row"><input type="checkbox" checked={accepted.ai} onChange={(e) => setAccepted({ ...accepted, ai: e.target.checked })} /><span>单独同意将预览后的脱敏稿交由服务端 AI 分析（可改用手写卡）</span></label><button className="primary-button full-width" disabled={!accepted.adult || !accepted.notice || loading} onClick={createRoom}>创建房间，邀请对方</button><div className="or-divider"><span>或</span></div><label className="card-field"><span>我收到了一次性邀请</span><input className="text-input" value={inviteInput} onChange={(e) => setInviteInput(e.target.value)} placeholder="粘贴邀请令牌或完整链接" /></label><button className="secondary-button full-width" disabled={!accepted.adult || !accepted.notice || !inviteInput.trim() || loading} onClick={joinRoom}>加入对方的房间</button>{!accepted.ai && <p className="manual-note">未同意 AI 处理也可以创建房间；私密稿不会送模型，可继续使用本机模板。</p>}{error && <p className="error-note" role="alert">{error}</p>}{notice && <p className="gentle-feedback">{notice}</p>}</section></main><SafetyDialog open={safetyOpen} onClose={() => setSafetyOpen(false)} onExit={() => navigate("/safety")} /></div>;

  if (needsRecovery) return <div className="app-shell"><RoomHeader navigate={navigate} title="找回我的席位" /><main className="quiet-page"><section className="paper safety-card"><p className="eyebrow">原会话不可用</p><h1>用一次性恢复凭据找回席位。</h1><p>恢复成功会撤销旧会话。若凭据也丢失，请停止写入，并通过隐私中心的运营申诉渠道处理。</p><label className="card-field"><span>一次性恢复凭据</span><input className="text-input" value={recoveryToken} onChange={(e) => setRecoveryToken(e.target.value)} /></label><button className="primary-button" disabled={!recoveryToken || loading} onClick={() => run(async () => { const result = await api<{ phrase: string; recoveryToken: string }>("/api/sessions/recover", { method: "POST", body: JSON.stringify({ recoveryToken }) }); setCredentials({ phrase: result.phrase, recoveryToken: result.recoveryToken }); setNeedsRecovery(false); }, "席位已恢复，旧会话已失效。")}>恢复我的席位</button><button className="text-button" onClick={() => navigate("/room")}>返回入口</button>{error && <p className="error-note">{error}</p>}</section></main></div>;

  if (!status) return <div className="app-shell"><RoomHeader navigate={navigate} title="双人复盘" /><main className="quiet-page"><div className="loading-page" role="status">{loading ? "正在确认当前席位与可见范围…" : error || "暂时没有房间状态。"}<button className="secondary-button" onClick={() => void load()}>重新读取</button></div></main></div>;

  const ownSealed = status.seats[status.role].sealed;
  return <div className="app-shell room-shell"><RoomHeader navigate={navigate} title="双人复盘" onSafety={() => setSafetyOpen(true)} />
    <div className="room-context"><span>房间 <code>{status.roomId}</code></span><span>席位 {status.role} · 服务端已验证</span><span>{status.paused ? "本轮已暂停" : `有效至 ${new Date(status.expiresAt).toLocaleString("zh-CN")}`}</span></div>
    <main className="room-main">
      {status.paused && <section className="pause-banner"><h2>本轮已暂停</h2><p>旧共同页、公开流程与行动建议均已停止。暂停原因仅本人可见。</p><button className="secondary-button" onClick={() => navigate("/safety")}>安全退出</button></section>}
      {!status.seats[status.role === "A" ? "B" : "A"].joined && <section className="pair-layout"><div><p className="eyebrow">第一步 · 私下邀请</p><h1>房间已准备好，等另一席加入。</h1><p>邀请 30 分钟内只能兑换一次。持邀请链接本身不能读取任何报告。</p><div className="waiting-indicator"><span className="pulse" />A 已入席 · B 尚未加入</div><button className="text-button" onClick={() => run(async () => { const result = await api<{ inviteToken: string }>(`/api/rooms/${status.roomId}/invites`, { method: "POST", body: "{}" }); setCredentials((old) => ({ ...old, inviteToken: result.inviteToken })); }, "新邀请已生成，旧邀请立即失效。")}>换新邀请</button></div><div className="paper credential-card">{credentials.inviteToken ? <><h2>只发给这一位对方</h2><label className="card-field"><span>一次性邀请链接</span><textarea readOnly rows={4} value={`${window.location.origin}/#/room?invite=${encodeURIComponent(credentials.inviteToken)}`} onFocus={(e) => e.target.select()} /></label><p>核对短语：<strong>{credentials.phrase}</strong></p></> : <><h2>邀请已在创建时显示</h2><p>如未保存，请换一个新邀请。旧邀请会立即失效。</p></>}{credentials.recoveryToken && <details className="recovery-box"><summary>保存我的一次性恢复凭据</summary><p>仅用于清理 Cookie 后找回本席，使用后轮换。</p><code>{credentials.recoveryToken}</code></details>}</div></section>}

      {status.seats.A.joined && status.seats.B.joined && !status.pairConfirmed && <section className="narrow-section"><p className="eyebrow">第二步 · 核对身边的人</p><h1>通过电话或当面核对短语。</h1><p>不要仅凭邀请链接开始交换。两席分别输入同一短语后，才允许继续。</p><div className="paper phrase-card"><span>本次核对短语</span><strong>{credentials.phrase || status.pairPhrase || "请查看创建或加入时显示的短语"}</strong><label className="card-field"><span>输入对方告诉你的短语</span><input className="text-input" value={phrase} onChange={(e) => setPhrase(e.target.value)} /></label><button className="primary-button" disabled={!phrase || loading} onClick={() => run(() => api(`/api/rooms/${status.roomId}/pair/confirm`, { method: "POST", body: JSON.stringify({ phrase }) }), "本席已核对，等待双方确认。 ")}>确认是这位对方</button>{credentials.recoveryToken && <details className="recovery-box"><summary>我的一次性恢复凭据</summary><code>{credentials.recoveryToken}</code></details>}</div></section>}

      {status.pairConfirmed && !status.paused && <>
        {audience(status, "本机草稿与私密分析：仅我可见", bothSealed ? "已签封卡与共同页：双方可见" : "对方尚未签封前：等待两页就绪")}
        {bothSealed && <nav className="task-tabs" aria-label="双人后续任务"><button className={followup === "joint" ? "active" : ""} onClick={() => setFollowup("joint")}>共同页</button><button className={followup === "reflect" ? "active" : ""} onClick={() => setFollowup("reflect")}>换座复述</button><button className={followup === "agreement" ? "active" : ""} onClick={() => setFollowup("agreement")}>订一件小事</button></nav>}
        <section className="room-task">
          <div className="room-primary">
            {!status.own.entryVersion && !ownSealed && <div className="writing-view"><div className="section-heading"><div><p className="eyebrow">各写一页 · 三问都可跳过</p><h1>只写自己经历的一件事。</h1></div><span className="privacy-label">当前仅本机内存</span></div><div className="paper manuscript writing-card"><label className="card-field"><span>发生了什么？只写你观察到的经历</span><textarea rows={4} maxLength={1200} value={drafts.event} onChange={(e) => updateDraft("event", e.target.value)} placeholder="例如：约好六点见，我等了二十分钟。" /></label><label className="card-field"><span>我当时怎么理解？</span><textarea rows={4} maxLength={1200} value={drafts.reading} onChange={(e) => updateDraft("reading", e.target.value)} placeholder="把当时的解释写下来，不代表它是事实。" /></label><label className="card-field"><span>我希望下次怎样？</span><textarea rows={4} maxLength={1200} value={drafts.wish} onChange={(e) => updateDraft("wish", e.target.value)} /></label><div className="length-note"><span>离开页面会丢失未提交草稿，请勿写入姓名、具体宿舍、班级或第三人信息。</span><span className={combinedLength > 1200 ? "over" : ""}>{combinedLength}/1200</span></div>{!preview ? <button className="primary-button" disabled={combinedLength < 1 || combinedLength > 1200 || loading} onClick={() => setPreview(sanitize(`发生了什么：${drafts.event}\n当时的理解：${drafts.reading}\n希望下次：${drafts.wish}`.trim()))}>先预览脱敏结果</button> : <div className="redaction-preview"><h3>发送前，请逐字检查</h3><textarea rows={8} maxLength={1200} value={preview} onChange={(e) => setPreview(e.target.value)} /><p>手机号、网址、证件和长编号已替换。姓名、小众经历等无法保证自动识别，请主动删除。</p>{!accepted.ai && <label className="check-row"><input type="checkbox" checked={accepted.ai} onChange={(e) => setAccepted({ ...accepted, ai: e.target.checked })} /><span>单独同意将以上脱敏稿交给 AI 分析；不勾选则只能保留本机模板</span></label>}<div className="submit-audience"><span>下一步：仅本人与服务端处理链可见，另一席看不到正文和字数</span><button className="primary-button" disabled={loading || !preview.trim()} onClick={submitEntry}>确认并私密提交</button></div></div>}</div></div>}

            {!!status.own.entryVersion && !ownSealed && !shareMode && <div className="analysis-view"><div className="section-heading"><div><p className="eyebrow">仅我可见 · 页边批注</p><h1>先校正 AI 对我的理解。</h1></div><button className="text-button" onClick={() => run(() => api(`/api/rooms/${status.roomId}/me/entry`, { method: "DELETE", body: JSON.stringify({ expectedRevision: status.revision }) }), "私密稿与分析已停止读取。 ")}>删除私密稿</button></div>{generating ? <div className="paper generation-sheet" role="status"><div className="empty-lines" aria-hidden="true"><span /><span /><span /></div><h2>正在整理已确认的内容</h2><p>安静等待真实结果；打字、切换或撤回不会播放生成音效。</p></div> : <div className="paper manuscript analysis-live"><div className="analysis-toolbar"><span>脱敏稿第 {status.own.entryVersion} 版已提交</span><button className="secondary-button" disabled={loading || generating || !status.own.aiConsent} onClick={() => void analyze()}>{analysis || status.own.analysis ? "重新分析" : "让 AI 检查这一页"}</button></div>{(() => { const visible = analysis || status.own.analysis; if (!visible) return <div className="manual-template"><h2>也可以完全手写</h2><p>{status.own.aiConsent ? "AI 未运行或不可用时，可以直接写下要给对方的分享卡。真实房不会用虚构示例填充失败请求。" : "本稿未授权 AI 处理。可以直接写下分享卡；只有签封内容会与对方相遇。"}</p>{status.own.analysisState === "failed" && <p className="error-note">{errorMessage(new ApiError(503, status.own.analysisError || "model_unavailable"))}</p>}<div className="button-row"><button className="secondary-button" disabled={!status.own.aiConsent || generating} onClick={() => void analyze()}>重试分析</button><button className="primary-button" onClick={() => setShareMode(true)}>直接手写分享卡</button></div></div>; const firstRef = visible.claims?.[0]?.refs?.[0]; const quote = status.own.sourceSentences?.find(item => item.id === firstRef)?.text || status.own.sanitizedText || "回到你确认的脱敏稿"; return <><div className="margin-source"><button className="source-quote mark" type="button" aria-expanded={annotationOpen} onClick={() => setAnnotationOpen(!annotationOpen)}><span>回到原句 · 点击展开页边批注</span><blockquote>{quote}</blockquote></button>{annotationOpen && <div className="margin-notes">{visible.claims?.map((claim) => { const key = claim.originalStatement || claim.statement; const label = claim.kind === "动机" || claim.support === "目前是猜测" ? "我当时的理解" : "我看到的"; return <article className={`margin-note ${label === "我当时的理解" ? "is-guess" : ""}`} key={key}><span className="lens-tag">{label}</span><h3>{claim.statement}</h3><p>{claim.gap}</p><small>来源：{claim.refs.join("、") || "无"} · {status.own.sourceSentences?.filter(item => claim.refs.includes(item.id)).map(item => item.text).join(" ")}</small>{editingClaim === key ? <div className="lens-edit"><textarea rows={3} maxLength={240} value={claimDrafts[key] ?? claim.statement} onChange={(event) => setClaimDrafts({ ...claimDrafts, [key]: event.target.value })} /><div className="button-row"><button className="primary-button" onClick={() => updateClaim(claim, "edit")}>保存我的说法</button><button className="text-button" onClick={() => setEditingClaim("")}>取消</button></div></div> : <div className="button-row"><button className="text-button" onClick={() => setEditingClaim(key)}>修改这条批注</button><button className="text-button" onClick={() => updateClaim(claim, "delete")}>删除</button><button className="text-button" onClick={() => updateClaim(claim, "skip")}>略过</button></div>}</article>; })}</div>}</div><h3 id="feelings-title" tabIndex={-1}>可能的心情 <span>由你决定是否保留</span></h3>{visible.feelings?.map((feeling, index) => <div className="feeling-card" key={`${feeling.maybe}-${index}`}><p>{feeling.maybe}</p><small>{feeling.check}</small><button className="text-button" disabled={loading} onClick={() => { const aiCard = visible.proposedCard; if (!aiCard) return; const correction = { maybe: feeling.maybe, terms: feelingTerms(feeling, aiCard) }; const nextCorrections = [...corrections.filter(item => item.maybe !== feeling.maybe), correction]; const nextAnalysis = { ...visible, feelings: visible.feelings?.filter((_, i) => i !== index) }; const nextCard = removeFeelingFromCard(card, feeling, aiCard); void run(async () => { const result = await api<{ corrections?: FeelingCorrection[]; claimCorrections?: ClaimCorrection[]; cardDraft?: Card | null }>(`/api/rooms/${status.roomId}/me/analysis/corrections`, { method: "PUT", body: JSON.stringify({ entryVersion: status.own.entryVersion, removedFeelings: nextCorrections, claimCorrections, cardDraft: nextCard, expectedRevision: status.revision }) }); setAnalysis(nextAnalysis); setCorrections(result.corrections || nextCorrections); setClaimCorrections(result.claimCorrections || claimCorrections); setCard(result.cardDraft || nextCard); }, "删除已保存到当前稿件版本，刷新后仍会生效。 "); }}>这个推测不像我，删除</button></div>)}{visible.reasoning?.map((item, index) => <div className="alternative-card" key={`${item.reading}-${index}`}><span>这里还有一种可能</span><p>{item.alternative}</p><small>{item.check}</small></div>)}<div className="analysis-next"><button className="primary-button" onClick={() => setShareMode(true)}>写下愿意分享的一句 <span>→</span></button></div></>; })()}</div>}</div>}

            {bothSealed && followup === "joint" && <div className="joint-live"><div className="section-heading"><div><p className="eyebrow">两席签封版本一致</p><h1>两页相遇。</h1></div><span className="privacy-label">双方可见</span></div><div className="joint-spread">{(["A", "B"] as Role[]).map((side) => { const visibleCard = side === status.role ? status.own.card : status.other.card; return visibleCard ? <article className={`paper joint-card card-${side.toLowerCase()}`} key={side}><div className="page-meta"><span>{side} 已确认的页</span><span>版本 {visibleCard.version || 1}</span></div><h3>{visibleCard.event}</h3><dl><div><dt>影响</dt><dd>{visibleCard.impact}</dd></div><div><dt>需要</dt><dd>{visibleCard.need}</dd></div></dl></article> : null; })}</div>{!joint ? <div className="joint-loading"><p>两张卡已经可以阅读。共同分析只接收这两张卡，不会调取私密分析或原稿。</p>{status.jointState === "failed" && <p className="error-note">{errorMessage(new ApiError(503, status.jointError || "model_unavailable"))}</p>}<button className="secondary-button" disabled={loading} onClick={requestJoint}>{status.jointState === "failed" ? "重试共同分析" : status.jointState === "running" ? "读取共同分析进度" : "生成共同页"}</button></div> : <div className="paper joint-result"><div className="page-meta"><span>共同分析 · AI 生成，可修正</span><span>仅来自两张已授权卡</span></div>{joint.openQuestion && <div className="open-question"><span>还想确认</span><h2>{joint.openQuestion}</h2></div>}<div className="joint-report">{joint.overlap?.map((item, index) => <div key={index}><span className="report-index">重合</span><p>{item.text}</p><small>来源：{item.refs.join("、")}</small></div>)}{joint.differences?.map((item, index) => <div key={index}><span className="report-index">分歧</span><p>{item.sideA}<br />{item.sideB}</p><small>来源：{item.refs.join("、")}</small></div>)}</div>{joint.actions?.[0] && <button className="secondary-button" onClick={() => setAction(joint.actions![0])}>采用这条小实验草案</button>}</div>}</div>}
          </div>

          {!status.own.entryVersion && !ownSealed && <aside className="share-preview share-sheet writing-boundary"><div className="page-meta"><span>愿意分享的一句</span><span>尚未展开</span></div><h2>这一页，先留给你自己。</h2><p className="section-intro">左侧原稿不会自动进入右页。提交并校正后，你可以亲手写下要让对方读到的一句话。</p><div className="boundary-lines" aria-hidden="true"><span /><span /><span /></div><p className="boundary-note">对方可见的只有你明确填写并签封的内容。</p></aside>}
          {!ownSealed && !!status.own.entryVersion && shareMode && <aside className="share-preview share-sheet live-share"><div className="page-meta"><span>愿意分享的三句话</span><span>待签封</span></div><h2>对方只会看到这页</h2><p className="section-intro">可改、可删、可留白。签封不会共享上面的私密分析。</p>{(["event", "impact", "need"] as const).map((key) => <label className="card-field" key={key}><span>{{ event: "发生了什么", impact: "对我的影响", need: "我希望下次怎样" }[key]}</span><textarea rows={3} maxLength={160} value={card[key]} onChange={(e) => setCard({ ...card, [key]: e.target.value })} /></label>)}<button className="secondary-button full-width" disabled={!card.event.trim() && !card.impact.trim() && !card.need.trim()} onClick={() => setSealPreview(true)}>预览对方所见</button><button className="text-button full-width" onClick={() => setShareMode(false)}>返回页边批注</button></aside>}
        </section>

        {ownSealed && !bothSealed && <section className="waiting-room"><span className="pulse" /><h2>我的一页已签封，等待另一页。</h2><p>对方不会看到你的草稿、私密分析或催促提示。你可以离开，之后在原设备回来。</p><button className="text-button" onClick={() => run(() => api(`/api/rooms/${status.roomId}/revoke`, { method: "POST", body: JSON.stringify({ scope: "card", targetId: status.own.card?.id }) }), "分享卡已撤回，旧共同页和关联授权已失效。 ")}>撤回我的分享卡</button></section>}

        {canReflect && followup === "reflect" && <section className="followup-section"><div className="section-heading"><div><p className="eyebrow">换座复述</p><h2>理解是否接近，由本人回答。</h2></div><span className="privacy-label">主动发送后双方可见</span></div><div className="reflection-live-grid"><div className="paper compose-reflection"><label className="card-field"><span>试着用我的话说：“你在意的是……吗？”</span><textarea rows={4} maxLength={240} value={reflectionText} onChange={(e) => setReflectionText(e.target.value)} /></label><div className="submit-audience"><span>下一步：先发送给 {status.role === "A" ? "B" : "A"}，对方可更正或跳过</span><button className="primary-button" disabled={!reflectionText.trim() || loading} onClick={() => run(() => api(`/api/rooms/${status.roomId}/reflections`, { method: "POST", body: JSON.stringify({ text: reflectionText, sourceRevision: status.revision }) }), "复述已发送。 ") }>预览并发送</button></div></div><div className="reflection-list">{status.reflections?.filter((item) => item.status !== "revoked").map((item) => <article className={`message ${item.author === "A" ? "from-a" : "from-b"}`} key={item.id}><span>{item.author} 对 {item.recipient} 的复述 · {item.status}</span><p>{item.text}</p>{item.correction && <p><strong>本人更正：</strong>{item.correction}</p>}{item.recipient === status.role && item.status === "sent" && <div className="receipt-actions"><button className="secondary-button" onClick={() => run(() => api(`/api/reflections/${item.id}`, { method: "PATCH", body: JSON.stringify({ decision: "接近我的意思", revision: item.revision }) }), "已回复：接近我的意思。 ")}>接近我的意思</button><label className="card-field"><span>我想换个说法</span><textarea rows={2} value={correction} onChange={(e) => setCorrection(e.target.value)} /></label><button className="primary-button" disabled={!correction.trim()} onClick={() => run(() => api(`/api/reflections/${item.id}`, { method: "PATCH", body: JSON.stringify({ decision: "我想换个说法", correction, revision: item.revision }) }), "已用本人的措辞更正。 ")}>发送我的更正</button><button className="text-button" onClick={() => run(() => api(`/api/reflections/${item.id}`, { method: "PATCH", body: JSON.stringify({ decision: "先跳过", revision: item.revision }) }))}>先跳过</button></div>}</article>)}</div></div></section>}

        {canReflect && followup === "agreement" && <section className="followup-section"><div className="section-heading"><div><p className="eyebrow">订一件小事</p><h2>一方同意只是草案，双方同版确认才生效。</h2></div></div><div className="paper agreement-editor"><div className="action-fields">{(["trigger", "actor", "step", "say", "fallback"] as const).map((key) => <label className="card-field" key={key}><span>{{ trigger: "什么时候", actor: "谁来做", step: "具体动作", say: "可以这样说", fallback: "做不到时的兜底" }[key]}</span><textarea rows={2} maxLength={240} value={action[key]} onChange={(e) => setAction({ ...action, [key]: e.target.value })} /></label>)}</div><div className="submit-audience"><span>修改后，双方之前的同意全部失效</span><button className="secondary-button" disabled={!action.step.trim() || loading} onClick={() => run(() => api(`/api/rooms/${status.roomId}/agreement`, { method: "PUT", body: JSON.stringify({ action, expectedRevision: status.revision }) }), "约定草案已更新，请双方重新确认。 ")}>保存约定草案</button></div>{status.agreement && <div className="dual-accept">{(["A", "B"] as Role[]).map((side) => <button key={side} disabled={side !== status.role || loading} className={agreementAccepted(side) ? "accepted" : ""} onClick={() => run(() => api(`/api/agreements/${status.agreement!.id}/accept`, { method: "POST", body: JSON.stringify({ version: status.agreement!.version }) }), "本席确认已记录。 ")}><span>{agreementAccepted(side) ? "✓" : "○"}</span>{side} {side === status.role ? "愿意试一次" : agreementAccepted(side) ? "已确认" : "等待确认"}<small>{side === status.role ? "只确认当前版本" : "由该席设备独立操作"}</small></button>)}</div>}<p className="agreement-status">{status.agreement ? agreementAccepted("A") && agreementAccepted("B") ? "双方已确认当前版本，小约定生效。" : "当前为草案，尚未双方确认。" : "还没有约定。跳过也可以结束。"}</p></div></section>}

        <section className="room-tools"><button className="text-button" onClick={() => setShowPublication(!showPublication)}>{showPublication ? "收起共同投稿" : "可选：共同预览公共练习"}</button><button className="text-button" onClick={() => run(() => api(`/api/rooms/${status.roomId}/revoke`, { method: "POST", body: JSON.stringify({ scope: "card", targetId: status.own.card?.id }) }), "我的卡已撤回。对方下一次同步会清空旧共同页。 ")}>撤回我的分享卡</button><button className="danger-text" onClick={() => { if (window.confirm("确定结束并删除这个房间？双方所有读取会立即失效。")) { setLoading(true); void api(`/api/rooms/${status.roomId}`, { method: "DELETE" }).then(() => navigate("/")).catch((caught) => setError(errorMessage(caught))).finally(() => setLoading(false)); } }}>结束并删除房间</button></section>

        {showPublication && <section className="paper publication-editor"><div className="page-meta"><span>公共练习候选 · 隔离审核演练</span><span>任一修改均需重新双签</span></div><h2>公众将看到以下每一个字。</h2><p>请删除可组合识别的细节。真实公开发布默认关闭；此流程用于虚构验收，不代表已面向公众开放。</p>{(["situation", "needOne", "needTwo", "question"] as const).map((key) => <label className="card-field" key={key}><span>{{ situation: "泛化情境", needOne: "一种需要", needTwo: "另一种需要", question: "请大家补一个办法" }[key]}</span><textarea rows={2} maxLength={240} value={publicPayload[key]} onChange={(e) => setPublicPayload({ ...publicPayload, [key]: e.target.value })} /></label>)}<button className="primary-button" disabled={loading} onClick={() => run(() => api(`/api/rooms/${status.roomId}/publications`, { method: "POST", body: JSON.stringify({ payload: publicPayload, rehearsal: true }) }), "候选副本已创建，需两席逐字同意并审核。 ")}>生成共同预览</button>{status.publication && <div className="publication-status"><p>状态：{status.publication.state}</p><button className="secondary-button" onClick={() => run(() => api(`/api/publications/${status.publication!.id}/consents`, { method: "POST", body: JSON.stringify({ contentHash: status.publication!.contentHash }) }), "本席公开许可已记录。 ")}>我逐字同意这一版</button><button className="text-button" onClick={() => run(() => api(`/api/rooms/${status.roomId}/revoke`, { method: "POST", body: JSON.stringify({ scope: "publication", targetId: status.publication!.id }) }), "投稿已撤回并停止对外提供。 ")}>撤回投稿</button></div>}</section>}

        {status.agreement && <section className="checkin-section"><h3>24 小时后回来看看</h3><p>回访默认仅本人可见，不用于证明产品减少争吵。</p><select value={checkin} onChange={(e) => setCheckin(e.target.value)}><option>试过，有用</option><option>试过，要改</option><option>还没机会</option></select><label className="check-row"><input type="checkbox" id="share-checkin" /><span>把这条回访分享给对方</span></label><button className="secondary-button" onClick={() => { const share = (document.getElementById("share-checkin") as HTMLInputElement)?.checked || false; void run(() => api(`/api/rooms/${status.roomId}/checkins`, { method: "POST", body: JSON.stringify({ outcome: checkin, shareOptIn: share }) }), "回访已记录。 "); }}>保存回访</button></section>}
      </>}
      {error && <div className="error-note floating-message" role="alert">{error}<button onClick={() => setError("")} aria-label="关闭错误提示">×</button></div>}
      {notice && <div className="success-note floating-message" role="status">{notice}<button onClick={() => setNotice("")} aria-label="关闭成功提示">×</button></div>}
    </main>
    <SharePreview
      open={sealPreview}
      fields={[
        { label: "发生了什么", value: card.event },
        { label: "对我的影响", value: card.impact },
        { label: "我希望下次怎样", value: card.need },
      ]}
      note="这是本机预览。另一席签封后，才会看到你确认的这一页；修改或撤回会让旧共同页失效。"
      confirmLabel="确认，签封这一页"
      onConfirm={() => void seal()}
      onClose={() => setSealPreview(false)}
    />
    <SafetyDialog open={safetyOpen} onClose={() => setSafetyOpen(false)} onExit={() => navigate("/safety")} onPause={() => { setSafetyOpen(false); void run(() => api(`/api/rooms/${status.roomId}/revoke`, { method: "POST", body: JSON.stringify({ scope: "safety" }) }), "本轮已暂停，对方只会看到中性提示。 "); }} /></div>;
}

function RoomHeader({ navigate, title, onSafety }: { navigate: (path: string) => void; title: string; onSafety?: () => void }) {
  return <header className="topbar"><button className="brand-button" onClick={() => navigate("/")}><span className="brand-mark">对页</span><span>{title}</span></button><div><span className="fiction-badge">真实双席 · 请只用虚构测试内容</span>{onSafety && <button className="text-button" onClick={onSafety}>我担心安全</button>}</div></header>;
}

function SafetyDialog({ open, onClose, onExit, onPause }: { open: boolean; onClose: () => void; onExit: () => void; onPause?: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (open) dialogRef.current?.showModal(); else dialogRef.current?.close(); }, [open]);
  return <dialog ref={dialogRef} className="safety-dialog" onClose={onClose}><form method="dialog"><p className="eyebrow">仅我可见的求助入口</p><h2>你可以先离开这次复盘。</h2><p>如果你担心被伤害、跟踪、强迫或有迫切自伤风险，请联系信任的人或当地紧急援助。筛查可能漏判或误判，你不需要先证明危险。</p><p>对方只会看到“本轮已暂停”，不会看到求助原因或关键词。</p><button className="primary-button" type="button" onClick={onExit}>安全退出</button>{onPause && <button className="secondary-button" type="button" onClick={onPause}>暂停本轮，不说明原因</button>}<button className="secondary-button" value="cancel">继续留在这里</button></form></dialog>;
}

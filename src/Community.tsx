import { useEffect, useState } from "react";
import { api, errorMessage } from "./api";

type Comment = { id: string; body: string; tag: string; createdAt?: string };
type OwnComment = Comment & { publicationId: string; state: string };
type Exercise = { id: string; title: string; one: string; two: string; question: string; tag: string; server?: boolean; comments?: Comment[] };
const seeds: Exercise[] = [
  { id: "late", title: "约定时间快到了，对方说可能会晚", one: "等的人想安排接下来的时间。", two: "晚到的人想给出可靠的信息。", question: "时间还没定，第一句话怎样给对方一个选择？", tag: "提前告知" },
  { id: "exam", title: "考试周里，一条消息很久没有回复", one: "发消息的人想知道自己没有被忘记。", two: "复习的人想保留一段完整专注的时间。", question: "怎样约定一段彼此都能做到的回复方式？", tag: "给出选择" },
  { id: "cancel", title: "期待很久的约会，被临时取消", one: "被取消的人想让自己的失望被听见。", two: "取消的人想说明限制，而不是被迫承诺。", question: "下一次重新安排时，可以先确认哪一件事？", tag: "先确认理解" },
];

export function Community({ navigate }: { navigate: (path: string) => void }) {
  const [exercises, setExercises] = useState(seeds);
  const [selected, setSelected] = useState<Exercise>(seeds[0]);
  const [reply, setReply] = useState("");
  const [tag, setTag] = useState("给出选择");
  const [saved, setSaved] = useState(false);
  const [submitReal, setSubmitReal] = useState(false);
  const [message, setMessage] = useState("");
  const [serverState, setServerState] = useState("正在读取真实社区状态…");
  const [reportReason, setReportReason] = useState("");
  const [showReport, setShowReport] = useState(false);
  const [myComments, setMyComments] = useState<OwnComment[]>([]);
  const [appealTarget, setAppealTarget] = useState<{ publicationId: string; commentId: string } | null>(null);

  useEffect(() => {
    let active = true;
    void api<{ items?: Record<string, unknown>[]; exercises?: Record<string, unknown>[]; commentsEnabled?: boolean } | Record<string, unknown>[]>("/api/exercises").then((result) => {
      if (!active) return;
      const list = Array.isArray(result) ? result : result.items || result.exercises || [];
      const live = list.map((item, index): Exercise => ({
        id: String(item.id || item.publicId || `live-${index}`), title: String(item.situation || ""),
        one: String(item.needOne || ""), two: String(item.needTwo || ""), question: String(item.question || ""),
        tag: "已通过审核", server: true, comments: Array.isArray(item.comments) ? item.comments as Comment[] : [],
      })).filter((item) => item.title && item.question);
      if (live.length) setExercises([...seeds, ...live]);
      setServerState(!Array.isArray(result) && result.commentsEnabled ? "真实点评已开放，仍须先审后展示" : "真实对外点评默认关闭，本机练习始终可用");
    }).catch(() => { if (active) setServerState("真实社区状态未读取；以下团队虚构题与本机练习不受影响"); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    void api<{ comments: OwnComment[] }>("/api/comments/mine").then((result) => {
      if (active) setMyComments(result.comments || []);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  const save = async () => {
    setMessage(""); setSaved(false);
    if (submitReal) {
      if (!selected.server) { setMessage("团队常驻虚构题只接受本机练习；真实点评入口用于服务端发布的练习题。"); return; }
      try {
        await api(`/api/exercises/${selected.id}/comments`, { method: "POST", body: JSON.stringify({ body: reply, tag }) });
        setMessage("点评已提交，审核通过后才会公开显示。");
      } catch (caught) {
        setMessage(errorMessage(caught));
        return;
      }
    }
    setSaved(true);
  };

  const report = async () => {
    setMessage("");
    try {
      const target = appealTarget || { publicationId: selected.id, commentId: "" };
      await api(`/api/exercises/${target.publicationId}/reports`, { method: "POST", body: JSON.stringify({ reason: reportReason, ...(target.commentId ? { commentId: target.commentId, appeal: true } : {}) }) });
      setMessage(appealTarget ? "申诉已提交，审核员会复核。" : "举报已提交。若涉及可识别当事人，将先隐藏再复核。");
      setShowReport(false); setReportReason(""); setAppealTarget(null);
    } catch (caught) { setMessage(errorMessage(caught)); }
  };

  const withdrawComment = async (id: string) => {
    setMessage("");
    try {
      await api(`/api/comments/${id}`, { method: "DELETE" });
      setMyComments((old) => old.filter((item) => item.id !== id));
      setMessage("点评已撤回，公开列表与旧详情已停止提供。");
    } catch (caught) { setMessage(errorMessage(caught)); }
  };

  return <div className="app-shell"><header className="topbar"><button className="brand-button" onClick={() => navigate("/")}><span className="brand-mark">对页</span><span>公共练习区</span></button><span className="fiction-badge">虚构题与真实投稿分开标识</span></header><main className="community-main"><div className="section-heading"><div><p className="eyebrow">不评价当事人，只补一个办法</p><h1>如果是你，会先试哪一句？</h1></div><span className="privacy-label">练习回复默认仅本机可见</span></div><p className="community-server-state" role="status">{serverState}</p><div className="community-layout"><div className="exercise-list">{exercises.map((seed, index) => <button className={selected.id === seed.id ? "exercise-item selected" : "exercise-item"} key={seed.id} onClick={() => { setSelected(seed); setSaved(false); setMessage(""); setSubmitReal(false); }}><span>练习 {String(index + 1).padStart(2, "0")} · {seed.tag}</span><strong>{seed.title}</strong><small>{seed.server ? "服务端审核发布 · 不含房间映射" : "团队原创虚构题"} →</small></button>)}</div><article className="paper exercise-detail"><div className="page-meta"><span>{selected.server ? "已发布公共练习" : "团队原创虚构题"}</span><span>无房间与原文信息</span></div><h2>{selected.title}</h2><div className="exercise-needs"><p>{selected.one}</p><p>{selected.two}</p></div><h3>{selected.question}</h3><div className="example-reply"><span>一条可试做法</span><p>时间没定也可以先说有变，让等的人自己决定要不要先走。</p></div>{selected.comments?.map((comment) => <div className="approved-comment" key={comment.id}><span>{comment.tag} · 已审点评</span><p>{comment.body}</p></div>)}<label className="card-field"><span>练习标签</span><select className="text-input" value={tag} onChange={(event) => setTag(event.target.value)}><option>提前告知</option><option>给出选择</option><option>先确认理解</option></select></label><label className="card-field"><span>下次遇到……我会试试……（120 字内）</span><textarea rows={4} maxLength={120} value={reply} onChange={(event) => { setReply(event.target.value); setSaved(false); setMessage(""); }} placeholder="写一个具体动作，不评价任何人。" /></label>{selected.server && <label className="check-row"><input type="checkbox" checked={submitReal} onChange={(event) => setSubmitReal(event.target.checked)} /><span>同时提交真实点评。需受信认证状态，先审后展示；不勾选则只留本机。</span></label>}<div className="submit-audience"><span>下一步：{submitReal ? "提交服务端待审，不会立即公开" : "只保存到当前页面，不写入真实社区"}</span><button className="primary-button" disabled={!reply.trim()} onClick={() => void save()}>{submitReal ? "提交审核" : "保存本机练习"}</button></div>{saved && <p className="gentle-feedback" role="status">已保存于当前页面。刷新或离开后清空。</p>}{message && <p className="error-note" role="status">{message}</p>}{selected.server && <div className="report-entry"><button className="text-button" onClick={() => setShowReport(!showReport)}>举报可识别细节或不当内容</button>{showReport && <div><label className="card-field"><span>举报理由</span><textarea rows={2} maxLength={240} value={reportReason} onChange={(event) => setReportReason(event.target.value)} /></label><button className="secondary-button" disabled={!reportReason.trim()} onClick={() => void report()}>提交举报</button></div>}</div>}</article>{myComments.length > 0 && <section className="paper own-comments"><div className="page-meta"><span>我的真实点评</span><span>仅本人可见</span></div><h2>查看、申诉或撤回</h2>{myComments.map((comment) => <article key={comment.id}><p>{comment.body}</p><small>{comment.tag} · {comment.state}</small><div className="button-row">{comment.state === "hidden" && <button className="secondary-button" onClick={() => { setAppealTarget({ publicationId: comment.publicationId, commentId: comment.id }); setShowReport(true); }}>申诉隐藏决定</button>}<button className="text-button" onClick={() => void withdrawComment(comment.id)}>撤回点评</button></div></article>)}{showReport && appealTarget && <div><label className="card-field"><span>申诉理由</span><textarea rows={2} maxLength={240} value={reportReason} onChange={(event) => setReportReason(event.target.value)} /></label><button className="secondary-button" disabled={!reportReason.trim()} onClick={() => void report()}>提交申诉</button></div>}</section>}</div></main></div>;
}

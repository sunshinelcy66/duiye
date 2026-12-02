import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "./api";

type PublicPayload = { situation: string; needOne: string; needTwo: string; question: string };
type ModerationItem = {
  id: string;
  kind?: string;
  state: string;
  reason?: string;
  rehearsal?: boolean;
  payload?: PublicPayload;
  body?: string;
  tag?: string;
  createdAt?: string;
};
type Decision = "approve" | "reject" | "hide" | "restore" | "request_changes";

export function Moderation({ navigate }: { navigate: (path: string) => void }) {
  const [items, setItems] = useState<ModerationItem[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [decisions, setDecisions] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Record<string, PublicPayload>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await api<{ items?: ModerationItem[] } | ModerationItem[]>("/api/moderation");
      setItems(Array.isArray(result) ? result : result.items || []);
      setEditing({});
      setDrafts({});
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const decide = async (id: string, decision: Decision, payload?: PublicPayload) => {
    setError("");
    try {
      await api(`/api/moderation/${id}/decision`, {
        method: "POST",
        body: JSON.stringify({ decision, reason: decisions[id] || undefined, ...(payload ? { payload } : {}) }),
      });
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const editPayload = (item: ModerationItem, key: keyof PublicPayload, value: string) => {
    if (!item.payload) return;
    setDrafts(old => ({
      ...old,
      [item.id]: { ...(old[item.id] || item.payload!), [key]: value },
    }));
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <button className="brand-button" onClick={() => navigate("/")}><span className="brand-mark">对页</span><span>社区审核台</span></button>
        <span className="fiction-badge">公共候选副本专用</span>
      </header>
      <main className="moderation-main">
        <div className="section-heading">
          <div><p className="eyebrow">投稿 · 点评 · 举报 · 申诉</p><h1>只审公众将看到的内容。</h1><p>审核角色没有私密房正文、成员身份或来源 ID 的读取接口。</p></div>
          <button className="secondary-button" onClick={() => void load()}>刷新队列</button>
        </div>
        {error && <div className="error-note"><p>{error}</p>{error.includes("权限") && <a className="secondary-button" href="/__qoder_auth/start?return_path=%2Fmoderation">使用审核账号登录</a>}</div>}
        {loading ? <p role="status">正在读取审核队列…</p> : items.length === 0 ? (
          <div className="paper empty-moderation"><h2>当前没有待审项目</h2><p>真实房间的双签候选、待审点评或举报会出现在这里。演练内容会单独标识，不与真实公开混合。</p></div>
        ) : (
          <div className="moderation-list">
            {items.map(item => {
              const draft = drafts[item.id] || item.payload;
              return (
                <article className="paper moderation-item" key={item.id}>
                  <div className="page-meta"><span>{item.kind || "公共投稿"} · {item.state}</span><span>{item.rehearsal === false ? "真实候选" : "隔离审核演练"}</span></div>
                  {item.payload && draft ? (
                    editing[item.id] ? (
                      <div className="moderation-edit">
                        {([
                          ["situation", "情境", 300],
                          ["needOne", "一方需要", 240],
                          ["needTwo", "另一方需要", 240],
                          ["question", "开放问题", 240],
                        ] as const).map(([key, label, maxLength]) => (
                          <label className="card-field" key={key}><span>{label}</span><textarea rows={3} maxLength={maxLength} value={draft[key]} onChange={event => editPayload(item, key, event.target.value)} /></label>
                        ))}
                      </div>
                    ) : (
                      <><h2>{item.payload.situation}</h2><div className="exercise-needs"><p>{item.payload.needOne}</p><p>{item.payload.needTwo}</p></div><h3>{item.payload.question}</h3></>
                    )
                  ) : (
                    <><span className="report-index">{item.tag || "点评"}</span><p className="moderation-body">{item.body}</p></>
                  )}
                  {item.reason && <p className="gentle-feedback">举报或申诉理由：{item.reason}</p>}
                  <label className="card-field"><span>处理说明（拒发或下架时告知可修改方向）</span><textarea rows={2} maxLength={240} value={decisions[item.id] || ""} onChange={event => setDecisions({ ...decisions, [item.id]: event.target.value })} /></label>
                  {editing[item.id] && <p className="privacy-label">保存改稿会立即撤下候选，并清空双方旧许可；作者重新双签后才能送审。</p>}
                  <div className="button-row">
                    {editing[item.id] && draft ? (
                      <button className="primary-button" onClick={() => void decide(item.id, "request_changes", draft)}>保存改稿并要求重签</button>
                    ) : (
                      <button className="primary-button" onClick={() => void decide(item.id, item.state === "reported" ? "hide" : "approve")}>{item.state === "reported" ? "先隐藏再复核" : "审核通过"}</button>
                    )}
                    {item.payload && <button className="secondary-button" onClick={() => {
                      if (editing[item.id]) setEditing({ ...editing, [item.id]: false });
                      else {
                        setDrafts({ ...drafts, [item.id]: { ...item.payload! } });
                        setEditing({ ...editing, [item.id]: true });
                      }
                    }}>{editing[item.id] ? "取消改稿" : "修改公众副本"}</button>}
                    {!editing[item.id] && <button className="secondary-button" onClick={() => void decide(item.id, "reject")}>拒发并说明</button>}
                    {item.state === "hidden" && !editing[item.id] && <button className="secondary-button" onClick={() => void decide(item.id, "restore")}>复核后恢复</button>}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}

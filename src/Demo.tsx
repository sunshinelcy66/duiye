import { useMemo, useState } from "react";
import fixture from "./demo-case.json";
import { SharePreview } from "./SharePreview";

type Seat = "A" | "B";
type Card = (typeof fixture.seats.A.approvedCard);

function focusSoon(id: string) {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  window.requestAnimationFrame(() => document.getElementById(id)?.focus());
}

export function Demo({ onHome, onCommunity }: { onHome: () => void; onCommunity: () => void }) {
  const [stage, setStage] = useState<"opening" | "private" | "joint" | "reflection" | "agreement" | "exercise">("opening");
  const [choice, setChoice] = useState<number>();
  const [seat, setSeat] = useState<Seat>("A");
  const [removedFeelings, setRemovedFeelings] = useState<Record<Seat, number[]>>({ A: [], B: [] });
  const [removedClaims, setRemovedClaims] = useState<Record<string, boolean>>({});
  const [claimDrafts, setClaimDrafts] = useState<Record<string, string>>({});
  const [editingClaim, setEditingClaim] = useState("");
  const [annotationOpen, setAnnotationOpen] = useState(false);
  const [cards, setCards] = useState<Record<Seat, Card>>({
    A: { ...fixture.seats.A.approvedCard },
    B: { ...fixture.seats.B.approvedCard },
  });
  const [previewing, setPreviewing] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const [sealed, setSealed] = useState<Record<Seat, boolean>>({ A: false, B: true });
  const [reflectionStep, setReflectionStep] = useState(0);
  const [reflectionText, setReflectionText] = useState(fixture.reflection.firstTry);
  const [accepted, setAccepted] = useState<Record<Seat, boolean>>({ A: false, B: false });
  const [practice, setPractice] = useState("");
  const [practiceSent, setPracticeSent] = useState(false);

  const current = fixture.seats[seat];
  const guessIndex = current.privateAnalysis.claims.findIndex(claim => claim.support === "目前是猜测");
  const guessClaim = guessIndex >= 0 ? current.privateAnalysis.claims[guessIndex] : null;
  const guessKey = `${seat}:${guessIndex}`;
  const originalQuote = current.sentences?.[1]?.text || current.sentences?.[0]?.text || "";
  const originalCard = current.approvedCard;
  const cardChanged = (side: Seat) => (["event", "impact", "need"] as const).some(
    (key) => cards[side][key] !== fixture.seats[side].approvedCard[key],
  );
  const reportMatches = !cardChanged("A") && !cardChanged("B");
  const steps = useMemo(() => [
    ["opening", "读一页"], ["private", "我校正"], ["joint", "两页相遇"],
    ["reflection", "换座复述"], ["agreement", "订件小事"], ["exercise", "公开练习"],
  ] as const, []);

  const updateCard = (key: "event" | "impact" | "need", value: string) => {
    setCards((old) => ({ ...old, [seat]: { ...old[seat], [key]: value } }));
    setSealed((old) => ({ ...old, [seat]: false }));
  };

  return (
    <div className="app-shell demo-shell">
      <header className="topbar">
        <button className="brand-button" onClick={onHome} aria-label="返回对页首页"><span className="brand-mark">对页</span><span>双人冲突复盘本</span></button>
        <span className="fiction-badge">{fixture.label}</span>
        <button className="text-button" onClick={() => window.location.reload()}>重新开始</button>
      </header>
      <main className="demo-main">
        <div className="demo-heading">
          <div><p className="eyebrow">一个故事，两种经历</p><h1>{fixture.title}</h1></div>
          <div className="demo-seat-switch" aria-label="仅演示可切换角色">
            <span>演示视角</span>
            {(["A", "B"] as Seat[]).map((side) => <button key={side} className={seat === side ? "active" : ""} onClick={() => setSeat(side)}>{side === "A" ? "我等的人" : "B 晚到的人"}</button>)}
          </div>
        </div>
        <nav className="step-nav" aria-label="演示进度">
          {steps.map(([id, label], index) => <button key={id} className={stage === id ? "current" : ""} aria-current={stage === id ? "step" : undefined} onClick={() => {
            if (id === "joint" && (!sealed.A || !sealed.B)) return;
            if (["reflection", "agreement", "exercise"].includes(id) && (!sealed.A || !sealed.B)) return;
            setStage(id);
          }}><span>0{index + 1}</span>{label}</button>)}
        </nav>

        {stage === "opening" && <section className="reading-desk opening-spread" aria-label="故事试读：A 的一页与尚未翻开的 B 的一页">
          <div className="spread-pages">
          <article className="leaf leaf-left paper page-a">
            <div className="page-meta"><span>A 的一页</span><span>等的人</span></div>
            <h2>我一直在等。</h2>
            {fixture.seats.A.sentences.map((sentence) => <p className="source-line" key={sentence.id}><sup>{sentence.id}</sup>{sentence.text}</p>)}
            <div className="margin-note">“能确定的是经历，<br />不一定是对方的动机。”</div>
          </article>
          <article className={`leaf leaf-right paper page-b folded-page ${unfolded ? "reveal" : ""}`}>
            <div className="page-meta"><span>B 的一页</span><span>{unfolded ? "晚到的人" : "尚未翻开"}</span></div>
            {!unfolded ? <div className="fold-content"><span className="fold-glyph" aria-hidden="true" /><p className="fold-line">从另一边读，<br />会看到什么？</p><button className="secondary-button" type="button" onClick={() => setUnfolded(true)}>先看 B 的一页</button></div> : <div className="b-content"><h2>我也在等。</h2>{fixture.seats.B.sentences.map((sentence) => <p className="source-line" key={sentence.id}><sup>{sentence.id}</sup>{sentence.text}</p>)}<div className="margin-note">“我想等时间定了，<br />再告诉你。”</div></div>}
          </article>
          </div>
          <div className="opening-question">
            <p className="eyebrow">{unfolded ? "两页都读完了，你想向对方确认什么？" : fixture.openingChoice.question}</p>
            <div className="choice-list">{(unfolded ? ["读完两页，我想确认对方真正担心什么。", "我想先复述我理解到的等待。", "我想问一个让对方容易回答的问题。"] : fixture.openingChoice.options).map((option, index) => <button key={option} className={choice === index ? "selected" : ""} aria-pressed={choice === index} onClick={() => setChoice(index)}><span>{String.fromCharCode(65 + index)}</span>{option}</button>)}</div>
            {choice !== undefined && <div className="gentle-feedback" role="status">{unfolded ? ["先保留这个问题，不必急着判断谁对谁错。", "换座复述可以先说自己的理解，再请对方更正。", "一个好问题会给对方留下选择，而不是要求统一答案。"][choice] : fixture.openingChoice.feedback[choice]}</div>}
            <button className="primary-button" disabled={choice === undefined} onClick={() => { setUnfolded(true); setSeat("A"); setStage("private"); }}>翻到另一页 <span>→</span></button>
          </div>
        </section>}

        {stage === "private" && <section className="workspace-grid">
          <article className="paper manuscript analysis-page">
            <div className="page-meta"><span>{seat} 的私密校正页</span><span className="privacy-label">只有我可见</span></div>
            <h2 id="analysis-title" tabIndex={-1}>哪些是经历，哪些还要问？</h2>
            <p className="section-intro">这些推测可以被删掉。你的感受不需要向别人证明。</p>
            <div className="private-lens">
              <button className="source-quote mark" type="button" aria-expanded={annotationOpen} onClick={() => setAnnotationOpen(!annotationOpen)}><span>回到原句 · 点击展开页边批注</span><blockquote>{originalQuote}</blockquote></button>
              {annotationOpen && <div className="lens-grid">
                <article className="lens-card lens-fact"><span className="lens-tag">经历</span><h3>{seat === "A" ? "看见对方消息" : "汇报拖堂了"}</h3><p>{current.sentences?.[0]?.text}</p><small>这是你写下的观察，不需要向对方证明。</small></article>
                {guessClaim && (removedClaims[guessKey] ? <div className="lens-removed"><span>推测已删除</span><p>这条解释不会再进入你的分析视图。</p></div> : <article className="lens-card lens-guess"><span className="lens-tag">推测</span><h3>{claimDrafts[guessKey] || guessClaim.statement}</h3><p>这是当时的解释，不是已经确认的事实。</p>{editingClaim === guessKey ? <div className="lens-edit"><textarea rows={3} maxLength={160} value={claimDrafts[guessKey] ?? guessClaim.statement} onChange={(event) => setClaimDrafts({ ...claimDrafts, [guessKey]: event.target.value })} /><div className="button-row"><button className="primary-button" onClick={() => setEditingClaim("")}>保存我的说法</button><button className="text-button" onClick={() => setEditingClaim("")}>取消</button></div></div> : <div className="button-row"><button className="secondary-button" onClick={() => { setRemovedClaims({ ...removedClaims, [guessKey]: true }); focusSoon("analysis-title"); }}>删掉这条推测</button><button className="text-button" onClick={() => setEditingClaim(guessKey)}>改写成我的理解</button></div>}</article>)}
              </div>}
            </div>
            <div className="claim-list">{current.privateAnalysis.claims.map((claim, index) => {
              const key = `${seat}:${index}`;
              if (removedClaims[key]) return null;
              const statement = claimDrafts[key] || claim.statement;
              return <details className="claim-card" key={key}>
                <summary><span className={`claim-kind ${claim.support === "目前是猜测" ? "guess" : ""}`}>{claim.kind} · {claim.support}</span><strong>{statement}</strong></summary>
                <div className="claim-detail"><p>{claim.gap}</p><p className="question-line">可以问：{claim.question}</p><small>来源：{claim.refs.join("、")} · {current.sentences.filter((s) => claim.refs.includes(s.id)).map((s) => s.text).join(" ")}</small></div>
              </details>;
            })}</div>
            <h3 id="feelings-title" tabIndex={-1}>可能的心情 <span>由你决定是否保留</span></h3>
            {current.privateAnalysis.feelings.map((feeling, index) => removedFeelings[seat].includes(index) ? <div className="removed-note" key={feeling.maybe}>这条推测已删除，不会进入分享卡。</div> : <div className="feeling-card" key={feeling.maybe}><p>{feeling.maybe}</p><small>{feeling.check}</small><button className="text-button" onClick={() => { setRemovedFeelings((old) => ({ ...old, [seat]: [...old[seat], index] })); focusSoon("feelings-title"); }}>这个推测不像我，删除</button></div>)}
            {current.privateAnalysis.reasoning.map((item) => <div className="alternative-card" key={item.reading}><span>这里还有一种可能</span><p>{item.alternative}</p><small>{item.check}</small></div>)}
          </article>
          <aside className="share-preview share-sheet">
            <div className="page-meta"><span>愿意分享的三句话</span><span>{sealed[seat] ? "已签封" : "待确认"}</span></div>
            <h2>对方只会看到这页</h2>
            <p className="section-intro">事件、影响和需要。私密分析、原文和已删除的推测都不在其中。</p>
            {(["event", "impact", "need"] as const).map((key) => <label className="card-field" key={key}><span>{{ event: "发生了什么", impact: "它怎样影响我", need: "我希望下次怎样" }[key]}</span><textarea value={cards[seat][key]} maxLength={160} rows={3} onChange={(event) => updateCard(key, event.target.value)} /></label>)}
            <button className="secondary-button full-width" onClick={() => setPreviewing(true)}>预览对方所见</button>
            {sealed.A && sealed.B && <button className="page-turn-button" onClick={() => setStage("joint")}>看两页相遇 <span>→</span></button>}
          </aside>
        </section>}

        {stage === "joint" && <section>
          <div className="section-heading"><div><p className="eyebrow">双方批准的版本</p><h2>两页相遇，分歧也可以保留。</h2></div><span className="privacy-label">双方可见 · 不含私密分析</span></div>
          <div className="joint-spread">
            {(["A", "B"] as Seat[]).map((side) => <article className={`paper joint-card card-${side.toLowerCase()}`} key={side}><div className="page-meta"><span>{side} 已确认的页</span><span>版本 {cards[side].version}</span></div><h3>{cards[side].event}</h3><dl><div><dt>影响</dt><dd>{cards[side].impact}</dd></div><div><dt>需要</dt><dd>{cards[side].need}</dd></div></dl></article>)}
            <div className="joint-middle"><span>还想确认</span><p>{reportMatches ? fixture.jointReport.openQuestion : "两张卡已有修改。请根据现在看到的内容，重新问一句，而不套用旧结论。"}</p></div>
          </div>
          {reportMatches ? <div className="joint-report"><div><span className="report-index">重合</span><p>{fixture.jointReport.overlap[0].text}</p><small>来源：CA、CB（两张已授权卡）</small></div><div><span className="report-index">分歧</span><p>{fixture.jointReport.differences[0].sideA}<br />{fixture.jointReport.differences[0].sideB}</p></div></div> : <div className="gentle-feedback">分享卡已改变，预制共同报告已停用。仍可继续练习换座复述。</div>}
          <button className="primary-button" onClick={() => { setSeat("B"); setStage("reflection"); }}>试着用我的话说 <span>→</span></button>
        </section>}

        {stage === "reflection" && <section className="narrow-section">
          <span className="turn-label">现在由你扮演 B，听 A 回答。</span><p className="eyebrow">换座复述 · 是否理解由本人回答</p><h2>先说你的理解，再给对方改口的余地。</h2>
          <div className="reflection-thread">
            <div className="message from-b"><span>B 试着复述</span>{reflectionStep === 0 ? <><textarea rows={3} value={reflectionText} onChange={(event) => setReflectionText(event.target.value)} /><button className="primary-button" onClick={() => setReflectionStep(1)}>预览并发送给 A</button></> : <p>{reflectionText}</p>}</div>
            {reflectionStep >= 1 && <div className="message from-a"><span>A 的回应</span>{reflectionStep === 1 ? <><p>这句话接近你的意思吗？</p><div className="button-row"><button className="secondary-button" onClick={() => setReflectionStep(3)}>接近我的意思</button><button className="primary-button" onClick={() => setReflectionStep(2)}>我想换个说法</button></div></> : reflectionStep >= 2 ? <p>{fixture.reflection.recipientCorrection}</p> : null}</div>}
            {reflectionStep === 2 && <div className="message from-b"><span>B 根据更正再说一次</span><p>{fixture.reflection.secondTry}</p><button className="primary-button" onClick={() => setReflectionStep(3)}>发送这次复述</button></div>}
            {reflectionStep === 3 && <div className="receipt"><span>✓ A 已确认</span><strong>接近我的意思</strong><p>理解不是答对一道题，是愿意再听一次。</p></div>}
          </div>
          <div className="button-row spread-row"><button className="text-button" onClick={() => setStage("agreement")}>跳过复述也可以</button><button className="primary-button" disabled={reflectionStep < 3} onClick={() => setStage("agreement")}>去订一件小事 <span>→</span></button></div>
        </section>}

        {stage === "agreement" && <section className="narrow-section">
          <p className="eyebrow">低成本 · 自愿 · 可逆</p><h2>不解决所有问题，只试一件小事。</h2>
          <article className="agreement-card">
            <div className="agreement-number">一次小实验</div>
            <h3>{reportMatches ? fixture.jointReport.actions[0].step : "由两个人根据修改后的分享卡，自写一件下次做得到的小事。"}</h3>
            {reportMatches && <dl><div><dt>什么时候</dt><dd>{fixture.jointReport.actions[0].trigger}</dd></div><div><dt>可以这样说</dt><dd>“{fixture.jointReport.actions[0].say}”</dd></div><div><dt>做不到时</dt><dd>{fixture.jointReport.actions[0].fallback}</dd></div><div><dt>回看</dt><dd>24 小时后，各自选择是否分享反馈</dd></div></dl>}
            <div className="dual-accept">{(["A", "B"] as const).map((side) => <button key={side} data-seat={side} className={accepted[side] ? "accepted" : ""} aria-pressed={accepted[side]} onClick={() => setAccepted((old) => ({ ...old, [side]: !old[side] }))}><span>{accepted[side] ? "✓" : "○"}</span>{side} 愿意试一次<small>{accepted[side] ? "已确认，可撤回" : "演示中代此席点击"}</small></button>)}</div>
            <p className={`agreement-record agreement-status ${accepted.A ? "has-a" : ""} ${accepted.B ? "has-b" : ""} ${accepted.A && accepted.B ? "confirmed" : ""}`} role="status">{accepted.A && accepted.B ? "双方已确认，小约定生效。" : accepted.A || accepted.B ? "当前为草案：等待另一席确认。" : "尚未确认。不愿意试，也可以直接结束。"}</p>
          </article>
          <button className="primary-button" onClick={onCommunity}>看公开练习题 <span>→</span></button>
        </section>}

        {stage === "exercise" && <section className="narrow-section"><p className="eyebrow">公共练习 · 不含房间与原文</p><h2>{fixture.exerciseCandidate.situation}</h2><div className="exercise-needs"><p>{fixture.exerciseCandidate.needOne}</p><p>{fixture.exerciseCandidate.needTwo}</p></div><h3>{fixture.exerciseCandidate.question}</h3><label className="card-field"><span>下次遇到……我会试试……（仅本机，离开即清空）</span><textarea rows={4} maxLength={120} value={practice} onChange={(event) => { setPractice(event.target.value); setPracticeSent(false); }} /></label><button className="primary-button" disabled={!practice.trim()} onClick={() => setPracticeSent(true)}>保存本机练习</button>{practiceSent && <p className="gentle-feedback">已保留在当前页面，没有写入真实社区。</p>}</section>}
      </main>
      <SharePreview
        open={previewing}
        fields={[
          { label: "发生了什么", value: cards[seat].event },
          { label: "对我的影响", value: cards[seat].impact },
          { label: "我希望下次怎样", value: cards[seat].need },
        ]}
        note="这是虚构演示的本机预览。另一席签封后，才会看到你确认的这一页。"
        confirmLabel="确认，签封这一页"
        onConfirm={() => setSealed((old) => ({ ...old, [seat]: true }))}
        onClose={() => setPreviewing(false)}
      />
      <footer className="demo-footer"><span>故事与人物均为虚构</span><span>这不是关系评判，也不替代紧急援助</span><button className="text-button" onClick={() => alert("如果你担心安全，可以先离开复盘，联系信任的人或当地紧急援助。此演示不会通知任何人。")}>我担心安全</button></footer>
    </div>
  );
}

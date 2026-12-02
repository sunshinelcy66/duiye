import { useEffect, useRef, useState } from "react";
import { ReadingSettings } from "./ReadingSettings";

export function Solo({ onHome, onRoom }: { onHome: () => void; onRoom: () => void }) {
  const [stage, setStage] = useState<"opening" | "angle" | "end">("opening");
  const [showAngle, setShowAngle] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => { headingRef.current?.focus({ preventScroll: true }); }, [stage]);

  const restart = () => {
    setStage("opening");
    setShowAngle(false);
  };

  return (
    <div className="app-shell solo-shell">
      <header className="topbar solo-topbar">
        <button className="brand-button" onClick={onHome} aria-label="返回对页首页"><span className="brand-mark">对页</span><span>独自翻页</span></button>
        <ReadingSettings />
      </header>
      <main className="solo-stage">
        <aside className={`scene ${stage === "opening" ? "scene-gold" : stage === "angle" ? "scene-blue" : "scene-end"}`} aria-label={stage === "opening" ? "食堂门口" : stage === "angle" ? "汇报室里" : "合上的手记"}>
          <figure>
            {stage === "opening" ? <img className="scene-image" src="/scene-cafeteria.webp" alt="傍晚的大学食堂，木桌上放着餐盘、筷子与一杯水" /> : stage === "angle" ? <img className="scene-image" src="/scene-seminar.webp" alt="傍晚的大学汇报室，长桌、笔记本与窗外蓝调天光" /> : <div className="pages" aria-hidden="true" />}
            <figcaption>{stage === "opening" ? "六点二十，食堂门口。" : stage === "angle" ? "同一晚，汇报室里。" : "今晚，书停在这里。"}</figcaption>
          </figure>
        </aside>
        <section className="solo-copy">
          {stage === "opening" && <>
            <p className="eyebrow">独自翻页 · 虚构片段</p>
            <h1 ref={headingRef} tabIndex={-1}>如果等在门口的是你？</h1>
            <p className="solo-quote">约好六点吃饭。二十分钟过去，群里还有对方的消息。你看看手机，又看看快收摊的窗口。</p>
            <p className="solo-note">这一刻，你不需要判断谁对谁错，也不需要马上回复。</p>
            <button className="primary-button" onClick={() => { setShowAngle(true); setStage("angle"); }}>翻到另一边看看 <span>→</span></button>
            <button className="text-button" onClick={() => setStage("end")}>今天读到这里</button>
          </>}
          {stage === "angle" && <>
            <p className="eyebrow">独自翻页 · 换个角度</p>
            <h1 ref={headingRef} tabIndex={-1}>那条迟迟没来的消息</h1>
            <p>在这个故事里，晚到的人正在等汇报结束，想再报一个准确的时间。现实里的那个人怎么想，仍要由本人说。</p>
            <blockquote className="solo-quote">“我想等时间定了，再告诉你。”</blockquote>
            {showAngle && <p className="solo-note">也许先发一句“你可以先吃”，就已经给了等的人一个选择。但也可能还有别的原因，现实里可以选择“不知道”。</p>}
            <button className="primary-button" onClick={() => setStage("end")}>今天读到这里 <span>→</span></button>
            <button className="text-button" onClick={restart}>从头再读</button>
          </>}
          {stage === "end" && <>
            <p className="eyebrow">本次试读结束</p>
            <h1 ref={headingRef} tabIndex={-1}>你可以停在这一页。</h1>
            <p>不用分享，不用和好，也不用邀请谁。故事留在这一页，你可以随时离开。</p>
            <button className="primary-button" onClick={restart}>再读一次</button>
            <button className="secondary-button" onClick={onRoom}>我们愿意聊一聊</button>
            <button className="text-button" onClick={onHome}>回到首页</button>
          </>}
        </section>
      </main>
      <footer className="solo-footer"><button className="text-button" disabled={stage === "opening"} onClick={() => setStage(stage === "end" ? "angle" : "opening")}>上一步</button><span>虚构情境试读 · 无需写字或邀请</span><button className="text-button" onClick={onHome}>结束体验</button></footer>
    </div>
  );
}

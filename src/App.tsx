import { useEffect, useRef, useState, type ReactNode } from "react";
import { Demo } from "./Demo";
import { Room } from "./Room";
import { Privacy } from "./Privacy";
import { Moderation } from "./Moderation";
import { Community } from "./Community";
import { Solo } from "./Solo";
import { MotionControl, useQuietMode } from "./MotionControl";

let coverOpeningSeen = false;

function Home({ navigate }: { navigate: (path: string) => void }) {
  const quiet = useQuietMode();
  const audioRef = useRef<HTMLAudioElement>(null);
  const [opening, setOpening] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [soundNotice, setSoundNotice] = useState("");

  useEffect(() => {
    if (quiet || coverOpeningSeen) return;
    coverOpeningSeen = true;
    const frame = window.requestAnimationFrame(() => setOpening(true));
    return () => window.cancelAnimationFrame(frame);
  }, [quiet]);

  useEffect(() => {
    const stop = () => {
      const audio = audioRef.current;
      if (!audio) return;
      audio.pause();
      if (audio.readyState) audio.currentTime = 0;
      setPlaying(false);
    };
    const visibility = () => { if (document.hidden) stop(); };
    window.addEventListener("pagehide", stop);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("visibilitychange", visibility);
      stop();
    };
  }, []);

  const replayOpening = () => {
    if (quiet) return;
    setOpening(false);
    window.requestAnimationFrame(() => setOpening(true));
  };
  const toggleTheme = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!audio.paused) {
      audio.pause();
      audio.currentTime = 0;
      setPlaying(false);
      return;
    }
    setSoundNotice("");
    try {
      audio.volume = 0.55;
      await audio.play();
    } catch {
      setSoundNotice("这次没有播放成功，可以再试一次。");
    }
  };

  return <div className="app-shell home-shell">
    <header className="topbar home-topbar"><div className="brand-lockup"><span className="brand-mark">对页</span><span>双人冲突复盘本</span></div><nav aria-label="主导航"><button className="text-button" onClick={() => navigate("/community")}>公共练习</button><button className="text-button" onClick={() => navigate("/privacy")}>隐私与安全</button></nav></header>
    <main>
      <section className="hero-section hero-cover-section">
        <div className="hero-art">
          <img className="hero-cover" src="/cover.webp" alt="墨绿书布上摊开的杏色与雾蓝纸页，垂着一条朱红书签" width="1448" height="1086" fetchPriority="high" />
          <div className={`opening-jacket ${opening ? "is-opening" : ""}`} aria-hidden="true" onAnimationEnd={() => setOpening(false)}><div className="jacket-board"><span>对页</span><i /></div></div>
        </div>
        <div className="hero-copy"><p className="edition-line"><span aria-hidden="true" />双人书写 · 换位复述</p><h1>说不出口时，<br /><em>先各写一页。</em></h1><p className="hero-description">把同一件事，从两个人的位置各读一次。<br />再一起写下，下次能做的一件小事。</p><div className="hero-actions"><button className="primary-button large" onClick={() => navigate("/solo")}>我想自己待一会儿 <span>→</span></button><button className="secondary-button large" onClick={() => navigate("/room")}>我们愿意聊一聊</button></div><p className="hero-note"><span>无需登录</span><span>虚构互动示例</span><span>约 3 分钟</span></p><button className="judge-demo-link" onClick={() => navigate("/demo")}>快速看双人确认 <span>→</span></button><div className="cover-tools" aria-label="封面播放控制"><button type="button" onClick={replayOpening} disabled={quiet}>重看开场</button><span aria-hidden="true">/</span><button type="button" aria-pressed={playing} onClick={() => void toggleTheme()}>{playing ? "停止配乐" : "试听配乐"}</button></div><p className="sound-notice" role="status">{soundNotice}</p></div>
      </section>
      <section className="home-excerpt" aria-labelledby="excerpt-title">
        <div className="excerpt-info"><p className="eyebrow"><span className="red-rule" aria-hidden="true" />本期试读</p><h2 id="excerpt-title">食堂那顿<br />没吃上的饭。</h2><button className="inline-link" onClick={() => navigate("/demo")}>进入两个人的故事 <span>→</span></button></div>
        <div className="overlap-letters" aria-label="A 与 B 的分享卡摘录">
          <article className="letter letter-a"><span className="seat-label">A 的一页</span><blockquote>“我想知道，<br />还要不要等。”</blockquote></article>
          <article className="letter letter-b"><span className="seat-label">B 的一页</span><blockquote>“我想等时间定了，<br />再告诉你。”</blockquote></article>
        </div>
      </section>
      <section className="how-section"><div className="section-heading"><div><p className="eyebrow">不是评判谁对谁错</p><h2>把一场误读，变成一次可选择的行动。</h2></div></div><div className="principle-grid"><article><span>01</span><h3>各自写，各自校正</h3><p>AI 只整理你同意提交的脱敏稿。推测可以删，分享卡由你改写。</p></article><article><span>02</span><h3>两页都同意，才相遇</h3><p>另一席看不到草稿和私密分析。任何修改，都让旧授权失效。</p></article><article><span>03</span><h3>理解由本人回答</h3><p>写一句“你在意的是……吗”，再订一件双方愿意试的小事。</p></article></div></section>
      <section className="practice-preview"><div><p className="eyebrow">只想看看别人的做法</p><h2>公共练习区</h2><p>不公开谁的故事，只留下一个常见情境、两种需要和一句可试做法。</p></div><button className="secondary-button" onClick={() => navigate("/community")}>去做一道练习 <span>→</span></button></section>
    </main>
    <audio ref={audioRef} src="/between-pages.mp3" preload="none" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
    <footer className="site-footer"><span>对页 · 给已经冷静下来的两个人</span><span>面向成年人自愿使用 · 不收集关系评分</span><span>封面图由 AI 生成 · 配乐为原创器乐</span><button className="text-button" onClick={() => navigate("/safety")}>我担心安全</button></footer>
  </div>;
}

function Safety({ navigate }: { navigate: (path: string) => void }) {
  return <main className="quiet-page"><div className="paper safety-card"><span className="brand-mark">对页</span><p className="eyebrow">你可以随时停止</p><h1>先照顾自己，不必完成这次复盘。</h1><p>如果你担心被伤害、被跟踪、被强迫，或有迫切自伤风险，可以先离开这里，联系你信任的人或当地紧急援助。</p><p>求助与退出不需要对方同意。真实房间中，对方只会看到“本轮已暂停”，不会看到原因。</p><button className="primary-button" onClick={() => navigate("/")}>安全退出到首页</button><button className="text-button" onClick={() => navigate(-1 as unknown as string)}>返回上一页</button></div></main>;
}

function currentRoute() {
  if (window.location.hash.startsWith("#/")) return window.location.hash.slice(1).split("?")[0] || "/";
  return window.location.pathname;
}

export default function App() {
  const [path, setPath] = useState(currentRoute);
  useEffect(() => {
    const update = () => setPath(currentRoute());
    window.addEventListener("popstate", update);
    window.addEventListener("hashchange", update);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener("hashchange", update);
    };
  }, []);
  const navigate = (next: string) => {
    if (next.startsWith("/")) {
      window.history.pushState({}, "", `#${next}`);
      setPath(next.split("?")[0] || "/");
    } else window.history.back();
    window.scrollTo(0, 0);
  };
  useEffect(() => {
    document.title = path === "/" ? "对页｜同一场争吵，翻到对方那一页" : "对页｜双人冲突复盘本";
  }, [path]);
  const withMotion = (content: ReactNode) => <>{content}<MotionControl /></>;
  if (path === "/solo") return withMotion(<Solo onHome={() => navigate("/")} onRoom={() => navigate("/room")} />);
  if (path === "/demo") return withMotion(<Demo onHome={() => navigate("/")} onCommunity={() => navigate("/community")} />);
  if (path === "/community") return withMotion(<Community navigate={navigate} />);
  if (path === "/safety") return withMotion(<Safety navigate={navigate} />);
  if (path === "/privacy") return withMotion(<Privacy navigate={navigate} />);
  if (path === "/moderation") return withMotion(<Moderation navigate={navigate} />);
  const roomMatch = path.match(/^\/room\/([0-9a-f-]{36})$/);
  if (roomMatch) return withMotion(<Room navigate={navigate} roomId={roomMatch[1]} />);
  if (path === "/room") return withMotion(<Room navigate={navigate} />);
  return withMotion(<Home navigate={navigate} />);
}

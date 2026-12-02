import { useEffect, useRef, useState } from "react";
import { setQuietMode, useQuietMode, useSystemReducedMotion } from "./MotionControl";

export function ReadingSettings() {
  const quiet = useQuietMode();
  const systemReduced = useSystemReducedMotion();
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const stop = () => {
      audioRef.current?.pause();
      if (audioRef.current?.readyState) audioRef.current.currentTime = 0;
      setPlaying(false);
    };
    const visibility = () => { if (document.hidden) stop(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", stop);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, []);

  const toggleAudio = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!audio.paused) {
      audio.pause();
      audio.currentTime = 0;
      setPlaying(false);
      return;
    }
    setNotice("");
    try {
      audio.volume = 0.45;
      await audio.play();
    } catch {
      setNotice("这次没有播放成功，可以再试一次。");
    }
  };

  return (
    <details className="reading-settings">
      <summary>阅读设置</summary>
      <div className="reading-settings-panel">
        <label><input type="checkbox" checked={quiet || systemReduced} disabled={systemReduced} onChange={event => setQuietMode(event.target.checked)} />减少动效</label>
        <button type="button" aria-pressed={playing} onClick={() => void toggleAudio()}>{playing ? "暂停《两页之间》" : "试听《两页之间》"}</button>
        <small role="status">{systemReduced ? "已跟随系统减少动效" : notice}</small>
      </div>
      <audio ref={audioRef} src="/between-pages.mp3" preload="none" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
    </details>
  );
}

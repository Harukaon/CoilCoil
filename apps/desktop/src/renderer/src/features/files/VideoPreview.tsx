import { Film } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export function VideoPreview({ src, name }: { src: string; name: string }): React.JSX.Element {
  const player = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const video = player.current;
    if (!video) return;
    video.src = src;
    return () => {
      // Even a detached video can keep playing and reading the file.
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [src, error]);

  if (error) return (
    <div className="preview-placeholder error" role="alert">
      <Film size={18} />
      <span>{error}</span>
      <button className="inline-preview-edit" type="button" onClick={() => setError(undefined)}>重新加载</button>
    </div>
  );

  return (
    <video ref={player} className="video-preview" controls playsInline preload="metadata" aria-label={name}
      onError={({ currentTarget }) => {
        if (!currentTarget.hasAttribute("src")) return;
        setError(currentTarget.error?.code === 2
          ? "视频读取中断，请重试。"
          : "无法播放 MP4。文件可能已损坏，或当前设备不支持该编码。");
      }}
    />
  );
}

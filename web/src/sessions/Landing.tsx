import { Mark } from "../components/Brand";

export function Welcome({ home }: { home: boolean }) {
  return (
    <div className="welcome">
      <svg className="waves" aria-hidden viewBox="0 0 820 300" preserveAspectRatio="none">
        {Array.from({ length: 28 }, (_, i) => (
          <path
            key={i}
            d={`M-20 ${58 + i * 5} C180 ${195 + i * 6} 360 ${234 + i * 5} 558 ${151 + i * 5} S750 ${10 + i * 6} 850 ${23 + i * 7}`}
          />
        ))}
        <circle cx="38" cy="96" r="3" />
        <circle cx="775" cy="57" r="3" />
      </svg>
      <div className="halo">
        <Mark />
      </div>
      <h1>{home ? "今天想完成什么？" : "开始新对话"}</h1>
      <p>和 Vela 一起写代码、分析文件，跟进每一轮执行。</p>
    </div>
  );
}

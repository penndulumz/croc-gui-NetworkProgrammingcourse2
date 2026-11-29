import React from "react";
import type { Locale } from "../lib/i18n";
import { BitFigure } from "./BitMascot";

interface HomeHeroProps {
  locale: Locale;
  /** Id of the element the primary CTA should jump to. */
  workspaceId: string;
  onGoReceive: () => void;
}

/** Two-column welcome block shown above the Send workspace. Presentation only. */
export const HomeHero: React.FC<HomeHeroProps> = ({ locale, workspaceId, onGoReceive }) => {
  const vi = locale === "vi";

  return (
    <section className="cc-hero mb-8" aria-labelledby="cc-hero-title">
      <div className="grid items-center gap-6 px-5 py-7 sm:px-9 sm:py-9 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div>
          <span className="cc-kicker">
            {vi ? "Câu lạc bộ truyền file" : "The file-sharing clubhouse"}
          </span>
          <h2 id="cc-hero-title" className="cc-hero__title mt-5">
            {vi ? (
              <>
                Hôm nay <em>gửi gì</em> cho bạn?
              </>
            ) : (
              <>
                What are we <em>sending</em> today?
              </>
            )}
          </h2>
          <p className="mt-4 max-w-[52ch] text-[15px] leading-relaxed text-[#465447] sm:text-base">
            {vi
              ? "Kéo thả file hoặc cả thư mục, đọc mã cho bạn bè là xong. Mã hóa đầu-cuối bằng PAKE, chạy được cùng croc CLI — Bit canh relay giúp bạn."
              : "Drop a file or a whole folder, read the code to a friend, done. End-to-end encrypted with PAKE and compatible with croc CLI — Bit keeps an eye on the relays."}
          </p>
          <div className="mt-6 flex flex-wrap gap-3">
            <a href={`#${workspaceId}`} className="cc-btn cc-btn--yellow">
              {vi ? "Gửi file ngay" : "Send a file"} <span aria-hidden="true">↗</span>
            </a>
            <button type="button" onClick={onGoReceive} className="cc-btn">
              {vi ? "Mình là người nhận" : "I'm receiving"}
            </button>
          </div>
        </div>

        <div className="flex justify-center md:justify-end">
          <BitFigure
            svgClassName="w-40 sm:w-56 md:w-64"
            caption={vi ? "Bit ngồi đây chờ bạn." : "Bit is waiting for you."}
          />
        </div>
      </div>
    </section>
  );
};

export default HomeHero;

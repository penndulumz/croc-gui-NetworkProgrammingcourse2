// ============================================================================
// ModeSelector.tsx — Thanh chọn chế độ truyền ("standard" / "enhanced").
// Gồm tablist 2 lựa chọn, nút mở hộp thoại so sánh chi tiết và modal giải thích.
// Khi modal mở: nhấn Escape hoặc click nền mờ để đóng; click bên trong modal không đóng.
// ============================================================================
import { useState, useEffect } from "react";
import { ShieldCheck, Layers, Info, X } from "lucide-react";
import { getTranslations, type Locale } from "../lib/i18n";

// Props của ModeSelector.
export interface ModeSelectorProps {
  /** Chế độ hiện tại: chuẩn (Croc v11) hoặc nâng cao (đa relay/stream). */
  mode: "standard" | "enhanced";
  /** Callback khi người dùng chọn tab khác. */
  onChangeMode: (mode: "standard" | "enhanced") => void;
  /** Khóa thao tác chuyển chế độ (vd đang truyền tệp). */
  disabled?: boolean;
  /** Ngôn ngữ giao diện, mặc định tiếng Việt. */
  locale?: Locale;
}

// Component chọn chế độ kèm modal so sánh Standard vs Enhanced.
export function ModeSelector({
  mode,
  onChangeMode,
  disabled = false,
  locale = "vi",
}: ModeSelectorProps) {
  // Trạng thái đóng/mở modal giải thích so sánh chế độ.
  const [showInfo, setShowInfo] = useState(false);
  const t = getTranslations(locale);

  // Effect: chỉ gắn listener phím Escape khi modal đang mở; dọn dẹp khi đóng/unmount.
  useEffect(() => {
    if (!showInfo) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowInfo(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [showInfo]);

  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      {/* Cụm 2 tab chọn chế độ (ARIA tablist) */}
      <div
        role="tablist"
        aria-label={t.modeSelector.ariaLabel}
        className="inline-flex items-center gap-1 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-1"
      >
        {/* Tab "Standard": chế độ Croc v11 tiêu chuẩn */}
        <button
          type="button"
          role="tab"
          aria-selected={mode === "standard"}
          disabled={disabled}
          onClick={() => onChangeMode("standard")}
          className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
            mode === "standard"
              ? "bg-[var(--cf-surface)] text-[var(--cf-text)] ring-1 ring-[var(--cf-border-strong)]"
              : "text-[var(--cf-text-muted)] hover:text-[var(--cf-text)]"
          } ${disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t.modeSelector.standardTab}</span>
        </button>

        {/* Tab "Enhanced": chế độ nâng cao đa relay / stream song song */}
        <button
          type="button"
          role="tab"
          aria-selected={mode === "enhanced"}
          disabled={disabled}
          onClick={() => onChangeMode("enhanced")}
          className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
            mode === "enhanced"
              ? "bg-[var(--cf-surface)] text-[var(--cf-text)] ring-1 ring-[var(--cf-border-strong)]"
              : "text-[var(--cf-text-muted)] hover:text-[var(--cf-text)]"
          } ${disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
        >
          <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--cf-success)]" aria-hidden="true" />
          <span>{t.modeSelector.enhancedTab}</span>
        </button>
      </div>

      {/* Nút mở modal so sánh chi tiết hai chế độ */}
      <button
        type="button"
        onClick={() => setShowInfo(true)}
        aria-label={t.modeSelector.compareBtnTitle}
        title={t.modeSelector.compareBtnTitle}
        className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] text-[var(--cf-text-muted)] transition-colors hover:bg-[var(--cf-surface-muted)] hover:text-[var(--cf-text)]"
      >
        <Info className="h-4 w-4" aria-hidden="true" />
      </button>

      {/* Modal so sánh chế độ (chỉ render khi showInfo = true) */}
      {showInfo && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="mode-comparison-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--cf-scrim)] p-4"
          onClick={() => setShowInfo(false)}
        >
          {/* stopPropagation: bấm trong khung modal không lan ra nền và không đóng modal */}
          <div
            className="w-full max-w-lg rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-6 text-[var(--cf-text)] shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Đầu modal: tiêu đề + nút đóng X */}
            <div className="flex items-center justify-between border-b border-[var(--cf-border)] pb-3">
              <h2
                id="mode-comparison-title"
                className="text-base font-bold text-[var(--cf-text)]"
              >
                {t.modeSelector.compareTitle}
              </h2>
              <button
                type="button"
                onClick={() => setShowInfo(false)}
                aria-label={t.modeSelector.closeBtn}
                className="flex h-9 w-9 items-center justify-center rounded-xl text-[var(--cf-text-muted)] transition-colors hover:bg-[var(--cf-surface-muted)] hover:text-[var(--cf-text)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Thân modal: 2 thẻ so sánh đặc điểm Standard và Enhanced */}
            <div className="mt-4 space-y-3.5 text-xs text-[var(--cf-text-muted)]">
              {/* Thẻ Standard: 3 gạch đầu dòng ưu điểm */}
              <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4">
                <div className="flex items-center gap-2 font-semibold text-[var(--cf-text)]">
                  <ShieldCheck className="h-4 w-4 text-[var(--cf-primary)]" aria-hidden="true" />
                  <span>{t.modeSelector.standardTitle}</span>
                </div>
                <ul className="mt-2 list-disc space-y-1 pl-4 leading-relaxed">
                  <li>{t.modeSelector.standardPoint1}</li>
                  <li>{t.modeSelector.standardPoint2}</li>
                  <li>{t.modeSelector.standardPoint3}</li>
                </ul>
              </div>

              {/* Thẻ Enhanced: 3 gạch đầu dòng ưu điểm */}
              <div className="rounded-xl border border-[var(--cf-success)]/35 bg-[var(--cf-success-soft)] p-4">
                <div className="flex items-center gap-2 font-semibold text-[var(--cf-success)]">
                  <Layers className="h-4 w-4" aria-hidden="true" />
                  <span>{t.modeSelector.enhancedTitle}</span>
                </div>
                <ul className="mt-2 list-disc space-y-1 pl-4 leading-relaxed text-[var(--cf-text)]">
                  <li>{t.modeSelector.enhancedPoint1}</li>
                  <li>{t.modeSelector.enhancedPoint2}</li>
                  <li>{t.modeSelector.enhancedPoint3}</li>
                </ul>
              </div>
            </div>

            {/* Chân modal: nút "Đã hiểu" để đóng */}
            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setShowInfo(false)}
                className="min-h-[40px] rounded-xl bg-[var(--cf-primary)] px-4 py-2 text-xs font-semibold text-[var(--cf-on-primary)] transition-colors hover:bg-[var(--cf-primary-hover)]"
              >
                {t.modeSelector.understoodBtn}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

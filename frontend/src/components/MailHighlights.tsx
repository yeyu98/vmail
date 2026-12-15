import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "react-hot-toast";
import clsx from "clsx";
import type { EmailLink } from "../database_types";
import CheckIcon from "./icons/CheckIcon.tsx";
import CopyIcon from "./icons/CopyIcon.tsx";
import { CopyButton } from "./CopyButton.tsx";

export type HighlightItem = {
  key: string;
  value: string;
  label: string;
  code: boolean;
};
type Highlights = { codes?: string[] | null; links?: EmailLink[] | null };

const CHIP =
  "flex items-center gap-1.5 rounded-md border border-cyan-50/20 bg-white/10 hover:border-cyan-400/60 focus:outline-none focus-visible:outline-none";

/** 只接受 http(s) 链接；其余来源（javascript: 等）一律不渲染。 */
export function highlightItems({ codes, links }: Highlights): HighlightItem[] {
  return [
    ...(codes ?? []).map((code) => ({
      key: code,
      value: code,
      label: code,
      code: true,
    })),
    ...(links ?? [])
      .filter((link) => /^https?:\/\//i.test(link.url))
      .map((link) => ({
        key: link.url,
        value: link.url,
        label: link.label,
        code: false,
      })),
  ];
}

/** 验证码与关键链接：点一下就复制，不必打开邮件正文。 */
export function MailHighlights({
  codes,
  links,
  onMore,
  className,
}: Highlights & {
  onMore?: (items: HighlightItem[]) => void;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const [copied, setCopied] = useState("");
  const items = highlightItems({ codes, links });
  // 列表里验证码、链接各不超过一个时直接显示；更多时交给弹框，行不会被撑高
  const more = onMore && ((codes?.length ?? 0) > 1 || (links?.length ?? 0) > 1);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async (item: HighlightItem) => {
    try {
      await navigator.clipboard.writeText(item.value);
      setCopied(item.key);
      toast.success(t("Copied to clipboard"));
    } catch {
      // 浏览器未授权剪贴板时保持静默
    }
  };

  if (!items.length) return null;
  if (more) {
    const count = (n: number, zhLabel: string, enLabel: string) =>
      n > 0
        ? zh
          ? `${n} 个${zhLabel}`
          : `${n} ${n > 1 ? `${enLabel}s` : enLabel}`
        : "";
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onMore(items);
        }}
        className={clsx(CHIP, "px-2.5 py-1 text-xs text-cyan-300")}
      >
        {[
          count(codes!.length, "验证码", "code"),
          count(links!.length, "链接", "link"),
        ]
          .filter(Boolean)
          .join(" · ")}
      </button>
    );
  }

  const icon = (item: HighlightItem) =>
    copied === item.key ? (
      <CheckIcon className="h-4 w-4 shrink-0 text-green-500" />
    ) : (
      <CopyIcon className="h-4 w-4 shrink-0 text-zinc-400" />
    );
  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className={clsx("flex flex-wrap items-center gap-1.5", className)}
    >
      {items.map((item) =>
        item.code ? (
          <button
            key={item.key}
            type="button"
            aria-label="Copy to clipboard"
            onClick={() => void copy(item)}
            className={clsx(
              CHIP,
              "py-1 pl-2.5 pr-2 font-mono text-sm font-semibold text-zinc-100",
            )}
          >
            <span className="tracking-[0.2em]">{item.label}</span>
            {icon(item)}
          </button>
        ) : (
          // 左键复制；右键、中键仍是浏览器的打开/复制链接菜单
          <a
            key={item.key}
            href={item.value}
            target="_blank"
            rel="noopener noreferrer"
            title={item.value}
            onClick={(e) => {
              e.preventDefault();
              void copy(item);
            }}
            className={clsx(
              CHIP,
              "min-w-0 max-w-full px-2.5 py-1 text-xs text-cyan-300",
            )}
          >
            <span className="truncate">{item.label}</span>
            {icon(item)}
          </a>
        ),
      )}
    </div>
  );
}

/** 弹框里逐项列出，链接带完整地址。 */
export function HighlightList({ items }: { items: HighlightItem[] }) {
  return (
    <ul className="flex flex-col gap-2">
      {items.map((item) => (
        <li
          key={item.key}
          className="flex items-center gap-3 rounded-md border border-cyan-50/10 bg-white/5 px-3 py-2"
        >
          {item.code ? (
            <span className="font-mono text-lg font-semibold tracking-[0.2em] text-zinc-100">
              {item.label}
            </span>
          ) : (
            <div className="min-w-0 flex-1">
              <div className="text-sm text-cyan-300">{item.label}</div>
              <div className="break-all font-mono text-xs text-zinc-400">
                {item.value}
              </div>
            </div>
          )}
          <CopyButton
            text={item.value}
            className={item.code ? "ml-auto" : "shrink-0"}
          />
        </li>
      ))}
    </ul>
  );
}

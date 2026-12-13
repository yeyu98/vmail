import { Link } from "react-router-dom";

/**
 * 网站的页脚组件：极简样式，仅保留品牌字标与版权
 */
export function Footer() {
  return (
    <footer className="public-footer mx-auto mt-auto w-full max-w-[1440px] px-5 pb-10 pt-8 md:px-10">
      <div
        aria-hidden="true"
        className="mx-auto mb-8 h-px w-full max-w-xl bg-gradient-to-r from-transparent via-cyan-400/25 to-transparent"
      />
      <div className="flex select-none flex-col items-center gap-2">
        <Link
          to="/"
          className="logo text-lg font-black leading-none tracking-[0.2em] text-white/90 transition-colors hover:text-white"
        >
          MAIL
        </Link>
        <p className="text-xs tracking-wide text-white/30">© 2026 Mail</p>
      </div>
    </footer>
  );
}

import { useTranslation } from "react-i18next";
import { format } from "date-fns/format";

// 导入图标
import UserCircleIcon from '../components/icons/UserCircleIcon.tsx';
import { MailHighlights } from "../components/MailHighlights.tsx";

import type { Email } from '../database_types'; // 导入 Email 类型

// 定义 MailDetail 组件的 props
interface MailDetailProps {
  email: Email;
  onClose: () => void; // 用于关闭详情视图的回调函数
}

export function MailDetail({ email, onClose }: MailDetailProps) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");

  return (
    // refactor: 移除外部的 p-2 gap-10，将其移到 MailList 中控制
    <div className="flex flex-1 flex-col text-white">
      {/* refactor: 移除返回按钮，它现在位于 MailList 的标题栏中 */}
      <div className="flex items-start mb-6">
        <div className="flex items-start gap-4 text-sm">
          <div>
            <UserCircleIcon className="w-6 h-6"/>
          </div>
          <div className="grid gap-1">
            <div className="font-semibold">{email.from.name}</div>
            <div className="line-clamp-1 text-xs">{email.subject}</div>
            <div className="line-clamp-1 text-xs">
              <span className="font-medium">{t("Reply-To:")}</span> {email.from.address}
            </div>
          </div>
        </div>
        {email.date && (
          <div className="ml-auto text-xs text-muted-foreground">
            {format(new Date(email.date), "PPpp")}
          </div>
        )}
      </div>
      {/* feat: 验证码与链接放在正文上方，全部平铺，点一下复制 */}
      <MailHighlights codes={email.codes} links={email.links} className="mb-4" />
      {/* 正文因存储预算被剥离、或邮件本身没有正文时，给出提示而不是空白 */}
      {email.html || email.text ? (
        /* fix: 调整 iframe 的容器和样式，以适应在 MailList 中显示 */
        <div className="flex-1 flex text-sm bg-[#ffffffd6] backdrop-blur-xl rounded-md min-h-0">
          <iframe
            srcDoc={email.html || `<pre>${email.text}</pre>`}
            className="w-full h-[60vh] border-0"
            sandbox="allow-popups allow-popups-to-escape-sandbox"
            title="Email Content"
          />
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center rounded-md border border-cyan-50/20 bg-white/5 p-6 text-sm text-zinc-400">
          {zh ? "没有可显示的正文" : "No content to display"}
        </div>
      )}
    </div>
  );
}

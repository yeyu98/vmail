import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import Backend from "i18next-http-backend";
import { getLocaleByPath } from "../../shared/seo";

const initialLocale =
  typeof window !== "undefined"
    ? getLocaleByPath(window.location.pathname)
    : undefined;

// 这是一个 i18next 的配置文件
i18n
  // 使用 i18next-http-backend 插件，它允许从服务器或公共文件夹加载翻译文件
  .use(Backend)
  // 将 i18n 实例传递给 react-i18next，使其可以在 React 组件中使用
  .use(initReactI18next)
  // 初始化 i18next
  .init({
    // 调试模式，将在控制台输出 i18n 相关信息
    debug: false,
    // 界面语言固定为中文；仅本地化 SEO 路由（/ja、/de 等）按路由语言渲染
    lng: initialLocale?.slug ? initialLocale.i18nCode : "zh",
    // 如果检测到的语言不受支持，则回退到该语言
    fallbackLng: "zh",
    // fix: 显式指定要加载的命名空间为 'common'
    // 修复 i18next 默认请求 translation.json 的问题
    ns: ["common"],
    // 默认的命名空间
    defaultNS: "common",
    // 支持的语言列表
    supportedLngs: [
      "en",
      "zh",
      "fr",
      "ja",
      "es",
      "hi",
      "de",
      "ko",
      "zh-TW",
      "it",
      "pt",
      "tr",
      "ru",
    ],
    // React 已经处理了转义，所以这里不需要
    interpolation: {
      escapeValue: false,
    },
    // 后端插件的配置
    backend: {
      // 翻译文件的加载路径, e.g., /locales/en/common.json
      loadPath: "/locales/{{lng}}/{{ns}}.json",
    },
  });

export default i18n;

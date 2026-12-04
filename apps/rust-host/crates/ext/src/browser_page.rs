//! 本机回环 HTTP 浏览器回调页的统一渲染器。
//!
//! FtAi 账号登录（`ftai-account`）与 MCP OAuth 授权（`mcp`）都在系统默认浏览器中完成认证后回跳到本机临时端口。
//! 本模块统一提供零 JS、严格 CSP、与 FtAi Desktop 本体视觉一致（浅/深双主题纯画布、官方 48px FtAi Mark 叠状态角标、
//! 高密度详情收纳进纯 CSS HoverCard）的静态 HTML 渲染与安全响应头，避免各插件各自维护漂移模板。

/// 浏览器回调与完成页统一携带的安全响应头：
/// 禁止缓存、不外泄 Referer、禁止 MIME 嗅探、零脚本（仅放行内联样式与 data: 图标）。
pub const SECURE_HEADERS: &str = "Cache-Control: no-store, max-age=0\r\n\
Pragma: no-cache\r\n\
Referrer-Policy: no-referrer\r\n\
X-Content-Type-Options: nosniff\r\n\
Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'\r\n";

/// 浏览器回调页语言。宿主没有前端 i18n，按显式界面语言、HTTP `Accept-Language` 或系统环境在中英间二选一。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallbackLocale {
    ZhCn,
    EnUs,
}

impl CallbackLocale {
    /// 界面传入受支持语言时直接采用，否则回退到系统语言（中文用简体中文，其余一律英文）。
    pub fn resolve(requested: &str) -> Self {
        match requested {
            "zh-CN" => Self::ZhCn,
            "en-US" => Self::EnUs,
            _ => Self::from_system(),
        }
    }

    /// 按系统环境变量选语言：中文用简体中文，其余一律英文。
    pub fn from_system() -> Self {
        let system = ["LC_ALL", "LC_MESSAGES", "LANG"]
            .iter()
            .find_map(|name| std::env::var(name).ok().filter(|value| !value.is_empty()))
            .unwrap_or_default();
        if system.to_ascii_lowercase().starts_with("zh") {
            Self::ZhCn
        } else {
            Self::EnUs
        }
    }

    /// 解析 HTTP `Accept-Language` 请求头，按权重（`q=`）挑出优先级最高且非通配的语言；
    /// 权重并列时保留原顺序。请求头缺失、为空或只有无效/零权重项时返回 `None`，由调用方回退系统语言。
    pub fn from_accept_language(header: Option<&str>) -> Option<Self> {
        let raw = header?.trim();
        if raw.is_empty() {
            return None;
        }
        let mut best: Option<(f32, usize, Self)> = None;
        for (index, item) in raw.split(',').enumerate() {
            let mut parts = item.split(';');
            let tag = parts.next().unwrap_or_default().trim();
            if tag.is_empty() || tag == "*" {
                continue;
            }
            let mut weight = 1.0_f32;
            let mut invalid_q = false;
            for param in parts {
                if let Some((key, value)) = param.split_once('=')
                    && key.trim().eq_ignore_ascii_case("q")
                {
                    match value.trim().parse::<f32>() {
                        Ok(parsed) if parsed.is_finite() && (0.0..=1.0).contains(&parsed) => {
                            weight = parsed;
                        }
                        _ => {
                            invalid_q = true;
                            break;
                        }
                    }
                }
            }
            if invalid_q || weight <= 0.0 {
                continue;
            }
            let locale = if tag.to_ascii_lowercase().starts_with("zh") {
                Self::ZhCn
            } else {
                Self::EnUs
            };
            let better = match best {
                None => true,
                Some((best_q, best_idx, _)) => {
                    weight > best_q || (weight == best_q && index < best_idx)
                }
            };
            if better {
                best = Some((weight, index, locale));
            }
        }
        best.map(|(_, _, locale)| locale)
    }

    /// 输出到 `<html lang="...">` 的 BCP 47 标签。
    pub fn tag(self) -> &'static str {
        match self {
            Self::ZhCn => "zh-CN",
            Self::EnUs => "en-US",
        }
    }
}

/// 回调页状态语义，决定品牌标识右下角状态角标的配色与图形。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallbackTone {
    Success,
    Error,
    Warning,
}

impl CallbackTone {
    fn attr(self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::Error => "error",
            Self::Warning => "warning",
        }
    }

    fn badge_svg(self) -> &'static str {
        match self {
            Self::Success => {
                r#"<svg class="badge-check" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8.3 6.7 11 12.2 5.2"/></svg>"#
            }
            Self::Error => {
                r#"<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.2 5.2 10.8 10.8M10.8 5.2 5.2 10.8"/></svg>"#
            }
            Self::Warning => {
                r#"<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 4.7v3.6"/><circle cx="8" cy="11.2" r="0.8" fill="currentColor" stroke="none"/></svg>"#
            }
        }
    }
}

/// HoverCard 触发器前置图标。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HoverIcon {
    Info,
    Plug,
}

impl HoverIcon {
    fn svg(self) -> &'static str {
        match self {
            Self::Info => {
                r#"<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>"#
            }
            Self::Plug => {
                r#"<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>"#
            }
        }
    }
}

/// 收纳进纯 CSS HoverCard 的高密度详情（原因说明、MCP 服务元信息或原始错误码）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HoverDetail<'a> {
    pub icon: HoverIcon,
    pub trigger: &'a str,
    pub heading: &'a str,
    pub meta: Option<&'a str>,
    pub body: Option<&'a str>,
    pub code: Option<&'a str>,
}

/// 供本机回环 HTTP 回调页渲染的视图模型。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CallbackPage<'a> {
    pub locale: CallbackLocale,
    pub tone: CallbackTone,
    pub tab_title: &'a str,
    pub title: &'a str,
    pub message: &'a str,
    pub hover: Option<HoverDetail<'a>>,
}

/// HTML 文本与属性值转义，防止外部回调参数（如 OAuth error_description、MCP 服务名）注入标签或脚本。
pub fn escape_html(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#x27;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

/// 官方 FtAi Mark（与 `packages/client/app/src/client/assets/ftai-mark.svg` 及 `entry-page.ts` 保持一致）。
const FTAI_MARK_SVG: &str = r##"<svg class="ftai-mark" width="48" height="48" viewBox="0 0 24.0702 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><clipPath id="ftai-mark-clip"><path d="M19.1579 0H4.91228C2.1993 0 0 2.19289 0 4.89796V19.102C0 21.8071 2.1993 24 4.91228 24H19.1579C21.8709 24 24.0702 21.8071 24.0702 19.102V4.89796C24.0702 2.19289 21.8709 0 19.1579 0Z"/></clipPath></defs><g clip-path="url(#ftai-mark-clip)"><path d="M23.5789 0H0.491228C0.21993 0 0 0.219289 0 0.489796V4.40816C0 4.67868 0.21993 4.89796 0.491228 4.89796H23.5789C23.8503 4.89796 24.0702 4.67868 24.0702 4.40816V0.489796C24.0702 0.219289 23.8503 0 23.5789 0Z" fill="#0000FF"/><path d="M24.0702 9.3338C24.0702 8.88801 23.5215 8.67399 23.2182 9.00147L15.5094 17.3232C15.417 17.423 15.2871 17.48 15.1509 17.4806L10.3653 17.5029C10.2291 17.5035 10.0992 17.5606 10.0068 17.6604L4.89504 23.1779C4.6044 23.4916 4.82754 24 5.25587 24H23.579C23.8503 24 24.0702 23.7807 24.0702 23.5102V9.3338Z" fill="#95B6F5"/><path d="M18.8157 8.08163C19.2438 8.08163 19.4671 8.58965 19.1769 8.90346L14.4398 14.0256C14.3468 14.1261 14.2158 14.1833 14.0786 14.1833H9.29548C9.15831 14.1833 9.02737 14.2405 8.93438 14.3411L0.852325 23.0785C0.54909 23.4064 0 23.1925 0 22.7465V8.57143C0 8.30092 0.21993 8.08163 0.491228 8.08163H18.8157Z" fill="#0000FF"/></g></svg>"##;

/// 内联 data URI 图标，让浏览器标签页显示官方 FtAi 标识，避免额外发 `/favicon.ico` 请求。
const FTAI_FAVICON_DATA_URI: &str = "data:image/svg+xml,%3Csvg%20width%3D%2224%22%20height%3D%2224%22%20viewBox%3D%220%200%2024.0702%2024%22%20fill%3D%22none%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3Cdefs%3E%3CclipPath%20id%3D%22c%22%3E%3Cpath%20d%3D%22M19.1579%200H4.91228C2.1993%200%200%202.19289%200%204.89796V19.102C0%2021.8071%202.1993%2024%204.91228%2024H19.1579C21.8709%2024%2024.0702%2021.8071%2024.0702%2019.102V4.89796C24.0702%202.19289%2021.8709%200%2019.1579%200Z%22%2F%3E%3C%2FclipPath%3E%3C%2Fdefs%3E%3Cg%20clip-path%3D%22url(%23c)%22%3E%3Cpath%20d%3D%22M23.5789%200H0.491228C0.21993%200%200%200.219289%200%200.489796V4.40816C0%204.67868%200.21993%204.89796%200.491228%204.89796H23.5789C23.8503%204.89796%2024.0702%204.67868%2024.0702%204.40816V0.489796C24.0702%200.219289%2023.8503%200%2023.5789%200Z%22%20fill%3D%22%230000FF%22%2F%3E%3Cpath%20d%3D%22M24.0702%209.3338C24.0702%208.88801%2023.5215%208.67399%2023.2182%209.00147L15.5094%2017.3232C15.417%2017.423%2015.2871%2017.48%2015.1509%2017.4806L10.3653%2017.5029C10.2291%2017.5035%2010.0992%2017.5606%2010.0068%2017.6604L4.89504%2023.1779C4.6044%2023.4916%204.82754%2024%205.25587%2024H23.579C23.8503%2024%2024.0702%2023.7807%2024.0702%2023.5102V9.3338Z%22%20fill%3D%22%2395B6F5%22%2F%3E%3Cpath%20d%3D%22M18.8157%208.08163C19.2438%208.08163%2019.4671%208.58965%2019.1769%208.90346L14.4398%2014.0256C14.3468%2014.1261%2014.2158%2014.1833%2014.0786%2014.1833H9.29548C9.15831%2014.1833%209.02737%2014.2405%208.93438%2014.3411L0.852325%2023.0785C0.54909%2023.4064%200%2023.1925%200%2022.7465V8.57143C0%208.30092%200.21993%208.08163%200.491228%208.08163H18.8157Z%22%20fill%3D%22%230000FF%22%2F%3E%3C%2Fg%3E%3C%2Fsvg%3E";

/// 与 FtAi Desktop 本体保持一致的静态样式表：
/// 颜色 token 取自 `packages/client/app/src/client/styles/index.css`（纯中性画布、430 正文字重、.glass-panel 材质与 --popover-shadow）。
const PAGE_STYLE: &str = r#"*,*::before,*::after{box-sizing:border-box}
:root{
  color-scheme:light dark;
  --bg:#ffffff;
  --fg:#171717;
  --muted:#666666;
  --tertiary:#828282;
  --accent:#f2f2f2;
  --ring:#2563eb;
  --popover-bg:rgba(255,255,255,.88);
  --popover-shadow:0 0 0 .5px rgba(0,0,0,.07),0 2px 6px rgba(0,0,0,.07),0 8px 24px -6px rgba(0,0,0,.16);
  --code-bg:#f7f7f7;
  --code-border:rgba(0,0,0,.07);
  --badge-bg:#1f8f54;
  --badge-fg:#ffffff;
}
:root[data-tone="error"]{--badge-bg:#e53935}
:root[data-tone="warning"]{--badge-bg:#d97706}
@supports(color:oklch(0 0 0)){
  :root{
    --bg:oklch(1 0 0);
    --fg:oklch(.205 0 0);
    --muted:oklch(.52 0 0);
    --tertiary:oklch(.6 0 0);
    --accent:oklch(.95 0 0);
    --ring:oklch(.585 .2 257);
    --popover-bg:color-mix(in oklch,oklch(1 0 0) 86%,transparent);
    --code-bg:oklch(.97 0 0);
    --badge-bg:oklch(.575 .15 156);
  }
  :root[data-tone="error"]{--badge-bg:oklch(.637 .237 26)}
  :root[data-tone="warning"]{--badge-bg:oklch(.66 .16 52)}
}
@media(prefers-color-scheme:dark){
  :root{
    --bg:#181818;
    --fg:#e2e2e2;
    --muted:#9b9b9b;
    --tertiary:#787878;
    --accent:rgba(255,255,255,.06);
    --ring:#3b82f6;
    --popover-bg:rgba(46,46,46,.88);
    --popover-shadow:0 0 0 .5px rgba(0,0,0,.45),0 2px 6px rgba(0,0,0,.4),0 8px 24px -6px rgba(0,0,0,.5),inset 0 .5px 0 rgba(255,255,255,.07);
    --code-bg:rgba(0,0,0,.26);
    --code-border:rgba(255,255,255,.08);
    --badge-bg:#34c77b;
    --badge-fg:#ffffff;
  }
  :root[data-tone="error"]{--badge-bg:#ef5350}
  :root[data-tone="warning"]{--badge-bg:#f5b83d;--badge-fg:#1c1c1c}
  @supports(color:oklch(0 0 0)){
    :root{
      --bg:oklch(.185 0 0);
      --fg:oklch(.89 0 0);
      --muted:oklch(.68 0 0);
      --tertiary:oklch(.56 0 0);
      --ring:oklch(.62 .2 257);
      --popover-bg:color-mix(in oklch,oklch(.3 0 0) 86%,transparent);
      --badge-bg:oklch(.72 .18 152);
    }
    :root[data-tone="error"]{--badge-bg:oklch(.66 .226 26)}
    :root[data-tone="warning"]{--badge-bg:oklch(.8 .16 78);--badge-fg:oklch(.2 0 0)}
  }
}
html{-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
body{
  margin:0;
  min-height:100vh;
  display:flex;
  align-items:center;
  justify-content:center;
  padding:24px 24px 8vh;
  background:var(--bg);
  color:var(--fg);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
  font-size:14px;
  font-weight:430;
  line-height:1.5;
}
main{
  display:flex;
  flex-direction:column;
  align-items:center;
  text-align:center;
  max-width:340px;
  animation:enter 320ms cubic-bezier(.22,1,.36,1) both;
}
.brand-wrap{position:relative;width:48px;height:48px;margin-bottom:22px}
.ftai-mark{display:block;width:48px;height:48px}
.status-badge{
  position:absolute;
  right:-5px;
  bottom:-5px;
  width:22px;
  height:22px;
  border-radius:50%;
  background:var(--badge-bg);
  color:var(--badge-fg);
  box-shadow:0 0 0 2.5px var(--bg);
  display:grid;
  place-items:center;
  animation:badge-in 360ms cubic-bezier(.22,1,.36,1) 80ms both;
}
.status-badge svg{
  width:13px;
  height:13px;
  fill:none;
  stroke:currentColor;
  stroke-width:2.2;
  stroke-linecap:round;
  stroke-linejoin:round;
}
.badge-check path{
  stroke-dasharray:20;
  stroke-dashoffset:20;
  animation:draw 320ms cubic-bezier(.22,1,.36,1) 180ms forwards;
}
h1{margin:0;font-size:18px;font-weight:600;line-height:1.35;letter-spacing:-.015em;color:var(--fg)}
p.sub{margin:6px 0 0;font-size:14px;line-height:1.6;color:var(--muted)}
.hover-wrap{
  position:relative;
  margin-top:14px;
  display:inline-flex;
  flex-direction:column;
  align-items:center;
}
.hover-trigger{
  display:inline-flex;
  align-items:center;
  gap:5px;
  padding:3px 9px;
  border-radius:8px;
  font-size:12px;
  font-weight:450;
  color:var(--tertiary);
  cursor:default;
  outline:none;
  transition:background-color 140ms ease,color 140ms ease;
}
.hover-wrap:hover .hover-trigger,
.hover-wrap:focus-within .hover-trigger{
  background:var(--accent);
  color:var(--fg);
}
.hover-trigger:focus-visible{box-shadow:0 0 0 2px var(--ring)}
.hover-panel{
  position:absolute;
  top:calc(100% + 6px);
  left:50%;
  transform:translateX(-50%) translateY(-4px) scale(.97);
  width:min(296px,calc(100vw - 32px));
  padding:12px;
  border-radius:12px;
  background:var(--popover-bg);
  -webkit-backdrop-filter:blur(24px) saturate(180%);
  backdrop-filter:blur(24px) saturate(180%);
  box-shadow:var(--popover-shadow);
  color:var(--fg);
  text-align:left;
  opacity:0;
  visibility:hidden;
  pointer-events:none;
  transition:
    opacity 150ms cubic-bezier(.22,1,.36,1) 100ms,
    transform 150ms cubic-bezier(.22,1,.36,1) 100ms,
    visibility 0s linear 250ms;
  z-index:20;
}
.hover-panel::before{content:"";position:absolute;left:0;right:0;top:-10px;height:10px}
.hover-wrap:hover .hover-panel,
.hover-wrap:focus-within .hover-panel{
  opacity:1;
  visibility:visible;
  pointer-events:auto;
  transform:translateX(-50%) translateY(0) scale(1);
  transition:
    opacity 160ms cubic-bezier(.22,1,.36,1) 60ms,
    transform 160ms cubic-bezier(.22,1,.36,1) 60ms,
    visibility 0s linear 60ms;
}
.hover-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.hover-title{font-size:13px;font-weight:600;line-height:1.4;color:var(--fg)}
.hover-meta{
  font-size:11px;
  font-family:ui-monospace,"SFMono-Regular","SF Mono",Menlo,Consolas,monospace;
  color:var(--tertiary);
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.hover-body{margin:5px 0 0;font-size:12px;line-height:1.55;color:var(--muted)}
.hover-code{
  margin:8px 0 0;
  padding:8px 10px;
  border-radius:8px;
  background:var(--code-bg);
  border:1px solid var(--code-border);
  font-family:ui-monospace,"SFMono-Regular","SF Mono",Menlo,Consolas,monospace;
  font-size:11.5px;
  line-height:1.5;
  color:var(--muted);
  white-space:pre-wrap;
  word-break:break-word;
  user-select:text;
  max-height:104px;
  overflow-y:auto;
}
@keyframes enter{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes badge-in{from{opacity:0;transform:scale(.72)}to{opacity:1;transform:scale(1)}}
@keyframes draw{to{stroke-dashoffset:0}}
@media(prefers-reduced-motion:reduce){
  main,.status-badge,.badge-check path{animation:none!important;stroke-dashoffset:0!important}
  .hover-panel{transition:none!important}
}
@media(prefers-reduced-transparency:reduce){
  .hover-panel{background:var(--bg);-webkit-backdrop-filter:none;backdrop-filter:none}
}"#;

/// 渲染零 JS、Desktop 同源极简风格的浏览器回调 HTML 页面。
pub fn render_callback_page(page: &CallbackPage<'_>) -> String {
    let hover_html = match page.hover {
        Some(detail) => {
            let meta_html = detail
                .meta
                .filter(|value| !value.is_empty())
                .map(|value| format!(r#"<span class="hover-meta">{}</span>"#, escape_html(value)))
                .unwrap_or_default();
            let body_html = detail
                .body
                .filter(|value| !value.is_empty())
                .map(|value| format!(r#"<p class="hover-body">{}</p>"#, escape_html(value)))
                .unwrap_or_default();
            let code_html = detail
                .code
                .filter(|value| !value.is_empty())
                .map(|value| format!(r#"<pre class="hover-code">{}</pre>"#, escape_html(value)))
                .unwrap_or_default();
            format!(
                r#"<div class="hover-wrap"><span class="hover-trigger" tabindex="0" role="button" aria-describedby="hover-detail">{icon}<span>{trigger}</span></span><div class="hover-panel" id="hover-detail" role="tooltip"><div class="hover-head"><span class="hover-title">{heading}</span>{meta_html}</div>{body_html}{code_html}</div></div>"#,
                icon = detail.icon.svg(),
                trigger = escape_html(detail.trigger),
                heading = escape_html(detail.heading),
            )
        }
        None => String::new(),
    };

    format!(
        r#"<!doctype html><html lang="{lang}" data-tone="{tone}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>{tab_title}</title><link rel="icon" type="image/svg+xml" href="{favicon}"><style>{PAGE_STYLE}</style></head><body><main><div class="brand-wrap">{FTAI_MARK_SVG}<span class="status-badge" aria-hidden="true">{badge}</span></div><h1>{title}</h1><p class="sub">{message}</p>{hover_html}</main></body></html>"#,
        lang = escape_html(page.locale.tag()),
        tone = page.tone.attr(),
        tab_title = escape_html(page.tab_title),
        favicon = FTAI_FAVICON_DATA_URI,
        badge = page.tone.badge_svg(),
        title = escape_html(page.title),
        message = escape_html(page.message),
    )
}

/// 无效或过期回调页（400/404 兜底），供各本机回调服务共用。
pub fn invalid_callback_page(locale: CallbackLocale) -> String {
    let (tab_title, title, message, trigger, heading, body) = match locale {
        CallbackLocale::ZhCn => (
            "链接已失效 · FtAi",
            "链接已失效",
            "请返回 FtAi Desktop 重新发起。",
            "查看说明",
            "回调链接无效",
            "该授权回调已超时、已被使用，或缺少必要的校验参数。",
        ),
        CallbackLocale::EnUs => (
            "Link expired · FtAi",
            "Link expired",
            "Return to FtAi Desktop to start again.",
            "Details",
            "Invalid callback",
            "This callback link has expired, was already used, or is missing required parameters.",
        ),
    };
    render_callback_page(&CallbackPage {
        locale,
        tone: CallbackTone::Warning,
        tab_title,
        title,
        message,
        hover: Some(HoverDetail {
            icon: HoverIcon::Info,
            trigger,
            heading,
            meta: None,
            body: Some(body),
            code: None,
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_html_neutralizes_special_characters() {
        assert_eq!(
            escape_html(r#"<script>alert("x" & 'y')</script>"#),
            "&lt;script&gt;alert(&quot;x&quot; &amp; &#x27;y&#x27;)&lt;/script&gt;"
        );
    }

    #[test]
    fn accept_language_picks_highest_weighted_supported_locale() {
        assert_eq!(
            CallbackLocale::from_accept_language(Some("zh-CN,zh;q=0.9,en;q=0.8")),
            Some(CallbackLocale::ZhCn)
        );
        assert_eq!(
            CallbackLocale::from_accept_language(Some("en-US;q=0.7, zh-TW;q=0.9")),
            Some(CallbackLocale::ZhCn)
        );
        assert_eq!(
            CallbackLocale::from_accept_language(Some("en-GB,en;q=0.9,zh-CN;q=0.5")),
            Some(CallbackLocale::EnUs)
        );
        assert_eq!(
            CallbackLocale::from_accept_language(Some("zh-CN;q=0, en-US;q=0.5")),
            Some(CallbackLocale::EnUs)
        );
        assert_eq!(
            CallbackLocale::from_accept_language(Some("ja-JP,fr;q=0.8")),
            Some(CallbackLocale::EnUs)
        );
        assert_eq!(CallbackLocale::from_accept_language(Some("*")), None);
        assert_eq!(CallbackLocale::from_accept_language(Some("   ")), None);
        assert_eq!(CallbackLocale::from_accept_language(None), None);
    }

    #[test]
    fn rendered_page_escapes_untrusted_hover_payloads() {
        let html = render_callback_page(&CallbackPage {
            locale: CallbackLocale::EnUs,
            tone: CallbackTone::Error,
            tab_title: "Failed",
            title: "Authorization failed",
            message: "Try again.",
            hover: Some(HoverDetail {
                icon: HoverIcon::Info,
                trigger: "Details",
                heading: "<img src=x onerror=alert(1)>",
                meta: Some("evil.example\"><script>"),
                body: None,
                code: Some("access_denied: <script>alert(1)</script>"),
            }),
        });
        assert!(!html.contains("<script>"));
        assert!(!html.contains("<img src=x"));
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    }
}

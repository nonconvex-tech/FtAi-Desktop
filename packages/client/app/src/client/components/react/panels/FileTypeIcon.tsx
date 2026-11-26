import {
  IconFile,
  IconBook2,
  IconFileText,
  IconBraces,
  IconCode,
  IconPalette,
  IconTerminal,
  IconPhoto,
  IconAdjustments,
  IconLock,
  IconFileCode,
  IconDatabase,
  IconFileZip,
  IconMusic,
  IconVideo,
  IconTypography,
} from "@tabler/icons-react";
import {
  fileBadgeForName,
  fileIconMetadata,
  isVueFile,
} from "@/lib/file-icon-metadata";
const icons = {
  IconFile,
  IconBook2,
  IconFileText,
  IconBraces,
  IconCode,
  IconPalette,
  IconTerminal,
  IconPhoto,
  IconAdjustments,
  IconLock,
  IconFileCode,
  IconDatabase,
  IconFileZip,
  IconMusic,
  IconVideo,
  IconTypography,
};
/** 品牌徽章、扩展名别名和 Tabler 图标都取自 file-icon-metadata，不另建文件类型表。 */
export function FileTypeIcon({
  name,
  className = "",
}: {
  name: string;
  className?: string;
}) {
  const badge = fileBadgeForName(name),
    fallback = fileIconMetadata(name),
    Icon = icons[fallback.iconName],
    classes = "size-3.5 shrink-0 " + className;
  if (isVueFile(name))
    return (
      <svg viewBox="0 0 16 16" className={classes} aria-hidden="true">
        <path d="M1 2.5h3.2L8 8.9l3.8-6.4H15L8 14.3Z" fill="#41B883" />
        <path d="M4.2 2.5h2.3L8 5.1l1.5-2.6h2.3L8 9Z" fill="#35495E" />
      </svg>
    );
  if (badge)
    return (
      <svg viewBox="0 0 16 16" className={classes} aria-hidden="true">
        <rect x="1" y="1" width="14" height="14" rx="3.5" fill={badge.bg} />
        <text
          x="8"
          y="11.4"
          textAnchor="middle"
          fontSize={badge.fontSize ?? 7}
          fontWeight="700"
          fontFamily="ui-sans-serif, system-ui, sans-serif"
          fill={badge.fg}
        >
          {badge.text}
        </text>
      </svg>
    );
  return (
    <Icon className={classes + " " + fallback.colorClass} aria-hidden="true" />
  );
}

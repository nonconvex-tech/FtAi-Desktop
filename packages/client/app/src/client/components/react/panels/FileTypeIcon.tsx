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
import { cn } from "@/lib/utils";
import {
  fileBadgeForName,
  fileIconMetadata,
  isVueFile,
  VUE_LOGO_PATHS,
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
  className,
}: {
  name: string;
  className?: string;
}) {
  const badge = fileBadgeForName(name),
    fallback = fileIconMetadata(name),
    Icon = icons[fallback.iconName],
    classes = cn("size-3.5 shrink-0", className);
  if (isVueFile(name))
    return (
      <svg viewBox="0 0 16 16" className={classes} aria-hidden="true">
        {VUE_LOGO_PATHS.map((path) => (
          <path key={path.d} d={path.d} fill={path.fill} />
        ))}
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
    <Icon className={cn(classes, fallback.colorClass)} aria-hidden="true" />
  );
}

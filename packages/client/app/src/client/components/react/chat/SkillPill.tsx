import { IconSparkles } from '@tabler/icons-react'
import type { ChatSkill } from '@/types'
import { skillDisplayName, skillScopeKey } from '@/lib/skill-presentation'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/** 已发送消息与编辑卡里的只读技能芯片；输入框里的技能是正文内的行内 chip，不走这里。 */
export function SkillPill({ skill }: { skill: ChatSkill }) {
  const { t } = useCoreMessages(), name = skillDisplayName(skill, t)
  return <Tooltip><TooltipTrigger asChild>
    <span className="group/pill inline-flex max-w-[18rem] items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-2xs text-foreground">
      <IconSparkles className="size-2.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="truncate">{name}</span>
    </span>
  </TooltipTrigger><TooltipContent className="max-w-md text-left">
    <div className="font-medium">{name}</div>
    <div className="text-muted-foreground">{t(skillScopeKey(skill.scope))} · {skill.path}</div>
  </TooltipContent></Tooltip>
}

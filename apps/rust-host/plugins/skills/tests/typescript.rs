//! 界面用的边界类型（Skill 管理页与斜杠菜单）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_skills::types::{InvocableSkill, SkillEvent, SkillInstallSource, SkillList};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-skills",
        "packages/client/app/src/client/types/host/skills.ts",
        TypeModule::default()
            .add::<SkillList>()
            .add::<SkillEvent>()
            .add::<SkillInstallSource>()
            .add::<InvocableSkill>(),
    );
}

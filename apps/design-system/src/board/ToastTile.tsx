import { Button } from "../components/Button"
import { toast } from "../components/Toast"

/** 展板里的轻提示演示：连点几次能看到堆叠，悬停展开并暂停计时。Toaster 挂在展板根上。 */
export function ToastTile() {
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => toast.success("已保存到工作区")}>
          成功
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => toast("已移到归档", { action: { label: "撤销", onClick: () => toast("已恢复") } })}
        >
          带撤销
        </Button>
        <Button size="sm" variant="secondary" onClick={() => toast.error("同步失败：网络连接已断开")}>
          失败
        </Button>
      </div>
      <p className="text-small text-muted-foreground">连点几次：最多叠 3 条，悬停展开并暂停计时。</p>
    </>
  )
}

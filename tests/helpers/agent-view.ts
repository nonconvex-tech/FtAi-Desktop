/** 假画面源的 `mount`：挂上就往容器里放一个 video 并当场交出（立刻画出第一帧），停止时撤掉。 */
export function paintingMount(container: HTMLElement, onPicture: (picture: HTMLVideoElement | null) => void): () => void {
  const video = document.createElement('video')
  container.append(video)
  onPicture(video)
  return () => { video.remove() }
}

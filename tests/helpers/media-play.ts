/**
 * jsdom 没有实现 HTMLMediaElement.play()：调用时往控制台打一行「Not implemented: HTMLMediaElement's play() method」，返回 undefined。
 * 画中画挂上视频后会主动播放一次，凡是用真实内置浏览器画面源取流的测试都会碰到。这里换成「立刻开始播放」的替身。
 *
 * 在导入时就换，而且直接改原型上的方法、不用 vi.spyOn：
 * - 用例要模拟播放被拒时，会在建夹具之前先 vi.spyOn 这个方法；如果在夹具里才换，会把用例装好的替身盖掉。
 * - vi.restoreAllMocks() 只把 spy 恢复成 spy 之前的值，也就是这里的替身，不会退回 jsdom 的实现。
 * 没有 DOM 的测试环境里什么也不做。
 */
if (typeof HTMLMediaElement !== 'undefined') {
  Object.defineProperty(HTMLMediaElement.prototype, 'play', {
    configurable: true,
    writable: true,
    value: function play(this: HTMLMediaElement) { return Promise.resolve() },
  })
}

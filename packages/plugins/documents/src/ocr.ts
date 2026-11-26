/**
 * PDF 文本模式的 OCR，移植自旧版 Rust `core/src/tools/handlers/extension_tools.rs` 的 `run_documents_ocr`：
 * 页面图交给账号托管扩展提供的识别模型（由 ftai-account 给出，见它的 `ocrModel()`），经 `ctx.llm.stream` 调用，要求原样转写，提示词同旧版。
 * 识别不可用、失败或没有文字时返回 undefined，调用方交出文字层，专用模型的故障不让读取失败（同旧版）。
 * 与旧版的差别：每页单独请求（并行）、按页序拼接，缺的页标题 `## Page N` 由这里补。网关的识别模式一次只收一张图，
 * 旧版一次送多页，实测一次送 3 页会被网关拒绝。
 * @module
 */
import { BlockAssembler, type GenerateOptions, type ImageAttachmentRef, type StreamChunk } from '@ftai/plugin-sdk/host'

// 每次只送单页图：改为单数表意并仅放进 system，避免在每页 user 消息里重复一遍指令
export const OCR_INSTRUCTIONS = 'Transcribe all visible text from this document page exactly. Preserve the original language and reading order. Start with `## Page N`, where N is the supplied page number. Return only the transcription; do not summarize or explain.'
/** 识别结果不需要占满输出上限，同旧版。 */
const OCR_MAX_OUTPUT_TOKENS = 8_192

/** 模型调用的最小接口（`ctx.llm` 满足它），测试里可以替换。 */
export interface OcrLlm {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

export interface OcrPage {
  readonly number: number
  readonly attachment: ImageAttachmentRef
}

/** 读完一次流式输出，拼接全部文本块；非正常结束算失败。 */
async function streamedText(stream: AsyncIterable<StreamChunk>): Promise<string> {
  const assembler = new BlockAssembler()
  for await (const chunk of stream) {
    assembler.push(chunk)
    if (chunk.type !== 'finish') continue
    if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') throw new Error(`${chunk.reason.failure.code}: ${chunk.reason.failure.message}`)
  }
  return assembler.blocks().flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')
}

/**
 * 识别页面里的文字。任何一页失败都整体回退原生文本，不交出缺页的转写。
 * @param model - 识别模型；没有（非内部账号）时直接返回 undefined。
 * @param warn - 识别失败时记一条告警。
 * @returns 每页以 `## Page N` 开头的转写；不可用、失败或全部为空时为 undefined。工具调用中止时抛出中止原因。
 */
export async function recognizePages(
  llm: OcrLlm,
  model: { provider: string; model: string } | undefined,
  pages: readonly OcrPage[],
  signal: AbortSignal,
  warn: (message: string) => void,
): Promise<string | undefined> {
  if (model === undefined || pages.length === 0) return undefined
  const recognize = async (page: OcrPage): Promise<string> => await streamedText(llm.stream({
    provider: model.provider,
    model: model.model,
    system: OCR_INSTRUCTIONS,
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: `Transcribe page ${String(page.number)}.` }, { type: 'image', attachment: page.attachment }],
    }],
    maxTokens: OCR_MAX_OUTPUT_TOKENS,
    // 识别模型没有推理档位，不带（ftai-account 的路由替它处理）
    signal,
  }))
  try {
    const texts = await Promise.all(pages.map(recognize))
    if (texts.every(text => text.trim() === '')) return undefined
    // 模型多半已按要求写了页标题；没写的补上，拼接后每页都以 `## Page N` 开头
    return pages.map((page, index) => {
      const text = (texts[index] ?? '').trim()
      const heading = `## Page ${String(page.number)}`
      return text.startsWith(heading) ? text : `${heading}\n${text}`
    }).join('\n\n')
  } catch (error) {
    if (signal.aborted) throw signal.reason
    warn(`documents: OCR failed: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

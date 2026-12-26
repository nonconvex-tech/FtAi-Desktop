/**
 * 对话服务的 Rust 宿主实现（docs/architecture.md R0）。宿主推送的会话事件就是会话文件里的 v4 记录（session-events.ts），
 * 由同目录的纯函数与 RunTranslator 翻译（chat-events.ts、chat-history.ts），stores 与组件不感知后端。
 *
 * 侧聊的记录在 sessions 插件里（side-chats.rust.ts），历史只还原侧聊自己的轮次；审批卡片上的「始终允许」前缀、MCP 工具的
 * 记住与浏览器的授权范围经各自的服务交给宿主。
 */
import type { InvocableSkill } from "@/types/host/skills";
import { compactionTurnId, turnOfTurnId, type ChatApprovalRequest, type ChatInteractionRequest, type ChatMessageRequest, type ChatService, type ChatStreamEvent, type ChatStreamOptions } from "@/services/chat.service";
import type { ChatAttachment, Session } from "@/types";
import { getEffectiveLocale, translate } from "@/i18n";
import { getApprovalCardProvider } from "@/lib/approval-cards-registry";
import { ChatError, chatErrorOf, failureError, knownError, type ChatErrorInfo } from "@/lib/chat-error";
import { logger } from "@/lib/logger";
import { browserToolBridge } from "../browser-tool-bridge.service";
import { APPROVAL_OUTCOMES, approvalDetail, approvalKind } from "./approvals";
import { chatTodos, compactionError, compactionItem, RunTranslator, forkSeq, type RunEntry } from "./chat-events";
import { messagesFromSessionEvents } from "./chat-history";
import { composerSkill } from "./composer-skills";
import { mcpApprovalTool, rememberMcpApproval } from "./mcp-approvals";
import { createEventQueue } from "./event-queue";
import { attachStreamConsumer, createDeliveryLog, historyPosition, pushBatch, type DeliveryItem, type StreamConsumer, type StreamQueue } from "./stream-consumer";
import { sessionSetupOf } from "./permission-presets";
import { promptTexts, queuedPrompts } from "./prompt-content";
import { deviceNotConnected, sendErrorInfo } from "./send-errors";
import { stockCardSnapshotInput, turnOutputOf } from "./turn-outputs";
import { cardQuestion, hostAnswer } from "./user-questions";
import { allowCommandPrefix, commandPrefixProposal } from "./command-rules.rust";
import { ftaiMarket } from "./market.rust";
import type { FollowItem, ImageAttachment, InteractionItem, PromptAttachment, PromptRequest, QueueView, SessionRun } from "./protocol";
import { RustHostError, rustRequest, rustStream, rustWatch } from "./rust-client";
import { onSessionRuns, sessionCwd, sessionListed, sessionServiceRust, sessionTitle } from "./session.service.rust";
import { sessionDevice } from "./placement";
import { onEachDevice } from "./remote-devices";
import { forkSideChat, sideChatStart } from "./side-chats.rust";

const interactionHandlers = new Set<(request: ChatInteractionRequest) => void>();
const interactionResolvedHandlers = new Set<(id: string) => void>();
const sessionRunningHandlers = new Set<(sessionId: string) => void>();
/** 宿主请求、还没答复也没撤回的审批：出卡片前与答复时据此知道是哪个会话、哪个工具、哪次调用（记住放行要用）。 */
const pendingApprovals = new Map<string, { sessionId: string; toolName: string; callId?: string; arguments?: string; reason?: string; bundleId?: string }>();
/** 等着回答的提问：回答时把卡片的回答换回宿主的形状要用到问题的选项。 */
const pendingQuestions = new Map<string, Extract<InteractionItem, { type: "question" }>>();
/** 各会话被停止的次数：关掉提问时据此认出是不是同一次停止（见 answerQuestion）。 */
const stopCounts = new Map<string, number>();
/** 历史里图片的 data URL，按附件 id 缓存（内容寻址，同一个 id 内容不变）。 */
const imageAttachmentUrls = new Map<string, Promise<string>>();
/** 每个会话已经交给界面的位置：加载历史到的末尾，或流真正交出的整批事件之后；跟随从这里补齐。 */
const deliveries = createDeliveryLog();
/** 流被解绑、还没跟到回到空闲的会话：有没完整交出的轮次，`hasUnseenRun` 据此让下一次跟随补上。 */
const undelivered = new Set<string>();

/** 宿主上各会话最近的运行状态（目录推送里的 runs）；已知在运行的会话，用来发现从空闲转为运行。 */
const sessionRuns = new Map<string, SessionRun>();
const runningSessions = new Set<string>();
let watchingRuns = false;

/**
 * 跟随宿主上各会话的运行状态，第一个订阅者装上时开始：会话从空闲转为运行时通知 stores，由它们经 `followSession` 跟随
 * 不是界面发起的运行（子 agent 的回报与结束通知开始的轮次等）。界面自己发起的运行也会通知，stores 见它在跟随就不再跟。
 */
function watchRuns(): void {
  if (watchingRuns) return;
  watchingRuns = true;
  onSessionRuns((runs) => {
    sessionRuns.clear();
    for (const run of runs) sessionRuns.set(run.sessionId, run);
    for (const sessionId of runningSessions) {
      if (sessionRuns.get(sessionId)?.running !== true) runningSessions.delete(sessionId);
    }
    for (const run of runs) {
      if (!run.running || runningSessions.has(run.sessionId)) continue;
      runningSessions.add(run.sessionId);
      for (const handler of sessionRunningHandlers) handler(run.sessionId);
    }
  });
}

/**
 * 审批与提问的常驻订阅，第一个应答者装上时开始（没打开 Rust 宿主时不连）；宿主在没人订阅时按没人应答处理。
 * 加过的远程设备各订一份：每台宿主各自从 1 编号，交给界面前加上设备前缀（{@link remoteInteractionId}），答复时去掉、转回那台设备。
 */
let watchingInteractions = false;
const REMOTE_INTERACTION = "remote:";

function remoteInteractionId(device: string, id: string): string {
  return `${REMOTE_INTERACTION}${device}:${id}`;
}

/** 审批、提问的 id 在哪台设备上、原本是什么；本机的 `device` 为 undefined。 */
function interactionTarget(id: string): { device?: string; id: string } {
  if (!id.startsWith(REMOTE_INTERACTION)) return { id };
  const rest = id.slice(REMOTE_INTERACTION.length), split = rest.lastIndexOf(":");
  return { device: rest.slice(0, split), id: rest.slice(split + 1) };
}

function watchInteractions(): void {
  if (watchingInteractions) return;
  watchingInteractions = true;
  rustWatch<InteractionItem>("interactions.watch", null, (item) => routeInteraction(item));
  onEachDevice((device) => {
    const stop = rustWatch<InteractionItem>("interactions.watch", null, (item) => {
      routeInteraction({ ...item, id: remoteInteractionId(device, item.id) } as InteractionItem, device);
    }, device);
    // 设备撤掉了：它名下待答的审批与提问再也答不了，当成已撤回，卡片不再堵在输入框上方。只是断开时留着，
    // 连回来后宿主重推，卡片接着可答。
    return () => {
      stop();
      for (const id of [...pendingQuestions.keys(), ...pendingApprovals.keys()]) {
        if (interactionTarget(id).device === device) resolveInteraction(id);
      }
    };
  });
}

function resolveInteraction(id: string): void {
  pendingQuestions.delete(id);
  pendingApprovals.delete(id);
  for (const handler of interactionResolvedHandlers) handler(id);
}

function routeInteraction(item: InteractionItem, device?: string): void {
  if (item.type === "resolved") {
    resolveInteraction(item.id);
    return;
  }
  if (item.type === "question") {
    pendingQuestions.set(item.id, item);
    const question: ChatInteractionRequest = { type: "question", id: item.id, sessionId: item.sessionId, questions: item.questions.map(cardQuestion), ...(item.standalone === true ? { standalone: true } : {}) };
    for (const handler of interactionHandlers) handler(question);
    return;
  }
  void showApproval(item, device);
}

/**
 * 一次审批是不是电脑操控的，以及它的目标应用。电脑操控的工具名以 `computer_` 开头；包名在工具参数的
 * `bundle_id` 里，解析失败或缺失时不记授权（答复照常发出去）。
 */
function computerUseBundleId(toolName: string, args: string | undefined): string | undefined {
  if (!toolName.startsWith("computer_") || args === undefined) return undefined;
  try {
    const bundleId = (JSON.parse(args) as { bundle_id?: unknown }).bundle_id;
    return typeof bundleId === "string" && bundleId.length > 0 ? bundleId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 审批卡片：浏览器的站点或上传权限显示执行器刚问过的那次请求；命令卡片的「始终允许」候选要对照宿主上的
 * 规则、MCP 工具的卡片要标出服务器与能不能记住，先取到再出卡片。取的时候申请可能已经撤回，撤回了就不出。
 * 不用取的卡片同步交出（审批按宿主推送的顺序出现）。
 */
async function showApproval(item: Extract<InteractionItem, { type: "approval" }>, device?: string): Promise<void> {
  const bundleId = computerUseBundleId(item.toolName, item.arguments);
  // 申请方带了当前界面语言的说明时用它（提权的申请带中英两份），否则用原文，同 0.12；浏览器卡显示的是请求本身，不重复
  const local = device === undefined;
  const browserPermission = !local || item.callId === undefined ? undefined : browserToolBridge.permissionAskOf(item.callId);
  const reason = browserPermission === undefined ? item.displayReason?.[getEffectiveLocale() === "zh-CN" ? "zh" : "en"] ?? item.reason : undefined;
  pendingApprovals.set(item.id, {
    sessionId: item.sessionId,
    toolName: item.toolName,
    ...(item.callId === undefined ? {} : { callId: item.callId }),
    ...(item.arguments === undefined ? {} : { arguments: item.arguments }),
    ...(reason === undefined ? {} : { reason }),
    ...(bundleId === undefined ? {} : { bundleId }),
  });
  // 远程设备上的审批不对照本机的浏览器、命令规则与 MCP 配置：它们是那台设备上的事，这里只出基本的卡片
  const kind = browserPermission === undefined ? approvalKind(item.toolName) : "browserPermission";
  const command = browserPermission === undefined ? approvalDetail(item.toolName, item.arguments) : undefined;
  const commandPrefix = local && kind === "commandExecution" && command !== undefined ? await commandPrefixProposal(item.toolName, command) : undefined;
  const mcpTool = local && kind === "toolCall" ? await mcpApprovalTool(item.toolName) : undefined;
  if (!pendingApprovals.has(item.id)) return;
  const approval: ChatApprovalRequest & { type: "approval" } = {
    type: "approval",
    id: item.id,
    sessionId: item.sessionId,
    kind,
    toolName: item.toolName,
    ...(item.callId === undefined ? {} : { callId: item.callId }),
    ...(item.arguments === undefined ? {} : { arguments: item.arguments }),
    ...(command === undefined ? {} : { command }),
    ...(reason === undefined ? {} : { reason }),
    ...(item.displayTitle === undefined ? {} : { displayTitle: item.displayTitle }),
    ...(item.explicitUserConsent === true ? { explicitUserConsent: true } : {}),
    ...(commandPrefix === undefined ? {} : { commandPrefix }),
    ...(mcpTool === undefined ? {} : { mcpTool }),
    ...(browserPermission === undefined ? {} : { browserPermission }),
    ...(local && item.suggestedBy !== undefined ? { suggestedBy: item.suggestedBy } : {}),
  };
  for (const handler of interactionHandlers) handler(approval);
}

/** 把宿主推送的一条记录换成 RunTranslator 认得的记录。 */
function entryOf(item: Exclude<FollowItem, { type: "status" } | { type: "error" }>): RunEntry {
  if (item.type === "event") return { type: "event", event: item.event };
  const { attemptId, turn, step, time, chunk } = item;
  return { type: "transient", event: { type: "assistant/live-chunk", seq: 0, time, data: { attemptId, turn, step, chunk } } };
}

/** 一条流的消费方与缓冲：解绑时丢弃缓冲，挂着的 `next()` 随即结束；`stop` 触发时请宿主停下。 */
interface RunStream {
  consumer: StreamConsumer;
  queue: StreamQueue;
  stop: AbortSignal | undefined;
  /**
   * 正在交付一段运行（跟随开始或提交发出之后、全部交出之前）。这时解绑就留下没交完的轮次，在解绑当时记下：
   * 被接手的旧流可能很久以后才结束，那时接手方也许已经交完了。
   */
  delivering: boolean;
}

function openRunStream(sessionId: string, options: ChatStreamOptions | undefined): RunStream {
  const queue = createEventQueue<DeliveryItem>();
  const stream: RunStream = {
    queue,
    stop: options?.stop,
    delivering: false,
    consumer: attachStreamConsumer(sessionId, options, {
      onStop: () => { cancelSession(sessionId); },
      onDetach: () => {
        queue.discard();
        if (stream.delivering) undelivered.add(sessionId);
      },
    }),
  };
  return stream;
}

function cancelSession(sessionId: string): void {
  stopCounts.set(sessionId, (stopCounts.get(sessionId) ?? 0) + 1);
  void rustRequest("session.cancel", { sessionId }).catch(() => undefined);
}

/**
 * 跟随宿主的一段运行直到回到空闲：先订阅再提交，要等到这次提交的用户消息宿主已经处理过、
 * 没有进行中的轮次、宿主也不在运行，才算结束。整批事件交出后推进交付位置；解绑后不再交出。
 */
async function* followRun(
  sessionId: string,
  stream: RunStream,
  submit?: { request: PromptRequest; onAccepted?: ChatMessageRequest["onAccepted"] },
): AsyncGenerator<ChatStreamEvent, void, void> {
  const { consumer, queue } = stream;
  const translator = new RunTranslator(sessionId, deliveries.resumeAfter(sessionId) ?? -1, sessionCwd(sessionId) ?? "", deliveries.inboxOf(sessionId));
  // 起点（总在两轮之间）之前的已经交过：这条流一批都没交完就被解绑时，接手的跟随也要从这里补放
  deliveries.mark(sessionId, translator.position);
  const follow = new AbortController();
  let hostRunning = true;
  let everRan = false;
  let statusSeen = false;
  let ended = false;
  let submitted = submit === undefined;
  const settle = (): void => {
    const started = submit === undefined || stream.stop?.aborted === true || translator.handled(submit.request.requestId);
    if (ended || !statusSeen || !started || translator.turnOpen || hostRunning) return;
    ended = true;
    queue.close();
    follow.abort();
  };
  // 宿主已经跑过又空闲时，请它停下不会再推来任何东西，要在这里收尾；还没跑起来的等它推来的状态
  const onStop = (): void => {
    if (!consumer.detached && submitted && everRan) settle();
  };
  stream.stop?.addEventListener("abort", onStop, { once: true });
  const pushTranslated = (events: ChatStreamEvent[]): void => {
    pushBatch(queue, events, translator.position);
  };
  /** 先交出挂起的用户消息，再以错误收尾。 */
  const fail = (error: ChatErrorInfo): void => {
    const pending = translator.flushPending();
    if (pending.length > 0) pushTranslated(pending);
    queue.push({ event: { type: "error", error } });
    ended = true;
    queue.close();
    follow.abort();
  };
  const following = rustStream<FollowItem>("session.follow", { sessionId, afterSeq: translator.through }, (item) => {
    if (ended || consumer.detached) return;
    if (item.type === "error") {
      fail(failureError({ code: item.code, message: item.message }));
      return;
    }
    if (item.type === "status") {
      hostRunning = item.running;
      statusSeen = true;
      if (item.running) {
        everRan = true;
      } else if (everRan && translator.turnOpen) {
        // 兜底：宿主已回到空闲但本轮未落盘 turn/end（如老宿主或未捕获异常中断），主动结束流并提示错误，避免界面一直转圈
        fail(failureError({ code: "UNKNOWN", message: "Turn stopped without completing" }));
        return;
      }
    } else {
      pushTranslated(translator.translate([entryOf(item)]));
    }
    settle();
  }, follow.signal).catch((error: unknown) => {
    if (follow.signal.aborted) return;
    queue.push({ event: { type: "error", error: chatErrorOf(error) } });
    ended = true;
    queue.close();
  });
  try {
    // 提交之前停止或解绑就不再提交；提交发出之后解绑只是不再等它
    if (submit !== undefined && (consumer.detached || stream.stop?.aborted === true)) return;
    stream.delivering = true;
    if (submit !== undefined) {
      try {
        if ((await consumer.wait(rustRequest("session.prompt", submit.request))) === null) return;
        submitted = true;
      } catch (error) {
        yield { type: "error", error: sendErrorInfo(error, sessionDevice(sessionId)) } satisfies ChatStreamEvent;
        return;
      }
    }
    // 读取被唤醒后先看是否已解绑：同一个调用栈里先来事件、再解绑时，这个事件已经交给了挂着的读取
    for (let item = await queue.next(); item !== null && !consumer.detached; item = await queue.next()) {
      if (item.event === undefined) {
        deliveries.mark(sessionId, item.delivered);
        continue;
      }
      const event = item.event;
      if (submit !== undefined && event.type === "user-message" && event.clientUserMessageId === submit.request.requestId) {
        // 回调可能迟迟不结束：解绑时不再等它，也不重试；它迟到完成时这条流已经结束，不再交出、不推进交付位置
        await consumer.wait(Promise.resolve(submit.onAccepted?.({ turnId: event.turnId })));
        if (consumer.detached) return;
      }
      // 交出整批的最后一个事件即交完这一批
      if (item.delivered !== undefined) deliveries.mark(sessionId, item.delivered);
      yield event;
    }
    // 没有解绑而读完：跟到了回到空闲，也都交出了
    if (!consumer.detached) {
      stream.delivering = false;
      undelivered.delete(sessionId);
    }
  } finally {
    stream.stop?.removeEventListener("abort", onStop);
    follow.abort();
    await following;
  }
}

/**
 * 手动压缩：等跟随就绪后请宿主执行 `/compact`，按这次命令的事件产出压缩卡片的生命周期。
 * 宿主只在空闲时压缩，压缩期间提交的消息等压缩结束后再运行（由 stores 跟随）。停止时取消压缩；压缩不推进交付位置，也不补放。
 */
async function* compactRun(sessionId: string, stream: RunStream, instructions?: string): AsyncGenerator<ChatStreamEvent, void, void> {
  const { consumer, queue } = stream;
  const follow = new AbortController();
  let resolveReady = (): void => {};
  const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
  // 跟随先补上交付位置之后的事件、再给一次运行状态：之前的是历史，不算这次命令的
  let live = false;
  let commandId: string | undefined;
  let compacted = false;
  const following = rustStream<FollowItem>("session.follow", { sessionId, afterSeq: deliveries.resumeAfter(sessionId) ?? -1 }, (item) => {
    if (item.type === "status") {
      live = true;
      resolveReady();
      return;
    }
    if (item.type !== "event" || !live) return;
    const event = item.event;
    if (event.type === "command/run" && event.data.name === "compact" && commandId === undefined) {
      commandId = event.data.commandId;
      queue.push({ event: { type: "turn-started", turnId: compactionTurnId(sessionId, commandId), operation: "compaction" } });
    } else if (event.type === "compaction/start" && event.data.sourceCommandId === commandId && commandId !== undefined) {
      queue.push({ event: { type: "tool-lifecycle", event: { stage: "started", item: compactionItem(event) } } });
    } else if (event.type === "compaction/end" && event.data.sourceCommandId === commandId && commandId !== undefined) {
      const item = compactionItem(event);
      compacted = item.status === "completed";
      queue.push({ event: { type: "tool-lifecycle", event: { stage: "completed", item } } });
    } else if (event.type === "command/done" && event.data.commandId === commandId) {
      if (stream.stop?.aborted === true) queue.push({ event: { type: "interrupted", endedAt: event.time } });
      else if (event.data.kind === "error") queue.push({ event: { type: "error", error: compactionError(event) } });
      // 没有可压缩的历史时命令也算成功，但没有压缩事件
      else if (!compacted) queue.push({ event: { type: "error", error: knownError("chat.compaction.nothingToCompact") } });
      else queue.push({ event: { type: "done", messageId: compactionTurnId(sessionId, commandId) } });
      queue.close();
    }
  }, follow.signal).catch((error: unknown) => {
    if (follow.signal.aborted) return;
    queue.push({ event: { type: "error", error: chatErrorOf(error) } });
    queue.close();
    resolveReady();
  });
  try {
    if ((await consumer.wait(ready)) === null) return;
    // 等就绪期间停止或解绑：不再压缩
    if (consumer.detached || stream.stop?.aborted === true) return;
    const compacting = rustRequest("session.compact", {
      sessionId,
      ...(instructions ? { instructions } : {}),
    }).catch((error: unknown) => {
      queue.push({ event: { type: "error", error: chatErrorOf(error) } });
      queue.close();
    });
    // 同跟随：读取被唤醒后先看是否已解绑
    for (let item = await queue.next(); item !== null && !consumer.detached; item = await queue.next()) {
      if (item.event !== undefined) yield item.event;
    }
    if (!consumer.detached) await compacting;
  } finally {
    follow.abort();
    await following;
  }
}

/**
 * 发送用的目录（项目目录或它的 worktree）与会话现在的不同时先换过去（同 0.12 的 session-setup）：项目里的会话建在项目目录，
 * worktree 会话在每次发送前、交接后换到 worktree。宿主写不了这个会话（`ftai-sessions/not-live`）时跳过，下次发送前再对齐。
 */
async function applyWorkingDirectory(sessionId: string, cwd: string | undefined): Promise<void> {
  // 远程设备上的会话不换工作目录（那台设备没放开）：建在项目里时就是项目的目录
  if (cwd === undefined || sessionCwd(sessionId) === cwd || sessionDevice(sessionId) !== undefined) return;
  try {
    await rustRequest("ftaiSessions.setWorkingDirectory", { sessionId, path: cwd });
  } catch (error) {
    if (!(error instanceof RustHostError && error.code === "ftai-sessions/not-live")) throw error;
  }
}

/** 界面的时区，记在用户消息的来源里，宿主的时间注入据此给出「浏览器时区」（同 0.12 客户端每次发送都带）。 */
function clientTimeZone(): Pick<PromptRequest, "clientTimeZone"> {
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return timeZone ? { clientTimeZone: timeZone } : {};
}

type PreparedRemoteAttachment =
  | { type: "image"; mediaType: string; data: string; name?: string }
  | {
    type: "remoteFile";
    name: string;
    transferId: string;
    key: string;
    encoding: "zstd" | "raw";
    originalBytes: number;
    encryptedBytes: number;
    sha256: string;
  };

/**
 * 这次发送的附件交给宿主准备：
 * - 本地会话：调 `ftaiSessions.stageAttachments`，普通文件直引本机原路径（不拷贝、不限大小），图片读成内容块；
 * - 远程会话：本机宿主先把普通文件压缩并端到端加密后直传 OSS（零 base64），再经 E2E 通道通知被控端拉取解密解压
 *   落盘换回 `receiptId`；中途失败时尽力清理尚未消费的 OSS 临时对象。
 */
async function stageAttachments(sessionId: string, attachments: readonly ChatAttachment[]): Promise<PromptAttachment[]> {
  if (attachments.length === 0) return [];
  const payload = attachments.map((attachment) => ({ kind: attachment.kind, path: attachment.path, name: attachment.name }));
  const device = sessionDevice(sessionId);
  if (device === undefined) {
    return await rustRequest<PromptAttachment[]>("ftaiSessions.stageAttachments", {
      sessionId,
      attachments: payload,
    });
  }

  const prepared = await rustRequest<PreparedRemoteAttachment[]>("ftaiRemoteControl.prepareRemoteAttachments", {
    serverId: device,
    attachments: payload,
  });
  const remainingTransfers = new Set(
    prepared
      .filter((item): item is Extract<PreparedRemoteAttachment, { type: "remoteFile" }> => item.type === "remoteFile")
      .map((item) => item.transferId),
  );
  const staged: PromptAttachment[] = [];
  try {
    for (const item of prepared) {
      if (item.type === "image") {
        staged.push(item);
        continue;
      }
      const imported = await rustRequest<{ receiptId: string }>(
        "session.importRemoteAttachment",
        {
          sessionId,
          name: item.name,
          transferId: item.transferId,
          key: item.key,
          encoding: item.encoding,
          originalBytes: item.originalBytes,
          encryptedBytes: item.encryptedBytes,
          sha256: item.sha256,
        },
        undefined,
        device,
      );
      remainingTransfers.delete(item.transferId);
      staged.push({ type: "file", receiptId: imported.receiptId });
    }
    return staged;
  } catch (error) {
    if (remainingTransfers.size > 0) {
      void rustRequest("ftaiRemoteControl.cleanupRemoteAttachments", {
        serverId: device,
        transferIds: [...remainingTransfers],
      }).catch(() => undefined);
    }
    throw error;
  }
}

export const chatServiceRust: ChatService = {
  onInteractionRequest(handler) {
    interactionHandlers.add(handler);
    watchInteractions();
    return () => { interactionHandlers.delete(handler); };
  },

  // 答复送达后才忘掉这次审批：送不到（远程设备断开）时界面把卡片放回来，用户可以再答
  async respondApproval(id, decision, grant) {
    const pending = pendingApprovals.get(id);
    const target = interactionTarget(id);
    if (target.device !== undefined) {
      await rustRequest("approval.respond", { id: target.id, outcome: APPROVAL_OUTCOMES[decision] }, undefined, target.device);
      pendingApprovals.delete(id);
      return;
    }
    if (pending !== undefined && grant?.customChoice !== undefined && decision !== "cancel") {
      // 自定义审批卡的选项（含同意或拒绝作用域）在发回核心审批结论前先交给插件落盘/登记；
      // 回调失败时记日志但不阻断审批答复，宿主插件按默认作用域兜底，避免卡片卡死。
      const provider = getApprovalCardProvider(grant.customChoice.providerId);
      if (provider?.beforeRespond !== undefined) {
        try {
          await provider.beforeRespond(
            {
              id,
              sessionId: pending.sessionId,
              toolName: pending.toolName,
              ...(pending.callId === undefined ? {} : { callId: pending.callId }),
              ...(pending.arguments === undefined ? {} : { arguments: pending.arguments }),
              ...(pending.reason === undefined ? {} : { reason: pending.reason }),
            },
            grant.customChoice.choiceId,
          );
        } catch (error) {
          logger.warn("[approval-card] delivering custom choice failed", {
            providerId: grant.customChoice.providerId,
            choiceId: grant.customChoice.choiceId,
            callId: pending.callId,
            error,
          });
        }
      }
    }
    if (pending !== undefined && decision === "accept") {
      // MCP 工具的放行先记下再应答：模型同一轮里紧接着再调这个工具时就不会再问
      if (grant?.mcpApproval !== undefined) await rememberMcpApproval(pending.sessionId, pending.toolName, grant.mcpApproval);
      // 浏览器卡上选的授权范围先交给宿主，宿主收到「允许」时据此记下本对话内或总是允许
      if (grant?.browserGrant !== undefined && pending.callId !== undefined) await browserToolBridge.chooseGrant(pending.callId, grant.browserGrant);
      // 电脑操控的授权同样先记下再应答：模型同一轮里紧接着再操作这个应用时就不再问。
      // 记账失败只影响「下次是否再问」，不能吞掉答复——用户已经点了允许，这次调用照常放行。
      if (grant?.computerUseGrant !== undefined && pending.callId !== undefined && pending.bundleId !== undefined) {
        try {
          await rustRequest("ftaiComputerUse.chooseGrant", { callId: pending.callId, bundleId: pending.bundleId, scope: grant.computerUseGrant });
        } catch (error) {
          logger.warn("[computer-use] delivering the grant scope failed", { callId: pending.callId, bundleId: pending.bundleId, grant: grant.computerUseGrant, error });
        }
      }
    }
    await rustRequest("approval.respond", { id, outcome: APPROVAL_OUTCOMES[decision] });
    pendingApprovals.delete(id);
    // 命令规则在宿主上写；这一次的批准不等它
    if (decision === "accept" && grant?.commandPrefix !== undefined) void allowCommandPrefix(grant.commandPrefix);
  },

  // 已经撤回（或答复过）的提问不在表里，答复直接忽略；送达后才从表里去掉，送不到时界面放回卡片可以再答
  async answerQuestion(id, answers) {
    const question = pendingQuestions.get(id);
    if (question === undefined) return;
    if (answers === null) {
      // 停止这一轮时，界面先关掉待答的提问、再在同一个同步过程里中止（chat.store 的 stopSession）。中止已经结束了提问
      // （宿主记为提问被中止，同 0.12 里中止先到宿主的结果），而两次调用在宿主上谁先生效不确定；所以等这个同步过程
      // 走完，是停止就不再发关掉
      const stops = stopCounts.get(question.sessionId) ?? 0;
      await Promise.resolve();
      if ((stopCounts.get(question.sessionId) ?? 0) !== stops) return;
    }
    const target = interactionTarget(id);
    await rustRequest("question.answer", { id: target.id, answers: answers === null ? null : hostAnswer(question.questions, answers).answers }, undefined, target.device);
    pendingQuestions.delete(id);
  },

  onInteractionResolved(handler) {
    interactionResolvedHandlers.add(handler);
    return () => { interactionResolvedHandlers.delete(handler); };
  },

  async listSkills(cwd) {
    const skills = await rustRequest<InvocableSkill[]>("ftaiSkills.invocable", cwd === "" ? {} : { cwd });
    return skills.flatMap((skill) => composerSkill(cwd, skill) ?? []);
  },

  readImageAttachment(sessionId, attachmentId) {
    const cached = imageAttachmentUrls.get(attachmentId);
    if (cached !== undefined) return cached;
    const url = rustRequest<ImageAttachment>("session.attachment", { sessionId, attachmentId })
      .then((result) => `data:${result.attachment.mediaType};base64,${result.data}`);
    imageAttachmentUrls.set(attachmentId, url);
    // 失败的不缓存，下次打开会话时再读
    url.catch(() => { imageAttachmentUrls.delete(attachmentId); });
    return url;
  },

  async fileAttachmentPath(attachmentId, name) {
    return await rustRequest<string>("ftaiSessions.fileAttachmentPath", { attachmentId, name });
  },

  /**
   * 卡片第一次显示时的行情写进会话日志（@ftai/plugin-market，在 Rust 宿主的 TS 插件进程里）。插件只写它见过的会话：
   * 这个插件进程里没有跑过一轮的会话以 `ftai-market/not-live` 失败，卡片照常显示实时行情。
   */
  async saveStockCardSnapshot(session, snapshot) {
    const input = stockCardSnapshotInput(snapshot);
    const result = await (await ftaiMarket()).putStockCardSnapshot(session.id, input);
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  },

  async loadHistory(session: Session) {
    const events = await rustRequest<Parameters<typeof messagesFromSessionEvents>[2]>("session.events", { sessionId: session.id });
    // 还在运行的那一轮历史里只有一部分：交付位置带上它的轮首，之后的跟随从轮首补放
    const delivered = historyPosition(events);
    if (delivered !== undefined) deliveries.mark(session.id, delivered);
    // 侧聊只还原它自己的轮次，之前是分叉时继承的主对话历史
    const start = sideChatStart(session.id);
    return messagesFromSessionEvents(session.id, sessionCwd(session.id) ?? "", start === undefined ? events : events.filter((event) => event.seq > start));
  },

  // 分叉（「从这里分叉」与编辑重发）：在宿主上按事件分叉，再给新会话起名。继承的排队消息宿主不带过去，不用像 0.12 那样清
  async forkSession({ sessionId, turnId, at, title }) {
    const turn = turnOfTurnId(turnId);
    const events = turn === undefined
      ? []
      : await rustRequest<Parameters<typeof messagesFromSessionEvents>[2]>("session.events", { sessionId });
    const atSeq = turn === undefined ? undefined : forkSeq(events, turn, at);
    if (atSeq === undefined) throw new Error(translate("chat.errors.forkMessageMissing"));
    // 侧聊里编辑重发：新会话也是侧聊，由 sessions 插件分叉并记下；侧聊的标题在标签上，不给会话命名
    if (sideChatStart(sessionId) !== undefined) return forkSideChat(sessionId, atSeq);
    // 宿主只在分叉点之前有标题时才带过去（被编辑的是第一条消息时就没有），所以总是显式命名
    const childTitle = title ?? sessionTitle(sessionId);
    const { sessionId: childId } = await rustRequest<{ sessionId: string }>("session.fork", { sessionId, atSeq });
    if (childTitle) await rustRequest("session.rename", { sessionId: childId, title: childTitle });
    return childId;
  },

  forkSideChat: (sessionId) => forkSideChat(sessionId),

  async *streamCompact(session, options) {
    // 调用时已经停止或解绑：不压缩，也不接手这个会话
    if (options?.stop?.aborted === true || options?.detach?.aborted === true) return;
    const stream = openRunStream(session.id, options);
    try {
      yield* compactRun(session.id, stream, options?.instructions);
    } finally {
      stream.consumer.release();
    }
  },

  streamMessage(request, options) {
    const texts = promptTexts({
      content: request.content,
      references: request.references ?? [],
      reviewComments: request.reviewComments ?? [],
      skills: request.skills ?? [],
    }, getEffectiveLocale());
    const prompt: PromptRequest = {
      sessionId: request.sessionId,
      requestId: request.clientUserMessageId ?? crypto.randomUUID(),
      ...(request.delegated ? { delegated: true } : {}),
      texts,
      ...clientTimeZone(),
      setup: sessionSetupOf(request),
    };
    const run = async function* (): AsyncGenerator<ChatStreamEvent, void, void> {
      // 调用时已经停止或解绑：不提交，也不接手这个会话
      if (options?.stop?.aborted === true || options?.detach?.aborted === true) return;
      const stream = openRunStream(request.sessionId, options);
      try {
        // 建会话（宿主上已有时沿用；有项目时建在项目里）、对齐工作目录后再暂存附件、提交
        // 远程会话的设备在这一步断开或没就绪：按「设备没连上」报（发送层把内容放回输入框），不当成说不清的失败
        const device = sessionDevice(request.sessionId);
        try {
          const created = rustRequest("session.create", request.projectId
            ? { sessionId: request.sessionId, projectId: request.projectId }
            : { sessionId: request.sessionId, ...(request.cwd === undefined ? {} : { cwd: request.cwd }) });
          if ((await stream.consumer.wait(created)) === null) return;
          if ((await stream.consumer.wait(applyWorkingDirectory(request.sessionId, request.cwd))) === null) return;
        } catch (error) {
          const gone = deviceNotConnected(error, device);
          if (gone === undefined) throw error;
          yield { type: "error", error: gone };
          return;
        }
        let attachments: PromptAttachment[];
        try {
          const staged = await stream.consumer.wait(stageAttachments(request.sessionId, request.attachments ?? []));
          if (staged === null) return;
          attachments = staged.value;
        } catch (error) {
          yield { type: "error", error: sendErrorInfo(error, device) };
          return;
        }
        const submitted = attachments.length === 0 ? prompt : { ...prompt, attachments };
        yield* followRun(request.sessionId, stream, { request: submitted, ...(request.onAccepted === undefined ? {} : { onAccepted: request.onAccepted }) });
      } finally {
        stream.consumer.release();
      }
    };
    return run();
  },

  async *followSession(sessionId, options) {
    const stream = openRunStream(sessionId, options);
    try {
      if (stream.consumer.detached) return;
      // 调用时已经停止：照样请宿主停下这段运行，再跟到回到空闲
      if (stream.stop?.aborted === true) cancelSession(sessionId);
      yield* followRun(sessionId, stream);
    } finally {
      stream.consumer.release();
    }
  },

  // 排队与插话都交给宿主的队列，由跟随这段运行的流显示
  async submitFollowUp(request, mode) {
    const texts = promptTexts(request, getEffectiveLocale());
    try {
      const attachments = await stageAttachments(request.sessionId, request.attachments);
      await rustRequest("session.prompt", {
        sessionId: request.sessionId,
        requestId: request.clientUserMessageId,
        ...(request.delegated ? { delegated: true } : {}),
        texts,
        ...(attachments.length === 0 ? {} : { attachments }),
        mode,
        ...clientTimeZone(),
      } satisfies PromptRequest);
    } catch (error) {
      throw new ChatError(sendErrorInfo(error, sessionDevice(request.sessionId)));
    }
  },

  // 流被解绑时留下没交完的轮次，宿主在运行，或交付位置之后又开始过轮次（宿主自己开始的，看会话窗口）
  hasUnseenRun(sessionId) {
    if (undelivered.has(sessionId)) return true;
    const run = sessionRuns.get(sessionId);
    if (run === undefined) return false;
    if (run.running) return true;
    const after = deliveries.resumeAfter(sessionId);
    return after !== undefined && run.turnStartSeq > after;
  },

  onSessionRunning(handler) {
    sessionRunningHandlers.add(handler);
    watchRuns();
    return () => { sessionRunningHandlers.delete(handler); };
  },

  watchQueue(sessionId, handler) {
    return rustWatch<QueueView>("session.queue", { sessionId }, (view) => {
      handler({ running: view.running, items: queuedPrompts(sessionId, view.inbox) });
    });
  },

  // 宿主推送最近一次 todo_write 写下的整份清单，下一轮开始时清空（同 0.12 的 `todos` 投影）
  watchTodos(sessionId, handler) {
    return rustWatch<unknown>("session.todos", { sessionId }, (todos) => { handler(chatTodos(todos)); });
  },

  /**
   * 跟随会话里各轮的产出（改动记录、交付文件与行情卡片快照）：从已交给界面的位置之后跟随会话日志，按事件序号幂等。
   * 新对话要等宿主上建出这个会话才开始跟随；跟随期间宿主保持这个会话在内存里。
   * 重连时动态取最新已读序号（已收到的事件序号与历史加载记录的交付位置二者取较大值），避免长会话在断线重连后
   * 反复以 `afterSeq: -1` 重放全量历史事件。
   */
  watchTurnOutputs(sessionId, handler) {
    let stopFollow: (() => void) | undefined;
    let followedSeq = -1;
    const stopCatalog = sessionServiceRust.onCatalogChanged(() => {
      if (stopFollow !== undefined || !sessionListed(sessionId)) return;
      stopFollow = rustWatch<FollowItem>(
        "session.follow",
        () => ({ sessionId, afterSeq: Math.max(followedSeq, deliveries.resumeAfter(sessionId) ?? -1) }),
        (item) => {
          if (item.type !== "event") return;
          if (item.event.seq > followedSeq) followedSeq = item.event.seq;
          const produced = turnOutputOf(sessionId, item.event);
          if (produced !== undefined) handler(produced.turnId, produced.output);
        },
      );
    });
    return () => {
      stopCatalog();
      stopFollow?.();
    };
  },

  async updateQueuedPrompt(sessionId, itemId, action) {
    try {
      await rustRequest("session.updateQueue", { sessionId, itemId, action: { kind: action } });
      return true;
    } catch (error) {
      // 用户点击与宿主取走消息可能同时发生，队列过期不代表本轮对话失败。
      if (error instanceof RustHostError && error.code === "session/queue-item-not-found") return false;
      throw error;
    }
  },

  switchWorkingDirectory: applyWorkingDirectory,
};

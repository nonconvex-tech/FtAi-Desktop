/**
 * 从宿主的会话事件还原界面消息。每一轮是用户消息加助手消息；轮次中途插入的用户消息（插话）之后另起一条
 * 助手消息，与实时流式时「旧助手 → 补充用户 → 新助手」的排列一致。
 *
 * 助手消息的内容块按实时流式的同一套规则组装：思考与正文用 lib/chat-stream-blocks 的追加函数，工具卡片用
 * chat-events.ts 的 `toolCardItem`，终态与中断也走同样的函数，所以还原出来的与当时看到的一样。
 *
 * 展示的是完整对话：压缩只替换模型看到的内容，原始事件仍在日志里，这里按原始事件还原。
 * 只认用户亲自发出的消息（`source.kind === 'user'`）；工作目录变更等宿主注入给模型的提示不显示。
 * 用户消息里的附件、引用、行评论按发送时的约定还原（见 prompt-content.ts）；宿主为显式调用的 Skill
 * 注入的消息（`skill-invocation`）不显示，名字记到它所跟随的用户消息上。
 * 向用户的提问还原成提问摘要；轮次中的自动压缩显示在那一轮的回复里，手动压缩单独一条（与实时一致）。
 * 用户创建的 Goal 还原成目标气泡：在轮次之外创建的是用户（输入框、`/goal`）创建的，轮次里创建的是模型
 * 应用户要求创建的，不另显示；Goal 每一轮的提示词由宿主生成，不显示。Goal 完成的轮数记在完成它的那一轮的回答上。
 * 一轮里建出的子 agent 记在那一轮的回答上，显示成入口胶囊；宿主投递给父会话的子 agent 回报与结束通知还原成一行提示，
 * 与插话一样把输出分成前后两段。定时任务投递来的提醒同样还原成一行提示（任务名与当时的指令）。
 * 一轮的产出（宿主的改动记录、`present` 交付的文件）记在那一轮最后一条回答上，显示成本轮改动与生成文件卡片。
 * 一轮用的模型与用量按 chat-events.ts 的 `addTurnUsage` 合计，同样记在那一轮最后一条回答上（与实时一致）。
 */
import type { AskUserQuestionAnswer, ContentBlock, SessionEvent } from "./session-events";
import type { ChatBlock, Message, TurnUsage } from "@/types";
import { chatTurnId, compactionTurnId, referenceSourceMessage } from "@/services/chat.service";
import { failureError } from "@/lib/chat-error";
import { markMessageInterrupted } from "@/lib/chat-interruption";
import { appendHandback, appendSubAgent, appendSubAgentNote, appendTerminalError, appendText, applyToolLifecycle, finalizeAssistantMessage, setReasoning } from "@/lib/chat-stream-blocks";
import { assistantForTurn, applyTurnOutput } from "@/lib/turn-outputs";
import { addTurnUsage, ASK_USER_TOOL, codeModeSubCallOf, codeModeSubResultOf, compactionError, compactionItem, goalChangeOf, interruptionCause, invokedSkillName, isOrchestratorReviewRequest, orchestratorNoteId, orchestratorNoteOf, scheduleNoteId, scheduleNoteOf, subAgentNoteId, subAgentNoteOf, subAgentStartOf, textOf, toolCardItem, toolResultOf, toolViewOf, userItemId, type ScheduleReminder, type ToolCallRecord } from "./chat-events";
import { userInputFromPrompt } from "./prompt-content";
import { turnOutputOf } from "./turn-outputs";
import { cardAnswers, cardQuestionFromArgument, type AskUserQuestionArgument } from "./user-questions";

/** 正在还原的用户消息与它的原始内容块：之后到达的 Skill 注入消息要据此重算正文。 */
interface UserState {
  message: Message;
  blocks: readonly ContentBlock[];
  skills: string[];
}

/** 还原出的助手消息：内容块从建出时就有。 */
type AssistantMessage = Message & { blocks: ChatBlock[] };

interface TurnState {
  turnId: string;
  user: UserState | undefined;
  assistant: AssistantMessage | undefined;
  calls: Map<string, ToolCallRecord>;
  /** 这一轮走到过第一步。 */
  stepped: boolean;
  /** 这一轮到目前为止的模型与用量。 */
  usage: TurnUsage | undefined;
}

/** 按内容块与已知的 Skill 名字填写用户消息的正文与输入。 */
function applyUserInput(state: UserState, sessionId: string): void {
  const input = userInputFromPrompt(state.blocks, {
    sessionId,
    idPrefix: `${state.message.id}:`,
    createdAt: state.message.createdAt,
    skills: state.skills,
  });
  const message = state.message;
  message.content = input.content;
  if (input.attachments.length) message.attachments = input.attachments;
  if (input.references.length) message.references = input.references;
  if (input.reviewComments.length) message.reviewComments = input.reviewComments;
  if (input.skills.length) message.skills = input.skills;
}

function assistantMessage(sessionId: string, id: string, turnId: string, createdAt: number, respondsTo: Message | undefined): AssistantMessage {
  return {
    id,
    sessionId,
    role: "assistant",
    content: "",
    reasoning: "",
    steps: [],
    items: [],
    blocks: [],
    createdAt,
    lastActivityAt: createdAt,
    status: "streaming",
    operation: "turn",
    stockCardSnapshotVersion: 1,
    turnId,
    ...(respondsTo ? { responseToClientUserMessageId: respondsTo.id } : {}),
  };
}

/** 历史里的引用只带来源位置：找到来源消息后与刚发出时一样编号，也能在编辑时高亮；来源不在了的保持「已选文本」。 */
function attachReferenceSources(messages: readonly Message[]): void {
  for (const message of messages) {
    if (message.references) message.references = message.references.map((reference) => {
      const { origin, presentation: _presentation, ...rest } = reference;
      const source = origin.type === "message" ? referenceSourceMessage(messages, origin) : undefined;
      return origin.type === "message" && source ? { ...rest, origin: { ...origin, messageId: source.id } } : reference;
    });
  }
}

/** 一段助手输出到此为止：按这一段最后一个事件的时间落定（落定函数默认取当前时间，还原历史时不对）。 */
function closeSegment(message: Message): void {
  const endedAt = message.lastActivityAt ?? message.createdAt;
  finalizeAssistantMessage(message, true, false);
  message.endedAt = endedAt;
  message.lastActivityAt = endedAt;
}

function hasOutput(message: Message): boolean {
  return Boolean(message.content || message.reasoning || message.blocks?.length);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * 一次 `ask_user_question` 的提问摘要：问题取自调用参数，回答取自结果。没有回答时按宿主记的原因区分：
 * 用户关掉了提问（`ASK_CANCELLED`），或轮次停止、出错时中断。参数认不出时返回 undefined，不显示。
 */
function questionBlock(callId: string, call: ToolCallRecord, result: SessionEvent<"tool/result">): ChatBlock | undefined {
  const args = parseJson(call.args) as { questions?: AskUserQuestionArgument[] } | undefined;
  if (!Array.isArray(args?.questions)) return undefined;
  const { output, failed } = toolResultOf(result);
  const answer = failed ? undefined : parseJson(output) as AskUserQuestionAnswer | undefined;
  const dismissed = (result.data.error as { code?: unknown } | undefined)?.code === "ASK_CANCELLED";
  return {
    type: "userInput",
    blockId: `question:${callId}`,
    requestId: callId,
    questions: args.questions.map(cardQuestionFromArgument),
    ...(Array.isArray(answer?.answers) ? { answers: cardAnswers(answer) } : dismissed ? { continued: true } : { interrupted: true }),
    decided: true,
  };
}


/** 定时任务投递来的提醒：一行提示，记在它开始的那一轮上（与实时的 `schedule-note` 一致）。 */
export function scheduleNoteMessage(sessionId: string, event: Pick<SessionEvent<"user/message">, "seq" | "time" | "data">, turnId: string, reminders: ScheduleReminder[]): Message {
  return {
    id: scheduleNoteId(event.seq),
    sessionId,
    role: "system",
    content: reminders.map((reminder) => reminder.prompt).join("\n\n"),
    systemNote: { kind: "schedule", scheduleIds: reminders.map((reminder) => reminder.scheduleId), deliveryId: event.data.id },
    createdAt: event.time,
    status: "done",
    turnId,
  };
}

/** 一次手动压缩（`/compact`）单独一条助手消息，与实时的压缩流一致；用时从压缩开始算起。 */
function compactionMessage(sessionId: string, event: SessionEvent<"compaction/end">, startedAt: number): Message {
  const item = compactionItem(event);
  return {
    id: `compaction:${String(event.seq)}`,
    sessionId,
    role: "assistant",
    content: "",
    reasoning: "",
    steps: [],
    items: [],
    blocks: [{ type: "tool", item }],
    createdAt: startedAt,
    lastActivityAt: event.time,
    endedAt: event.time,
    status: item.status === "failed" ? "error" : "done",
    ...(item.status === "failed" ? { error: compactionError(event) } : {}),
    operation: "compaction",
    // 插件发起的压缩没有命令，实时也不单独显示，用压缩自己的 id
    turnId: compactionTurnId(sessionId, event.data.sourceCommandId ?? event.data.compactionId),
  };
}

/**
 * 按事件顺序还原消息。
 * @param sessionId - 会话 id，消息的 `sessionId` 与轮次 id 由它派生。
 * @param cwd - 会话工作目录，命令卡片显示用。
 * @param events - 会话的持久事件（seq 递增）。
 * @returns 界面消息；最后一轮没有结束时，它的助手消息保持 `streaming`，由调用方决定如何呈现。
 */
export function messagesFromSessionEvents(sessionId: string, cwd: string, events: readonly SessionEvent[]): Message[] {
  const messages: Message[] = [];
  let turn: TurnState | undefined;
  // Orchestrator：宿主要求过执行模型交回、还没交回
  let reviewRequested = false;
  const manualCompactionStarts = new Map<string, number>();

  // 取当前轮的助手消息；还没有时（轮次刚开始，或刚插入了一条用户消息）新建一条接在后面
  const assistantOf = (state: TurnState, event: SessionEvent): AssistantMessage => {
    if (state.assistant === undefined) {
      state.assistant = assistantMessage(sessionId, `assistant:${String(event.seq)}`, state.turnId, event.time, state.user?.message);
      messages.push(state.assistant);
    }
    state.assistant.lastActivityAt = event.time;
    return state.assistant;
  };

  for (const event of events) {
    const presented = toolViewOf(event);
    if (presented !== undefined) {
      const call = turn?.calls.get(presented.callId);
      if (turn !== undefined && call !== undefined) {
        call.view = { ...call.view, ...presented.view };
        const message = assistantOf(turn, event);
        applyToolLifecycle(message.blocks, { stage: "updated", item: toolCardItem(sessionId, presented.callId, call, cwd, undefined) });
      }
      continue;
    }
    const subCall = codeModeSubCallOf(event);
    if (subCall !== undefined) {
      if (turn !== undefined) {
        const call: ToolCallRecord = { name: subCall.name, args: subCall.args, startedAt: event.time };
        turn.calls.set(subCall.callId, call);
        if (call.name !== ASK_USER_TOOL) {
          const message = assistantOf(turn, event);
          applyToolLifecycle(message.blocks ??= [], { stage: "started", item: toolCardItem(sessionId, subCall.callId, call, cwd, undefined) });
        }
      }
      continue;
    }
    const subResult = codeModeSubResultOf(event);
    if (subResult !== undefined) {
      if (turn !== undefined) {
        const call = turn.calls.get(subResult.callId) ?? { name: subResult.name, args: "{}", startedAt: event.time };
        if (call.name !== ASK_USER_TOOL) {
          const message = assistantOf(turn, event);
          applyToolLifecycle(message.blocks ??= [], {
            stage: "completed",
            item: toolCardItem(sessionId, subResult.callId, call, cwd, { ...subResult.result, endedAt: event.time }),
          });
        }
      }
      continue;
    }
    switch (event.type) {
      case "turn/start":
        turn = { turnId: chatTurnId(sessionId, event.data.turn), user: undefined, assistant: undefined, calls: new Map(), stepped: false, usage: undefined };
        break;
      case "step/start":
        if (turn !== undefined) turn.stepped = true;
        break;
      case "user/message": {
        if (turn === undefined) break;
        const source = event.data.source;
        const skill = invokedSkillName(source);
        if (skill !== undefined) {
          if (turn.user !== undefined) {
            turn.user.skills.push(skill);
            applyUserInput(turn.user, sessionId);
          }
          break;
        }
        const note = subAgentNoteOf(event);
        // 子 agent 的回报与结束是这一轮轨迹里的一步，记进当前的助手消息，不把输出切段（与实时的 `subagent-note` 一致）
        if (note !== undefined) {
          appendSubAgentNote(assistantOf(turn, event).blocks, { itemId: subAgentNoteId(event.seq), ...note });
          break;
        }
        // Orchestrator 要求执行模型交回：不显示、不切段，只让随后的交回标成「按要求」（与实时一致）
        if (isOrchestratorReviewRequest(event)) {
          reviewRequested = true;
          break;
        }
        // Orchestrator 的交接是这一轮轨迹里的一步，不把输出切段（与实时的 `orchestrator-note` 一致）：交出由 exit_plan_mode
        // 那一行表示，交回记成一个块
        const handover = orchestratorNoteOf(event);
        if (handover !== undefined) {
          if (handover.form === "handback") appendHandback(assistantOf(turn, event).blocks, { itemId: orchestratorNoteId(event.seq), text: handover.text, ...(reviewRequested ? { requested: true } : {}) });
          reviewRequested = false;
          break;
        }
        const reminders = scheduleNoteOf(event);
        if (reminders === undefined && source.kind !== "user") break;
        // 插话与定时任务提醒：上一段助手输出到此为止，之后的输出属于这条消息
        if (turn.assistant !== undefined) {
          if (hasOutput(turn.assistant)) closeSegment(turn.assistant);
          else messages.splice(messages.indexOf(turn.assistant), 1);
          turn.assistant = undefined;
        }
        if (reminders !== undefined) {
          messages.push(scheduleNoteMessage(sessionId, event, turn.turnId, reminders));
          turn.user = undefined;
          break;
        }
        const message: Message = {
          id: userItemId(event.seq),
          backendItemId: userItemId(event.seq),
          // 发送时用界面的用户消息 id 作为提示词的 requestId，宿主记在消息来源上
          ...("rpcId" in source && typeof source.rpcId === "string" ? { clientUserMessageId: source.rpcId } : {}),
          sessionId,
          role: "user",
          content: "",
          createdAt: event.time,
          status: "done",
          turnId: turn.turnId,
        };
        turn.user = { message, blocks: event.data.content, skills: [] };
        applyUserInput(turn.user, sessionId);
        messages.push(message);
        break;
      }
      case "assistant/message": {
        if (turn === undefined) break;
        turn.usage = addTurnUsage(turn.usage, event);
        const message = assistantOf(turn, event);
        const reasoning = textOf(event.data.message.content, "reasoning");
        if (reasoning) {
          if (!message.reasoning) message.reasoning = reasoning;
          setReasoning(message.blocks, `reasoning:${String(event.seq)}`, reasoning, undefined, event.time);
        }
        const text = textOf(event.data.message.content, "text");
        if (text) {
          message.content += text;
          appendText(message.blocks, text, `text:${String(event.seq)}`);
        }
        break;
      }
      case "tool/call": {
        if (turn === undefined) break;
        const call = { name: event.data.name, args: event.data.arguments, startedAt: event.time };
        turn.calls.set(event.data.callId, call);
        // 提问等有了结果再显示成提问摘要
        if (call.name === ASK_USER_TOOL) break;
        const message = assistantOf(turn, event);
        applyToolLifecycle(message.blocks, { stage: "started", item: toolCardItem(sessionId, event.data.callId, call, cwd, undefined) });
        break;
      }
      case "tool/result": {
        // 替换（对象形式）只裁剪模型上下文，不是新的执行结果；普通结果带的是 "append"
        if (typeof event.surfaceOp === "object" || turn === undefined) break;
        const callId = event.data.message.toolCallId;
        const call = turn.calls.get(callId) ?? { name: "", args: "", startedAt: event.time };
        const message = assistantOf(turn, event);
        if (call.name === ASK_USER_TOOL) {
          const block = questionBlock(callId, call, event);
          if (block !== undefined) message.blocks.push(block);
          break;
        }
        applyToolLifecycle(message.blocks, {
          stage: "completed",
          item: toolCardItem(sessionId, callId, call, cwd, { ...toolResultOf(event), endedAt: event.time }),
        });
        break;
      }
      case "compaction/start": {
        if (event.data.turn === null) {
          manualCompactionStarts.set(event.data.compactionId, event.time);
          break;
        }
        if (turn === undefined) break;
        const message = assistantOf(turn, event);
        applyToolLifecycle(message.blocks, { stage: "started", item: compactionItem(event) });
        break;
      }
      // 摘要请求不带轮次：手动压缩在两轮之间，这时 turn 为 undefined
      case "compaction/summary":
        if (turn !== undefined) turn.usage = addTurnUsage(turn.usage, event);
        break;
      case "compaction/end": {
        if (event.data.turn === null) {
          messages.push(compactionMessage(sessionId, event, manualCompactionStarts.get(event.data.compactionId) ?? event.time));
          break;
        }
        if (turn === undefined) break;
        const message = assistantOf(turn, event);
        applyToolLifecycle(message.blocks, { stage: "completed", item: compactionItem(event) });
        break;
      }
      case "turn/end": {
        if (turn === undefined) break;
        const reason = event.data.reason;
        // 没走到第一步就停了：输入没写进对话（在队列里，较早的版本会丢掉），这一轮没有内容，不留一条「已停止」。
        // 导入的旧会话不写 step/start，它的空轮是旧界面显示过的「已停止」，要留着（reason 是 legacy）。
        // 第一步之前就被否决的同样没有内容
        if ((reason.kind === "blocked" || (reason.kind === "aborted" && reason.reason.kind !== "legacy")) && !turn.stepped && turn.assistant === undefined) {
          turn = undefined;
          break;
        }
        const message = assistantOf(turn, event);
        if (turn.usage !== undefined) message.turnUsage = turn.usage;
        // aborted 是被取消（用户停止的记为「已停止」，自动审批拒绝过多的单独说明）；interrupted 是宿主崩溃后补记的收尾；
        // max-tokens 是单步回复触及输出上限被截断，均按未完成的回答收口并明确展示原因
        if (reason.kind === "aborted" || reason.kind === "interrupted" || reason.kind === "max-tokens") {
          markMessageInterrupted(message, interruptionCause(reason) ?? "backend", event.time);
        } else if (reason.kind === "error") {
          appendTerminalError(message, failureError(reason.error));
          message.endedAt = event.time;
        } else {
          finalizeAssistantMessage(message, true, false);
          message.endedAt = event.time;
          message.lastActivityAt = event.time;
        }
        turn = undefined;
        break;
      }
      default: {
        const change = goalChangeOf(event);
        if (change?.operation === "create" && change.goal !== undefined && turn === undefined) {
          messages.push({
            id: `goal:${String(event.seq)}`,
            backendItemId: change.goal.id,
            sessionId,
            role: "system",
            content: change.goal.objective,
            systemNote: { kind: "goalPrompt" },
            createdAt: event.time,
            status: "done",
          });
        } else if (change?.operation === "complete" && turn !== undefined) {
          assistantOf(turn, event).completedGoalRounds = change.roundsStarted ?? 0;
        }
        const subAgent = subAgentStartOf(event);
        if (subAgent !== undefined && turn !== undefined) {
          const message = assistantOf(turn, event);
          appendSubAgent(message.blocks, subAgent.sessionId, subAgent.label);
        }
        // 一轮的产出挂在那一轮最后一条助手消息上；中断的轮次在轮次结束之后才写改动记录
        const produced = turnOutputOf(sessionId, event);
        const target = produced === undefined ? undefined : assistantForTurn(messages, produced.turnId);
        if (produced !== undefined && target !== undefined) applyTurnOutput(target, produced.output);
        break;
      }
    }
  }
  attachReferenceSources(messages);
  return messages;
}

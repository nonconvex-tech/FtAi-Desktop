/**
 * 宿主在一轮里留下的产出：workspace-changes 插件写在会话日志里的改动记录、`present`
 * 交付文件的事件（`deliverables/presented`），与 @ftai/plugin-market 记下的行情卡片快照。实时跟随、历史还原与当前会话的订阅共用这里的解析。
 *
 * 这些事件都来自宿主日志，里面是之前版本写下的任意 JSON，这里逐字段校验，认不出的整条忽略。
 */
import type { SessionEvent } from "./session-events";
import type { JsonValue, STOCK_CARD_RECORD as StockCardRecordType, StockCardSnapshotInput } from "@ftai/plugin-market/types";
import { WORKSPACE_CHANGES_RECORD, type WorkspaceChangedFile } from "@/types/host/workspace-changes";
import type { PresentedFile, TurnChangeFileSummary, TurnOutput } from "@/types";
import type { StockCardSnapshot } from "@/types/stock-quote";
import { parseStockCardSnapshot } from "@/services/stock-quote.service";
import { chatTurnId, turnOfTurnId } from "@/services/chat.service";

/** 行情卡片快照的事件类型。插件的运行时代码不进渲染进程，值在这里写一份，类型保证与插件一致。 */
const STOCK_CARD_RECORD: typeof StockCardRecordType = "plugin:ftai/stock-card";

/** `present` 交付文件的事件类型。 */
const PRESENTED_EVENT = "deliverables/presented";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTurn(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

const KINDS: Record<WorkspaceChangedFile["status"], TurnChangeFileSummary["kind"]> = {
  added: "add",
  deleted: "delete",
  modified: "update",
  renamed: "update",
};

/** 一个文件；认不出时为 undefined，调用方据此放弃整条记录（文件的下标要与宿主一致）。 */
function changedFile(value: unknown): TurnChangeFileSummary | undefined {
  if (!isRecord(value) || typeof value.path !== "string" || value.path === "") return undefined;
  const kind = KINDS[value.status as WorkspaceChangedFile["status"]];
  if (kind === undefined) return undefined;
  return {
    path: value.path,
    ...(typeof value.oldPath === "string" && value.oldPath !== "" ? { oldPath: value.oldPath } : {}),
    kind,
    added: count(value.added),
    removed: count(value.deleted),
    ...(value.binary === true ? { binary: true } : {}),
    ...(value.oversized === true ? { tooLarge: true } : {}),
  };
}

function presentedFile(seq: number, value: unknown): PresentedFile | undefined {
  if (!isRecord(value) || typeof value.path !== "string" || value.path.trim() === "") return undefined;
  return { seq, path: value.path, ...(typeof value.description === "string" && value.description !== "" ? { description: value.description } : {}) };
}

/**
 * 事件是这一轮的产出时返回它与所属的轮次。
 * @param sessionId - 事件所在的会话。
 * @param event - 会话日志里的一个持久事件。
 * @returns 轮次 id 与产出；不是这两种事件或内容认不出时为 undefined。
 */
export function turnOutputOf(sessionId: string, event: SessionEvent): { turnId: string; output: TurnOutput } | undefined {
  if (event.type !== WORKSPACE_CHANGES_RECORD && event.type !== STOCK_CARD_RECORD && event.type !== PRESENTED_EVENT) return undefined;
  const { type, seq, time, data } = event;
  if (!isRecord(data) || !isTurn(data.turn)) return undefined;
  const turnId = chatTurnId(sessionId, data.turn);
  if (type === WORKSPACE_CHANGES_RECORD) {
    if (!Array.isArray(data.files) || typeof data.cwd !== "string") return undefined;
    const files = data.files.map(changedFile);
    if (files.some((file) => file === undefined)) return undefined;
    return {
      turnId,
      output: {
        kind: "changes",
        changes: {
          sessionId,
          seq,
          recordedAt: time,
          turnId,
          cwd: data.cwd,
          ...(typeof data.repositoryPrefix === "string" ? { repositoryPrefix: data.repositoryPrefix } : {}),
          files: files as TurnChangeFileSummary[],
          total: count(data.total),
        },
      },
    };
  }
  if (type === STOCK_CARD_RECORD) {
    // 记录里的轮次是序号、卡片 id 是它在这一轮里的那部分：按当前会话拼回界面的格式（分叉出的会话里同样对得上），
    // 再交给与旧版相同的解析校验
    const snapshot = parseStockCardSnapshot({
      ...(isRecord(data.snapshot) ? data.snapshot : {}),
      schemaVersion: data.schemaVersion,
      turnId,
      cardId: typeof data.cardId === "string" ? `${turnId}:${data.cardId}` : data.cardId,
      cardIndex: data.cardIndex,
      capturedAtMillis: data.capturedAtMillis,
      quoteUpdatedAtMillis: data.quoteUpdatedAtMillis,
    });
    return snapshot === null ? undefined : { turnId, output: { kind: "stockCard", snapshot } };
  }
  if (type === PRESENTED_EVENT && Array.isArray(data.files)) {
    const files = data.files.flatMap((file) => presentedFile(seq, file) ?? []);
    return files.length === 0 ? undefined : { turnId, output: { kind: "presented", seq, files } };
  }
  return undefined;
}

/**
 * 卡片第一次显示时的行情换成行情插件 `putStockCardSnapshot` 的参数（读回见上面的 {@link turnOutputOf}）。
 * 记录里只存卡片在这一轮里的 id：轮次 id 带着会话 id，分叉出的会话里会变（读回时拼上）。
 * @throws 卡片 id 不在这一轮里时（`stock_card_snapshot_turn_invalid`）。
 */
export function stockCardSnapshotInput(snapshot: StockCardSnapshot): StockCardSnapshotInput {
  const { schemaVersion, turnId, cardId, cardIndex, capturedAtMillis, quoteUpdatedAtMillis, ...payload } = snapshot;
  const turn = turnOfTurnId(turnId);
  const prefix = `${turnId}:`;
  if (turn === undefined || !cardId.startsWith(prefix)) throw new Error("stock_card_snapshot_turn_invalid");
  return {
    turn,
    cardId: cardId.slice(prefix.length),
    cardIndex,
    schemaVersion,
    capturedAtMillis,
    quoteUpdatedAtMillis,
    // 快照是 parseStockCardSnapshot 校验过的纯 JSON 数据；其 interface 没有索引签名，结构上赋不给 JsonValue，只能断言
    snapshot: payload as unknown as Record<string, JsonValue>,
  };
}

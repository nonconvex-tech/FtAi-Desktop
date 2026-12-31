import { vi } from "vitest";
import { createApplication } from "@/stores/react/application";
import type { AutomationServices } from "@/stores/react/automations";
import type {
  ScheduleCatalogEntry,
  ScheduleDeliveryRecord,
} from "@/services/schedule.service";
import { applicationFixture, channel, hostSession } from "./react-application";
export const scheduledTask = (
  id = "task-a",
  patch: Partial<ScheduleCatalogEntry> = {},
) =>
  ({
    id,
    sessionId: "a",
    kind: "every",
    everySeconds: 90,
    scheduledAt: "2030-01-01T08:00:00.000Z",
    title: id,
    prompt: "proof",
    status: "active",
    ...patch,
  }) as ScheduleCatalogEntry;
export const delivery = (id: string) =>
  ({
    messageId: id,
    scheduledAt: "2030-01-01T08:00:00.000Z",
    deliveredAt: "2030-01-01T08:00:01.000Z",
    prompt: id,
  }) as ScheduleDeliveryRecord;
/**
 * 「已安排」用的服务替身：定时任务的目录与增删改查都在内存里。别的夹具要接上真实的「已安排」页时也用它，
 * 把返回的 `service` 放进 `services.automations`，`schedules` 放进 `services.sessionOperations.schedules`。
 */
export function automationServices(f: ReturnType<typeof applicationFixture>, initial = [scheduledTask()]) {
  const changed = channel<[]>("schedule", f.trace);
  let tasks: ScheduleCatalogEntry[] = initial;
  const service: AutomationServices = {
    schedules: {
      catalog: vi.fn(async () => tasks),
      onChanged: changed.subscribe,
      create: vi.fn(async (_id, input) => {
        const entry = scheduledTask("created", {
          title: input.title,
          prompt: input.prompt,
        });
        tasks = [...tasks, entry];
        return entry;
      }),
      update: vi.fn(async (entry, change) => {
        const value = { ...entry, ...change };
        tasks = tasks.map((t) => (t.id === entry.id ? value : t));
        return value;
      }),
      pause: vi.fn(async (entry) => {
        tasks = tasks.map((t) =>
          t.id === entry.id ? { ...t, status: "paused" } : t,
        );
      }),
      resume: vi.fn(async (entry) => {
        tasks = tasks.map((t) =>
          t.id === entry.id ? { ...t, status: "active" } : t,
        );
      }),
      trigger: vi.fn(async () => {}),
      remove: vi.fn(async (entry) => {
        tasks = tasks.filter((t) => t.id !== entry.id);
      }),
      transfer: vi.fn(async (from, to) => {
        tasks = tasks.map((t) =>
          t.sessionId === from
            ? ({ ...t, sessionId: to } as ScheduleCatalogEntry)
            : t,
        );
      }),
      history: vi.fn(async () => ({ records: [] })),
      deliveryOutcome: vi.fn(async () => "completed" as const),
    },
    session: f.services.session,
    tracking: {
      trackScheduleCreate: vi.fn(),
      trackScheduleUpdate: vi.fn(),
      trackScheduleToggle: vi.fn(),
      trackScheduleRunNow: vi.fn(),
      trackScheduleDelete: vi.fn(),
    },
  };
  return {
    service,
    changed,
    setTasks(value: ScheduleCatalogEntry[]) {
      tasks = value;
    },
  };
}

export async function automationFixture(initial = [scheduledTask()], suggestions?: AutomationServices["suggestions"]) {
  const f = applicationFixture();
  const { service, changed, setTasks } = automationServices(f, initial);
  const services = { ...f.services, automations: { ...service, suggestions } };
  services.sessionOperations.schedules = service.schedules;
  const app = createApplication(services);
  await app.ready;
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession("a"), hostSession("b")],
    sideChats: [],
  });
  f.events.models.emit({
    providers: [
      {
        name: "test",
        displayName: "Test",
        models: [{ id: "flash", name: "Flash", reasoningEfforts: [] }],
      },
    ],
    defaultSelection: { providerName: "test", model: "flash" },
  });
  app.workspace.selectSession("a");
  app.foundation.messages.apply("zh-CN");
  await app.automations!.refresh();
  return {
    ...f,
    app,
    a: app.automations!,
    service,
    changed,
    setTasks,
  };
}

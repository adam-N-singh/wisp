// Task threads around the agent's chat: the thread's card in the chat (a
// `task-changed` entry: Done / Needs attention / New reply), the thread rows under the bot in the
// sidebar ("Threads for {botName}", "Open task {name}[, new reply | , needs attention]"), the info
// pane's Threads (pin, "Mark as finished", "Show more"), each thread's actions, and Rename… and
// Delete…. The thread itself opens in TaskThreadView.tsx.
import { type CSSProperties, type FormEvent, useRef, useState } from "react";
import type { AgentSummary, AgentTask, TimelineEvent } from "../../shared/model";
import { app, closeDialog, openDialog, openTask, selectAgent } from "../store/app";
import { useStore } from "../store/store";
import { deleteTask, findTask, hasUnreadReply, markTaskDone, renameTask, setTaskPinned, tasks, taskState } from "../store/tasks";
import { activityText } from "./activity";
import { Modal } from "./AgentDialog";
import { Menu } from "./AgentMenu";
import { Icon } from "./icons";
import { relativeTime } from "./Sidebar";

/** A gateway error without its method or failure-code prefix. */
const errorText = (cause: unknown) => (cause instanceof Error ? cause.message.replace(/^[\w/-]+: /, "") : String(cause));

/** The agent's threads, as the last event or read left them. */
export function useAgentTasks(agentId: string): AgentTask[] {
  return useStore(tasks, (state) => state.byAgent[agentId]) ?? [];
}

/** What a thread is doing, for its row and card: its run's activity, else its state. */
function statusText(task: AgentTask | undefined): string {
  if (task != null && task.isRunning && task.awaitingUserResponse == null && task.isComposingMessage !== true) return activityText(task.currentActivity);
  if (task != null && task.unreadPreview != null && hasUnreadReply(task) && !task.isRunning && task.awaitingUserResponse == null) return task.unreadPreview;
  return taskState(task).label;
}

/** In the chat: the card of a thread made from a message there, which opens it, or the line saying it was marked finished. */
export function TaskCard({ agent, event }: { agent: AgentSummary; event: Extract<TimelineEvent, { type: "task-changed" }> }) {
  const loaded = useStore(tasks, (state) => state.loaded);
  const task = useStore(tasks, (state) => state.byAgent[agent.id]?.find((candidate) => candidate.id === event.taskId));
  const name = task?.name ?? event.taskName;
  // Until the threads are read, a missing one isn't taken for deleted.
  const gone = loaded && task == null;
  const open = () => openTask(agent.id, event.taskId);
  if (event.action === "done") {
    return (
      <div className="timeline-event">
        Marked{" "}
        {gone ? (
          `“${name}”`
        ) : (
          <button type="button" className="link-button" onClick={open}>
            “{name}”
          </button>
        )}{" "}
        as finished
      </div>
    );
  }
  const state = gone ? { label: "Deleted", tone: "done" as const } : taskState(task);
  return (
    <button type="button" className={`task-card task-card--${state.tone}${gone ? " task-card--deleted" : ""}`} disabled={gone} aria-label={`Open thread ${name}`} onClick={open}>
      <span className="task-card__icon">
        <Icon name="listTodo" size={18} />
      </span>
      <span className="task-card__body">
        <span className="task-card__kicker">Thread</span>
        <span className="task-card__title">{name}</span>
        {event.taskDescription.length > 0 && event.taskDescription !== name ? <span className="task-card__excerpt">{event.taskDescription}</span> : null}
      </span>
      <span className={`task-card__state task-card__state--${state.tone}`}>{gone ? "Deleted" : task != null ? statusText(task) : ""}</span>
    </button>
  );
}

/** Rename…, Pin / Unpin, Mark as finished, Delete…: a thread's actions in its row, the info pane and the thread's header. */
export function ThreadMenuItems({ agentId, task, onDone }: { agentId: string; task: AgentTask; onDone(): void }) {
  const act = (run: () => unknown) => () => {
    onDone();
    void Promise.resolve(run()).catch(() => undefined);
  };
  return (
    <>
      <button type="button" role="menuitem" onClick={act(() => openDialog({ kind: "rename-task", agentId, taskId: task.id }))}>
        <Icon name="edit" size={14} /> Rename…
      </button>
      <button type="button" role="menuitem" onClick={act(() => setTaskPinned(agentId, task.id, task.pinnedAtMs == null))}>
        <Icon name="pin" size={14} /> {task.pinnedAtMs != null ? "Unpin" : "Pin"}
      </button>
      {task.status === "open" ? (
        <button type="button" role="menuitem" title="Takes the thread out of the sidebar and tells the chat it finished" onClick={act(() => markTaskDone(agentId, task.id))}>
          <Icon name="check" size={14} /> Mark as finished
        </button>
      ) : null}
      <div className="menu__separator" role="separator" />
      <button type="button" role="menuitem" className="menu__danger" onClick={act(() => openDialog({ kind: "delete-task", agentId, taskId: task.id }))}>
        <Icon name="trash" size={14} /> Delete…
      </button>
    </>
  );
}

/** A thread's row, under its bot in the sidebar or in the info pane's list. */
function ThreadRow({ agent, task, variant }: { agent: AgentSummary; task: AgentTask; variant: "sidebar" | "pane" }) {
  const selected = useStore(app, (state) => state.agentId === agent.id && state.taskId === task.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties>({});
  const more = useRef<HTMLButtonElement>(null);
  const state = taskState(task);
  const unread = hasUnreadReply(task);
  const attention = task.awaitingUserResponse != null;
  // Placed against the window, so the sidebar's or the pane's scrolling doesn't clip it.
  const openMenu = () => {
    const rect = more.current?.getBoundingClientRect();
    if (rect != null) setPlace({ ...(rect.bottom + 180 < window.innerHeight ? { top: rect.bottom + 4 } : { bottom: window.innerHeight - rect.top + 4 }), left: Math.min(rect.left, window.innerWidth - 228) });
    setMenuOpen(true);
  };
  return (
    <li
      className={`thread-row-item thread-row-item--${variant}${menuOpen ? " thread-row-item--menu" : ""}`}
      onContextMenu={(event) => {
        event.preventDefault();
        openMenu();
      }}
    >
      <button
        type="button"
        className={`thread-row${selected ? " thread-row--selected" : ""}${task.status === "done" ? " thread-row--done" : ""}`}
        aria-label={`Open task ${task.name}${attention ? ", needs attention" : unread ? ", new reply" : ""}`}
        aria-current={selected ? "page" : undefined}
        onClick={() => openTask(agent.id, task.id)}
      >
        <Icon name={task.status === "done" ? "check" : "listTodo"} size={14} className="thread-row__icon" />
        <span className="thread-row__text">
          <span className={`thread-row__name${unread ? " thread-row__name--unread" : ""}`}>{task.name}</span>
          <span className={`thread-row__status thread-row__status--${state.tone}`}>{statusText(task)}</span>
        </span>
        {task.pinnedAtMs != null ? <Icon name="pin" size={11} className="thread-row__pin" /> : null}
        {variant === "pane" ? <span className="thread-row__time">{relativeTime(task.updatedAtMs)}</span> : null}
        {attention ? <span className="badge badge--attention" aria-hidden="true" /> : unread ? <span className="badge" aria-hidden="true" /> : null}
      </button>
      <button ref={more} type="button" className="icon-button icon-button--small thread-row__more" aria-label="Thread actions" aria-haspopup="menu" aria-expanded={menuOpen} title="Thread actions" onClick={() => (menuOpen ? setMenuOpen(false) : openMenu())}>
        <Icon name="more" size={13} />
      </button>
      {menuOpen ? (
        <Menu label={`${task.name} actions`} trigger={more} className="menu--row" style={place} onClose={() => setMenuOpen(false)}>
          <ThreadMenuItems agentId={agent.id} task={task} onDone={() => setMenuOpen(false)} />
        </Menu>
      ) : null}
    </li>
  );
}

/** Under a bot's sidebar row: its open threads, the pinned ones, and finished ones still working or with a new reply, "Threads for {botName}". */
export function SidebarThreads({ agent }: { agent: AgentSummary }) {
  const list = useAgentTasks(agent.id).filter((task) => task.status === "open" || task.pinnedAtMs != null || task.isRunning || hasUnreadReply(task));
  if (list.length === 0) return null;
  return (
    <li className="sidebar__threads-item">
      <ul className="sidebar__threads" role="list" aria-label={`Threads for ${agent.name}`}>
        {list.map((task) => (
          <ThreadRow key={task.id} agent={agent} task={task} variant="sidebar" />
        ))}
      </ul>
    </li>
  );
}

const PANE_ROWS = 5;

/** The info pane's Threads: every thread of the agent's, finished ones last, the first few until "Show more". */
export function ThreadsSection({ agent }: { agent: AgentSummary }) {
  const list = useAgentTasks(agent.id);
  const [expanded, changeExpanded] = useState(false);
  const shown = expanded ? list : list.slice(0, PANE_ROWS);
  return (
    <section className="threads-section" aria-label="Threads">
      <h3>Threads</h3>
      {list.length === 0 ? (
        <p className="muted">Create Thread, in a message’s More actions, starts a thread from the conversation up to there.</p>
      ) : (
        <ul className="threads-section__list" role="list">
          {shown.map((task) => (
            <ThreadRow key={task.id} agent={agent} task={task} variant="pane" />
          ))}
        </ul>
      )}
      {list.length > PANE_ROWS ? (
        <button type="button" className="link-button" onClick={() => changeExpanded((value) => !value)}>
          {expanded ? "Show less" : `Show more (${list.length - PANE_ROWS})`}
        </button>
      ) : null}
    </section>
  );
}

export function RenameTaskDialog({ agentId, taskId }: { agentId: string; taskId: string }) {
  const task = findTask(agentId, taskId);
  const [name, setName] = useState(task?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await renameTask(agentId, taskId, name.trim());
      closeDialog();
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  };
  return (
    <Modal title="Rename thread" onClose={closeDialog}>
      <form className="form" onSubmit={(event) => void submit(event)}>
        <label>
          Name
          <input value={name} maxLength={120} autoFocus required onChange={(event) => setName(event.target.value)} />
        </label>
        {error != null ? <p className="form-error">{error}</p> : null}
        <div className="modal__actions">
          <button type="button" className="button button--ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="button button--primary" disabled={busy || name.trim().length === 0}>
            Rename
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function DeleteTaskDialog({ agentId, taskId }: { agentId: string; taskId: string }) {
  const task = findTask(agentId, taskId);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Delete “${task?.name ?? "thread"}”?`} onClose={closeDialog}>
      <p className="muted">This removes the thread and its conversation. The main chat stays as it is, with the thread’s card marked deleted.</p>
      <div className="modal__actions">
        <button type="button" className="button button--ghost" onClick={closeDialog}>
          Cancel
        </button>
        <button
          type="button"
          className="button button--danger"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await deleteTask(agentId, taskId).catch(() => undefined);
            closeDialog();
            // Out of the thread it was in, back to the chat.
            if (app.get().taskId === taskId) selectAgent(agentId);
          }}
        >
          Delete
        </button>
      </div>
    </Modal>
  );
}

// A task thread in place of the agent's chat (it takes over the chat's column): the
// breadcrumb "Main chat › Task thread", the thread's name, state and actions, the message it was
// made from, then its own conversation and a message box that writes to it. The conversation up to
// that message is the thread's context (inherited rows), which isn't shown again. The thread's
// newest reply is read while it's open in a focused window.
import { useEffect, useRef, useState } from "react";
import { type AgentSummary, taskSessionId } from "../../shared/model";
import { selectAgent } from "../store/app";
import { layout, updateLayout } from "../store/layout";
import { useStore } from "../store/store";
import { markTaskRead, tasks, taskState } from "../store/tasks";
import { replicaStore } from "../store/transcripts";
import { activityText } from "./activity";
import { Menu } from "./AgentMenu";
import { AgentAvatar } from "./AgentAvatar";
import { Composer } from "./Composer";
import { Icon } from "./icons";
import { Markdown } from "./Markdown";
import { ThreadMenuItems } from "./Threads";
import { Transcript } from "./Transcript";

/** `companion`: beside a page on the page stage, which takes the details pane's place. */
export function TaskThreadView({ agent, taskId, companion = false }: { agent: AgentSummary; taskId: string; companion?: boolean }) {
  const sessionId = taskSessionId(taskId);
  const task = useStore(tasks, (state) => state.byAgent[agent.id]?.find((candidate) => candidate.id === taskId));
  const loaded = useStore(tasks, (state) => state.loaded);
  const replica = useStore(replicaStore(agent.id, sessionId));
  const infoOpen = useStore(layout, (state) => state.infoPane.isOpen);
  const [menuOpen, setMenuOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);

  // A thread deleted here or elsewhere leaves for the chat.
  const gone = loaded && task == null;
  useEffect(() => {
    if (gone) selectAgent(agent.id);
  }, [gone, agent.id]);

  // While it's open and the window has focus, its newest reply is read.
  const newest = replica.entries.at(-1)?.id;
  const unread = task?.unreadEntryId ?? (task?.unreadAtMs != null ? String(task.unreadAtMs) : null);
  useEffect(() => {
    if (newest == null || unread == null) return;
    const read = () => {
      if (document.hasFocus()) markTaskRead(agent.id, taskId, newest);
    };
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [agent.id, taskId, newest, unread]);

  // The message it was made from, as the thread has it (its copy), or as the thread describes it.
  const root = replica.entries.find((entry) => entry.id === task?.rootEntryId && entry.inherited === true);
  const rootText = root?.kind === "message" && root.content.trim().length > 0 ? root.content : (task?.description ?? "");
  const state = taskState(task);
  const status = task != null && task.isRunning && task.awaitingUserResponse == null ? (task.isComposingMessage === true ? "Writing…" : activityText(task.currentActivity)) : state.label;

  return (
    <section className={`thread task-thread${companion ? " thread--companion" : ""}`} aria-label={`Thread ${task?.name ?? ""} with ${agent.name}`}>
      <header className="thread__header">
        <AgentAvatar agent={agent} size={28} busy={task?.isRunning === true} />
        <div className="thread__title">
          <nav className="task-thread__crumbs" aria-label="Breadcrumb">
            <button type="button" className="link-button" onClick={() => selectAgent(agent.id)}>
              Main chat
            </button>
            <Icon name="chevronRight" size={11} />
            <span aria-current="page">Task thread</span>
          </nav>
          <h1>{task?.name ?? "Thread"}</h1>
        </div>
        <span className={`task-thread__state task-card__state--${state.tone}`}>{status}</span>
        <div className="thread__actions">
          {companion ? null : (
            <button type="button" className={`icon-button${infoOpen ? " icon-button--active" : ""}`} title="Details (Ctrl+Alt+B)" aria-label="Toggle details" onClick={() => updateLayout((value) => ({ ...value, infoPane: { ...value.infoPane, isOpen: !value.infoPane.isOpen } }))}>
              <Icon name="panelRight" />
            </button>
          )}
          {task != null ? (
            <div className="menu-anchor">
              <button ref={more} type="button" className="icon-button" aria-label="Thread actions" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}>
                <Icon name="more" />
              </button>
              {menuOpen ? (
                <Menu label={`${task.name} actions`} trigger={more} onClose={() => setMenuOpen(false)}>
                  <ThreadMenuItems agentId={agent.id} task={task} onDone={() => setMenuOpen(false)} />
                </Menu>
              ) : null}
            </div>
          ) : null}
        </div>
      </header>
      {rootText.length > 0 ? (
        <div className="task-thread__root" aria-label="Where this thread starts">
          <span className="task-thread__root-label">
            <Icon name="reply" size={12} /> From the main chat · {task?.rootRole === "user" ? "You" : agent.name}
          </span>
          <div className="task-thread__root-text">
            <Markdown text={rootText} />
          </div>
        </div>
      ) : null}
      <Transcript
        agent={agent}
        sessionId={sessionId}
        task={task}
        empty={
          <div className="intro intro--thread">
            <p>Reply to carry on from here. {agent.name} has the conversation up to this message; the main chat stays as it is.</p>
          </div>
        }
      />
      {task?.status === "done" ? <div className="task-thread__done">Marked as finished. A message opens it again.</div> : null}
      <Composer agent={agent} sessionId={sessionId} awaitingQuestion={task?.awaitingUserResponse?.reason === "question"} />
    </section>
  );
}

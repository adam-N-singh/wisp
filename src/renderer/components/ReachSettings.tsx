// Settings → Reach: link WhatsApp as a linked device (scanning the QR the box's worker shows), pick
// which number the bots use, pair a phone with a six-digit code, and see which phones can reach the
// bots. Everything comes from the box's phone channel (store/channels.ts); a refused call says why
// here. The QR string and the pairing code live only in memory while they are shown.
import QRCode from "qrcode";
import { useEffect, useId, useMemo, useState } from "react";
import { type ChannelOwner, type ChannelsState, PHONE_COMMANDS } from "../../shared/channels";
import { gateway } from "../bridge";
import { channels, refreshChannels } from "../store/channels";
import { useStore } from "../store/store";
import {
  APPROVALS_LABEL,
  APPROVALS_SENTENCE,
  PC_APPROVALS_LABEL,
  PC_APPROVALS_SENTENCE,
  pcApprovalsSwitch,
  codeShown,
  groupCode,
  INTRO,
  LINK_FOR_PHONES,
  MODES,
  NOTICE,
  PAIRING_CANCELLED,
  pairingSentence,
  phoneSection,
  QR_ALT,
  QR_FAILED,
  qrToDraw,
  reachControls,
  REMOVE_QUESTION,
  RESET_HINT,
  RESET_QUESTION,
  secondsLeft,
  SELF_HINT,
  statusLine,
  unlinkQuestion,
} from "./reach";

type Mode = ChannelsState["whatsapp"]["mode"];

const errorText = (error: unknown) => (error instanceof Error ? error.message.replace(/^[\w/-]+: /, "") : String(error));

export function ReachSettings() {
  const state = useStore(channels);
  /** The number the user picked here; until then, the one the box keeps. */
  const [mode, setMode] = useState<Mode | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<"unlink" | "reset" | null>(null);
  const modeName = useId();

  useEffect(() => {
    void refreshChannels();
  }, []);

  // A question asked about one state of the link is not left open in another.
  const linkState = state?.whatsapp.state;
  const linkReason = state?.whatsapp.reason;
  useEffect(() => {
    setConfirming(null);
  }, [linkState, linkReason]);

  // A refused call shows its message here; the state that follows a call comes as an event.
  const run = async (label: string, action: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    setConfirming(null);
    try {
      await action();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(null);
      void refreshChannels();
    }
  };

  if (state == null) {
    return (
      <div className="settings-section">
        <h2>Reach</h2>
        <p className="muted">{INTRO}</p>
      </div>
    );
  }
  const whatsapp = state.whatsapp;
  const shows = reachControls(whatsapp);
  const line = statusLine(whatsapp);
  const qr = qrToDraw(whatsapp);
  const chosen = mode ?? whatsapp.mode;
  const phones = phoneSection(state);

  return (
    <div className="settings-section">
      <h2>Reach</h2>
      <p className="muted">{INTRO}</p>
      <h3>WhatsApp</h3>
      <p className={line.error ? "form-error" : undefined}>{line.text}</p>
      {qr != null ? <LinkingQr qr={qr} /> : null}
      {shows.notice ? <p className="muted">{NOTICE}</p> : null}
      {shows.modeChoice ? (
        <fieldset className="reach-modes" aria-label="Number for your bots">
          {MODES.map((option) => (
            <div key={option.id} className="reach-modes__option">
              <label>
                <input type="radio" name={modeName} value={option.id} checked={chosen === option.id} disabled={busy != null} onChange={() => setMode(option.id)} />
                {option.label}
              </label>
              {option.id === "self" ? <p className="form-hint">{SELF_HINT}</p> : null}
            </div>
          ))}
        </fieldset>
      ) : null}
      {confirming != null ? (
        <Confirm
          question={confirming === "unlink" ? unlinkQuestion(whatsapp) : RESET_QUESTION}
          action={confirming === "unlink" ? "Unlink" : "Reset"}
          busy={busy != null}
          onConfirm={() => void (confirming === "unlink" ? run("unlink", () => gateway.unlinkWhatsApp({})) : run("reset", () => gateway.resetPhoneLink({})))}
          onCancel={() => setConfirming(null)}
        />
      ) : (
        <>
        {shows.resetMain ? <p>{RESET_HINT}</p> : null}
        <div className="inline-form">
          {shows.link ? (
            <button type="button" className="button button--primary" disabled={busy != null} onClick={() => void run("link", () => gateway.linkWhatsApp({ mode: chosen }))}>
              {busy === "link" ? "Linking…" : "Link WhatsApp"}
            </button>
          ) : null}
          {shows.cancel ? (
            <button type="button" className="button" disabled={busy != null} onClick={() => void run("cancel", () => gateway.unlinkWhatsApp({}))}>
              Cancel
            </button>
          ) : null}
          {shows.unlink ? (
            <button type="button" className="button" disabled={busy != null} onClick={() => setConfirming("unlink")}>
              Unlink
            </button>
          ) : null}
          {shows.reset ? (
            <button type="button" className={shows.resetMain ? "button button--primary" : "button button--ghost"} disabled={busy != null} onClick={() => setConfirming("reset")}>
              Reset…
            </button>
          ) : null}
        </div>
        </>
      )}
      {error != null ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}

      {phones.shown ? <YourPhone state={state} section={phones} busy={busy} run={run} /> : null}

      <h3>From your phone you can</h3>
      <ul className="reach-help">
        {PHONE_COMMANDS.map((command) => {
          const [name, what] = command.split(" — ");
          return (
            <li key={command}>
              <code>{name}</code>
              {what != null ? ` — ${what}` : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Pairing a phone (while linked), the phones that can reach the bots (whenever there are any, so one can be
 * removed while the link is down), and how many messages from others were ignored.
 */
function YourPhone({ state, section, busy, run }: { state: ChannelsState; section: ReturnType<typeof phoneSection>; busy: string | null; run(label: string, action: () => Promise<unknown>): Promise<void> }) {
  const [removing, setRemoving] = useState<string | null>(null);
  const now = useClock(state.pairing != null);
  const pastOnArrival = usePastOnArrival(state.pairing);
  const pairing = section.add ? codeShown(state.pairing, now, pastOnArrival) : null;

  return (
    <>
      <h3>Your phone</h3>
      {section.add ? (
        <div className="inline-form">
          <button type="button" className="button" disabled={busy != null} onClick={() => void run("pair", () => gateway.startPhonePairing({}))}>
            Add my phone
          </button>
        </div>
      ) : null}
      {pairing != null ? (
        <div className="reach-code">
          <div className="reach-code__digits">{groupCode(pairing.code)}</div>
          <p className="muted">{pairingSentence(state.whatsapp.mode)}</p>
          {pairing.countdown != null ? <p className="reach-code__countdown">{pairing.countdown}</p> : null}
        </div>
      ) : section.add && state.pairingCancelled ? (
        <p className="settings-status">{PAIRING_CANCELLED}</p>
      ) : null}
      {section.list ? (
        <ul className="vault-list" aria-label="Paired phones">
          {state.owners.map((owner) => (
            <OwnerRow
              key={owner.chat}
              owner={owner}
              busy={busy != null}
              removing={removing === owner.chat}
              onRemove={() => setRemoving(owner.chat)}
              onCancel={() => setRemoving(null)}
              onConfirm={() => void run("remove", () => gateway.removePhoneOwner({ number: owner.number })).then(() => setRemoving(null))}
              onApprovals={(allowed) => void run("approvals", () => gateway.changePhoneApprovals({ number: owner.number, allowed }))}
              pcSwitch={pcApprovalsSwitch(state, owner)}
              onPcApprovals={(allowed) => void run("approvals", () => gateway.changePhonePcApprovals({ number: owner.number, allowed }))}
            />
          ))}
        </ul>
      ) : null}
      {section.linkHint ? <p className="muted">{LINK_FOR_PHONES}</p> : null}
      {section.ignored != null ? <p className="muted">{section.ignored}</p> : null}
    </>
  );
}

/** Whether the pairing code had already run out by this PC's clock when it arrived (the clock ahead of a remote box's). */
function usePastOnArrival(pairing: ChannelsState["pairing"]): boolean {
  const code = pairing?.code ?? null;
  const expiresAt = pairing?.expiresAt ?? null;
  return useMemo(() => code != null && expiresAt != null && secondsLeft(expiresAt, Date.now()) === 0, [code, expiresAt]);
}

function OwnerRow({
  owner,
  busy,
  removing,
  onRemove,
  onCancel,
  onConfirm,
  onApprovals,
  pcSwitch,
  onPcApprovals,
}: {
  owner: ChannelOwner;
  busy: boolean;
  removing: boolean;
  onRemove(): void;
  onCancel(): void;
  onConfirm(): void;
  onApprovals(allowed: boolean): void;
  pcSwitch: { shown: boolean; enabled: boolean };
  onPcApprovals(allowed: boolean): void;
}) {
  const name = owner.label !== "" ? owner.label : `+${owner.number}`;
  return (
    <li className="vault-list__item">
      <div className="vault-list__text">
        <div className="vault-list__label">{name}</div>
        <div className="vault-list__meta">Paired {new Date(owner.pairedAt).toLocaleDateString()}</div>
        <label className="reach-approvals">
          <span className={`switch${busy ? " switch--disabled" : ""}`}>
            <input type="checkbox" role="switch" checked={owner.approvals === true} disabled={busy} onChange={(event) => onApprovals(event.target.checked)} aria-label={`${APPROVALS_LABEL}: ${name}`} />
            <span />
          </span>
          {APPROVALS_LABEL}
        </label>
        <p className="form-hint">{APPROVALS_SENTENCE}</p>
        {pcSwitch.shown ? (
          <>
            <label className="reach-approvals">
              <span className={`switch${busy || !pcSwitch.enabled ? " switch--disabled" : ""}`}>
                <input
                  type="checkbox"
                  role="switch"
                  checked={owner.pcApprovals === true}
                  disabled={busy || !pcSwitch.enabled}
                  onChange={(event) => onPcApprovals(event.target.checked)}
                  aria-label={`${PC_APPROVALS_LABEL}: ${name}`}
                />
                <span />
              </span>
              {PC_APPROVALS_LABEL}
            </label>
            <p className="form-hint">{PC_APPROVALS_SENTENCE}</p>
          </>
        ) : null}
        {removing ? <Confirm question={REMOVE_QUESTION} action="Remove" busy={busy} onConfirm={onConfirm} onCancel={onCancel} /> : null}
      </div>
      {removing ? null : (
        <button type="button" className="button button--ghost" disabled={busy} onClick={onRemove} aria-label={`Remove ${name}`}>
          Remove
        </button>
      )}
    </li>
  );
}

/** Asks before something that can't be taken back, as the other settings pages do: in place, with a danger button that does not take the focus. */
function Confirm({ question, action, busy, onConfirm, onCancel }: { question: string; action: string; busy: boolean; onConfirm(): void; onCancel(): void }) {
  return (
    <div className="reach-confirm" role="group" aria-label={question}>
      <p>{question}</p>
      <div className="inline-form">
        <button type="button" className="button button--danger" disabled={busy} onClick={onConfirm}>
          {action}
        </button>
        <button type="button" className="button button--ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * The QR to scan, drawn again whenever WhatsApp rotates it, in a light frame (a scanner needs a quiet zone
 * of four modules round the code). A drawing is shown only for the string it was made from, so one that
 * finishes late (after a newer string, or after the page closed) is never shown; a drawing that fails says so.
 */
function LinkingQr({ qr }: { qr: string }) {
  const [drawn, setDrawn] = useState<{ qr: string; url: string | null } | null>(null);
  useEffect(() => {
    let current = true;
    QRCode.toDataURL(qr, { margin: 1, width: 240 }).then(
      (url) => {
        if (current) setDrawn({ qr, url });
      },
      () => {
        if (current) setDrawn({ qr, url: null });
      },
    );
    return () => {
      current = false;
    };
  }, [qr]);
  const mine = drawn?.qr === qr ? drawn : null;
  if (mine != null && mine.url == null) return <p className="form-error">{QR_FAILED}</p>;
  return (
    <div className="reach-qr-frame">{mine?.url != null ? <img className="reach-qr" src={mine.url} alt={QR_ALT} width={240} height={240} /> : <div className="reach-qr" aria-hidden="true" />}</div>
  );
}

/** The time now, again every second while `ticking`; the timer stops when the page closes. */
function useClock(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

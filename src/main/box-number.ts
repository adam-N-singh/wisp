// Main's own record of which box runs on this PC, kept apart from Electron so it can be tested. A phone's
// answer to a request on this PC counts only for the box process this app started here (main/tool-approvals.ts).

/** Numbers the box processes this app starts here, one after another (ProcessHost). */
export class BoxNumbers {
  private count = 0;

  /** A box process was started here: it gets the next number. */
  started(): void {
    this.count++;
  }

  /** The number of the box running here, when the app uses it (no remote box set); null otherwise. */
  local(remote: boolean, running: boolean): number | null {
    return !remote && running && this.count > 0 ? this.count : null;
  }
}

/** For one daemon connection: the box process it was resolved to, as main resolved it (never as the box says). */
export class DaemonBox {
  private box: number | null = null;

  /** The connection was resolved: to the remote box's path, or to `localBox` (the box running here then). */
  resolved(remote: boolean, localBox: number | null): void {
    this.box = remote ? null : localBox;
  }

  /** The box this connection serves, while it is still the one running here (`localBox`); null otherwise. */
  served(localBox: number | null): number | null {
    return this.box != null && this.box === localBox ? this.box : null;
  }
}

/**
 * What a mailbox export keeps from one request to the next, besides its place
 * in the mailbox: a message that Gmail served, and whether a limit has been
 * waited out. Kept apart from the page so that it can be tested.
 */
import { waitedOutALimit, type JobReply } from "./job-request";

export class ExportCarryOn {
  private served: string | null = null;
  private impatient = false;
  /** This export has carried on past a limit, at some point. */
  private pastALimit = false;

  /**
   * Whether "Carry on" is worth offering after `reply` stopped an export
   * with `exported` messages in its file. With mail in the file, ending is
   * for the operator to decide. With none there is nothing to lose by
   * starting again, except the wait for a limit. So it is offered when the
   * export stopped for one: starting again would only meet that again, and
   * carrying on can get past it. And at whatever stops an export that has
   * carried on past one: a session that ended at the very next request left
   * only "Start export", which waited the same minutes for the same limit.
   */
  mayCarryOn(reply: JobReply<unknown>, exported: number): boolean {
    return exported > 0 || this.pastALimit || waitedOutALimit(reply);
  }

  /**
   * The operator carries on after `reply`. A limit that was waited out stays
   * waited out until a request has been answered: a session that ended in
   * between, or a server that could not be reached, does not undo it.
   */
  carriedOn(reply: JobReply<unknown>): void {
    if (waitedOutALimit(reply)) this.impatient = this.pastALimit = true;
  }

  /** A request was answered, with these messages. */
  answered(messageIds: readonly string[]): void {
    this.impatient = false;
    if (messageIds.length > 0) this.served = messageIds[messageIds.length - 1];
  }

  /**
   * What the next request says of it, as part of its address. Said with
   * every try of that request, since each of them is judged by itself.
   */
  query(): string {
    return (
      (this.served ? `&served=${encodeURIComponent(this.served)}` : "") +
      (this.impatient ? "&impatient=true" : "")
    );
  }
}

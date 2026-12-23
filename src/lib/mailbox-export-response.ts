/**
 * The HTTP response for one page of a mailbox export.
 *
 * A page holds up to 16 MiB of raw message data by budget, and several times
 * that when large messages land together. Answering with one JSON document
 * meant three copies of it at once: the page, the JSON text, and the encoded
 * bytes waiting for the socket. Two exports side by side could own most of a
 * small host's heap that way.
 *
 * Here the document is written a piece at a time, as the socket asks for
 * more. A message's raw data goes out in slices and the message is let go of
 * as soon as its turn comes, so on top of the page itself only about one
 * slice is held, and the page shrinks as it is sent.
 */
import type { ExportedMessage, MailboxExportPage } from "./admin-sdk";

/** Pages with less raw data than this are answered in one piece, as before. */
const STREAM_FROM_CHARS = 256 * 1024;

/** How much of a message's raw data is encoded and queued at a time. */
const SLICE_CHARS = 1024 * 1024;

/**
 * How long a reader may leave a page lying before it is dropped. A laptop put
 * to sleep in the middle of an export keeps its connection for hours, and the
 * page with it.
 */
const STALLED_AFTER_MS = 120_000;

/**
 * Anything outside the base64 and base64url alphabets. Raw message data is
 * base64url, which needs no escaping inside a JSON string, so it can be
 * written between quotes as it stands; anything else is escaped the usual way.
 */
const NOT_BASE64 = /[^A-Za-z0-9+/_=-]/;

/** `]}}`: what closes `{"success":true,"data":{…,"messages":[`. */
const TAIL = "]}}";

/**
 * The document as a sequence of strings which, joined, are exactly the JSON
 * for `{ success: true, data: page }` (with `messages` as the last key).
 * Empties `page.messages` as it goes: the page is consumed.
 */
export function* exportPagePieces(page: MailboxExportPage): Generator<string, void, void> {
  const { messages, ...rest } = page;
  const envelope = JSON.stringify({ success: true, data: { ...rest, messages: [] } });
  // `messages` was written last, so the envelope ends with its empty list.
  yield envelope.slice(0, envelope.length - TAIL.length);

  const held = messages as Array<ExportedMessage | undefined>;
  for (let i = 0; i < held.length; i++) {
    const message = held[i];
    // Let go of it now: once its slices are on the wire nothing else keeps
    // its raw data alive.
    held[i] = undefined;
    if (!message) continue;
    const { raw, ...meta } = message;
    const separator = i > 0 ? "," : "";
    if (typeof raw !== "string" || NOT_BASE64.test(raw)) {
      yield separator + JSON.stringify(message);
      continue;
    }
    const metaJson = JSON.stringify(meta);
    yield metaJson === "{}"
      ? `${separator}{"raw":"`
      : `${separator}${metaJson.slice(0, -1)},"raw":"`;
    for (let at = 0; at < raw.length; at += SLICE_CHARS) {
      yield raw.slice(at, at + SLICE_CHARS);
    }
    yield '"}';
  }
  held.length = 0;
  yield TAIL;
}

/**
 * Answer with `{ success: true, data: page }`. A small page is sent whole; a
 * large one is streamed, and `page.messages` is emptied as it is written.
 *
 * `done` is called once, when nothing of the page is held any more: it has
 * all been handed to the socket, or the reader went away. It is called before
 * the reader can have the last piece, so somebody walking page after page has
 * always given one up by the time they ask for the next.
 */
export function exportPageResponse(
  page: MailboxExportPage,
  done: () => void = () => {}
): Response {
  let rawChars = 0;
  for (const message of page.messages) rawChars += message.raw?.length ?? 0;
  if (rawChars < STREAM_FROM_CHARS) {
    const whole = Response.json({ success: true, data: page });
    done();
    return whole;
  }

  const pieces = exportPagePieces(page);
  const encoder = new TextEncoder();
  // One ahead, to know which piece is the last before it is sent.
  let next = pieces.next();
  let stalled: ReturnType<typeof setTimeout> | undefined;
  /** Drop what was not sent, and say that nothing is held any more. */
  const end = () => {
    clearTimeout(stalled);
    pieces.return();
    page.messages.length = 0;
    done();
  };
  const body = new ReadableStream<Uint8Array>({
    // One piece per pull: the stream asks only when the socket has taken what
    // was queued, so a slow reader never makes the whole page pile up encoded.
    pull(controller) {
      clearTimeout(stalled);
      try {
        if (!next.done) controller.enqueue(encoder.encode(next.value));
        next = pieces.next();
      } catch (e) {
        end();
        throw e;
      }
      if (next.done) {
        end();
        controller.close();
        return;
      }
      stalled = setTimeout(() => {
        end();
        controller.error(new Error("The export page was not read in time"));
      }, STALLED_AFTER_MS);
      stalled.unref?.();
    },
    // The reader went away.
    cancel: end,
  });
  return new Response(body, {
    headers: { "Content-Type": "application/json" },
  });
}

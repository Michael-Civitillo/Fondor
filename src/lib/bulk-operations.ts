/**
 * Bulk Operations: what each operation is called, which columns it reads,
 * how a row is checked before anything runs, and the request a row becomes.
 *
 * Every operation calls the same API route its own page uses, one row at a
 * time, so each row is validated again on the server and audited on its own.
 * Nothing here talks to the network: the page does that. Keeping the rules in
 * a plain module lets the page share them and the tests exercise them.
 */
import { isValidEmail } from "./validate-email";

export type OperationId =
  | "delegation_add"
  | "delegation_remove"
  | "set_forwarding"
  | "group_add"
  | "group_remove"
  | "calendar_share"
  | "suspend"
  | "unsuspend";

export interface OperationDef {
  label: string;
  endpoint: string;
  method: "POST" | "DELETE";
  columns: [string, ...string[]];
  hint: string;
  /** A sample data row, shown as the placeholder under the header. */
  example: string;
  /** Map a parsed row's cells to the request body. */
  toBody: (cells: string[]) => Record<string, string>;
  /** Returns what is wrong with the row, or null when it can run. */
  validateRow: (cells: string[]) => string | null;
  /**
   * Why a request that went through did nothing, from the route's answer, or
   * null when it did what the row asked. A row that changed nothing must not
   * count as done: the address in it is probably mistyped.
   */
  nothingDone?: (data: Record<string, unknown>) => string | null;
  /**
   * The word typed, with the row count, to start the run. "RUN" unless the
   * operation is one where the operator should have to name what it does.
   */
  confirmVerb?: string;
  /** Shown in the confirmation dialog, above the phrase. */
  warning?: string;
}

const FORWARD_ACTIONS = ["keep", "archive", "trash", "markRead"] as const;
const GROUP_ROLES = ["MEMBER", "MANAGER", "OWNER"] as const;
/**
 * Calendar roles offered in bulk. Making someone an owner hands over the
 * calendar itself, and for an outside address needs its own confirmation, so
 * that stays on the Calendar Delegation page.
 */
const CALENDAR_ROLES = ["freeBusyReader", "reader", "writer"] as const;

/** The spelling the API expects for a value typed in any letter case. */
function canonical<T extends string>(value: string, allowed: readonly T[]): T | null {
  return allowed.find((a) => a.toLowerCase() === value.trim().toLowerCase()) ?? null;
}

export function baselineEmails(
  cells: string[],
  firstName: string,
  secondName: string
): string | null {
  if (cells.length < 2 || !cells[0] || !cells[1]) {
    return `needs two columns: ${firstName}, ${secondName}`;
  }
  if (!isValidEmail(cells[0])) return `${firstName} is not a valid email`;
  if (!isValidEmail(cells[1])) return `${secondName} is not a valid email`;
  if (cells[0].toLowerCase() === cells[1].toLowerCase()) {
    return `${firstName} and ${secondName} must be different`;
  }
  return null;
}

function singleEmail(cells: string[], name: string): string | null {
  if (!cells[0]) return `needs one column: ${name}`;
  if (!isValidEmail(cells[0])) return `${name} is not a valid email`;
  // A second address on the row is almost certainly a file meant for another
  // operation. Running it anyway would act on the first column only.
  if (cells.slice(1).some((c) => c !== "")) {
    return `only one column is expected: ${name}`;
  }
  return null;
}

export const OPERATIONS: Record<OperationId, OperationDef> = {
  delegation_add: {
    label: "Add email delegate",
    endpoint: "/api/gws/email-delegation",
    method: "POST",
    columns: ["user", "delegate"],
    hint: "One row per grant: the mailbox owner, then the delegate to add.",
    example: "alice@yourdomain.com,bob@yourdomain.com",
    toBody: (c) => ({ user: c[0], delegate: c[1] }),
    validateRow: (c) => baselineEmails(c, "user", "delegate"),
  },
  delegation_remove: {
    label: "Remove email delegate",
    endpoint: "/api/gws/email-delegation",
    method: "DELETE",
    columns: ["user", "delegate"],
    hint: "One row per removal: the mailbox owner, then the delegate to remove.",
    example: "alice@yourdomain.com,bob@yourdomain.com",
    toBody: (c) => ({ user: c[0], delegate: c[1] }),
    validateRow: (c) => baselineEmails(c, "user", "delegate"),
  },
  set_forwarding: {
    label: "Set up email forwarding",
    endpoint: "/api/gws/email-transfer",
    method: "POST",
    columns: ["sourceUser", "targetUser", "action (optional)"],
    hint: "One row per mailbox: forward from, forward to, and optionally what happens to the original (keep, archive, trash or markRead; keep if left out).",
    example: "alice@yourdomain.com,bob@yourdomain.com,keep",
    toBody: (c) => ({
      sourceUser: c[0],
      targetUser: c[1],
      action: (c[2] && canonical(c[2], FORWARD_ACTIONS)) || "keep",
    }),
    validateRow: (c) => {
      const base = baselineEmails(c, "sourceUser", "targetUser");
      if (base) return base;
      if (c[2] && !canonical(c[2], FORWARD_ACTIONS)) {
        return `action must be one of: ${FORWARD_ACTIONS.join(", ")}`;
      }
      return null;
    },
    warning:
      "Rows that forward to an address outside this tenant's verified domains are refused and show as failed. Set those up on the Email Transfer page, which asks you to confirm the outside address.",
  },
  group_add: {
    label: "Add group member",
    endpoint: "/api/admin/groups/members",
    method: "POST",
    columns: ["group", "member", "role (optional)"],
    hint: "One row per membership: the group's address, the person to add, and optionally their role (MEMBER, MANAGER or OWNER). Without a role, anyone already in the group is left as they are.",
    example: "all-staff@yourdomain.com,alice@yourdomain.com",
    toBody: (c) => {
      const role = c[2] ? canonical(c[2], GROUP_ROLES) : null;
      return {
        group: c[0],
        member: c[1],
        ...(role ? { role } : {}),
        // The server asks for the owner's address typed out; the run's own
        // typed confirmation stands for that here, as for bulk suspend.
        ...(role === "OWNER" ? { confirm: c[1] } : {}),
      };
    },
    validateRow: (c) => {
      const base = baselineEmails(c, "group", "member");
      if (base) return base;
      if (c[2] && !canonical(c[2], GROUP_ROLES)) {
        return `role must be one of: ${GROUP_ROLES.join(", ")}`;
      }
      return null;
    },
    warning:
      "A row that names a role sets that role even for someone already in the group, so it can demote an owner or manager. Rows without a role never change an existing member. Rows that add someone outside this tenant's domains are refused and show as failed: add them on the Groups page, which asks you to confirm the outside address.",
  },
  group_remove: {
    label: "Remove group member",
    endpoint: "/api/admin/groups/members",
    method: "DELETE",
    columns: ["group", "member"],
    hint: "One row per removal: the group's address, then the person to take out of it.",
    example: "all-staff@yourdomain.com,alice@yourdomain.com",
    // The route wants the member's address repeated as its confirmation. Here
    // the typed phrase for the whole run is that confirmation.
    toBody: (c) => ({ group: c[0], member: c[1], confirm: c[1] }),
    validateRow: (c) => baselineEmails(c, "group", "member"),
    nothingDone: (data) =>
      data.removed === false
        ? String(data.message || "they were not a member of this group, so nobody was removed")
        : null,
    confirmVerb: "REMOVE",
    warning:
      "Each person loses whatever the group gave them: its mail, and any files, calendars or sites shared with the group.",
  },
  calendar_share: {
    label: "Share a calendar",
    endpoint: "/api/gws/calendar-delegation",
    method: "POST",
    columns: ["calendar", "shareWith", "role (optional)"],
    hint: "One row per share: whose calendar, who gets access, and optionally how much (freeBusyReader, reader or writer; reader if left out).",
    example: "alice@yourdomain.com,bob@yourdomain.com,reader",
    toBody: (c) => ({
      calendarId: c[0],
      delegateEmail: c[1],
      role: (c[2] && canonical(c[2], CALENDAR_ROLES)) || "reader",
    }),
    validateRow: (c) => {
      const base = baselineEmails(c, "calendar", "shareWith");
      if (base) return base;
      if (c[2] && !canonical(c[2], CALENDAR_ROLES)) {
        return /^owner$/i.test(c[2].trim())
          ? "owner can't be granted in bulk; use the Calendar Delegation page"
          : `role must be one of: ${CALENDAR_ROLES.join(", ")}`;
      }
      return null;
    },
    warning:
      "Sharing with an address outside your organisation is allowed here, as it is on the Calendar Delegation page. Check the shareWith column before you start.",
  },
  suspend: {
    label: "Suspend accounts",
    endpoint: "/api/offboarding/step",
    method: "POST",
    columns: ["user"],
    hint: "One account per row. Each is locked out until it is re-enabled. Nothing is deleted, but Google refuses new mail and invitations while an account is suspended, so forwarding stops too. For someone leaving for good, use Offboarding.",
    example: "alice@yourdomain.com",
    toBody: (c) => ({ step: "suspend", user: c[0], confirm: c[0] }),
    validateRow: (c) => singleEmail(c, "user"),
    confirmVerb: "SUSPEND",
    warning:
      "Every account in the list is locked out as its row runs. Read the list once more: a file with the wrong people in it locks them out too. \"Re-enable accounts\" with the same file undoes it.",
  },
  unsuspend: {
    label: "Re-enable accounts",
    endpoint: "/api/admin/user/unsuspend",
    method: "POST",
    columns: ["user"],
    hint: "One suspended account per row. Each can sign in and receive mail again. Mail sent while an account was suspended was refused, and does not arrive later.",
    example: "alice@yourdomain.com",
    toBody: (c) => ({ user: c[0], confirm: c[0] }),
    validateRow: (c) => singleEmail(c, "user"),
    confirmVerb: "ENABLE",
    warning:
      "Each person gets back in with the password they had. If an account was suspended because it was compromised, reset its password first.",
  },
};

/** What people call the one column of an operation on accounts. */
const ACCOUNT_COLUMN =
  /^(users?|(user|primary|work)?e?mails?(address(es)?)?|address(es)?|accounts?|members?|username|login|upn|userprincipalname)$/;

/** A column's name as people write it, without case, spaces or "(optional)". */
const plainName = (name: string) =>
  name.replace(/\(.*?\)/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

export interface BulkInput {
  /** The rows, each with its cells in the operation's own column order. */
  rows: string[][];
  /** Why the input can't be used as it is. */
  problem?: string;
  /** Something about how it was read that the operator should know. */
  note?: string;
}

/**
 * Read pasted or uploaded CSV as rows for `def`.
 *
 * A first row that names columns decides which is which. It used only to be
 * dropped when its first name was the expected one: with `delegate,user` the
 * rows underneath ran the wrong way round, and every person got the mailbox
 * they were meant to share. With no such row, the columns are in the order
 * the page gives, and an extra address on a row is an error, not ignored.
 */
export function readBulkInput(text: string, def: OperationDef): BulkInput {
  const parsed = parseCsv(text);
  if (parsed.length === 0) return { rows: [] };

  const names = def.columns.map(plainName);
  const expected = def.columns.map((c) => c.split(" ")[0]).join(", ");
  const required = def.columns.filter((c) => !/optional/.test(c)).length;

  // Every data row has an address in it, and a header never does.
  if (parsed[0].some((cell) => cell.includes("@"))) {
    return { rows: parsed };
  }
  const header = parsed[0].map(plainName);
  const body = parsed.slice(1);
  // One column needs no name to be told from the others. But the first row may
  // also be an address typed without its @, and somebody would be left out.
  if (names.length === 1 && header.filter(Boolean).length === 1 && header[0]) {
    if (ACCOUNT_COLUMN.test(header[0])) return { rows: body };
    if (parsed[0][0].includes(".")) return { rows: parsed };
    return {
      rows: body,
      note: `The first row, "${parsed[0][0]}", was taken for the name of the column.`,
    };
  }

  const at = names.map((name) => header.indexOf(name));
  const missing = def.columns.slice(0, required).filter((_, i) => at[i] === -1);
  if (missing.length > 0) {
    return {
      rows: [],
      problem:
        `The first row has no address in it, so it is read as column names, but it does not name ` +
        `${missing.map((c) => `"${c.split(" ")[0]}"`).join(" or ")}. Name the columns ${expected}, ` +
        `in any order, or leave that row out.`,
    };
  }
  const twice = names.find((name) => header.filter((h) => h === name).length > 1);
  if (twice) {
    return { rows: [], problem: `The first row names the column "${twice}" more than once.` };
  }
  const ignored = parsed[0].filter((cell, i) => cell && !at.includes(i));
  return {
    // A cell in a column without a name stays on the row, as one too many.
    rows: body.map((cells) => [
      ...at.map((i) => (i === -1 ? "" : cells[i] ?? "")),
      ...cells.filter((cell, i) => cell && !header[i]),
    ]),
    ...(ignored.length > 0
      ? { note: `Columns not used by this operation: ${ignored.join(", ")}.` }
      : {}),
  };
}

/** What is wrong with a row, or null when it can run. */
export function rowProblem(cells: string[], def: OperationDef): string | null {
  const wrong = def.validateRow(cells);
  if (wrong) return wrong;
  if (cells.slice(def.columns.length).some((c) => c !== "")) {
    return `has more than the ${def.columns.length} columns expected: ${def.columns
      .map((c) => c.split(" ")[0])
      .join(", ")}`;
  }
  return null;
}

/** The phrase typed to start a run of `count` rows. */
export function confirmPhraseFor(def: OperationDef, count: number): string {
  return `${def.confirmVerb ?? "RUN"} ${count}`;
}

/**
 * Minimal RFC 4180-style CSV parser: quoted cells, doubled quotes as escapes,
 * commas inside quotes, and CR/LF/CRLF row endings. Unquoted cells are
 * trimmed; fully empty rows are dropped.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let cellWasQuoted = false;
  // Just past a closing quote: spaces before the next comma are padding
  // (`"a@x.com" , b@x.com`), not part of the cell.
  let afterQuote = false;

  const endCell = () => {
    row.push(cellWasQuoted ? cell : cell.trim());
    cell = "";
    cellWasQuoted = false;
    afterQuote = false;
  };
  const endRow = () => {
    endCell();
    if (row.some((c) => c !== "")) rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (afterQuote && (ch === " " || ch === "\t")) continue;
    if (ch === '"' && cell.trim() === "") {
      quoted = true;
      cellWasQuoted = true;
      cell = "";
      continue;
    }
    if (ch === ",") {
      endCell();
      continue;
    }
    if (ch === "\n") {
      endRow();
      continue;
    }
    if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      endRow();
      continue;
    }
    afterQuote = false;
    cell += ch;
  }
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}

/**
 * Rows that would do the same thing as an earlier row, by index. The first
 * of each set runs; the repeats are skipped rather than sent to Google twice.
 */
export function duplicateRows(rows: string[][], def: OperationDef): Set<number> {
  const seen = new Set<string>();
  const repeats = new Set<number>();
  rows.forEach((cells, index) => {
    if (rowProblem(cells, def)) return;
    const key = JSON.stringify(def.toBody(cells)).toLowerCase();
    if (seen.has(key)) repeats.add(index);
    else seen.add(key);
  });
  return repeats;
}

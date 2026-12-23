import { NextRequest, NextResponse } from "next/server";
import { sessionRefusal } from "@/lib/route-guard";
import { generateObject } from "ai";
import { z } from "zod";
import {
  aiProblem,
  getModel,
  ADMIN_ACTIONS,
  ACTION_PARAM_SCHEMAS,
  isKnownAction,
  type ActionId,
} from "@/lib/ai";
import { tenantFromRequest } from "@/lib/gws";
import { isExternalTarget } from "@/lib/admin-sdk";
import { readCappedJson, BODY_TOO_LARGE } from "@/lib/request-body";
import { chargeAiBudget } from "@/lib/ai-budget";
import { errorStatusFor } from "@/lib/api-errors";

/**
 * What the model is asked to answer. It is told in words (see the prompt) and
 * not held to a schema, so what it leaves out is filled in here, always with
 * the cautious reading: no confidence given is low confidence.
 */
const ParsedCommandSchema = z.object({
  action: z.string(),
  params: z
    .record(z.string(), z.unknown())
    .catch({})
    // A field given as null or as a list is a field not given.
    .transform((raw) =>
      Object.fromEntries(
        Object.entries(raw)
          .filter(([, v]) => typeof v === "string" || typeof v === "number")
          .map(([k, v]) => [k, String(v)])
      )
    ),
  confidence: z.coerce.number().min(0).max(1).catch(0),
  explanation: z.string().catch(""),
});

/** The parameter of an action that names who is given access. */
const WHO_GETS_ACCESS: Partial<Record<ActionId, string>> = {
  group_member_add: "member",
  calendar_delegation_add: "delegateEmail",
};

const MAX_BODY_BYTES = 16 * 1024; // commands are short — cap to keep AI bills bounded
const MAX_COMMAND_CHARS = 4_000;

export async function POST(request: NextRequest) {
  const noSession = await sessionRefusal(request);
  if (noSession) return noSession;
  // Same budget as the two report routes — one Gemini bill, one allowance.
  const overBudget = await chargeAiBudget(request);
  if (overBudget) return overBudget;

  const body = await readCappedJson(request, MAX_BODY_BYTES);
  if (body === BODY_TOO_LARGE) {
    return NextResponse.json({ error: "Body too large" }, { status: 413 });
  }
  try {
    const tenant = tenantFromRequest(request, body);
    const command = body.command;
    if (!command || typeof command !== "string") {
      return NextResponse.json(
        { success: false, error: "command is required" },
        { status: 400 }
      );
    }
    if (command.length > MAX_COMMAND_CHARS) {
      return NextResponse.json(
        {
          success: false,
          error: `command too long (max ${MAX_COMMAND_CHARS} chars)`,
        },
        { status: 413 }
      );
    }

    const actionsDescription = ADMIN_ACTIONS.map(
      (a) =>
        `- ${a.id}: ${a.name} — ${a.description}. Params: ${a.params.join(", ")}`
    ).join("\n");

    const { object } = await generateObject({
      model: getModel(tenant),
      schema: ParsedCommandSchema,
      // Bound the Gemini call: without a signal a stalled upstream connection
      // would hang this route (and the operator's parse spinner) indefinitely.
      abortSignal: AbortSignal.timeout(30_000),
      // Disable Gemini's native structured output. `params` is a
      // `z.record(string, string)`, which compiles to a JSON-schema OBJECT with
      // no fixed `properties` — Gemini rejects that ("properties should be
      // non-empty for OBJECT type"), which would make every parse throw. With
      // native structured outputs off, the AI SDK falls back to JSON mode and
      // still validates the result against the zod schema, so the arbitrary
      // key/value params map works.
      providerOptions: { google: { structuredOutputs: false } },
      prompt: `You are a Google Workspace admin assistant. Parse the following natural language command into a structured action.

Answer with one JSON object and nothing else, with exactly these four fields:
{
  "action": the id of the action, from the list below,
  "params": an object with the parameters of that action, by the names shown for it, all values strings,
  "confidence": a number from 0 to 1, how sure you are that this is what was asked for,
  "explanation": one short plain-English sentence on what this will do
}
For example, for "Who can read ann@example.com's mail?":
{"action": "email_delegation_list", "params": {"user": "ann@example.com"}, "confidence": 0.95, "explanation": "Lists who has access to ann@example.com's mailbox."}
If the command matches none of the actions, or leaves out something an action needs, give the closest action with the parameters you do have, and a confidence below 0.3.

Available actions:
${actionsDescription}

Important rules:
- If the command mentions "delegate", "give access", "grant access" to email/mailbox, use email_delegation_add
- If the command mentions "share calendar", "calendar access", use calendar_delegation_add
- If the command mentions "transfer calendar", "move calendar", use calendar_transfer
- If the command mentions "forward email", "transfer email", use email_transfer
- If the command mentions "change domain", "switch domain", "move to domain", use domain_change
- If the command mentions "who has access", "list delegates", "show access", use the appropriate _list action
- If the command mentions "remove", "revoke", "take away", use the appropriate _remove action
- If the command mentions "add to group", "join group", "add to mailing list", "add to distribution list", use group_member_add
- If the command mentions "remove from group", "leave group", "take off the list", use group_member_remove
- If the command mentions "who is in the group", "group members", "list members", use group_members_list
- Leave the group member role out unless the command names one: with no role, someone already in the group keeps the role they have, while an explicit role would change it
- For calendar roles: "view" or "read" = reader, "edit" or "write" = writer, "full control" or "own" = owner, "free/busy" = freeBusyReader
- Default calendar role to "reader" if not specified
- Default email forwarding action to "keep" if not specified
- Use ONLY the parameter names shown for each action — do not invent fields
- Every email-shaped value MUST be a complete, valid email (e.g. user@domain.com), never a first name or partial

User command: ${JSON.stringify(command)}`,
    });

    if (!isKnownAction(object.action)) {
      return NextResponse.json({
        success: false,
        error: `AI returned unknown action "${object.action}"`,
      });
    }

    // Validate params against the per-action schema. If validation fails we
    // still return the parsed action so the UI can surface the issue, but
    // mark `validParams: false` so the frontend won't allow execution.
    const schema = ACTION_PARAM_SCHEMAS[object.action as ActionId];
    const parsed = schema.safeParse(object.params);

    const actionDef = ADMIN_ACTIONS.find((a) => a.id === object.action);

    // Somebody outside the organisation: the box says so, and has it typed
    // where the action's own page does. Not known counts as outside.
    const who = WHO_GETS_ACCESS[object.action as ActionId];
    const address = parsed.success && who ? (parsed.data as Record<string, string>)[who] : null;
    const external = address && (await isExternalTarget(tenant, address)) ? address : null;

    return NextResponse.json({
      success: true,
      data: {
        ...object,
        // Return the schema-VALIDATED params (zod strips unknown keys) rather
        // than the model's raw output, so a hallucinated field — e.g. an
        // `confirmExternal` that a route would treat as an approval — can never
        // be forwarded to execution. Fall back to the raw params only when
        // validation failed (and validParams:false blocks execution anyway).
        params: parsed.success ? parsed.data : object.params,
        external,
        validParams: parsed.success,
        validationError: parsed.success
          ? null
          : parsed.error.issues
              .map((i) => `${i.path.join(".")}: ${i.message}`)
              .join("; "),
        actionDetails: actionDef
          ? {
              name: actionDef.name,
              endpoint: actionDef.endpoint,
              method: actionDef.method,
            }
          : null,
      },
    });
  } catch (error) {
    const problem = aiProblem(error);
    if (problem) {
      return NextResponse.json(
        { success: false, error: problem.error },
        { status: problem.status }
      );
    }
    const message =
      error instanceof Error ? error.message : "Failed to parse command";
    return NextResponse.json(
      { success: false, error: message },
      { status: errorStatusFor(error) }
    );
  }
}

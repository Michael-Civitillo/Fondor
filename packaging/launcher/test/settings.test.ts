import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIG_VERSION, type LauncherConfig } from "../src/config.ts";
import {
  CANCELLED,
  resolveSettings,
  type SettingsInputs,
  type SettingsIO,
} from "../src/settings.ts";

const SAVED: Partial<LauncherConfig> = {
  version: CONFIG_VERSION,
  port: 3000,
  password: "the-saved-password",
  sessionSecret: "s".repeat(64),
  openBrowser: true,
};

function inputs(overrides: Partial<SettingsInputs> = {}): SettingsInputs {
  return {
    portFlag: null,
    passwordFlag: null,
    setPassword: false,
    envPassword: undefined,
    envPasswordFrom: "/data/launcher.env",
    stored: SAVED,
    port: 3000,
    autoSignIn: true,
    configFile: "/data/launcher.json",
    ...overrides,
  };
}

/** Records everything shown; answers the prompt as told. */
function io(prompt: SettingsIO["prompt"] = async () => ({ kind: "chosen", password: "typed-by-a-person" })) {
  const shown: string[] = [];
  const record = (m: string) => shown.push(m);
  return { shown, io: { info: record, warn: record, plain: record, prompt } as SettingsIO };
}

/** The settings a run goes on with: not one that was stopped at the question. */
async function settled(input: SettingsInputs, asks: SettingsIO) {
  const result = await resolveSettings(input, asks);
  if (result === CANCELLED) throw new assert.AssertionError({ message: "was cancelled" });
  return result;
}

describe("resolveSettings", () => {
  it("changes nothing when launcher.json already has everything", async () => {
    const { io: quiet } = io();
    const result = await settled(inputs(), quiet);
    assert.equal(result.config.password, "the-saved-password");
    assert.equal(result.passwordSource, "saved");
    assert.equal(result.toSave, null);
  });

  it("uses a password from the environment for this run without saving it", async () => {
    const { io: quiet } = io();
    const result = await settled(inputs({ envPassword: "just-for-this-run" }), quiet);
    assert.equal(result.config.password, "just-for-this-run");
    assert.equal(result.passwordSource, "environment");
    assert.equal(result.toSave, null, "launcher.json must keep the saved password");
  });

  it("saves no password at all when the environment's is the only one", async () => {
    const { io: quiet } = io();
    const result = await settled(
      inputs({ envPassword: "just-for-this-run", stored: {} }),
      quiet
    );
    assert.equal(result.config.password, "just-for-this-run");
    assert.ok(result.toSave, "the new session secret still has to be saved");
    assert.equal("password" in (result.toSave ?? {}), false);
    assert.equal(result.toSave?.sessionSecret, result.config.sessionSecret);
  });

  it("saves a password given with --password, which wins over the environment", async () => {
    const { io: quiet } = io();
    const result = await settled(
      inputs({ passwordFlag: "from-the-flag-123", envPassword: "from-the-environment" }),
      quiet
    );
    assert.equal(result.config.password, "from-the-flag-123");
    assert.equal(result.toSave?.password, "from-the-flag-123");
  });

  it("generates and saves a password on a first run with automatic sign-in", async () => {
    const { io: quiet, shown } = io();
    const result = await settled(inputs({ stored: {} }), quiet);
    assert.equal(result.passwordSource, "generated");
    assert.ok(result.config.password.length >= 20);
    assert.equal(result.toSave?.password, result.config.password);
    assert.ok(!shown.join("\n").includes(result.config.password), "printed the password");
    assert.match(shown.join("\n"), /\/data\/launcher\.json/);
  });

  it("without a terminal to ask on, says where the password is saved and never prints it", async () => {
    const { io: noTerminal, shown } = io(async () => ({ kind: "no-terminal" }));
    const result = await settled(inputs({ stored: {}, autoSignIn: false }), noTerminal);
    assert.equal(result.passwordSource, "generated");
    assert.ok(result.config.password.length >= 20);
    assert.equal(result.toSave?.password, result.config.password);
    const text = shown.join("\n");
    assert.ok(!text.includes(result.config.password), "printed the password");
    assert.match(text, /saved in \/data\/launcher\.json/);
  });

  it("saves a password the person chose at the prompt", async () => {
    const { io: asks } = io();
    const result = await settled(inputs({ setPassword: true }), asks);
    assert.equal(result.passwordSource, "chosen");
    assert.equal(result.toSave?.password, "typed-by-a-person");
  });

  it("keeps the saved password when --set-password comes to nothing", async () => {
    for (const kind of ["gave-up", "no-terminal"] as const) {
      const { io: asks, shown } = io(async () => ({ kind }));
      const result = await settled(inputs({ setPassword: true }), asks);
      assert.equal(result.config.password, "the-saved-password");
      assert.equal(result.toSave, null);
      assert.match(shown.join("\n"), /the password was not changed/);
    }
  });

  it("starts nothing when the question was stopped with Ctrl+C", async () => {
    const { io: asks } = io(async () => ({ kind: "cancelled" }));
    assert.equal(await resolveSettings(inputs({ setPassword: true }), asks), CANCELLED);
    assert.equal(await resolveSettings(inputs({ stored: {}, autoSignIn: false }), asks), CANCELLED);
  });

  it("says when a new password lasts only until the next start", async () => {
    const warned = async (over: Partial<SettingsInputs>) => {
      const { io: asks, shown } = io();
      await settled(inputs(over), asks);
      return /also set in \/data\/launcher\.env.*next start will use/.test(shown.join(" "));
    };
    const envPassword = "the-old-shared-one";
    assert.equal(await warned({ setPassword: true, envPassword }), true);
    assert.equal(await warned({ passwordFlag: "from-the-flag-123", envPassword }), true);
    assert.equal(await warned({ passwordFlag: envPassword, envPassword }), false);
    assert.equal(await warned({ setPassword: true }), false);
    assert.equal(await warned({ envPassword }), false);
  });

  it("remembers a port asked for by name, and only that", async () => {
    const { io: quiet } = io();
    const moved = await settled(inputs({ portFlag: 3010, port: 3010 }), quiet);
    assert.equal(moved.toSave?.port, 3010);
    const same = await settled(inputs({ portFlag: 3000, port: 3000 }), quiet);
    assert.equal(same.toSave, null);
  });
});

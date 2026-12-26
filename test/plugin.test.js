"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const plugin = require("../index");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeFakeApi() {
  return {
    registered: [],
    updates: [],
    logs: [],
    config: {},
    log(level, msg) {
      this.logs.push({ level, msg });
    },
    registerDevice(device) {
      this.registered.push(device);
    },
    updateDeviceState(deviceId, state) {
      this.updates.push({ deviceId, state });
    },
    getConfig() {
      return this.config;
    },
    onCommand(handler) {
      this.commandHandler = handler;
      return () => {
        if (this.commandHandler === handler) this.commandHandler = null;
      };
    },
    onAction(handler) {
      this.actionHandler = handler;
      return () => {
        if (this.actionHandler === handler) this.actionHandler = null;
      };
    },
  };
}

function makeFakeClient() {
  return {
    calls: [],
    failLogin: null,
    failAccount: null,
    failSession: null,
    failNext: null,
    account: {
      chargeDevices: [
        {
          id: "OHM123",
          modelTypeDisplayName: "Ohme Home Pro",
          firmwareVersionLabel: "1.2.3",
        },
      ],
    },
    session: {
      mode: "SMART_CHARGE",
      power: { watt: 3680, amp: 16, volt: 230 },
      batterySoc: { percent: 55 },
      appliedRule: {
        id: "rule1",
        targetPercent: 80,
        ruleNameDisplay: "DISPLAY_NOTHING",
      },
      suspendedRule: null,
      sessionId: "sess1",
      chargerStatus: { online: true },
    },
    next: { id: "rule2", targetPercent: 70, ruleNameDisplay: "DISPLAY_NOTHING" },
    settings: {
      chargeRuleConfigType: "CHARGE_RULES_SETTABLE",
      chargeRuleConfigTypeOverride: null,
    },
    async login() {
      this.calls.push(["login"]);
      if (this.failLogin) throw new Error(this.failLogin);
      return true;
    },
    async getAccount() {
      this.calls.push(["account"]);
      if (this.failAccount) throw new Error(this.failAccount);
      return clone(this.account);
    },
    async getChargeSession() {
      this.calls.push(["session"]);
      if (this.failSession) throw new Error(this.failSession);
      return clone(this.session);
    },
    async getNextSession() {
      this.calls.push(["next"]);
      if (this.failNext) throw new Error(this.failNext);
      return clone(this.next);
    },
    async getSettings() {
      this.calls.push(["settings"]);
      return clone(this.settings);
    },
    async pauseCharge(ref) {
      this.calls.push(["pause", ref]);
    },
    async resumeCharge(ref) {
      this.calls.push(["resume", ref]);
    },
    async setMaxCharge(serial, enabled) {
      this.calls.push(["setMaxCharge", serial, enabled]);
    },
    async patchChargeRule(ruleId, data, options) {
      this.calls.push(["patchChargeRule", ruleId, clone(data), clone(options)]);
    },
  };
}

async function setup(
  config = { email: "user@example.com", password: "secret", pollInterval: 300 },
  fake = makeFakeClient(),
) {
  const api = makeFakeApi();
  api.config = config;
  plugin.__setClientFactory(() => fake);
  await plugin.start(config, api);
  return { api, fake };
}

test.afterEach(() => {
  plugin.stop();
  plugin.__setClientFactory(null);
});

test("registers the Ohme charger with controls and state", async () => {
  const { api } = await setup();
  assert.equal(api.registered.length, 1);
  const device = api.registered[0];
  assert.equal(device.id, "ohme-OHM123");
  assert.equal(device.name, "Ohme Home Pro");
  assert.equal(device.type, "car_charger");
  for (const key of ["on", "max_charge", "target_soc", "charge_status", "connector_status", "battery_soc"]) {
    assert.ok(device.capabilities.includes(key), `capability ${key}`);
  }
  assert.equal(device.state.connector_status, "charging");
  assert.equal(device.state.power, 3680);

  const rows = device.metadata.ui.sections[0].rows;
  assert.equal(rows.find((row) => row.key === "on").type, "toggle");
  assert.equal(rows.find((row) => row.key === "max_charge").type, "toggle");
  const stepper = rows.find((row) => row.key === "target_soc");
  assert.equal(stepper.type, "stepper");
  assert.equal(stepper.min_key, "target_soc_min");
  assert.equal(stepper.max_key, "target_soc_max");
  assert.equal(stepper.step, 1);
  assert.equal(stepper.unit, "%");
});

test("maps app commands onto Ohme API calls", async () => {
  const { api, fake } = await setup();
  const deviceId = api.registered[0].id;

  await api.commandHandler(deviceId, "on", false);
  await api.commandHandler(deviceId, "on", true);
  await api.commandHandler(deviceId, "max_charge", true);
  await api.commandHandler(deviceId, "max_charge", false);
  await api.commandHandler(deviceId, "target_soc", 80);
  await api.commandHandler(deviceId, "unknown_key", 1);
  await api.commandHandler("other-device", "on", true);

  assert.deepEqual(fake.calls.filter((c) => ["pause", "resume"].includes(c[0])), [
    ["pause", "sess1"],
    ["resume", "sess1"],
  ]);
  assert.deepEqual(fake.calls.filter((c) => c[0] === "setMaxCharge"), [
    ["setMaxCharge", "OHM123", true],
    ["setMaxCharge", "OHM123", false],
  ]);
  assert.deepEqual(fake.calls.filter((c) => c[0] === "patchChargeRule"), [
    ["patchChargeRule", "rule1", { targetPercent: 80 }, { persist: true, recalculate: true }],
  ]);
  assert.ok(api.updates.some((entry) => entry.state.on === false));
  assert.ok(api.updates.some((entry) => entry.state.max_charge === true));
  assert.ok(api.updates.some((entry) => entry.state.target_soc === 80));

  await assert.rejects(() => api.commandHandler(deviceId, "target_soc", 101), /between 0 and 100/);
  await assert.rejects(() => api.commandHandler(deviceId, "target_soc", -1), /between 0 and 100/);
  await assert.rejects(() => api.commandHandler(deviceId, "target_soc", "abc"), /Invalid target charge/);
});

test("target_soc follows rule persistence and recalculation rules", async () => {
  const { api, fake } = await setup();
  const deviceId = api.registered[0].id;

  // Routine-defined rule: apply for this session only.
  fake.session.appliedRule.ruleNameDisplay = "Weekday routine";
  await plugin.__pollOnce();
  await api.commandHandler(deviceId, "target_soc", 65);
  assert.deepEqual(fake.calls.filter((c) => c[0] === "patchChargeRule").at(-1), [
    "patchChargeRule",
    "rule1",
    { targetPercent: 65 },
    { persist: false, recalculate: true },
  ]);

  // Unplugged car editing a persistable next rule: persist without recalculation.
  fake.session = { mode: "DISCONNECTED", chargerStatus: { online: true } };
  fake.next = { id: "rule2", targetPercent: 70, ruleNameDisplay: "DISPLAY_NOTHING" };
  await plugin.__pollOnce();
  await api.commandHandler(deviceId, "target_soc", 60);
  assert.deepEqual(fake.calls.filter((c) => c[0] === "patchChargeRule").at(-1), [
    "patchChargeRule",
    "rule2",
    { targetPercent: 60 },
    { persist: true, recalculate: false },
  ]);

  // Account without editable rules: session-only update.
  fake.session = {
    mode: "SMART_CHARGE",
    appliedRule: { id: "rule1", targetPercent: 80, ruleNameDisplay: "DISPLAY_NOTHING" },
    chargerStatus: { online: true },
  };
  fake.next = { id: "rule2", targetPercent: 70, ruleNameDisplay: "DISPLAY_NOTHING" };
  fake.settings = { chargeRuleConfigType: "FIXED", chargeRuleConfigTypeOverride: null };
  await plugin.__pollOnce();
  await api.commandHandler(deviceId, "target_soc", 75);
  assert.deepEqual(fake.calls.filter((c) => c[0] === "patchChargeRule").at(-1), [
    "patchChargeRule",
    "rule1",
    { targetPercent: 75 },
    { persist: false, recalculate: true },
  ]);

  // No rule available.
  fake.session = {};
  fake.next = {};
  await plugin.__pollOnce();
  await assert.rejects(() => api.commandHandler(deviceId, "target_soc", 50), /No charge rule/);
});

test("polls state, tolerates a next-session failure and marks offline on errors", async () => {
  const { api, fake } = await setup();

  fake.session.mode = "STOPPED";
  fake.session.suspendedRule = { targetPercent: 75 };
  await plugin.__pollOnce();
  assert.equal(api.updates.at(-1).state.connector_status, "paused");

  fake.failNext = "next session timeout";
  await plugin.__pollOnce();
  assert.equal(api.updates.at(-1).state.connector_status, "paused");

  fake.failSession = "timeout";
  await plugin.__pollOnce();
  assert.equal(api.updates.at(-1).state.online, false);
  assert.equal(api.updates.at(-1).state.connector_status, "offline");
  assert.equal(api.logs.filter((entry) => entry.level === "warn").length, 1);

  await plugin.__pollOnce();
  assert.equal(api.logs.filter((entry) => entry.level === "warn").length, 1);
  assert.ok(api.logs.some((entry) => entry.level === "debug"));
});

test("command failure is logged and rethrown", async () => {
  const fake = makeFakeClient();
  const { api } = await setup(undefined, fake);
  fake.pauseCharge = async () => {
    throw new Error("Ohme API error (500): stop failed");
  };
  await assert.rejects(
    () => api.commandHandler(api.registered[0].id, "on", false),
    /stop failed/,
  );
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /failed/.test(entry.msg)));
});

test("setConfig restarts with the new account device", async () => {
  const first = makeFakeClient();
  const second = makeFakeClient();
  second.account.chargeDevices[0].id = "OHM999";
  second.account.chargeDevices[0].modelTypeDisplayName = "Ohme Go";
  const api = makeFakeApi();
  api.config = { email: "user@example.com", password: "secret" };
  plugin.__setClientFactory((cfg) => (cfg.password === "second" ? second : first));

  await plugin.start(api.config, api);
  await plugin.setConfig({ email: "user@example.com", password: "second" });

  assert.equal(api.registered.length, 2);
  assert.equal(api.registered[1].id, "ohme-OHM999");
  assert.equal(api.registered[1].name, "Ohme Go");
});

test("testConfig reports the charger or a readable failure", async () => {
  const api = makeFakeApi();
  api.config = { email: "user@example.com", password: "secret" };
  plugin.__setClientFactory(() => makeFakeClient());
  await plugin.start(api.config, api);

  const ok = await api.actionHandler("testConfig");
  assert.equal(ok.ok, true);
  assert.match(ok.message, /Ohme Home Pro \(OHM123\)/);

  plugin.stop();
  const apiMissing = makeFakeApi();
  apiMissing.config = {};
  plugin.__setClientFactory(() => makeFakeClient());
  await plugin.start(apiMissing.config, apiMissing);
  const missing = await apiMissing.actionHandler("testConfig");
  assert.equal(missing.ok, false);
  assert.match(missing.message, /email and password/);

  plugin.stop();
  const apiFail = makeFakeApi();
  apiFail.config = { email: "user@example.com", password: "secret" };
  const fake = makeFakeClient();
  fake.failLogin = "Ohme sign-in failed — check the account email and password";
  plugin.__setClientFactory(() => fake);
  await plugin.start(apiFail.config, apiFail);
  const failed = await apiFail.actionHandler("testConfig");
  assert.equal(failed.ok, false);
  assert.match(failed.message, /sign-in failed/);

  await assert.rejects(() => apiFail.actionHandler("nope"), /unknown action/);
});

test("start without credentials logs an error and registers nothing", async () => {
  let created = 0;
  plugin.__setClientFactory(() => {
    created += 1;
    return makeFakeClient();
  });
  const api = makeFakeApi();
  await plugin.start({ pollInterval: 300 }, api);
  assert.equal(created, 0);
  assert.equal(api.registered.length, 0);
  assert.ok(api.logs.some((entry) => entry.level === "error"));
});

test("stop is idempotent and disposes handlers", async () => {
  plugin.stop();
  const { api } = await setup();
  assert.ok(api.commandHandler);
  assert.ok(api.actionHandler);
  plugin.stop();
  assert.equal(api.commandHandler, null);
  assert.equal(api.actionHandler, null);
  plugin.stop();
});

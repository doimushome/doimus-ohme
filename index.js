"use strict";

const { OhmeApi, mapOhmeData } = require("./ohme-api");

// doimus-ohme — Ohme EV charger integration via the Ohme cloud API.

const MIN_POLL_MS = 10000;
const MAX_POLL_CONFIG_MS = 300000;
const DEFAULT_POLL_MS = 30000;

const CAPABILITIES = [
  "on", "online", "outlet_in_use", "connector_status", "charge_status",
  "charging", "max_charge", "power", "current", "voltage", "battery_soc",
  "target_soc", "target_soc_min", "target_soc_max", "firmware_version",
];

const UI_DESCRIPTOR = {
  sections: [
    {
      title: "EV Charger",
      rows: [
        { type: "toggle", key: "on", label: "Charging" },
        { type: "toggle", key: "max_charge", label: "Max charge" },
        {
          type: "stepper",
          key: "target_soc",
          label: "Target charge",
          min_key: "target_soc_min",
          max_key: "target_soc_max",
          step: 1,
          unit: "%",
        },
        { type: "value", key: "charge_status", label: "Charge status" },
        { type: "value", key: "connector_status", label: "Status" },
        { type: "value", key: "power", label: "Power", unit: "W" },
        { type: "value", key: "current", label: "Current", unit: "A" },
        { type: "value", key: "voltage", label: "Voltage", unit: "V" },
        { type: "value", key: "battery_soc", label: "Vehicle battery", unit: "%" },
        { type: "value", key: "firmware_version", label: "Firmware" },
      ],
    },
  ],
};

let active = null;
let savedApi = null;
let disposeCommand = null;
let disposeAction = null;
let log = (level, message) => {};

const defaultClientFactory = (cfg) => new OhmeApi(cfg.email, cfg.password);
let makeClient = defaultClientFactory;

// deviceId -> { name, serial, firmwareVersion, sessionRef, lastRule, nextSession, status, offlineLogged }
const devices = new Map();

function safeId(value) {
  return String(value == null ? "" : value).trim().replace(/[^A-Za-z0-9_-]/g, "-") || "charger";
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const configuredSeconds = Number(cfg.pollInterval);
  const pollMs =
    Number.isFinite(configuredSeconds) && configuredSeconds > 0
      ? Math.max(MIN_POLL_MS, Math.min(MAX_POLL_CONFIG_MS, configuredSeconds * 1000))
      : DEFAULT_POLL_MS;
  return {
    email: String(cfg.email || "").trim(),
    password: String(cfg.password || ""),
    pollMs,
  };
}

function failDevice(current, deviceId, meta, err) {
  const message = err && err.message ? err.message : String(err);
  if (!meta.offlineLogged) {
    log("warn", `Read failed for ${meta.name}: ${message}`);
    meta.offlineLogged = true;
  } else {
    log("debug", `Read failed for ${meta.name}: ${message}`);
  }
  try {
    current.api.updateDeviceState(deviceId, {
      online: false,
      connector_status: "offline",
    });
  } catch (_) {}
}

function applySession(meta, session, next) {
  meta.lastRule =
    session && session.appliedRule && typeof session.appliedRule === "object"
      ? session.appliedRule
      : null;
  meta.nextSession = next && typeof next === "object" ? next : {};
  meta.sessionRef = (session && session.sessionId) || meta.serial || meta.sessionRef;
  meta.offlineLogged = false;
  const state = mapOhmeData(session, meta.nextSession, meta);
  meta.status = state.charge_status;
  return state;
}

async function pollOnce(api) {
  const current = active;
  if (!current || current.stopped || current.polling || !api) return;
  if (!current.client || !devices.size) return;
  current.polling = true;
  try {
    for (const [deviceId, meta] of devices) {
      if (current.stopped) return;
      try {
        const session = await current.client.getChargeSession();
        let next = {};
        try {
          next = await current.client.getNextSession();
        } catch (err) {
          log("debug", `Next session read failed for ${meta.name}: ${err.message || err}`);
        }
        const state = applySession(meta, session, next);
        api.updateDeviceState(deviceId, state);
      } catch (err) {
        failDevice(current, deviceId, meta, err);
      }
    }
  } finally {
    current.polling = false;
  }
}

function scheduleNext(current) {
  if (!current || current.stopped) return;
  current.timer = setTimeout(async () => {
    current.timer = null;
    if (current.stopped) return;
    await pollOnce(savedApi);
    scheduleNext(current);
  }, current.pollMs);
  current.timer.unref();
}

function pollSoon() {
  setTimeout(() => {
    pollOnce(savedApi).catch(() => {});
  }, 2500).unref();
}

async function testConfig() {
  const cfg = readConfig(
    savedApi && typeof savedApi.getConfig === "function" ? savedApi.getConfig() : {},
  );
  if (!cfg.email || !cfg.password) {
    return { ok: false, message: "Enter your Ohme account email and password first." };
  }
  try {
    const client = makeClient(cfg);
    await client.login();
    const account = await client.getAccount();
    const device = Array.isArray(account.chargeDevices) ? account.chargeDevices[0] : null;
    if (!device) {
      return { ok: true, message: "Signed in, but no Ohme charger was found on this account." };
    }
    const name = String(device.modelTypeDisplayName || "Ohme charger").trim();
    return { ok: true, message: `Connected — ${name} (${device.id}).` };
  } catch (err) {
    return { ok: false, message: err.message || "Could not sign in to Ohme." };
  }
}

async function handleAction(action) {
  if (action === "testConfig") return testConfig();
  throw new Error(`unknown action: ${action}`);
}

async function handleCommand(deviceId, key, value) {
  const current = active;
  if (!current || current.stopped || !current.client) return;
  const meta = devices.get(deviceId);
  if (!meta) return;

  try {
    if (key === "on") {
      if (value) await current.client.resumeCharge(meta.sessionRef);
      else await current.client.pauseCharge(meta.sessionRef);
      try {
        current.api.updateDeviceState(deviceId, { on: Boolean(value) });
      } catch (_) {}
    } else if (key === "max_charge") {
      const enabled = Boolean(value);
      await current.client.setMaxCharge(meta.serial, enabled);
      try {
        current.api.updateDeviceState(deviceId, { max_charge: enabled });
      } catch (_) {}
    } else if (key === "target_soc") {
      if (value === null || value === undefined || value === "") {
        throw new Error("Invalid target charge");
      }
      const requested = Number(value);
      if (!Number.isFinite(requested)) throw new Error("Invalid target charge");
      const percent = Math.round(requested);
      if (percent < 0 || percent > 100) {
        throw new Error("Target charge must be between 0 and 100%");
      }
      const rule =
        meta.lastRule && meta.lastRule.id != null ? meta.lastRule : meta.nextSession;
      if (!rule || rule.id == null) {
        throw new Error("No charge rule available to update");
      }
      const settings = await current.client.getSettings();
      const editable = Boolean(
        settings &&
          (settings.chargeRuleConfigTypeOverride === "CHARGE_RULES_MANDATORY" ||
            settings.chargeRuleConfigType === "CHARGE_RULES_SETTABLE"),
      );
      const fromRoutine =
        rule.ruleNameDisplay != null && rule.ruleNameDisplay !== "DISPLAY_NOTHING";
      const persist = editable && !fromRoutine;
      const recalculate = !persist || meta.status !== "unplugged";
      await current.client.patchChargeRule(
        rule.id,
        { targetPercent: percent },
        { persist, recalculate },
      );
      try {
        current.api.updateDeviceState(deviceId, { target_soc: percent });
      } catch (_) {}
    } else {
      return;
    }
    pollSoon();
  } catch (err) {
    log("warn", `${key} failed for ${meta.name}: ${err.message || err}`);
    throw err;
  }
}

async function start(config, api) {
  stop();
  savedApi = api;
  log = (level, message) => api.log(level, `[Ohme] ${message}`);
  disposeAction = api.onAction(handleAction);
  disposeCommand = api.onCommand(handleCommand);

  const cfg = readConfig(config);
  const current = {
    api,
    client: null,
    pollMs: cfg.pollMs,
    timer: null,
    polling: false,
    stopped: false,
  };
  active = current;

  if (!cfg.email || !cfg.password) {
    log("error", "Set the Ohme account email and password in the plugin settings.");
    return;
  }

  try {
    current.client = makeClient(cfg);
    await current.client.login();
    const account = await current.client.getAccount();
    const device = Array.isArray(account.chargeDevices) ? account.chargeDevices[0] : null;
    if (!device || !device.id) {
      throw new Error("No Ohme charger found on this account");
    }
    const serial = String(device.id);
    const name =
      String(device.modelTypeDisplayName || "Ohme Charger").trim() || "Ohme Charger";
    const meta = {
      name,
      serial,
      firmwareVersion: String(device.firmwareVersionLabel || ""),
      sessionRef: serial,
      lastRule: null,
      nextSession: {},
      status: "unknown",
      offlineLogged: false,
    };
    const session = await current.client.getChargeSession();
    let next = {};
    try {
      next = await current.client.getNextSession();
    } catch (_) {}
    const state = applySession(meta, session, next);
    const deviceId = `ohme-${safeId(serial)}`;
    devices.set(deviceId, meta);
    api.registerDevice({
      id: deviceId,
      name,
      type: "car_charger",
      capabilities: CAPABILITIES,
      state,
      metadata: { icon: "car_charger", ui: UI_DESCRIPTOR },
    });
    log("info", `Registered charger ${name} (${serial})`);
  } catch (err) {
    log("error", `Could not load charger: ${err.message || err}`);
    return;
  }
  if (current.stopped) return;

  scheduleNext(current);
  log("info", "Plugin started");
}

async function setConfig(config) {
  const api = savedApi;
  if (!api) return;
  stop();
  await start(config, api);
}

function stop() {
  if (active) {
    active.stopped = true;
    if (active.timer) clearTimeout(active.timer);
    active = null;
  }
  if (disposeCommand) {
    try {
      disposeCommand();
    } catch (_) {}
    disposeCommand = null;
  }
  if (disposeAction) {
    try {
      disposeAction();
    } catch (_) {}
    disposeAction = null;
  }
  devices.clear();
  savedApi = null;
  log = () => {};
}

function __setClientFactory(factory) {
  makeClient = factory || defaultClientFactory;
}

function __pollOnce() {
  return pollOnce(savedApi);
}

module.exports = {
  start,
  setConfig,
  stop,
  __setClientFactory,
  __pollOnce,
};
